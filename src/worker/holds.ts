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

import { normalizeError } from '#src/errors.ts';
import { lockAll } from '#src/ledger.ts';
import { held, heldPromo, promo, spendable } from '#src/accounts.ts';
import { returnHold } from '#src/operations/holds.ts';

import type { Amount } from '#src/money.ts';
import type { WorkerCtx } from '#src/contract.ts';
import type { CallOptions, Store } from '#src/ports.ts';

/**
 * Result of one hold-expiry sweep.
 * - `expired`: the hold's credit returned to the balances it came from.
 * - `failed`: the return threw and rolled back, so the hold stays due for the next sweep.
 */
export type HoldExpirySummary = {
  expired: ReadonlyArray<{ key: string; amount: Amount }>;
  failed: ReadonlyArray<{ key: string; code: string }>;
};

/**
 * Returns every open hold whose `expiresAt` has passed. Each hold closes in its own transaction
 * under its owner's account locks, the locks a capture takes, so a capture and the sweep close a
 * hold once between them. A hold a capture or release already closed is skipped, so a second
 * sweep finds nothing to do.
 *
 * @see {@link https://economy-lab-docs.pages.dev/economy/reference/background-worker/ Background
 *   worker} for the sweep schedule.
 */
export async function sweepExpiredHolds(
  store: Store,
  ctx: WorkerCtx,
  input: { now: number; limit: number },
  options?: CallOptions,
): Promise<HoldExpirySummary> {
  const expired: Array<{ key: string; amount: Amount }> = [];
  const failed: Array<{ key: string; code: string }> = [];
  for (const due of await store.holds.claimDue(
    input.now,
    input.limit,
    options,
  )) {
    const user = due.userId;
    try {
      const closed = await store.transaction(async (unit) => {
        await lockAll(
          unit.ledger,
          [promo(user), spendable(user), held(user), heldPromo(user)],
          options,
        );
        const row = await unit.holds.load(due.key, options);
        if (row === null || row.state !== 'OPEN' || row.expiresAt > input.now) {
          return false;
        }
        await returnHold(unit, ctx, row, { state: 'EXPIRED' });
        return true;
      }, options);
      if (closed) {
        expired.push({ key: due.key, amount: due.amount });
      }
    } catch (error) {
      failed.push({ key: due.key, code: normalizeError(error).code });
    }
  }
  ctx.meter.count('worker.holds.expired', expired.length, {
    outcome: 'expired',
  });
  ctx.meter.count('worker.holds.expired', failed.length, { outcome: 'failed' });
  return { expired, failed };
}
