# Engineering decisions, assumptions and limitations

## Technology choices

| Choice                                        | Why                                                                                                                | Considered instead                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Modular monolith, two processes (API, worker) | Separates request handling from background work without the cost of distributed services                           | Microservices: no benefit at this scope                                  |
| PostgreSQL                                    | Row locks, partial unique indexes, CHECK and deferred constraint triggers, `SKIP LOCKED`                           | MySQL; SQLite (no multi-instance story)                                  |
| pg-boss (queue in PostgreSQL)                 | Durable delayed jobs, retries, dead-letter queues and schedules, and **jobs enqueued in the business transaction** | BullMQ + Redis: second datastore, no shared transaction, needs an outbox |
| Drizzle ORM                                   | SQL-shaped queries, so conditional `UPDATE … WHERE … RETURNING` stays explicit; reviewed SQL migrations            | Prisma (guarded updates are awkward)                                     |
| Fastify + Zod contracts                       | One schema validates requests, serialises responses and types the frontend (`packages/contracts`)                  | Express (no schema layer)                                                |
| React + Vite + TanStack Query                 | Server state, polling and mutation states without a client store                                                   | Next.js (no server rendering needed)                                     |
| Mailpit                                       | Real SMTP server with an inbox UI, so the email path is exercised end to end, failures included                    | A database table shown as a fake inbox                                   |
| Vitest + Testcontainers + Playwright          | Real PostgreSQL in tests: the bugs that matter here are concurrency bugs a mocked database hides                   | In-memory database fakes                                                 |

Before relying on transactional enqueue, it was verified rather than assumed: pg-boss's source
shows `send(…, { db })` runs on the given connection, a spike against PostgreSQL confirmed
rollback removes the job, and that is now a permanent test (`transactional-enqueue.test.ts`).
All enqueues go through one helper, and an ESLint rule forbids calling pg-boss directly.

## Transaction boundaries

Each state-changing request is **one database transaction** containing the idempotency key,
the business change, every job it causes and the stored response. It commits or rolls back as
a unit, so there is no state where an order exists without its expiry job, or a payment without
its email job. Worker handlers likewise make each state change in one transaction.

Isolation is READ COMMITTED. Correctness comes from row locks and conditional updates
(`UPDATE … WHERE <allowed current state>`), never from a value read earlier in application code.
Locks are taken in one global order (idempotency key → order → coupon → products by ascending
id → customer; refunds: order → refund) so concurrent writers cannot deadlock. Database
constraints are the backstop: status pairs, money arithmetic (including a deferred trigger that
checks at commit that order totals equal the sum of their lines), one successful payment per
order, one active refund per order, valid coupon states.

## Money

- Integer minor units throughout; percentages as basis points (12.5 % = 1250).
- Per line: subtotal → discount (half-up) → VAT on the discounted amount (half-up) → total.
  Order totals are sums of lines, so displayed lines always add up to the displayed total.
- The **server is the only calculator**. The web app displays amounts from `/quotes` and the
  order; the basket stores only product ids and quantities.
- Amount columns are `bigint`; values cross the API as JSON numbers, checked to be safe
  integers (the largest possible order is far below 2⁵³).
- Orders snapshot names, unit prices, VAT rate and coupon, so later catalogue changes never
  alter an existing order or its email.

## Inventory reservation

Stock is decremented when the order is placed, not when it is paid, so the 10-minute payment
window cannot oversell. The decrement is conditional (`in_stock >= qty OR backorder allowed`),
so two buyers of the last unit cannot both succeed. Backorderable products may go negative
(units owed) and the line records how many units are backordered. Stock returns only on
expiry, inside the expiry transition. A refund does not restock, because without fulfilment
data the system cannot know whether the goods shipped.

## Coupon lifecycle

Coupons are single-use and belong to one customer: `available → reserved` (order placed) →
`consumed` (paid), or back to `available` (order expired). Each step is a conditional update on
the coupon row, so two simultaneous orders cannot both reserve it. The quote reports a coupon
held by another unpaid order. A coupon marked expired while reserved is still honoured,
because the price was agreed when the order was placed. A refund keeps it consumed.

## Idempotency and duplicate submissions

`POST /orders`, `/payment-attempts` and `/refunds` require an `Idempotency-Key`. The key row is
inserted first in the business transaction, so a concurrent duplicate waits on it and then
replays the stored result; a crash before commit leaves no key, so a retry simply runs again.
The same key with a different body is rejected (`422`). Business rejections roll back and are
not stored. A replay returns the **current** order, never a stale snapshot. The web app keeps
one key per user intent until it gets a definitive answer, and disables buttons while a
request is in flight. Keys are deleted after 24 hours.

Idempotency keys handle retries of the same intent; state guards handle different intents
racing (two different payment requests: one succeeds, the other gets `409 ORDER_ALREADY_PAID`).

## Expiry

Business time is the **database clock**. The deadline is enforced in the payment transaction
itself, so a late payment is refused even if no worker has run. The worker then makes the
status visible without any customer activity, through a delayed job per order and a
once-a-minute sweeper as a safety net. All three triggers call one idempotent transition.

## Email delivery

Delivery is **at least once, not exactly once**. The worker locks the notification row
(`FOR UPDATE SKIP LOCKED`), sends over SMTP and marks it `sent` in the same transaction.
Concurrent or repeated jobs therefore cannot send the same email twice. One window remains: if
the process dies after the SMTP server accepted the message but before `sent` commits, the
retry sends it again. SMTP offers no way to close that window; both copies carry the same
`Message-ID`, so clients and support can recognise the duplicate.

Trade-off accepted: the row lock means one database connection and an open transaction per
in-flight email, for at most the 30 s send deadline. Each worker process sends one email at a
time, so N workers hold at most N connections for email. Two timeouts apply: an inactivity
timeout (10 s, catches a silent server) and a total deadline (30 s, closes the connection even
if the server keeps answering slowly). At higher volume, a short "claim with lease" transaction
followed by a send outside any transaction would free the connection.

## Refund reconciliation

The worker calls the provider with the refund id as idempotency key and records the result in
a separate transaction. If the worker crashes in between, the retry gets the same outcome from
the provider and records it, so money moves once. When retries run out the outcome is
**unknown**: a call may still be in flight. The dead-letter handler therefore first **voids the
key** at the provider, so no later call can refund, then records whatever outcome the provider
holds: `cancelled` marks the refund failed and allows a new request; `succeeded` or `declined`
is recorded as such. If the provider cannot be reached, the refund stays `requested`, which
blocks new refund requests until the outcome is confirmed. A real provider's equivalent is
cancelling the pending refund, or querying it until it is final.

## Statuses

Orders have two status columns, `order_status` (business lifecycle) and `payment_status`
(what the brief asks for: `pending`, `failed`, `paid`, `expired`, `refunded`). A CHECK
constraint allows only valid pairs. The API returns `availableActions`, derived from the state
and the database clock, so the UI never re-implements the rules.

```mermaid
stateDiagram-v2
    [*] --> pending: order placed (awaiting_payment)
    pending --> failed: payment fails
    failed --> failed: payment fails again
    pending --> paid: payment succeeds (confirmed)
    failed --> paid: payment succeeds (confirmed)
    pending --> expired: deadline passed (cancelled)
    failed --> expired: deadline passed (cancelled)
    paid --> refunded: refund succeeds (refunded)
```

Payment status, with the order status in brackets. A refund is `requested` → `succeeded` or
`failed`; at most one can be active per order, and a failed refund can be requested again. A
confirmation email is `pending` → `sent`, or `retrying` → `sent` or `failed`.

## Business assumptions

The brief leaves these open; each is a documented choice.

1. Order currency is the customer's `orderCurrency`; VAT is the standard rate of the
   `deliveryCountry` (GB 20 %, IE 23 %). Mixed combinations (GB/EUR, IE/GBP) are valid.
2. A product without a price in the customer's currency cannot be ordered by that customer.
   No currency conversion.
3. One coupon per order. Codes belong to one customer and are matched case-insensitively. A
   coupon with a category discounts only lines of that category; a coupon that would discount
   nothing is rejected rather than silently applied.
4. Coupons are single-use (see above).
5. Discounts apply before VAT; VAT is charged on the discounted amount; rounding half-up per line.
6. 1–50 distinct products per order, 1–99 of each; the same product twice is rejected.
7. A failed payment is not final: the customer may retry until the deadline.
8. A payment arriving at or after the deadline is refused even if the order is not yet marked
   expired.
9. Zero-total orders (100 % coupon) still go through the simulated payment step.
10. `completedOrdersCount` +1 on payment, `abandonedOrdersCount` +1 on expiry; refunds change
    neither. Seeded values are a historical baseline.
11. Refunds are full only, have no time limit, do not restock and do not restore the coupon.
12. "View a list of previously created orders" means the orders of one customer, looked up by
    email, because there is no authentication. Customer emails are unique and matched
    case-insensitively.
13. The seed data is synthetic (none was supplied), in the structure given in the brief.

## Known limitations

- **No authentication** (out of scope): an email address identifies a customer, so anyone who
  knows it can order as that customer or list their orders. See [SECURITY.md](../SECURITY.md).
- **Payments are synchronous and simulated.** A real provider is asynchronous (redirect plus
  webhooks), which raises a case this code does not handle: a payment that succeeds at the
  provider after the order expired here.
- **The refund provider is a table in the same database.** It is committed independently to
  behave like an external system, but declines and outages can only be produced in tests; the
  running app always succeeds.
- **Optional extras not built:** manual resend of a failed confirmation email, a refund
  confirmation email, a limit on unpaid orders per customer (stock hoarding), an inventory
  movement ledger, and push updates instead of polling.
- **Rate limiting is per API process and per IP**, held in memory.
- **pg-boss shares the primary database** with order traffic; fine at this scale.
- **The UI polls** every 3 s while something is pending, rather than receiving pushes.
- **The app itself is not containerised**: Docker Compose runs PostgreSQL and Mailpit only.
- **E2E tests run in Chromium only** (desktop and a 375 px phone width), not WebKit or Firefox.
