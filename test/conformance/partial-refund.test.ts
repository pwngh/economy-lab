/// <reference types="node" />
/**
 * @pwngh/economy-lab
 * Copyright (c) Preston Neal
 * Licensed under the MIT license in LICENSE.md.
 */

import '#test/support/dist-guard.ts';
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createEconomy } from '#src/economy.ts';
import { promo, spendable } from '#src/accounts.ts';
import { systemActor } from '#src/actor.ts';
import { grantPromo, refund, spend, topUp } from '#src/operation.ts';
import { toAmount } from '#src/money.ts';
import { adapterMatrix } from '#test/support/adapters.ts';
import { makePorts } from '#test/support/capabilities.ts';
import type { Store } from '#src/ports.ts';
import type { Outcome } from '#src/contract.ts';

const minor = (value: bigint) => toAmount('CREDIT', value);
const actor = systemActor('store');
let fixtureId = 0;

// A buyer with 80.00 credits and 20.00 points who paid 50.00 as 30.00 credits and 20.00 points.
async function fixture(store: Store) {
  const n = ++fixtureId;
  const buyer = `usr_shopper_${n}`;
  const orderId = `ord_shoes_${n}`;
  let id = 0;
  const economy = createEconomy(
    makePorts(store, {
      ids: { next: (prefix) => `${prefix}_partial_${n}_${++id}` },
    }),
  );
  const submitted = async (outcome: Promise<Outcome>, status: string) => {
    const result = await outcome;
    assert.equal(
      result.status,
      status,
      result.status === 'rejected' ? result.detail.reason : status,
    );
    return result;
  };
  await submitted(
    economy.submit(
      topUp({
        idempotencyKey: `top_${n}`,
        actor,
        userId: buyer,
        amount: minor(8_000n),
        source: 'card',
      }),
    ),
    'committed',
  );
  await submitted(
    economy.submit(
      grantPromo({
        idempotencyKey: `points_${n}`,
        actor,
        userId: buyer,
        amount: minor(2_000n),
        expiresAt: 10_000_000,
      }),
    ),
    'committed',
  );
  await submitted(
    economy.submit(
      spend({
        idempotencyKey: `sale_${n}`,
        actor,
        orderId,
        buyerId: buyer,
        sku: 'trail-shoes',
        price: minor(5_000n),
        recipients: [{ sellerId: `usr_cobbler_${n}`, shareBps: 10_000 }],
      }),
    ),
    'committed',
  );
  return {
    economy,
    orderId,
    submitted,
    refund: (key: string, amount?: bigint) =>
      economy.submit(
        refund({
          idempotencyKey: `${key}_${n}`,
          actor,
          orderId,
          ...(amount === undefined ? {} : { amount: minor(amount) }),
        }),
      ),
    wallet: async () => ({
      credits: (await economy.read.balance(spendable(buyer))).minor,
      points: (await economy.read.balance(promo(buyer))).minor,
    }),
    owned: () => economy.read.entitled(buyer, 'trail-shoes'),
  };
}

for (const adapter of adapterMatrix(process.env)) {
  let store: Store | undefined;
  let unavailable: string | undefined;
  try {
    store = await adapter.makeStore();
  } catch (error) {
    if (
      process.env.BALANCE_HOLDS_REQUIRE_STORES === '1' ||
      adapter.name === 'memory' ||
      adapter.name === 'http'
    )
      throw error;
    unavailable = `${adapter.name} unavailable: ${String(error)}`;
  }

  describe(`partial refunds (${adapter.name})`, { skip: unavailable }, () => {
    after(async () => {
      await store?.close();
    });

    test('refunds 10.00 of a mixed payment as 6.00 credits and 4.00 points, once', async () => {
      const f = await fixture(store!);
      const first = await f.submitted(f.refund('ref_ten', 1_000n), 'committed');
      const replay = await f.submitted(
        f.refund('ref_ten', 1_000n),
        'duplicate',
      );
      assert.equal(
        replay.status !== 'rejected' && replay.transaction.id,
        first.status !== 'rejected' && first.transaction.id,
      );
      assert.deepEqual(await f.wallet(), { credits: 5_600n, points: 400n });
      assert.equal(await f.owned(), true);
    });

    test('never refunds past the payment', async () => {
      const f = await fixture(store!);
      await f.submitted(f.refund('ref_ten', 1_000n), 'committed');
      const over = await f.refund('ref_over', 4_001n);
      assert.equal(over.status, 'rejected');
      assert.deepEqual(over.status === 'rejected' && over.detail, {
        reason: 'REFUND_EXCEEDS_ORDER',
        orderId: f.orderId,
        refundable: minor(4_000n),
      });
      assert.deepEqual(await f.wallet(), { credits: 5_600n, points: 400n });
    });

    test('several partial refunds and the remainder restore the buyer exactly', async () => {
      const f = await fixture(store!);
      // The tenders split each slice by largest remainder: 0.01 of 30 to 20 goes to credits.
      await f.submitted(f.refund('ref_cent', 1n), 'committed');
      assert.deepEqual(await f.wallet(), { credits: 5_001n, points: 0n });
      // Each refunded total is split whole: 3.34 splits as 2.00 and 1.34, not 0.01 + 3.33 apart.
      await f.submitted(f.refund('ref_third', 333n), 'committed');
      assert.deepEqual(await f.wallet(), { credits: 5_200n, points: 134n });
      await f.submitted(f.refund('ref_more', 2_667n), 'committed');
      assert.equal(await f.owned(), true);
      await f.submitted(f.refund('ref_rest'), 'committed');
      assert.deepEqual(await f.wallet(), { credits: 8_000n, points: 2_000n });
      assert.equal(await f.owned(), false);
      const after = await f.refund('ref_late', 1n);
      assert.deepEqual(after.status === 'rejected' && after.detail, {
        reason: 'REFUND_EXCEEDS_ORDER',
        orderId: f.orderId,
        refundable: minor(0n),
      });
    });

    test('a refund of the whole price by amount is the whole-order refund', async () => {
      const f = await fixture(store!);
      await f.submitted(f.refund('ref_all', 5_000n), 'committed');
      assert.deepEqual(await f.wallet(), { credits: 8_000n, points: 2_000n });
      assert.equal(await f.owned(), false);
      await f.submitted(f.refund('ref_whole'), 'duplicate');
    });

    test('idempotency retention keeps the refund history', async () => {
      const f = await fixture(store!);
      await f.submitted(f.refund('ref_ten', 1_000n), 'committed');
      // A cutoff a minute ahead, inside every engine's timestamp range: everything is old enough.
      const swept = await store!.idempotency.deleteOlderThan?.(
        Date.now() + 60_000,
        10_000,
      );
      if (swept !== undefined)
        assert.ok(swept > 0, 'retention deleted nothing');
      await f.submitted(f.refund('ref_rest'), 'committed');
      assert.deepEqual(await f.wallet(), { credits: 8_000n, points: 2_000n });
    });

    test('partial refunds that reach the price reverse the order', async () => {
      const f = await fixture(store!);
      await f.submitted(f.refund('ref_half', 2_500n), 'committed');
      await f.submitted(f.refund('ref_other_half', 2_500n), 'committed');
      assert.deepEqual(await f.wallet(), { credits: 8_000n, points: 2_000n });
      assert.equal(await f.owned(), false);
      await f.submitted(f.refund('ref_whole'), 'duplicate');
    });
  });
}
