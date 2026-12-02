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

import { ERROR_CODES, fault, rejected } from '#src/errors.ts';
import { assertKind } from '#src/operations/guards.ts';
import { planSpend, postSale } from '#src/operations/spend.ts';
import { credit, debit, postEntry } from '#src/ledger.ts';
import { verifiedPosting } from '#src/chain.ts';
import { toHex } from '#src/bytes.ts';
import { encodeAmount, requirePositiveCredit, toAmount } from '#src/money.ts';
import { held, heldPromo, promo, spendable } from '#src/accounts.ts';
import { maturedAtLeast, maturityBlocker } from '#src/maturity.ts';

import type { Ctx, Operation, Outcome, Transaction } from '#src/contract.ts';
import type { Digest, Hold, HoldState, Unit } from '#src/ports.ts';

/**
 * Sets `amount` aside for a later `capture`. Promo credit is held first, then spendable, the
 * order a spend pays in, and the spendable part must have matured, as a spend's must. The
 * pipeline's funds screen declines a short balance with `INSUFFICIENT_FUNDS` before this runs.
 *
 * The hold's key is the operation's `idempotencyKey`. A key that already names a hold faults
 * `OP.MALFORMED`: its idempotency record is gone, and replaying it would set the credit aside twice.
 *
 * @see {@link https://economy-lab-docs.pages.dev/economy/reference/operations/hold/ Hold}
 */
export async function hold(
  operation: Operation,
  unit: Unit,
  ctx: Ctx,
): Promise<Outcome> {
  assertKind(operation, 'hold');
  const amount = requirePositiveCredit(operation.amount, 'hold.amount');
  const now = ctx.clock.now();
  const expiresAt = holdExpiry(operation, now);
  const key = operation.idempotencyKey;
  if ((await unit.holds.load(key)) !== null) {
    throw fault(
      ERROR_CODES.MALFORMED_OPERATION,
      'hold names a key an earlier hold used; send a new idempotencyKey.',
      { detail: { kind: 'hold', holdKey: key } },
    );
  }

  const user = operation.userId;
  const promoBalance =
    unit.balances?.get(promo(user)) ?? (await unit.ledger.balance(promo(user)));
  const plan = planSpend(amount, promoBalance);
  const maturity = {
    config: ctx.config,
    amount: plan.spendablePart,
    live: unit.balances?.get(spendable(user)),
  };
  if (!(await maturedAtLeast(unit.ledger, spendable(user), now, maturity))) {
    return rejected(
      'FUNDS_IMMATURE',
      await maturityBlocker(unit.ledger, spendable(user), now, maturity),
    );
  }

  const txnId = ctx.ids.next('txn');
  const transaction = await postEntry(unit.ledger, {
    txnId,
    legs: [
      debit(promo(user), plan.promoPart),
      credit(heldPromo(user), plan.promoPart),
      debit(spendable(user), plan.spendablePart),
      credit(held(user), plan.spendablePart),
    ],
    meta: {
      kind: 'hold',
      holdKey: key,
      userId: user,
      amount: encodeAmount(amount),
      promo: encodeAmount(plan.promoPart),
      expiresAt,
      request: holdRequest(operation),
    },
  });
  await unit.holds.open({
    key,
    userId: user,
    amount,
    promo: plan.promoPart,
    expiresAt,
    txnId,
    state: 'OPEN',
    closedTxnId: null,
  });
  return { status: 'committed', transaction };
}

/**
 * Returns the whole hold and charges `amount` of it as a spend, in one transaction. The sale is
 * recorded under the hold key, so fees, recipient shares, `merchantFunded`, refunds and seller
 * payouts all follow `spend`. Declines `UNKNOWN_HOLD`, `CAPTURE_EXCEEDS_HOLD`, and
 * `HOLD_CAPTURED`, `HOLD_RELEASED` or `HOLD_EXPIRED` for a closed hold.
 *
 * @see {@link https://economy-lab-docs.pages.dev/economy/reference/operations/capture/ Capture}
 */
export async function capture(
  operation: Operation,
  unit: Unit,
  ctx: Ctx,
): Promise<Outcome> {
  assertKind(operation, 'capture');
  const amount = requirePositiveCredit(operation.amount, 'capture.amount');
  const open = await openHold(unit, operation);
  if (!('key' in open)) {
    return open;
  }
  if (amount.minor > open.amount.minor) {
    return rejected('CAPTURE_EXCEEDS_HOLD', {
      holdKey: open.key,
      held: open.amount,
    });
  }
  if ((await unit.sales.get(open.key)) !== null) {
    return rejected('DUPLICATE_ORDER', { orderId: open.key });
  }

  await returnHold(unit, ctx, open, { state: 'CAPTURED' });
  return postSale(
    {
      kind: 'spend',
      idempotencyKey: operation.idempotencyKey,
      actor: operation.actor,
      orderId: open.key,
      buyerId: open.userId,
      sku: operation.sku,
      price: amount,
      recipients: operation.recipients,
      ...(operation.merchantFunded === true ? { merchantFunded: true } : {}),
    },
    unit,
    ctx,
    { kind: 'capture', holdKey: open.key, request: holdRequest(operation) },
  );
}

/**
 * Returns the whole hold to the balances it came from. Declines `UNKNOWN_HOLD`, and
 * `HOLD_CAPTURED`, `HOLD_RELEASED` or `HOLD_EXPIRED` for a closed hold.
 *
 * @see {@link https://economy-lab-docs.pages.dev/economy/reference/operations/release/ Release}
 */
export async function release(
  operation: Operation,
  unit: Unit,
  ctx: Ctx,
): Promise<Outcome> {
  assertKind(operation, 'release');
  const open = await openHold(unit, operation);
  if (!('key' in open)) {
    return open;
  }
  const transaction = await returnHold(unit, ctx, open, {
    state: 'RELEASED',
    request: holdRequest(operation),
  });
  return { status: 'committed', transaction };
}

/**
 * The business inputs a hold operation's posting seals as `meta.request`, or null for any
 * other kind. A replay under the same key must carry the same inputs; a `ttlMs` hold replays
 * with the same `ttlMs`, whatever the clock reads.
 */
export function holdRequest(operation: Operation): string | null {
  switch (operation.kind) {
    case 'hold':
      return JSON.stringify([
        'hold',
        operation.userId,
        encodeAmount(operation.amount),
        operation.expiresAt ?? null,
        operation.ttlMs ?? null,
      ]);
    case 'capture':
      return JSON.stringify([
        'capture',
        operation.userId,
        operation.holdKey,
        encodeAmount(operation.amount),
        operation.sku,
        operation.recipients.map((r) => [r.sellerId, r.shareBps]),
        operation.merchantFunded === true,
      ]);
    case 'release':
      return JSON.stringify(['release', operation.userId, operation.holdKey]);
    default:
      return null;
  }
}

/**
 * Refuses a replay whose inputs differ from the request its key first committed, when either side
 * is a hold, capture or release. Other kinds replay as before.
 */
export function assertSameRequest(
  operation: Operation,
  original: Transaction,
): void {
  const request = holdRequest(operation);
  const sealed = original.meta.request;
  if ((request !== null || sealed !== undefined) && sealed !== request) {
    throw fault(
      ERROR_CODES.MALFORMED_OPERATION,
      `${operation.kind} reused an idempotencyKey with different inputs; send a new key.`,
      { detail: { kind: operation.kind } },
    );
  }
}

/**
 * Closes one open hold under the lock its owner's accounts hold, returning its credit to the
 * balances it came from. The id of the closing posting derives from the hold key, so the
 * ledger itself refuses a second close.
 */
export async function returnHold(
  unit: Unit,
  deps: { digest: Digest },
  open: Hold,
  close: { state: Exclude<HoldState, 'OPEN'>; request?: string | null },
): Promise<Transaction> {
  await assertHoldAnchored(unit, deps, open);
  const txnId = await closingTxnId(deps.digest, open.key);
  if ((await unit.ledger.posting(txnId)) !== null) {
    throw broken(
      open,
      'A hold row reads open, but its closing posting exists.',
    );
  }
  const user = open.userId;
  const spendablePart = toAmount(
    'CREDIT',
    open.amount.minor - open.promo.minor,
  );
  const transaction = await postEntry(unit.ledger, {
    txnId,
    legs: [
      debit(heldPromo(user), open.promo),
      credit(promo(user), open.promo),
      debit(held(user), spendablePart),
      credit(spendable(user), spendablePart),
    ],
    meta: {
      kind: 'releaseHold',
      holdKey: open.key,
      userId: user,
      state: close.state,
      ...(close.request ? { request: close.request } : {}),
    },
  });
  if (!(await unit.holds.close(open.key, close.state, txnId))) {
    throw broken(open, 'A hold closed under its owner lock.');
  }
  return transaction;
}

// The posting id is a digest of the hold key: 240 bits fit MySQL's 64-character posting id.
async function closingTxnId(digest: Digest, key: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(['releaseHold', key]));
  return `txn_${toHex(await digest.hash(bytes)).slice(0, 60)}`;
}

const CLOSED: Record<
  Exclude<HoldState, 'OPEN'>,
  'HOLD_CAPTURED' | 'HOLD_RELEASED' | 'HOLD_EXPIRED'
> = {
  CAPTURED: 'HOLD_CAPTURED',
  RELEASED: 'HOLD_RELEASED',
  EXPIRED: 'HOLD_EXPIRED',
};

// A hold another user owns reads as unknown, so a key never confirms someone else's hold.
async function openHold(
  unit: Unit,
  operation: Extract<Operation, { kind: 'capture' | 'release' }>,
): Promise<Hold | Outcome> {
  const found = await unit.holds.load(operation.holdKey);
  if (found === null || found.userId !== operation.userId) {
    return rejected('UNKNOWN_HOLD', { holdKey: operation.holdKey });
  }
  return found.state === 'OPEN'
    ? found
    : rejected(CLOSED[found.state], { holdKey: found.key });
}

// The hold row is unhashed. Before any money moves by it, its key, owner, amounts and expiry
// must match the opening posting's sealed meta and legs.
async function assertHoldAnchored(
  unit: Unit,
  deps: { digest: Digest },
  row: Hold,
): Promise<void> {
  const posting = await verifiedPosting(
    { ledger: unit.ledger, digest: deps.digest },
    row.txnId,
  );
  const credited = (account: string): bigint =>
    -(posting?.legs.find((leg) => leg.account === account)?.amount.minor ?? 0n);
  const meta = posting?.meta;
  if (
    meta?.kind !== 'hold' ||
    meta.holdKey !== row.key ||
    meta.userId !== row.userId ||
    meta.amount !== encodeAmount(row.amount) ||
    meta.promo !== encodeAmount(row.promo) ||
    meta.expiresAt !== row.expiresAt ||
    credited(heldPromo(row.userId)) !== row.promo.minor ||
    credited(held(row.userId)) !== row.amount.minor - row.promo.minor
  ) {
    throw broken(
      row,
      'A hold row does not re-derive from its opening posting.',
    );
  }
}

function broken(row: Hold, message: string): Error {
  return fault(
    ERROR_CODES.CHAIN_BROKEN,
    `${message} Refusing to move its credit.`,
    {
      retryable: false,
      detail: { holdKey: row.key, txnId: row.txnId, userId: row.userId },
    },
  );
}

// Exactly one of `expiresAt` and `ttlMs`, landing after now as a safe integer.
function holdExpiry(
  operation: Extract<Operation, { kind: 'hold' }>,
  now: number,
): number {
  const { expiresAt, ttlMs } = operation;
  const at =
    ttlMs === undefined
      ? expiresAt
      : expiresAt === undefined && ttlMs > 0
        ? now + ttlMs
        : undefined;
  if (at === undefined || !Number.isSafeInteger(at) || at <= now) {
    throw fault(
      ERROR_CODES.MALFORMED_OPERATION,
      'hold takes one of expiresAt (epoch ms after now) or ttlMs (ms above zero).',
      { detail: { kind: 'hold' } },
    );
  }
  return at;
}
