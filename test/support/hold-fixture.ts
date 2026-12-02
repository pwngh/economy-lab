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

import assert from 'node:assert/strict';

import { createEconomy } from '#src/economy.ts';
import { createWorker } from '#src/worker/index.ts';
import { proveEconomy } from '#src/integrity.ts';
import { toAmount } from '#src/money.ts';
import {
  capture,
  grantPromo,
  hold,
  release,
  spend,
  topUp,
} from '#src/operation.ts';
import { held, heldPromo, promo, spendable } from '#src/accounts.ts';
import { makePorts, testConfig } from '#test/support/capabilities.ts';

import type { Config } from '#src/config.ts';
import type { Economy, Operation, Outcome, Recipient } from '#src/contract.ts';
import type { Ports, Store } from '#src/ports.ts';

const SYSTEM_ACTOR = { kind: 'system', service: 'app-credits' } as const;
let fixtures = 0;

/** CREDIT minor units as an Amount. */
export const cr = (minor: bigint) => toAmount('CREDIT', minor);

/** The sole recipient most hold tests pay. */
export const CREATOR: Recipient[] = [
  { sellerId: 'usr_creator', shareBps: 10_000 },
];

/**
 * One buyer on a store the caller may share across fixtures: ids and user ids carry a fixture
 * number, so many fixtures can run on one SQL database. The clock is the fixture's own `at`.
 */
export function holdFixture(store: Store, config: Partial<Config> = {}) {
  const n = ++fixtures;
  const run = `${process.pid.toString(36)}${n}`;
  const userId = `usr_hold_${run}`;
  let time = 1_000;
  let id = 0;
  const ports: Ports = makePorts(store, {
    config: { ...testConfig(), ...config },
    clock: { now: () => time },
    ids: { next: (prefix) => `${prefix}_h${run}_${++id}` },
  });
  const economy: Economy = createEconomy(ports);
  const worker = createWorker(ports, economy);
  const key = (name: string) => `${run}:${name}`;

  const balances = async () => {
    const read = async (account: ReturnType<typeof spendable>) =>
      (await economy.read.balance(account)).minor;
    return {
      spendable: await read(spendable(userId)),
      promo: await read(promo(userId)),
      held: await read(held(userId)),
      heldPromo: await read(heldPromo(userId)),
    };
  };

  return {
    userId,
    economy,
    worker,
    store,
    key,
    at: (now: number) => {
      time = now;
    },
    now: () => time,
    balances,
    fund: async (minor: bigint, source = 'card') =>
      expectCommitted(
        await economy.submit(
          topUp({
            idempotencyKey: key(`fund_${++id}`),
            actor: SYSTEM_ACTOR,
            userId,
            amount: cr(minor),
            source,
          }),
        ),
      ),
    grant: async (minor: bigint, expiresAt = 10_000_000) =>
      expectCommitted(
        await economy.submit(
          grantPromo({
            idempotencyKey: key(`grant_${++id}`),
            actor: SYSTEM_ACTOR,
            userId,
            amount: cr(minor),
            expiresAt,
          }),
        ),
      ),
    hold: (name: string, minor: bigint, extra: Partial<HoldOp> = {}) =>
      economy.submit(
        hold({
          idempotencyKey: key(name),
          actor: SYSTEM_ACTOR,
          userId,
          amount: cr(minor),
          ttlMs: 60_000,
          ...extra,
        }),
      ),
    capture: (
      name: string,
      holdName: string,
      minor: bigint,
      extra: Partial<CaptureOp> = {},
    ) =>
      economy.submit(
        capture({
          idempotencyKey: key(name),
          actor: SYSTEM_ACTOR,
          userId,
          holdKey: key(holdName),
          amount: cr(minor),
          sku: 'agent_tutor',
          recipients: CREATOR,
          ...extra,
        }),
      ),
    release: (name: string, holdName: string, extra: Partial<ReleaseOp> = {}) =>
      economy.submit(
        release({
          idempotencyKey: key(name),
          actor: SYSTEM_ACTOR,
          userId,
          holdKey: key(holdName),
          ...extra,
        }),
      ),
    spend: (name: string, minor: bigint) =>
      economy.submit(
        spend({
          idempotencyKey: key(name),
          actor: SYSTEM_ACTOR,
          orderId: key(`order_${name}`),
          buyerId: userId,
          sku: 'wrld_pass',
          price: cr(minor),
          recipients: CREATOR,
        }),
      ),
    sweep: async (now: number) => {
      const run = await worker.sweep({ now, only: ['holds'] });
      const result = run.batch.holds;
      assert.ok(result.ok, 'the holds sweep failed');
      return result.summary;
    },
    /** Asserts every property of the integrity check. */
    prove: async () => {
      const report = await proveEconomy({
        store,
        rates: ports.rates,
        digest: ports.digest,
        signer: ports.signer,
      });
      assert.deepEqual(
        {
          conserved: report.conserved,
          backed: report.backed,
          noOverdraft: report.noOverdraft,
          chainIntact: report.chainIntact,
          consistent: report.consistent,
        },
        {
          conserved: true,
          backed: true,
          noOverdraft: true,
          chainIntact: true,
          consistent: true,
        },
      );
    },
  };
}

type HoldOp = Extract<Operation, { kind: 'hold' }>;
type CaptureOp = Extract<Operation, { kind: 'capture' }>;
type ReleaseOp = Extract<Operation, { kind: 'release' }>;

/** The outcome's committed transaction, failing the test on anything else. */
export function expectCommitted(outcome: Outcome) {
  assert.equal(outcome.status, 'committed', JSON.stringify(outcome, bigints));
  return (outcome as Extract<Outcome, { status: 'committed' }>).transaction;
}

/** The rejection reason, failing the test on anything else. */
export function reasonOf(outcome: Outcome): string {
  assert.equal(outcome.status, 'rejected', JSON.stringify(outcome, bigints));
  return (outcome as Extract<Outcome, { status: 'rejected' }>).detail.reason;
}

function bigints(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}
