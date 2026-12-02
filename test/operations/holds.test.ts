/**
 * @pwngh/economy-lab
 *
 * Copyright (c) Preston Neal
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE.md file in the root directory of this source tree.
 *
 * @license MIT
 */

// Buyer holds through `economy.submit` on the memory store: what each operation moves, every
// named rejection, retries, the expiry sweep, and the integrity check after each scenario. The
// four-store races live in test/conformance/buyer-holds.race.test.ts.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CREATOR,
  cr,
  expectCommitted,
  holdFixture,
  reasonOf,
} from '#test/support/hold-fixture.ts';
import { seededStore } from '#test/support/economy.ts';
import { hasCode } from '#test/support/capabilities.ts';
import { earned, spendable } from '#src/accounts.ts';
import { revenueForSplit } from '#src/pricing.ts';
import {
  capture,
  hold,
  refund,
  release,
  reverse,
  spend,
} from '#src/operation.ts';

const SYSTEM_ACTOR = { kind: 'system', service: 'app-credits' } as const;
const fresh = (config = {}) => holdFixture(seededStore(), config);
const creatorEarned = async (f: ReturnType<typeof fresh>) =>
  (await f.economy.read.balance(earned('usr_creator'))).minor;

describe('hold', () => {
  test('sets promo credit aside first, then spendable', async () => {
    const f = fresh();
    await f.fund(1_000n);
    await f.grant(300n);
    const posted = expectCommitted(await f.hold('h1', 500n));

    assert.deepEqual(await f.balances(), {
      spendable: 800n,
      promo: 0n,
      held: 200n,
      heldPromo: 300n,
    });
    assert.equal(posted.meta.kind, 'hold');
    assert.equal(posted.meta.holdKey, f.key('h1'));
    const row = await f.store.holds.load(f.key('h1'));
    assert.equal(row?.state, 'OPEN');
    assert.equal(row?.amount.minor, 500n);
    assert.equal(row?.promo.minor, 300n);
    assert.equal(row?.expiresAt, f.now() + 60_000);
    await f.prove();
  });

  test('a short balance is INSUFFICIENT_FUNDS and sets nothing aside', async () => {
    const f = fresh();
    await f.fund(100n);
    await f.grant(50n);
    const outcome = await f.hold('h1', 151n);

    assert.equal(reasonOf(outcome), 'INSUFFICIENT_FUNDS');
    assert.deepEqual(
      outcome.status === 'rejected' &&
        outcome.detail.reason === 'INSUFFICIENT_FUNDS'
        ? [
            outcome.detail.account,
            outcome.detail.need.minor,
            outcome.detail.have.minor,
          ]
        : null,
      [spendable(f.userId), 101n, 100n],
    );
    assert.deepEqual(await f.balances(), {
      spendable: 100n,
      promo: 50n,
      held: 0n,
      heldPromo: 0n,
    });
    assert.equal(await f.store.holds.load(f.key('h1')), null);
    expectCommitted(await f.hold('h1', 150n));
    await f.prove();
  });

  test('the spendable part must have matured, and a release returns it ready to spend', async () => {
    const f = fresh({ maturityHorizonMs: { card: 10_000, default: 10_000 } });
    await f.fund(1_000n, 'card');
    f.at(5_000);
    assert.equal(reasonOf(await f.hold('early', 400n)), 'FUNDS_IMMATURE');

    f.at(11_000);
    expectCommitted(await f.hold('h1', 400n));
    expectCommitted(await f.release('r1', 'h1'));
    const charged = await f.economy.submit(
      spend({
        idempotencyKey: f.key('s1'),
        actor: SYSTEM_ACTOR,
        orderId: f.key('o1'),
        buyerId: f.userId,
        sku: 'wrld_pass',
        price: cr(1_000n),
        recipients: CREATOR,
      }),
    );
    expectCommitted(charged);
    await f.prove();
  });

  test('a returned hold leaves a deposit made while it was open to its own wait', async () => {
    // Postings carry the store's clock, so the sources' horizons set which credit is pending.
    const config = {
      maturityHorizonMs: { instant: 0, card: 10_000, default: 10_000 },
    };
    for (const close of ['capture', 'release'] as const) {
      const f = fresh(config);
      await f.fund(100n, 'instant');
      expectCommitted(await f.hold('h1', 100n));
      await f.fund(100n, 'card');
      if (close === 'capture') {
        expectCommitted(await f.capture('c1', 'h1', 100n));
      } else {
        expectCommitted(await f.release('r1', 'h1'));
        expectCommitted(await f.spend('s0', 100n));
      }
      assert.equal(reasonOf(await f.spend('s1', 1n)), 'FUNDS_IMMATURE');
      f.at(10_000);
      expectCommitted(await f.spend('s2', 100n));
      await f.prove();
    }
  });

  test('takes exactly one of expiresAt and ttlMs, landing after now', async () => {
    const f = fresh();
    await f.fund(1_000n);
    const malformed = hasCode('OP.MALFORMED');
    await assert.rejects(f.hold('both', 10n, { expiresAt: 5_000 }), malformed);
    await assert.rejects(f.hold('none', 10n, { ttlMs: undefined }), malformed);
    await assert.rejects(
      f.hold('past', 10n, { ttlMs: undefined, expiresAt: f.now() }),
      malformed,
    );
    await assert.rejects(f.hold('zero', 10n, { ttlMs: 0 }), malformed);
    expectCommitted(
      await f.hold('at', 10n, { ttlMs: undefined, expiresAt: f.now() + 1 }),
    );
  });

  test('a user may hold only their own credit', async () => {
    const f = fresh();
    await f.fund(1_000n);
    const mine = await f.economy.submit(
      hold({
        idempotencyKey: f.key('own'),
        actor: { kind: 'user', userId: f.userId },
        userId: f.userId,
        amount: cr(10n),
        ttlMs: 1_000,
      }),
    );
    expectCommitted(mine);
    await assert.rejects(
      f.economy.submit(
        hold({
          idempotencyKey: f.key('theirs'),
          actor: { kind: 'user', userId: 'usr_other' },
          userId: f.userId,
          amount: cr(10n),
          ttlMs: 1_000,
        }),
      ),
      hasCode('AUTH.UNAUTHORIZED'),
    );
  });

  test('a key that already names a hold is refused once its idempotency record is gone', async () => {
    const f = fresh();
    await f.fund(1_000n);
    expectCommitted(await f.hold('h1', 100n));
    await f.store.idempotency.deleteOlderThan!(Number.MAX_SAFE_INTEGER, 100);
    await assert.rejects(f.hold('h1', 100n), hasCode('OP.MALFORMED'));
    assert.equal((await f.balances()).held, 100n);
  });
});

describe('capture', () => {
  test('returns the hold and charges the amount as a spend in one transaction', async () => {
    const f = fresh();
    await f.fund(1_000n);
    await f.grant(300n);
    expectCommitted(await f.hold('h1', 500n));
    const charge = expectCommitted(await f.capture('c1', 'h1', 400n));

    // Promo pays first, as on spend: 300 from promo, 100 from spendable.
    assert.deepEqual(await f.balances(), {
      spendable: 900n,
      promo: 0n,
      held: 0n,
      heldPromo: 0n,
    });
    const fee = revenueForSplit(cr(100n), CREATOR, 3_000);
    assert.equal(await creatorEarned(f), 300n + 100n - fee);
    assert.equal(charge.meta.kind, 'capture');
    assert.equal(charge.meta.holdKey, f.key('h1'));
    assert.equal(charge.meta.orderId, f.key('h1'));
    const sale = await f.store.sales.get(f.key('h1'));
    assert.equal(sale?.price.minor, 400n);
    assert.equal(sale?.txnId, charge.id);
    const row = await f.store.holds.load(f.key('h1'));
    assert.equal(row?.state, 'CAPTURED');
    assert.ok(row?.closedTxnId);
    assert.ok(await f.economy.read.entitled(f.userId, 'agent_tutor'));
    await f.prove();
  });

  test('merchantFunded pays no seller for the promo-paid part', async () => {
    const f = fresh();
    await f.fund(1_000n);
    await f.grant(300n);
    expectCommitted(await f.hold('h1', 500n));
    expectCommitted(
      await f.capture('c1', 'h1', 400n, { merchantFunded: true }),
    );
    const fee = revenueForSplit(cr(100n), CREATOR, 3_000);
    assert.equal(await creatorEarned(f), 100n - fee);
    await f.prove();
  });

  test('pays every recipient its share, as spend does', async () => {
    const f = fresh();
    await f.fund(10_000n);
    expectCommitted(await f.hold('h1', 10_000n));
    const split = [
      { sellerId: 'usr_creator', shareBps: 7_500 },
      { sellerId: 'usr_collab', shareBps: 2_500 },
    ];
    const charge = expectCommitted(
      await f.capture('c1', 'h1', 8_000n, { recipients: split }),
    );
    const twin = holdFixture(seededStore());
    await twin.fund(10_000n);
    const sale = expectCommitted(
      await twin.economy.submit(
        spend({
          idempotencyKey: twin.key('s1'),
          actor: SYSTEM_ACTOR,
          orderId: twin.key('o1'),
          buyerId: twin.userId,
          sku: 'agent_tutor',
          price: cr(8_000n),
          recipients: split,
        }),
      ),
    );
    const sellers = (legs: typeof charge.legs) =>
      legs
        .filter((leg) => !leg.account.startsWith('usr_hold_'))
        .map((leg) => `${leg.account}=${leg.amount.minor}`)
        .sort();
    assert.deepEqual(sellers(charge.legs), sellers(sale.legs));
    await f.prove();
  });

  test('more than the hold is CAPTURE_EXCEEDS_HOLD, and the hold stays open', async () => {
    const f = fresh();
    await f.fund(1_000n);
    expectCommitted(await f.hold('h1', 200n));
    const outcome = await f.capture('c1', 'h1', 201n);
    assert.equal(reasonOf(outcome), 'CAPTURE_EXCEEDS_HOLD');
    assert.equal(
      outcome.status === 'rejected' &&
        outcome.detail.reason === 'CAPTURE_EXCEEDS_HOLD'
        ? outcome.detail.held.minor
        : null,
      200n,
    );
    assert.equal((await f.balances()).held, 200n);
    expectCommitted(await f.capture('c1', 'h1', 200n));
    assert.equal((await f.balances()).spendable, 800n);
    await f.prove();
  });

  test('runs once per hold: later captures and releases are refused by name', async () => {
    const f = fresh();
    await f.fund(1_000n);
    expectCommitted(await f.hold('h1', 300n));
    expectCommitted(await f.capture('c1', 'h1', 100n));
    assert.equal(reasonOf(await f.capture('c2', 'h1', 100n)), 'HOLD_CAPTURED');
    assert.equal(reasonOf(await f.release('r1', 'h1')), 'HOLD_CAPTURED');

    expectCommitted(await f.hold('h2', 300n));
    expectCommitted(await f.release('r2', 'h2'));
    assert.equal(reasonOf(await f.capture('c3', 'h2', 100n)), 'HOLD_RELEASED');
    assert.equal(reasonOf(await f.release('r3', 'h2')), 'HOLD_RELEASED');
    assert.equal((await f.balances()).spendable, 900n);
    await f.prove();
  });

  test("a key no hold carries, or another user's hold, is UNKNOWN_HOLD", async () => {
    const store = seededStore();
    const a = holdFixture(store);
    const b = holdFixture(store);
    await a.fund(1_000n);
    expectCommitted(await a.hold('h1', 100n));
    assert.equal(reasonOf(await a.capture('c1', 'nope', 10n)), 'UNKNOWN_HOLD');
    const stolen = await b.economy.submit(
      capture({
        idempotencyKey: b.key('steal'),
        actor: SYSTEM_ACTOR,
        userId: b.userId,
        holdKey: a.key('h1'),
        amount: cr(10n),
        sku: 'agent_tutor',
        recipients: CREATOR,
      }),
    );
    assert.equal(reasonOf(stolen), 'UNKNOWN_HOLD');
    const freed = await b.economy.submit(
      release({
        idempotencyKey: b.key('free'),
        actor: SYSTEM_ACTOR,
        userId: b.userId,
        holdKey: a.key('h1'),
      }),
    );
    assert.equal(reasonOf(freed), 'UNKNOWN_HOLD');
    assert.equal((await a.balances()).held, 100n);
  });

  test('capture and release are refused to a user actor', async () => {
    const f = fresh();
    await f.fund(1_000n);
    expectCommitted(await f.hold('h1', 100n));
    const self = { kind: 'user', userId: f.userId } as const;
    const unauthorized = hasCode('AUTH.UNAUTHORIZED');
    await assert.rejects(
      f.capture('c1', 'h1', 1n, { actor: self }),
      unauthorized,
    );
    await assert.rejects(f.release('r1', 'h1', { actor: self }), unauthorized);
  });

  test('a captured hold refunds under its hold key, in part or in full', async () => {
    const f = fresh();
    await f.fund(1_000n);
    expectCommitted(await f.hold('h1', 500n));
    expectCommitted(await f.capture('c1', 'h1', 400n));
    const refundOf = (name: string, minor?: bigint) =>
      f.economy.submit(
        refund({
          idempotencyKey: f.key(name),
          actor: SYSTEM_ACTOR,
          orderId: f.key('h1'),
          ...(minor === undefined ? {} : { amount: cr(minor) }),
        }),
      );
    expectCommitted(await refundOf('part', 150n));
    assert.equal((await f.balances()).spendable, 750n);
    expectCommitted(await refundOf('rest'));
    assert.equal((await f.balances()).spendable, 1_000n);
    await f.prove();
  });

  test('an operator reverse of a hold posting is refused', async () => {
    const f = fresh();
    await f.fund(1_000n);
    const opened = expectCommitted(await f.hold('h1', 100n));
    await assert.rejects(
      f.economy.submit(
        reverse({
          idempotencyKey: f.key('rev'),
          actor: { kind: 'operator', operatorId: 'op_7' },
          txnId: opened.id,
          reason: 'test',
        }),
      ),
      hasCode('OP.MALFORMED'),
    );
  });
});

describe('release', () => {
  test('returns the whole hold to the balances it came from', async () => {
    const f = fresh();
    await f.fund(1_000n);
    await f.grant(300n);
    expectCommitted(await f.hold('h1', 500n));
    const freed = expectCommitted(await f.release('r1', 'h1'));
    assert.deepEqual(await f.balances(), {
      spendable: 1_000n,
      promo: 300n,
      held: 0n,
      heldPromo: 0n,
    });
    assert.equal(freed.meta.kind, 'releaseHold');
    assert.equal(freed.meta.state, 'RELEASED');
    assert.equal((await f.store.holds.load(f.key('h1')))?.state, 'RELEASED');
    await f.prove();
  });
});

describe('retries', () => {
  test('the same key returns the original transaction and moves nothing twice', async () => {
    const f = fresh();
    await f.fund(1_000n);
    const first = expectCommitted(await f.hold('h1', 100n));
    const again = await f.hold('h1', 100n);
    assert.equal(again.status, 'duplicate');
    assert.equal(
      again.status === 'duplicate' && again.transaction.id,
      first.id,
    );

    const charged = expectCommitted(await f.capture('c1', 'h1', 40n));
    const recharged = await f.capture('c1', 'h1', 40n);
    assert.equal(
      recharged.status === 'duplicate' && recharged.transaction.id,
      charged.id,
    );

    expectCommitted(await f.hold('h2', 100n));
    const freed = expectCommitted(await f.release('r2', 'h2'));
    const refreed = await f.release('r2', 'h2');
    assert.equal(
      refreed.status === 'duplicate' && refreed.transaction.id,
      freed.id,
    );

    assert.equal((await f.balances()).spendable, 960n);
    await f.prove();
  });

  test('a ttlMs hold replays with the same ttlMs whatever the clock reads', async () => {
    const f = fresh();
    await f.fund(1_000n);
    expectCommitted(await f.hold('h1', 100n));
    f.at(f.now() + 5_000);
    assert.equal((await f.hold('h1', 100n)).status, 'duplicate');
  });

  test('different inputs under one key fail', async () => {
    const f = fresh();
    await f.fund(1_000n);
    const malformed = hasCode('OP.MALFORMED');
    expectCommitted(await f.hold('h1', 100n));
    await assert.rejects(f.hold('h1', 101n), malformed);
    await assert.rejects(f.hold('h1', 100n, { ttlMs: 1_000 }), malformed);

    expectCommitted(await f.capture('c1', 'h1', 40n));
    await assert.rejects(f.capture('c1', 'h1', 41n), malformed);
    await assert.rejects(
      f.capture('c1', 'h1', 40n, { sku: 'other' }),
      malformed,
    );
    await assert.rejects(f.release('c1', 'h1'), malformed);

    expectCommitted(await f.hold('h2', 100n));
    expectCommitted(await f.release('r2', 'h2'));
    await assert.rejects(f.release('r2', 'h1'), malformed);
    // A spend under a key a hold committed replays nothing.
    await assert.rejects(f.spend('h2', 1n), malformed);
    // A hold under a key another kind committed is a different request too.
    expectCommitted(
      await f.economy.submit(
        spend({
          idempotencyKey: f.key('s1'),
          actor: SYSTEM_ACTOR,
          orderId: f.key('o9'),
          buyerId: f.userId,
          sku: 'wrld_pass',
          price: cr(1n),
          recipients: CREATOR,
        }),
      ),
    );
    await assert.rejects(f.hold('s1', 1n), malformed);
  });
});

describe('expiry', () => {
  test('the worker returns due holds once; a second sweep does nothing', async () => {
    const f = fresh();
    await f.fund(1_000n);
    await f.grant(300n);
    expectCommitted(await f.hold('h1', 500n, { ttlMs: 1_000 }));
    expectCommitted(await f.hold('h2', 100n, { ttlMs: 5_000 }));
    const due = f.now() + 1_000;

    assert.deepEqual((await f.sweep(due - 1)).expired, []);
    const swept = await f.sweep(due);
    assert.deepEqual(
      swept.expired.map((e) => [e.key, e.amount.minor]),
      [[f.key('h1'), 500n]],
    );
    assert.deepEqual(swept.failed, []);
    assert.deepEqual(await f.sweep(due), { expired: [], failed: [] });
    assert.deepEqual(await f.balances(), {
      spendable: 900n,
      promo: 300n,
      held: 100n,
      heldPromo: 0n,
    });
    assert.equal((await f.store.holds.load(f.key('h1')))?.state, 'EXPIRED');
    assert.equal(reasonOf(await f.capture('c1', 'h1', 1n)), 'HOLD_EXPIRED');
    assert.equal(reasonOf(await f.release('r1', 'h1')), 'HOLD_EXPIRED');
    await f.prove();
  });

  test('a due hold the sweep has not reached can still be captured', async () => {
    const f = fresh();
    await f.fund(1_000n);
    expectCommitted(await f.hold('h1', 500n, { ttlMs: 1_000 }));
    f.at(f.now() + 2_000);
    expectCommitted(await f.capture('c1', 'h1', 200n));
    assert.deepEqual(await f.sweep(f.now()), { expired: [], failed: [] });
    assert.equal((await f.balances()).spendable, 800n);
    await f.prove();
  });

  test('promo credit an expired hold returns meets the same pass of the promo sweep', async () => {
    const f = fresh();
    await f.grant(300n, 2_000);
    expectCommitted(await f.hold('h1', 300n, { ttlMs: 500 }));
    assert.equal((await f.balances()).heldPromo, 300n);
    const run = await f.worker.sweep({ now: 3_000, only: ['holds', 'promos'] });
    assert.ok(run.batch.holds.ok && run.batch.promos.ok);
    assert.equal(run.batch.holds.summary.expired.length, 1);
    assert.deepEqual(await f.balances(), {
      spendable: 0n,
      promo: 0n,
      held: 0n,
      heldPromo: 0n,
    });
    await f.prove();
  });
});

describe('reads', () => {
  test('the wallet reports held credit apart from spendable and promo', async () => {
    const f = fresh();
    await f.fund(1_000n);
    await f.grant(300n);
    expectCommitted(await f.hold('h1', 500n));
    const wallet = await f.economy.read.wallet(f.userId);
    assert.deepEqual(
      [wallet.spendable.minor, wallet.promo.minor, wallet.held.minor],
      [800n, 0n, 500n],
    );
    expectCommitted(await f.capture('c1', 'h1', 100n));
    assert.equal((await f.economy.read.wallet(f.userId)).held.minor, 0n);
  });

  test('a user lists only their own open holds, soonest expiry first', async () => {
    const store = seededStore();
    const a = holdFixture(store);
    const b = holdFixture(store);
    await a.fund(1_000n);
    await b.fund(1_000n);
    expectCommitted(await a.hold('late', 100n, { ttlMs: 9_000 }));
    expectCommitted(await a.hold('soon', 200n, { ttlMs: 1_000 }));
    expectCommitted(await a.hold('gone', 300n, { ttlMs: 5_000 }));
    expectCommitted(await b.hold('other', 400n));
    expectCommitted(await a.release('r1', 'gone'));

    const listed = [];
    for await (const hold of a.economy.read.holds(a.userId)) {
      listed.push([hold.key, hold.amount.minor, hold.state]);
    }
    assert.deepEqual(listed, [
      [a.key('soon'), 200n, 'OPEN'],
      [a.key('late'), 100n, 'OPEN'],
    ]);
  });
});
