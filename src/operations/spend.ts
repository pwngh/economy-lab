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
import { assertKind, assertRecipientShares } from '#src/operations/guards.ts';
import { credit, debit, postEntry } from '#src/ledger.ts';
import { mulDiv, requirePositiveCredit, toAmount } from '#src/money.ts';
import {
  SYSTEM,
  earned,
  isWalletAccount,
  ownerOf,
  promo,
  routePlatformLegs,
  spendable,
} from '#src/accounts.ts';
import { maturedAtLeast, maturityBlocker } from '#src/maturity.ts';
import {
  accrualRowsOf,
  parkEarnedLegs,
  sharesMeta,
} from '#src/operations/accrual.ts';
import { revenueForSplit } from '#src/pricing.ts';
import { saleSource } from '#src/entitlements.ts';

import type { Amount } from '#src/money.ts';
import type {
  Ctx,
  Operation,
  Outcome,
  Recipient,
  Transaction,
} from '#src/contract.ts';
import type { Leg, Sale, Unit } from '#src/ports.ts';

/**
 * Describes how a payment splits across the buyer's two balances. Promo (marketing-grant) pays
 * first, and the remainder comes from spendable.
 */
export type SpendPlan = { promoPart: Amount; spendablePart: Amount };

/**
 * Runs the pipeline's pre-claim probe before any lock or screen. A committed sale row is final
 * (sales are never deleted), so a replayed orderId rejects here without paying for the locks it
 * will never need. A miss falls through to the authoritative under-lock check in the handler.
 */
export async function spendPreClaim(
  operation: Operation,
  unit: Unit,
): Promise<Outcome | null> {
  assertKind(operation, 'spend');
  const existing = await unit.sales.get(operation.orderId);
  return existing === null
    ? null
    : rejected('DUPLICATE_ORDER', { orderId: operation.orderId });
}

/**
 * Runs a marketplace purchase. It charges the buyer and pays the sellers as one balanced
 * ledger posting. The buyer pays from promo (marketing-grant) balance first, then spendable. A
 * sale summary is saved under `orderId` so a later refund can reverse exactly what posted. The
 * SKU entitlement is granted in the same transaction so paying always confers ownership (to the
 * buyer, or to `giftTo` when present). A second request reusing an `orderId` already on file is
 * refused with `DUPLICATE_ORDER` so the buyer is never double-charged for one order.
 *
 * The submit pipeline has already authorized, deduplicated, checked affordability, and locked the
 * accounts. This handler only validates its own inputs and posts. Malformed input (bad price,
 * shares that don't sum) throws a fault, not a refusal.
 *
 * @see {@link https://economy-lab-docs.pages.dev/economy/reference/operations/spend/ Spend} for the
 * purchase flow, balance draw order, and split accounting this handler posts.
 */
export async function spend(
  operation: Operation,
  unit: Unit,
  ctx: Ctx,
): Promise<Outcome> {
  assertKind(operation, 'spend');
  return postSale(operation, unit, ctx, { kind: 'spend' });
}

/**
 * Posts one sale exactly as `spend` does, with `head` leading the posting's meta. `capture` calls
 * it with its own kind and hold key after returning the hold, so a captured charge is a sale that
 * `refund` reverses like any other.
 */
export async function postSale(
  operation: Extract<Operation, { kind: 'spend' }>,
  unit: Unit,
  ctx: Ctx,
  head: Record<string, unknown>,
): Promise<Outcome> {
  assertSpendShape(operation);
  const price = requirePositiveCredit(operation.price, 'spend.price');
  assertRecipientShares(
    operation.recipients ?? [],
    operation.buyerId,
    'spend',
    {
      kind: operation.kind,
      orderId: operation.orderId,
    },
  );
  const recipientId = entitlementRecipient(operation);

  // This is the authoritative duplicate-order check. The accounts are locked, so reading the
  // stored sale can't race another writer. A duplicate is a business rejection, not a fault, so
  // no second
  // debit posts.
  // See https://economy-lab-docs.pages.dev/economy/reference/operations/spend/ for why orderId is
  // distinct from the idempotency key.
  const existing = await unit.sales.get(operation.orderId);
  if (existing !== null) {
    return rejected('DUPLICATE_ORDER', { orderId: operation.orderId });
  }

  // The funds screen already read promo and spendable under the lock into `unit.balances`, so
  // this reuses them here. Without that cache (the handler called directly), it falls back to a
  // live read.
  const promoAccount = promo(operation.buyerId);
  const spendableAccount = spendable(operation.buyerId);
  const promoBalance =
    unit.balances?.get(promoAccount) ??
    (await unit.ledger.balance(promoAccount));
  const plan = planSpend(price, promoBalance);

  // The spendable-funded part must be covered by cleared (matured) funds. Promo draws first, so
  // only the spendable part is checked. The pipeline's affordability check sees the raw balance
  // and can pass on funds still in a settlement wait. This refuses with FUNDS_IMMATURE (a
  // rejection, not a fault, like INSUFFICIENT_FUNDS) rather than dip into uncleared funds.
  const cleared = await maturedAtLeast(
    unit.ledger,
    spendableAccount,
    ctx.clock.now(),
    {
      config: ctx.config,
      amount: plan.spendablePart,
      live: unit.balances?.get(spendableAccount),
    },
  );
  if (!cleared) {
    // The second walk runs only on this rejection path. The blocker names the funding source
    // that set the wait and when the same purchase will clear.
    return rejected(
      'FUNDS_IMMATURE',
      await maturityBlocker(unit.ledger, spendableAccount, ctx.clock.now(), {
        config: ctx.config,
        amount: plan.spendablePart,
        live: unit.balances?.get(spendableAccount),
      }),
    );
  }

  // Under the accrual split, seller credits park on SETTLEMENT_ACCRUAL instead of each earned
  // row. The drain sweep moves them on, and the accrual rows written below are refund's per-order
  // share record.
  const built = buildSpendLegs(operation, plan, ctx);
  const parked = ctx.config.accrualDrain ? parkEarnedLegs(built) : null;

  // This routes the finished legs' platform accounts (PROMO_FLOAT and REVENUE, including the
  // REVENUE credits the injected fee policy built) to a shard by the idempotency key, the same
  // key the lock set routed by. Routing after the build is what spares the policy knowing about
  // shards.
  const legs = routePlatformLegs(
    parked?.legs ?? built,
    operation.idempotencyKey,
    ctx.config.platformShards,
  );

  const transaction = await postEntry(unit.ledger, {
    txnId: ctx.ids.next('txn'),
    legs,
    meta: spendMeta(head, operation, recipientId, parked),
  });
  await unit.sales.put(
    saleOf(operation, plan, transaction, ctx.config.platformFeeBps),
  );
  if (parked !== null) {
    await recordAccruals(unit, ctx, operation, {
      shares: parked.shares,
      transaction,
    });
  }

  // The grant runs in the same transaction as the charge, so a rolled-back charge grants
  // nothing. grant also clears any
  // prior revoked mark, so re-buying after a refund reactivates ownership.
  await unit.entitlements.grant(recipientId, operation.sku, {
    source: saleSource(operation.orderId),
  });

  return { status: 'committed', transaction };
}

// The ledger doesn't block on age. The external payments/identity provider does — the flag on
// the immutable posting is only an audit trail. The share map, when the split parked seller
// credits, is sealed into the chain hash so refund and the drain can prove rows against it.
function spendMeta(
  head: Record<string, unknown>,
  operation: Extract<Operation, { kind: 'spend' }>,
  recipientId: string,
  parked: ReturnType<typeof parkEarnedLegs> | null,
): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    ...head,
    orderId: operation.orderId,
  };
  if (operation.ageRestricted) {
    meta.ageRestricted = true;
  }
  if (recipientId !== operation.buyerId) {
    meta.isGift = true;
    meta.giftTo = recipientId;
  }
  if (operation.merchantFunded === true) {
    meta.merchantFunded = true;
  }
  if (parked !== null) {
    meta.shares = sharesMeta(parked.shares);
  }
  return meta;
}

// Writes the accrual split's per-order share record with the posting, so refund can claim the
// rows instead of reading seller accounts off the sale's legs.
async function recordAccruals(
  unit: Unit,
  ctx: Ctx,
  operation: Extract<Operation, { kind: 'spend' }>,
  charged: { shares: ReadonlyMap<string, bigint>; transaction: Transaction },
): Promise<void> {
  await unit.accruals.put(
    accrualRowsOf({
      orderId: operation.orderId,
      shares: charged.shares,
      routeKey: operation.idempotencyKey,
      shards: ctx.config.platformShards,
      txnId: charged.transaction.id,
      recordedAt: charged.transaction.postedAt,
    }),
  );
}

/**
 * Splits the price across balances. It takes as much as possible from promo first (capped at the
 * price) and charges the remainder to spendable. This is the one implementation of the rule. The
 * submit pipeline's funds screen (economy.ts) and the subscribe handler import it, so the
 * up-front check and every posting agree on the split.
 */
export function planSpend(price: Amount, promoBalance: Amount): SpendPlan {
  const available = promoBalance.minor > 0n ? promoBalance.minor : 0n;
  const promoMinor = available < price.minor ? available : price.minor;
  return {
    promoPart: toAmount(price.currency, promoMinor),
    spendablePart: toAmount(price.currency, price.minor - promoMinor),
  };
}

function buildSpendLegs(
  operation: Extract<Operation, { kind: 'spend' }>,
  plan: SpendPlan,
  ctx: Ctx,
): Leg[] {
  const legs: Leg[] = [];
  appendPromoLegs(legs, operation, plan);
  appendSpendableLegs(legs, operation, plan, ctx);
  return legs;
}

// Sellers on the promo-funded part are paid from REVENUE, not the buyer, because a promo grant
// isn't money the buyer paid. See
// https://economy-lab-docs.pages.dev/economy/reference/operations/spend/ for the promo-funded
// split. Shares round down, and the leftover is not debited from REVENUE, so the house keeps it.
// A merchant-funded spend retires the promo credit and pays no seller for that part.
function appendPromoLegs(
  legs: Leg[],
  operation: Extract<Operation, { kind: 'spend' }>,
  plan: SpendPlan,
): void {
  if (plan.promoPart.minor === 0n) {
    return;
  }
  legs.push(debit(promo(operation.buyerId), plan.promoPart));
  legs.push(credit(SYSTEM.PROMO_FLOAT, plan.promoPart));
  if (operation.merchantFunded === true) {
    return;
  }

  const distributed = distributeEarned(
    legs,
    plan.promoPart,
    operation.recipients,
  );
  legs.push(debit(SYSTEM.REVENUE, distributed));
}

// The injected fee policy's credit lines (sellers' earned plus REVENUE's fee and rounding
// leftover) account for the spendable part to the last minor unit.
function appendSpendableLegs(
  legs: Leg[],
  operation: Extract<Operation, { kind: 'spend' }>,
  plan: SpendPlan,
  ctx: Ctx,
): void {
  if (plan.spendablePart.minor === 0n) {
    return;
  }
  legs.push(debit(spendable(operation.buyerId), plan.spendablePart));
  for (const leg of ctx.pricing({
    price: plan.spendablePart,
    recipients: operation.recipients,
    feeBps: ctx.config.platformFeeBps,
    buyerId: operation.buyerId,
    sku: operation.sku,
  })) {
    legs.push(leg);
  }
}

// Credits each seller's earned balance with its share of `amount`, rounding each share down, and
// returns the total paid out. The caller debits REVENUE by only this returned total, so the
// rounding leftover stays with the house and the promo funding pair still balances.
function distributeEarned(
  legs: Leg[],
  amount: Amount,
  recipients: ReadonlyArray<Recipient>,
): Amount {
  let distributed = 0n;
  for (const recipient of recipients) {
    const share = mulDiv(
      amount.minor,
      BigInt(recipient.shareBps),
      10_000n,
      'floor',
    );
    distributed += share;

    if (share > 0n) {
      legs.push(
        credit(earned(recipient.sellerId), toAmount(amount.currency, share)),
      );
    }
  }
  return toAmount(amount.currency, distributed);
}

// The recorded fee is REVENUE's cut of the spendable-funded part only (the promo part is charged
// no fee), computed with `revenueForSplit` so it equals what REVENUE actually kept. The bare
// `feeForPrice` would understate it on an uneven multi-seller split.
function saleOf(
  operation: Extract<Operation, { kind: 'spend' }>,
  plan: SpendPlan,
  transaction: Transaction,
  feeBps: number,
): Sale {
  const feeMinor = revenueForSplit(
    plan.spendablePart,
    operation.recipients,
    feeBps,
  );
  return {
    orderId: operation.orderId,
    buyerId: operation.buyerId,

    recipientId: operation.giftTo ?? operation.buyerId,
    sku: operation.sku,
    price: operation.price,
    fee: toAmount(operation.price.currency, feeMinor),
    legs: transaction.legs.map((leg) => ({ ...leg })),
    txnId: transaction.id,
    postedAt: transaction.postedAt,
  };
}

// A present-but-blank `giftTo` would grant ownership to an empty user id, so it's a fault.
function entitlementRecipient(
  operation: Extract<Operation, { kind: 'spend' }>,
): string {
  if (operation.giftTo === undefined) {
    return operation.buyerId;
  }
  if (operation.giftTo.trim() === '') {
    throw fault(
      ERROR_CODES.MALFORMED_OPERATION,
      'spend.giftTo must be a non-empty user id.',
      { detail: { orderId: operation.orderId } },
    );
  }
  return operation.giftTo;
}

// These are shape checks the central guard can't know about. Each throws a fault, not a refusal.
// The stakes are real: a blank orderId makes two purchases look like one order, a duplicate
// sellerId double-counts in the share math, and a house account must not receive a payable
// EARNED credit.
function assertSpendShape(
  operation: Extract<Operation, { kind: 'spend' }>,
): void {
  if (typeof operation.sku !== 'string' || operation.sku.trim() === '') {
    throw fault(
      ERROR_CODES.MALFORMED_OPERATION,
      'spend.sku must be a non-empty string.',
      { detail: { kind: operation.kind, orderId: operation.orderId } },
    );
  }
  if (
    typeof operation.orderId !== 'string' ||
    operation.orderId.trim() === ''
  ) {
    throw fault(
      ERROR_CODES.MALFORMED_OPERATION,
      'spend.orderId must be a non-empty string.',
      { detail: { kind: operation.kind } },
    );
  }

  const seen = new Set<string>();
  for (const recipient of operation.recipients ?? []) {
    if (seen.has(recipient.sellerId)) {
      throw fault(
        ERROR_CODES.MALFORMED_OPERATION,
        'spend.recipients may not name the same sellerId twice.',
        {
          detail: {
            kind: operation.kind,
            orderId: operation.orderId,
            sellerId: recipient.sellerId,
          },
        },
      );
    }
    seen.add(recipient.sellerId);

    const account = earned(recipient.sellerId);
    if (!isWalletAccount(account) || ownerOf(account).trim() === '') {
      throw fault(
        ERROR_CODES.MALFORMED_OPERATION,
        'spend.recipients sellerId must be a user wallet, not a house account.',
        {
          detail: {
            kind: operation.kind,
            orderId: operation.orderId,
            sellerId: recipient.sellerId,
          },
        },
      );
    }
  }
}
