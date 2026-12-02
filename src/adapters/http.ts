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

import { ERROR_CODES, EconomyError } from '#src/errors.ts';
import { memoryStore } from '#src/adapters/memory.ts';
import { decodeWire, encodeWire } from '#src/adapters/http-wire.ts';
import { createStoreServer } from '#src/adapters/http-server.ts';

import type { ErrorCode } from '#src/errors.ts';
import type { AccountRef } from '#src/accounts.ts';
import type {
  AccrualRow,
  AccrualStore,
  Checkpoint,
  LineageOptions,
  Lot,
  MovementJournal,
  CallOptions,
  OutboxMessage,
  OutboxStats,
  Posting,
  PostingLink,
  Reproof,
  StoredLink,
  Store,
  Unit,
  CheckpointStore,
  EntitlementGrant,
  EntitlementStore,
  IdempotencyStore,
  InboxStore,
  Ledger,
  OutboxStore,
  HoldStore,
  PromoStore,
  ReplayStore,
  SagaStore,
  SaleStore,
  SubscriptionStore,
  TimelineOptions,
  TrustStore,
} from '#src/ports.ts';

export type FetchLike = (request: Request) => Promise<Response>;

export type HttpStoreOptions = {
  fetch?: FetchLike;

  baseUrl?: string;
};

type Transport = { fetch: FetchLike; baseUrl: string };

// Every response body carries either a result or a failure. The client rebuilds a failure
// into an equivalent EconomyError — same stable code, same retryable verdict. The call then
// fails the same way an in-process call would.
type WireResult =
  | { ok: true; body: unknown }
  | { ok: false; error: { code: string; message: string; retryable: boolean } };

// A newer or older server can send a code this client does not know. The client rewrites an
// unknown code to STORE.FAILURE rather than trusting it verbatim. The retry verdict is kept
// either way: the server knows whether its own failure was permanent, and overriding it to
// retryable turns a fault that will never clear into an infinite retry.
const KNOWN_CODES = new Set<string>(Object.values(ERROR_CODES));

function rebuildError(wire: {
  code: string;
  message: string;
  retryable: boolean;
}): EconomyError {
  if (KNOWN_CODES.has(wire.code)) {
    return new EconomyError(wire.code as ErrorCode, wire.message, {
      retryable: wire.retryable,
    });
  }
  return new EconomyError(ERROR_CODES.STORE_FAILURE, wire.message, {
    retryable: wire.retryable,
  });
}

// --- The transport call -----------------------------------------------------------

async function call(
  transport: Transport,
  path: string,
  payload: unknown,
  options?: CallOptions,
): Promise<unknown> {
  const request = new Request(new URL(path, transport.baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: options?.signal,
  });
  const response = await transport.fetch(request);
  const result = (await response.json()) as WireResult;
  if (!result.ok) {
    throw rebuildError(result.error);
  }
  return result.body;
}

// --- The ledger, scoped to one transaction ----------------------------------------

// A transaction lives on the server as a "session". Every request path carries the session id.
// The id 'root' means the call is not in a transaction, so each such call runs on its own.
function sessionLedger(transport: Transport, session: string): Ledger {
  const at = (method: string): string => `/tx/${session}/ledger/${method}`;
  return {
    hasAccount: (account, options) =>
      call(
        transport,
        at('hasAccount'),
        { account },
        options,
      ) as Promise<boolean>,
    lock: async (account, options) => {
      await call(transport, at('lock'), { account }, options);
    },
    append: async (posting, options) =>
      decodeWire.transaction(
        await call(
          transport,
          at('append'),
          encodeWire.posting(posting),
          options,
        ),
      ),
    balance: async (account, options) =>
      decodeWire.amount(
        await call(transport, at('balance'), { account }, options),
      ),
    posting: async (txnId, options) => {
      const row = await call(transport, at('posting'), { txnId }, options);
      return row === null ? null : decodeWire.posting(row);
    },
    statement: async (account, range, options) =>
      decodeWire.statement(
        await call(transport, at('statement'), { account, range }, options),
      ),
    derivedBalances: async (account, options) =>
      (
        (await call(
          transport,
          at('derivedBalances'),
          { account },
          options,
        )) as unknown[]
      ).map((row) => decodeWire.amount(row)),
    timeline: (account, options) =>
      streamLots(transport, account, session, options),
    heads: () => streamHeads(transport, session),
    headSums: () => streamHeadSums(transport, session),
    balanceAccounts: (options) =>
      streamBalanceAccounts(transport, session, options),
    lineage: (account, options) =>
      streamLineage(transport, account, session, options),
    links: (txnId, options) =>
      call(transport, at('links'), { txnId }, options) as Promise<
        PostingLink[]
      >,
    linksPage: async (cursor, limit, options) => {
      const page = (await call(
        transport,
        at('linksPage'),
        { cursor, limit },
        options,
      )) as { links: unknown[]; cursor: number | null };
      return {
        links: page.links.map((row) => {
          const link = decodeWire.storedLink(row);
          return {
            account: (row as { account: string }).account as AccountRef,
            ...link,
          };
        }),
        cursor: page.cursor,
      };
    },
    list: (options) => streamPostings(transport, session, options),
  };
}

// --- Streamed reads ---------------------------------------------------------------

async function* streamHeads(
  transport: Transport,
  session: string,
): AsyncIterable<readonly [AccountRef, string]> {
  const rows = (await call(
    transport,
    `/tx/${session}/ledger/heads`,
    {},
  )) as Array<[string, string]>;
  for (const [account, head] of rows) {
    yield [account as AccountRef, head] as const;
  }
}

async function* streamHeadSums(
  transport: Transport,
  session: string,
): AsyncIterable<readonly [AccountRef, string, bigint]> {
  const rows = (await call(
    transport,
    `/tx/${session}/ledger/headSums`,
    {},
  )) as Array<[string, string, string]>;
  for (const [account, head, sum] of rows) {
    yield [account as AccountRef, head, BigInt(sum)] as const;
  }
}

async function* streamBalanceAccounts(
  transport: Transport,
  session: string,
  options?: CallOptions,
): AsyncIterable<AccountRef> {
  const rows = (await call(
    transport,
    `/tx/${session}/ledger/balanceAccounts`,
    {},
    options,
  )) as string[];
  for (const account of rows) {
    yield account as AccountRef;
  }
}

async function* streamLots(
  transport: Transport,
  account: AccountRef,
  session: string,
  options?: TimelineOptions,
): AsyncIterable<Lot> {
  const rows = (await call(transport, `/tx/${session}/ledger/timeline`, {
    account,
    order: options?.order,
    limit: options?.limit,
    offset: options?.offset,
  })) as unknown[];
  for (const row of rows) {
    yield decodeWire.lot(row);
  }
}

async function* streamLineage(
  transport: Transport,
  account: AccountRef,
  session: string,
  options?: LineageOptions,
): AsyncIterable<StoredLink> {
  const rows = (await call(
    transport,
    `/tx/${session}/ledger/lineage`,
    { account, sinceHash: options?.sinceHash },
    options,
  )) as unknown[];
  for (const row of rows) {
    yield decodeWire.storedLink(row);
  }
}

async function* streamPostings(
  transport: Transport,
  session: string,
  options?: CallOptions,
): AsyncIterable<Posting> {
  const rows = (await call(
    transport,
    `/tx/${session}/ledger/list`,
    {},
    options,
  )) as unknown[];
  for (const row of rows) {
    yield decodeWire.posting(row);
  }
}

// --- The sub-stores, scoped to one transaction ------------------------------------

function sessionIdempotency(
  transport: Transport,
  session: string,
): IdempotencyStore {
  const at = (method: string): string => `/tx/${session}/idempotency/${method}`;
  return {
    claim: async (key, options) =>
      decodeWire.claim(await call(transport, at('claim'), { key }, options)),
    record: async (key, transaction, options) => {
      await call(
        transport,
        at('record'),
        { key, transaction: encodeWire.transaction(transaction) },
        options,
      );
    },
  };
}

function sessionSales(transport: Transport, session: string): SaleStore {
  const at = (method: string): string => `/tx/${session}/sales/${method}`;
  return {
    put: async (sale, options) => {
      await call(
        transport,
        at('put'),
        { sale: encodeWire.sale(sale) },
        options,
      );
    },
    get: async (orderId, options) => {
      const row = await call(transport, at('get'), { orderId }, options);
      return row === null ? null : decodeWire.sale(row);
    },
  };
}

function sessionOutbox(transport: Transport, session: string): OutboxStore {
  const at = (method: string): string => `/tx/${session}/outbox/${method}`;
  return {
    enqueue: async (message, options) => {
      await call(transport, at('enqueue'), { message }, options);
    },
    claimBatch: (limit, options) =>
      call(transport, at('claimBatch'), { limit }, options) as Promise<
        ReadonlyArray<OutboxMessage>
      >,
    markRelayed: async (ids, options) => {
      await call(transport, at('markRelayed'), { ids }, options);
    },
    bumpAttempt: (id, options) =>
      call(transport, at('bumpAttempt'), { id }, options) as Promise<number>,
    deadLetter: async (id, reason, options) => {
      await call(transport, at('deadLetter'), { id, reason }, options);
    },
    stats: (options) =>
      call(transport, at('stats'), {}, options) as Promise<OutboxStats>,
  };
}

function sessionInbox(transport: Transport, session: string): InboxStore {
  const at = (method: string): string => `/tx/${session}/inbox/${method}`;
  return {
    enqueueInbound: async (entry, options) =>
      decodeWire.inboxMessage(
        await call(
          transport,
          at('enqueueInbound'),
          { entry: encodeWire.inboxMessage(entry) },
          options,
        ),
      ),
    claimInbound: async (input, options) =>
      (
        (await call(transport, at('claimInbound'), input, options)) as unknown[]
      ).map(decodeWire.inboxMessage),
    markApplied: async (id, options) => {
      await call(transport, at('markApplied'), { id }, options);
    },
    bumpAttempt: (id, options) =>
      call(transport, at('bumpAttempt'), { id }, options) as Promise<number>,
    deadLetter: async (id, reason, options) => {
      await call(transport, at('deadLetter'), { id, reason }, options);
    },
    reviveDead: async (limit, options) =>
      (
        (await call(
          transport,
          at('reviveDead'),
          { limit },
          options,
        )) as unknown[]
      ).map(decodeWire.inboxMessage),
  };
}

function sessionSagas(transport: Transport, session: string): SagaStore {
  const at = (method: string): string => `/tx/${session}/sagas/${method}`;
  return {
    open: async (saga, options) => {
      await call(
        transport,
        at('open'),
        { saga: encodeWire.saga(saga) },
        options,
      );
    },
    load: async (id, options) => {
      const row = await call(transport, at('load'), { id }, options);
      return row === null ? null : decodeWire.saga(row);
    },
    findByProviderRef: async (providerRef, options) => {
      const row = await call(
        transport,
        at('findByProviderRef'),
        { providerRef },
        options,
      );
      return row === null ? null : decodeWire.saga(row);
    },
    list: async function* (options) {
      const rows = (await call(
        transport,
        at('list'),
        {
          ...(options?.states === undefined
            ? {}
            : { states: [...options.states] }),
          ...(options?.userId === undefined ? {} : { userId: options.userId }),
        },
        options,
      )) as unknown[];
      for (const row of rows) {
        yield decodeWire.saga(row);
      }
    },
    claimDue: async (now, limit, options) => {
      const rows = (await call(
        transport,
        at('claimDue'),
        { now, limit },
        options,
      )) as unknown[];
      return rows.map(decodeWire.saga);
    },
    // The five parameters of SagaStore.advance arrive as a tuple: naming them all would trip the
    // repo's four-parameter cap. `expectAttempts` is a predicate the server applies, so it rides
    // the request body; the rest of `options` stays client-side.
    advance: (...args) => {
      const [id, from, to, patch, options] = args;
      return call(
        transport,
        at('advance'),
        {
          id,
          from,
          to,
          patch: encodeWire.sagaPatch(patch),
          ...(options?.expectAttempts === undefined
            ? {}
            : { expectAttempts: options.expectAttempts }),
        },
        options,
      ) as Promise<boolean>;
    },
    deadLetter: async (id, reason, options) => {
      await call(transport, at('deadLetter'), { id, reason }, options);
    },
    lastPayoutAt: (userId, options) =>
      call(transport, at('lastPayoutAt'), { userId }, options) as Promise<
        number | null
      >,
  };
}

function sessionEntitlements(
  transport: Transport,
  session: string,
): EntitlementStore {
  const at = (method: string): string =>
    `/tx/${session}/entitlements/${method}`;
  return {
    grant: async (userId, sku, attrs, options) => {
      await call(transport, at('grant'), { userId, sku, attrs }, options);
    },
    revoke: async (userId, sku, options) => {
      await call(
        transport,
        at('revoke'),
        { userId, sku, source: options?.source },
        options,
      );
    },
    owns: (userId, sku, options) =>
      call(transport, at('owns'), { userId, sku }, options) as Promise<boolean>,
    list: async function* (userId, options) {
      const grants = (await call(
        transport,
        at('list'),
        { userId },
        options,
      )) as Array<EntitlementGrant>;
      yield* grants;
    },
  };
}

function sessionSubscriptions(
  transport: Transport,
  session: string,
): SubscriptionStore {
  const at = (method: string): string =>
    `/tx/${session}/subscriptions/${method}`;
  return {
    open: async (sub, options) => {
      await call(
        transport,
        at('open'),
        { sub: encodeWire.subscription(sub) },
        options,
      );
    },
    load: async (id, options) => {
      const row = await call(transport, at('load'), { id }, options);
      return row === null ? null : decodeWire.subscription(row);
    },
    activeFor: async (userId, sku, sellerId, options) => {
      const row = await call(
        transport,
        at('activeFor'),
        { userId, sku, sellerId },
        options,
      );
      return row === null ? null : decodeWire.subscription(row);
    },
    listFor: async function* (userId, options) {
      const rows = (await call(
        transport,
        at('listFor'),
        { userId },
        options,
      )) as unknown[];
      for (const row of rows) {
        yield decodeWire.subscription(row);
      }
    },
    cancel: async (id, options) => {
      await call(transport, at('cancel'), { id }, options);
    },
    claimDue: async (now, limit, options) => {
      const rows = (await call(
        transport,
        at('claimDue'),
        { now, limit },
        options,
      )) as unknown[];
      return rows.map(decodeWire.subscription);
    },
    markBilled: (id, nextDueAt, expectedDueAt, options) =>
      call(
        transport,
        at('markBilled'),
        { id, nextDueAt, expectedDueAt },
        options,
      ) as Promise<boolean>,
    markLapsed: async (id, options) => {
      await call(transport, at('markLapsed'), { id }, options);
    },
  };
}

function sessionHolds(transport: Transport, session: string): HoldStore {
  const at = (method: string): string => `/tx/${session}/holds/${method}`;
  return {
    open: async (hold, options) => {
      await call(
        transport,
        at('open'),
        { hold: encodeWire.hold(hold) },
        options,
      );
    },
    load: async (key, options) => {
      const row = await call(transport, at('load'), { key }, options);
      return row === null ? null : decodeWire.hold(row);
    },
    listOpen: async function* (userId, options) {
      const rows = (await call(
        transport,
        at('listOpen'),
        { userId },
        options,
      )) as unknown[];
      for (const row of rows) {
        yield decodeWire.hold(row);
      }
    },
    claimDue: async (now, limit, options) => {
      const rows = (await call(
        transport,
        at('claimDue'),
        { now, limit },
        options,
      )) as unknown[];
      return rows.map(decodeWire.hold);
    },
    close: (key, state, closedTxnId, options) =>
      call(
        transport,
        at('close'),
        { key, state, closedTxnId },
        options,
      ) as Promise<boolean>,
  };
}

function sessionPromos(transport: Transport, session: string): PromoStore {
  const at = (method: string): string => `/tx/${session}/promos/${method}`;
  return {
    open: async (grant, options) => {
      await call(
        transport,
        at('open'),
        { grant: encodeWire.promoGrant(grant) },
        options,
      );
    },
    claimDue: async (now, limit, options) => {
      const rows = (await call(
        transport,
        at('claimDue'),
        { now, limit },
        options,
      )) as unknown[];
      return rows.map(decodeWire.promoGrant);
    },
    liveFor: async (userId, options) => {
      const rows = (await call(
        transport,
        at('liveFor'),
        { userId },
        options,
      )) as unknown[];
      return rows.map(decodeWire.promoGrant);
    },
    holders: (options) => streamPromoHolders(transport, session, options),
    markReversed: async (id, options) => {
      await call(transport, at('markReversed'), { id }, options);
    },
  };
}

async function* streamPromoHolders(
  transport: Transport,
  session: string,
  options?: CallOptions,
): AsyncIterable<string> {
  const rows = (await call(
    transport,
    `/tx/${session}/promos/holders`,
    {},
    options,
  )) as string[];
  for (const userId of rows) {
    yield userId;
  }
}

// The claim/mark surface rides the session because it must share the money transaction. The
// drain's out-of-transaction reads ride the root endpoints below.
function sessionAccruals(transport: Transport, session: string): AccrualStore {
  const at = (method: string): string => `/tx/${session}/accruals/${method}`;
  return {
    put: async (rows, options) => {
      await call(
        transport,
        at('put'),
        { rows: rows.map(encodeAccrualRow) },
        options,
      );
    },
    claimByOrder: async (orderId, options) =>
      (
        (await call(
          transport,
          at('claimByOrder'),
          { orderId },
          options,
        )) as unknown[]
      ).map(decodeAccrualRow),
    pendingSellers: (limit, options) =>
      call(transport, at('pendingSellers'), { limit }, options) as Promise<
        string[]
      >,
    claimPendingBySeller: async (sellerId, limit, options) =>
      (
        (await call(
          transport,
          at('claimPendingBySeller'),
          { sellerId, limit },
          options,
        )) as unknown[]
      ).map(decodeAccrualRow),
    markDrained: async (keys, txnId, options) => {
      await call(transport, at('markDrained'), { keys, txnId }, options);
    },
    markRefunded: async (keys, txnId, options) => {
      await call(transport, at('markRefunded'), { keys, txnId }, options);
    },
    stats: async (options) =>
      decodeAccrualStats(await call(transport, at('stats'), {}, options)),
    netPending: async (sellerId, options) =>
      BigInt(
        (await call(
          transport,
          at('netPending'),
          { sellerId },
          options,
        )) as string,
      ),
  };
}

// Root accrual reads commit nothing, so they skip the session the way trust reads do. The
// write methods throw, which steers every claim or mark through a transaction.
function rootAccruals(transport: Transport): AccrualStore {
  const at = (method: string): string => `/accruals/${method}`;
  const inTransactionOnly = (): never => {
    throw new Error('accrual writes must run inside store.transaction');
  };
  return {
    put: async () => inTransactionOnly(),
    claimByOrder: async () => inTransactionOnly(),
    claimPendingBySeller: async () => inTransactionOnly(),
    markDrained: async () => inTransactionOnly(),
    markRefunded: async () => inTransactionOnly(),
    pendingSellers: (limit, options) =>
      call(transport, at('pendingSellers'), { limit }, options) as Promise<
        string[]
      >,
    stats: async (options) =>
      decodeAccrualStats(await call(transport, at('stats'), {}, options)),
    netPending: async (sellerId, options) =>
      BigInt(
        (await call(
          transport,
          at('netPending'),
          { sellerId },
          options,
        )) as string,
      ),
  };
}

// These accrual codecs must stay wire-compatible with their copies in http-server.ts. If the
// two drift apart, the wire breaks silently.
function encodeAccrualRow(row: AccrualRow): Record<string, unknown> {
  return { ...row, amount: encodeWire.amount(row.amount) };
}

function decodeAccrualRow(wire: unknown): AccrualRow {
  const row = wire as Record<string, unknown>;
  return {
    ...(row as unknown as AccrualRow),
    amount: decodeWire.amount(row.amount),
  };
}

function decodeAccrualStats(wire: unknown): {
  pendingMinor: bigint;
  oldestPendingAgeMs: number | null;
} {
  const stats = wire as {
    pendingMinor: string;
    oldestPendingAgeMs: number | null;
  };
  return {
    pendingMinor: BigInt(stats.pendingMinor),
    oldestPendingAgeMs: stats.oldestPendingAgeMs,
  };
}

function rootTrust(transport: Transport): TrustStore {
  const at = (method: string): string => `/trust/${method}`;
  return {
    read: async (subject, options) =>
      decodeWire.velocity(
        await call(transport, at('read'), { subject }, options),
      ),
    bump: async (subject, attempt, options) => {
      await call(
        transport,
        at('bump'),
        { subject, attempt: encodeWire.attempt(attempt) },
        options,
      );
    },
    record: async (subject, attempt, options) =>
      decodeWire.velocity(
        await call(
          transport,
          at('record'),
          { subject, attempt: encodeWire.attempt(attempt) },
          options,
        ),
      ),
  };
}

function rootMovements(transport: Transport): MovementJournal {
  const at = (method: string): string => `/movements/${method}`;
  return {
    append: async (movements, options) => {
      await call(
        transport,
        at('append'),
        { movements: movements.map(encodeWire.movement) },
        options,
      );
    },
    bySession: async function* (sessionId, options) {
      const rows = (await call(
        transport,
        at('bySession'),
        { sessionId },
        options,
      )) as unknown[];
      for (const row of rows) {
        yield decodeWire.movement(row);
      }
    },
  };
}

function rootCheckpoints(transport: Transport): CheckpointStore {
  const at = (method: string): string => `/checkpoints/${method}`;
  return {
    put: async (checkpoint, options) => {
      await call(transport, at('put'), { checkpoint }, options);
    },
    latest: async (options) => {
      const row = await call(transport, at('latest'), {}, options);
      return row === null ? null : (row as Checkpoint);
    },
    reproof: async (options) =>
      (await call(transport, at('reproof'), {}, options)) as Reproof | null,
    putReproof: async (state, options) => {
      await call(transport, at('putReproof'), { state }, options);
    },
  };
}

function rootReplay(transport: Transport): ReplayStore {
  const at = (method: string): string => `/replay/${method}`;
  return {
    claim: (eventId, options) =>
      call(transport, at('claim'), { eventId }, options) as Promise<{
        claimed: boolean;
      }>,
  };
}

// --- The transaction --------------------------------------------------------------

async function runTransaction<T>(
  transport: Transport,
  work: (unit: Unit) => Promise<T>,
  options?: CallOptions,
): Promise<T> {
  const { session } = (await call(transport, '/tx/begin', {}, options)) as {
    session: string;
  };
  const unit = sessionUnit(transport, session);
  try {
    const result = await work(unit);
    await call(transport, `/tx/${session}/commit`, {}, options);
    return result;
  } catch (error) {
    // This call passes no options on purpose, because an aborted rollback would leak the
    // server-side transaction. The catch swallows the rollback's own failure so the original
    // error propagates.
    await call(transport, `/tx/${session}/rollback`, {}).catch(() => {});
    throw error;
  }
}

function sessionUnit(transport: Transport, session: string): Unit {
  return {
    ledger: sessionLedger(transport, session),
    idempotency: sessionIdempotency(transport, session),
    sales: sessionSales(transport, session),
    outbox: sessionOutbox(transport, session),
    inbox: sessionInbox(transport, session),
    sagas: sessionSagas(transport, session),
    entitlements: sessionEntitlements(transport, session),
    subscriptions: sessionSubscriptions(transport, session),
    promos: sessionPromos(transport, session),
    holds: sessionHolds(transport, session),
    // Trust uses the root endpoints, not session-scoped ones. A trust write commits on the
    // server by itself, so it survives a session rollback.
    trust: rootTrust(transport),
    accruals: sessionAccruals(transport, session),
  };
}

// --- The assembled client Store ---------------------------------------------------

/**
 * Build a {@link Store} that does all its work over HTTP requests. Without a `fetch`, it
 * creates an in-process server ({@link createStoreServer}) over a fresh in-memory store
 * and points the client at it. A bare `httpStore()` is therefore a complete, working Store
 * that needs no running service or network.
 *
 * @see {@link https://economy-lab-docs.pages.dev/economy/ports/storage/ Storage} for how this HTTP backend implements the storage port.
 */
export function httpStore(options?: HttpStoreOptions): Store {
  const backing = memoryStore();
  const fetch = options?.fetch ?? createStoreServer(backing);
  const baseUrl = options?.baseUrl ?? 'http://economy.local';
  const transport = { fetch, baseUrl };

  return {
    ...sessionUnit(transport, 'root'),
    checkpoints: rootCheckpoints(transport),
    movements: rootMovements(transport),
    replay: rootReplay(transport),
    accruals: rootAccruals(transport),
    transaction: (work, txOptions) =>
      runTransaction(transport, work, txOptions),
    close: async (closeOptions?: CallOptions) => {
      await call(transport, '/close', {}, closeOptions);
    },
  };
}

// This re-export lets a host attach the server side to a real HTTP listener.
export { createStoreServer } from '#src/adapters/http-server.ts';
