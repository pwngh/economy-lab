<div align="center">

<img src="apps/docs/public/favicon.svg" width="64" alt="economy-lab">

# economy-lab

**A double-entry ledger for app credits.**

Top-ups, sales, refunds, subscriptions and seller payouts post as balanced transactions.<br>
The same rules hold in memory, on PostgreSQL and on MySQL, under one test contract.

[![ci](https://github.com/pwngh/economy-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/pwngh/economy-lab/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@pwngh/economy-lab)](https://www.npmjs.com/package/@pwngh/economy-lab)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE.md)
![node 22.18 or newer](https://img.shields.io/badge/node-22.18%2B-3c873a)

[Quick start](#quick-start) · [Packages](#packages) · [How it works](#how-it-works) · [What it will not do](#what-it-will-not-do) · [Docs](#docs)

</div>

<p align="center">
  <img src="assets/demo.svg" width="654" alt="A terminal: shop.mts prints the balances after a 50-credit sale and after a partial refund of 10, split as 6 credits and 4 promo; a refund past what the order has left is rejected, and the ledger is conserved. Then npm run demo:balances passes 52 of 52 tests on memory, PostgreSQL, MySQL and HTTP.">
</p>
<p align="center"><sub>Real output on a MacBook Pro (Apple M1 Max) with Node 22.23.0. The first run is <code>shop.mts</code> from the <a href="#quick-start">Quick start</a>. The second is <code>npm run demo:balances</code> from a clean clone at <code>b1957a4</code>, with the install, build and per-test lines cut.</sub></p>

## What this is

`@pwngh/economy-lab` is the ledger under a credits economy. Every movement is a posting whose debits and credits cancel, added to a hash chain for each account it touches. Every balance is the sum of an account's postings, and the postings win when a cached figure disagrees.

The packages around it turn the ledger into an app:

- **`@pwngh/economy`** is the one dependency an app needs. It carries the stores, the client, the hooks and the rest as import paths, plus the `economy` command.
- **`create-economy`** writes a new app that depends on it.
- **The rest** each do one job: a PostgreSQL or MySQL store, a typed client, React hooks, a test harness.

## Does it actually work?

It is pre-1.0. This is what stands behind 0.8.0, measured at `b1957a4` on a MacBook Pro (Apple M1 Max, macOS 27.2.1, Node 22.23.0):

- `npm run check unit` with PostgreSQL 16, MySQL 8.4 and Redis 7 running: the root suite reported 2,238 tests. 2,219 passed and 19 were skipped, each naming what it lacks. One more suite, which needs the published `@pwngh/economy-edge`, did not register. The property suite passed 43 of 43.
- `npm run test:packages` on the same databases: the packages' own 17 suites reported 888 tests. 886 passed and 2 were skipped.
- `npm run check integration` on the same databases: the conformance step passed 108 of 108 tests across memory, PostgreSQL, MySQL and HTTP. The cross-store differential passed 20 of 20, and the randomized proof 7 of 7.
- `npm run demo:balances` from a clean clone starts its own PostgreSQL and MySQL in Docker. It passed 52 of 52 tests across the four store adapters. They ran 128 generated programs, checked 2,496 steps against an independent model, and ran 48 payout races with exactly one winner each.
- CI runs the same tiers against PostgreSQL 16, MySQL 8.4 and Redis 7 on every push to `main` and every pull request. All four CI jobs passed on `b1957a4`.
- `npm pack --dry-run --workspaces --include-workspace-root --ignore-scripts` packs 19 packages, 986 kB in all. The ledger is 480 kB, and installing it adds 1 package.

The limits are under [What it will not do](#what-it-will-not-do).

## Why it is different

- **Balanced or refused** - An unbalanced posting throws `LEDGER.UNBALANCED`
- **Tamper-evident** - Per-account hash chains under signed Merkle checkpoints
- **Enforced in the database** - PostgreSQL refuses an unbalanced or unchained write
- **Retries run once** - A repeated key returns its recorded outcome until retention prunes it
- **Declines are data** - `submit` answers a decline with a `rejected` outcome
- **Partial refunds** - Split across the sale's tenders by largest remainder
- **Merchant-funded promos** - Promo credit spent under `merchantFunded` pays no seller
- **Balance holds** - Set earned credits aside until an event or a deadline
- **One store contract** - Memory, PostgreSQL, MySQL and HTTP adapters pass one conformance suite

## Quick start

You need [Node.js](https://nodejs.org) 22.18 or newer.

### The ledger on its own

```sh
mkdir shop && cd shop
npm init -y
npm i @pwngh/economy-lab
```

Save this as `shop.mts`:

```ts
import {
  createEconomy,
  memoryPorts,
  systemActor,
  credits,
  encodeAmount,
  topUp,
  grantPromo,
  spend,
  refund,
  spendable,
  promo,
  earned,
} from '@pwngh/economy-lab';

// An in-memory ledger with a 10% platform fee.
let economy = createEconomy(
  memoryPorts({
    signingKey: 'dev-signing-key',
    config: { platformFeeBps: 1_000 },
  }),
);
let actor = systemActor('shop');
let balances = async () => ({
  ada: encodeAmount(await economy.read.balance(spendable('usr_ada'))),
  adaPromo: encodeAmount(await economy.read.balance(promo('usr_ada'))),
  ben: encodeAmount(await economy.read.balance(earned('usr_ben'))),
});

await economy.submit(
  topUp({
    idempotencyKey: 'top_ord_77',
    actor,
    userId: 'usr_ada',
    amount: credits(80),
    source: 'card',
  }),
);
await economy.submit(
  grantPromo({
    idempotencyKey: 'promo_ada_1',
    actor,
    userId: 'usr_ada',
    amount: credits(20),
    expiresAt: Date.now() + 30 * 86_400_000,
  }),
);

// Ada pays 50: her 20 promo credits first, then 30 of her own.
// merchantFunded: the promo part pays no seller, so Ben earns 30 less the fee.
await economy.submit(
  spend({
    idempotencyKey: 'sale_ord_1',
    actor,
    orderId: 'ord_1',
    buyerId: 'usr_ada',
    sku: 'trail-shoes',
    price: credits(50),
    recipients: [{ sellerId: 'usr_ben', shareBps: 10_000 }],
    merchantFunded: true,
  }),
);
console.log(await balances()); // { ada: 'CREDIT:50.00', adaPromo: 'CREDIT:0.00', ben: 'CREDIT:27.00' }

// Refund 10 of the 50.
await economy.submit(
  refund({
    idempotencyKey: 'refund_ord_1_laces',
    actor,
    orderId: 'ord_1',
    amount: credits(10),
  }),
);
console.log(await balances()); // { ada: 'CREDIT:56.00', adaPromo: 'CREDIT:4.00', ben: 'CREDIT:21.60' }

// 45 is more than the 40 the order has left.
let over = await economy.submit(
  refund({
    idempotencyKey: 'refund_ord_1_rest',
    actor,
    orderId: 'ord_1',
    amount: credits(45),
  }),
);
console.log(over.status, over.status === 'rejected' && over.detail.reason); // rejected REFUND_EXCEEDS_ORDER

console.log((await economy.read.health()).conserved); // true
```

```sh
node shop.mts
```

The refund of 10 comes back as 6 credits and 4 promo, the sale's 30:20 split. Ben gives back a fifth of his 27. The second refund asks for more than the 40 the order has left, so it is declined, and the books still balance.

### A new app

```sh
npm create economy@latest my-shop -- --template marketplace --yes
cd my-shop
npm install
npm test
npm run dev
```

`create-economy` writes one `economy.app.ts`, a test, a `Dockerfile` and a README. The project depends on `@pwngh/economy` alone. `npm run dev` serves it at `http://127.0.0.1:3000` on a memory store with dev tokens, and prints `curl` lines to try. The [create-economy README](packages/create-economy/README.md) lists the templates and flags.

### From a clone

```sh
git clone https://github.com/pwngh/economy-lab && cd economy-lab
npm run demo:balances   # needs Docker; installs, builds and starts its own databases
```

The run removes its containers, volumes and network when it ends.

The tiers CI runs need more. With PostgreSQL, MySQL and Redis named by `DATABASE_URL`, `MYSQL_TEST_URL` and `REDIS_URL`, run `npm run db:migrate`, then `npm run check unit` and `npm run check integration`. The migrate step drops and rebuilds the PostgreSQL schema, so point it at a scratch database.

## Packages

| Package                                              | What it is for                                         | When you need it                                            |
| ---------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------- |
| `@pwngh/economy-lab`                                 | The ledger: postings, balances, the worker, the proofs | The ledger without the app layer, or its internals          |
| [`@pwngh/economy`](packages/economy)                 | Build a credits economy on a double-entry ledger       | Most apps start here: one install and the `economy` command |
| [`create-economy`](packages/create-economy)          | Create a new Economy app                               | Once, to start a project                                    |
| [`@pwngh/economy-core`](packages/core)               | Define an Economy app in one file                      | Every app: it reads `economy.app.ts`                        |
| [`@pwngh/economy-cli`](packages/cli)                 | Run and inspect an Economy app                         | Running an app with `economy dev` or `economy serve`        |
| [`@pwngh/economy-auth`](packages/auth)               | Decide who is allowed to move money                    | Bearer JWTs, API keys or dev tokens in front of the API     |
| [`@pwngh/economy-money`](packages/money)             | Money, rates, and basis points as typed values         | Prices, fee splits and the `CREDIT:600.00` wire form        |
| [`@pwngh/economy-receipt`](packages/receipt)         | Tamper-evident receipts for committed transactions     | A client keeps proof of a purchase                          |
| [`@pwngh/economy-client`](packages/client)           | A typed client for a remote economy                    | Another service calls the HTTP API                          |
| [`@pwngh/economy-events`](packages/events)           | Handle economy events with exact types                 | A consumer reads the events the outbox delivers             |
| [`@pwngh/economy-webhook`](packages/webhook)         | Verify inbound provider callbacks                      | A payment provider posts to your webhooks                   |
| [`@pwngh/economy-ui`](packages/ui)                   | React hooks for an economy storefront                  | A React storefront shows wallets, entitlements and payouts  |
| [`@pwngh/economy-test`](packages/test)               | Run a real Economy app in tests                        | Deterministic tests of your own app                         |
| [`@pwngh/economy-conformance`](packages/conformance) | Test your own store against the contract               | You write a store, cache, rate limiter or dispatcher        |
| [`@pwngh/economy-postgres`](packages/postgres)       | Store an economy ledger in PostgreSQL                  | Production on PostgreSQL                                    |
| [`@pwngh/economy-mysql`](packages/mysql)             | Store an economy ledger in MySQL or MariaDB            | Production on MySQL or MariaDB                              |
| [`@pwngh/economy-redis`](packages/redis)             | Cache and rate limit an economy with Redis             | Several processes share a cache or a rate limit             |
| [`@pwngh/economy-sqs`](packages/sqs)                 | Deliver economy events through Amazon SQS              | Events go to an SQS queue                                   |
| [`@pwngh/economy-adapters`](packages/adapters)       | Mount an Economy app on your web framework             | The app runs inside Express or Fastify                      |

Every package from `@pwngh/economy-core` down is available through one or more import paths on `@pwngh/economy`: `@pwngh/economy/postgres` is `@pwngh/economy-postgres`. The [umbrella README](packages/economy/README.md) lists every import path.

## How it works

1. **An operation.** A caller builds one with a constructor such as `topUp`, `spend` or `refund`, and passes it to `economy.submit`. Each carries an actor and an idempotency key.
2. **One transaction.** `submit` claims the key and checks the actor and the funds. An accepted operation adds one balanced posting, and its outbox event and recorded outcome commit with it.
3. **The chain.** Each posting extends the hash chain of every account it touches. Editing a stored posting breaks that account's chain, and the proof names the link.
4. **Balances.** Each account keeps a running balance. `read.health()` adds it up again from the ledger lines and names any account that drifted.
5. **The worker.** A running worker repeats 16 sweeps on a timer, among them payouts, subscriptions, the outbox relay, signed checkpoints and re-proofs of old history.
6. **The proof.** `proveEconomy` recomputes every chain and checks conservation, backing and overdrafts.

An app built on `@pwngh/economy` is one `economy.app.ts` file of named exports. `createApp` reads it and returns the economy, a Fetch handler and, unless it is turned off, a worker that `app.listen()` starts.

## What it will not do

- **Move real money.** Payouts leave through a `Processor` port you supply. The built-in dev processor approves every payout.
- **Know who your users are.** A `userId` is an opaque string. KYC, AML, sanctions screening and payout rails belong to a regulated provider.
- **Deliver events for you.** Events wait in an outbox until a dispatcher you configure sends them. The receiver is yours.
- **Migrate a database.** Each schema file is applied once, to a fresh database. At boot a store refuses a database at another schema version.
- **Spread the ledger across databases.** Every posting commits in one database of record.
- **Use live exchange rates.** Credits convert to dollars at fixed rates you configure. `CREDIT` and `USD` are the only currencies.
- **Refund an accrual-split sale in part.** A sale charged under the accrual split refunds only in full.
- **Check callers in this repository's own server.** `economy/app.ts` sets `authenticate = false` and trusts the actor named in the request. A scaffolded app exports a resolver.
- **Index balance holds.** Hold reads scan ledger history and account names. A hold needs its full history in active storage, and a missing opening entry is an error.

## Docs

|                                                          |                                                      |
| -------------------------------------------------------- | ---------------------------------------------------- |
| [Handbook](https://economy-lab-docs.pages.dev/economy/)  | Concepts, operations, ports and runbooks             |
| [API reference](https://economy-lab-docs.pages.dev/api/) | Every export of `@pwngh/economy-lab`, by import path |
| [Console](https://economy-lab-docs.pages.dev/console/)   | A demo admin UI over a running economy               |
| [`packages/`](packages)                                  | A README for each package: install, usage and limits |
| [BALANCE_HOLDS.md](BALANCE_HOLDS.md)                     | The balance-hold rules and the tests behind them     |
| [DECISIONS.md](DECISIONS.md)                             | Why balance holds work the way they do               |
| [test/README.md](test/README.md)                         | How the suites are written and laid out              |
| [CHANGELOG.md](CHANGELOG.md)                             | What changed in each release                         |

## License

[MIT](LICENSE.md)
