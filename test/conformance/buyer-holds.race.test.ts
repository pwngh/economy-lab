/// <reference types="node" />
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

// Buyer-hold races on every store the balance suite runs: memory, PostgreSQL, MySQL, and HTTP.
// Each race fires its operations together; on the SQL engines they interleave on the engine's
// locks, while memory and HTTP queue them behind one writer. Every iteration checks that exactly
// one side wins and the balances say so, and every scenario ends on the integrity check.

import '#test/support/dist-guard.ts';
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { adapterMatrix } from '#test/support/adapters.ts';
import {
  expectCommitted,
  holdFixture,
  reasonOf,
} from '#test/support/hold-fixture.ts';

import type { Outcome } from '#src/contract.ts';
import type { Store } from '#src/ports.ts';

const ITERATIONS = 12;

const committed = (outcomes: Outcome[]) =>
  outcomes.filter((outcome) => outcome.status === 'committed');
const reasons = (outcomes: Outcome[]) =>
  outcomes
    .filter((outcome) => outcome.status === 'rejected')
    .map(reasonOf)
    .sort();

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

  describe(`buyer hold races (${adapter.name})`, { skip: unavailable }, () => {
    after(async () => {
      await store?.close();
    });

    test('a returned hold leaves a deposit made while it was open to its own wait', async () => {
      // Postings carry the store's clock, so the sources' horizons set which credit is pending.
      const f = holdFixture(store!, {
        maturityHorizonMs: { instant: 0, card: 10_000, default: 10_000 },
      });
      await f.fund(100n, 'instant');
      expectCommitted(await f.hold('h', 100n));
      await f.fund(100n, 'card');
      expectCommitted(await f.capture('c', 'h', 100n));
      assert.equal(reasonOf(await f.spend('s1', 1n)), 'FUNDS_IMMATURE');
      f.at(10_000);
      expectCommitted(await f.spend('s2', 100n));
    });

    test('two concurrent holds for the last credits: exactly one succeeds', async () => {
      const fixtures = [];
      for (let i = 0; i < ITERATIONS; i += 1) {
        const f = holdFixture(store!);
        // Every other buyer pays partly in promo credit, which a hold takes first.
        await f.fund(i % 2 === 0 ? 100n : 60n);
        if (i % 2 === 1) await f.grant(40n);
        const outcomes = await Promise.all([
          f.hold('a', 100n),
          f.hold('b', 100n),
        ]);
        assert.equal(committed(outcomes).length, 1);
        assert.deepEqual(reasons(outcomes), ['INSUFFICIENT_FUNDS']);
        const after = await f.balances();
        assert.deepEqual(after, {
          spendable: 0n,
          promo: 0n,
          held: i % 2 === 0 ? 100n : 60n,
          heldPromo: i % 2 === 0 ? 0n : 40n,
        });
        fixtures.push(f);
      }
      await fixtures[0]!.prove();
    });

    test('capture racing expiry: the hold closes once', async () => {
      const winners = { capture: 0, sweep: 0 };
      let last;
      for (let i = 0; i < ITERATIONS; i += 1) {
        const f = holdFixture(store!);
        await f.fund(1_000n);
        expectCommitted(await f.hold('h', 600n, { ttlMs: 1_000 }));
        const due = f.now() + 1_000;
        f.at(due);
        // Alternate which side starts first.
        const [captured, swept] =
          i % 2 === 0
            ? await Promise.all([f.capture('c', 'h', 250n), f.sweep(due)])
            : await Promise.all([f.sweep(due), f.capture('c', 'h', 250n)]).then(
                ([s, c]) => [c, s] as const,
              );

        if (captured.status === 'committed') {
          winners.capture += 1;
          assert.deepEqual(swept.expired, []);
          assert.equal((await f.balances()).spendable, 750n);
          assert.equal(
            (await f.store.holds.load(f.key('h')))?.state,
            'CAPTURED',
          );
        } else {
          winners.sweep += 1;
          assert.equal(reasonOf(captured), 'HOLD_EXPIRED');
          assert.deepEqual(
            swept.expired.map((e) => e.key),
            [f.key('h')],
          );
          assert.equal((await f.balances()).spendable, 1_000n);
        }
        assert.deepEqual(swept.failed, []);
        assert.equal((await f.balances()).held, 0n);
        last = f;
      }
      assert.equal(winners.capture + winners.sweep, ITERATIONS);
      await last!.prove();
    });

    test('capture racing release: exactly one closes the hold', async () => {
      let last;
      for (let i = 0; i < ITERATIONS; i += 1) {
        const f = holdFixture(store!);
        await f.fund(500n);
        expectCommitted(await f.hold('h', 500n));
        const [captured, released] = await Promise.all([
          f.capture('c', 'h', 200n),
          f.release('r', 'h'),
        ]);
        const outcomes = [captured, released];
        assert.equal(committed(outcomes).length, 1);
        const lost = reasons(outcomes);
        if (captured.status === 'committed') {
          assert.deepEqual(lost, ['HOLD_CAPTURED']);
          assert.equal((await f.balances()).spendable, 300n);
        } else {
          assert.deepEqual(lost, ['HOLD_RELEASED']);
          assert.equal((await f.balances()).spendable, 500n);
        }
        assert.equal((await f.balances()).held, 0n);
        last = f;
      }
      await last!.prove();
    });

    test('two captures of one hold: one charges, the other is HOLD_CAPTURED', async () => {
      let last;
      for (let i = 0; i < ITERATIONS; i += 1) {
        const f = holdFixture(store!);
        await f.fund(500n);
        expectCommitted(await f.hold('h', 500n));
        const outcomes = await Promise.all([
          f.capture('c1', 'h', 100n),
          f.capture('c2', 'h', 100n),
        ]);
        assert.equal(committed(outcomes).length, 1);
        assert.deepEqual(reasons(outcomes), ['HOLD_CAPTURED']);
        assert.deepEqual(await f.balances(), {
          spendable: 400n,
          promo: 0n,
          held: 0n,
          heldPromo: 0n,
        });
        last = f;
      }
      await last!.prove();
    });

    test('a retried capture racing itself charges once', async () => {
      let last;
      for (let i = 0; i < ITERATIONS; i += 1) {
        const f = holdFixture(store!);
        await f.fund(500n);
        expectCommitted(await f.hold('h', 500n));
        const outcomes = await Promise.all([
          f.capture('c', 'h', 100n),
          f.capture('c', 'h', 100n),
        ]);
        const statuses = outcomes.map((o) => o.status).sort();
        assert.deepEqual(statuses, ['committed', 'duplicate']);
        const [a, b] = outcomes as Array<
          Extract<Outcome, { status: 'committed' | 'duplicate' }>
        >;
        assert.equal(a!.transaction.id, b!.transaction.id);
        assert.equal((await f.balances()).spendable, 400n);
        last = f;
      }
      await last!.prove();
    });
  });
}
