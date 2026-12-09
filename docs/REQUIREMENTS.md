# Requirements, implementation and tests

Each requirement from the assessment brief, where it is implemented, and the tests that
cover it. Integration tests are in `apps/api/test/integration/`, end-to-end tests in
`apps/web/e2e/`, unit tests next to the code.

## Testing approach

- **Unit (Vitest):** pure logic only: pricing and rounding, seed parsing, configuration, email
  rendering, and in the web app the basket, API client, retry and polling decisions.
- **Integration (Vitest + Testcontainers):** the API and worker against a real PostgreSQL 17,
  and real SMTP through Mailpit. Concurrency is tested with real parallel transactions, and
  with forced interleavings where timing matters, rather than mocks. Time is moved by changing
  deadlines in the database, never with fixed sleeps.
- **End-to-end (Playwright + axe):** the production web build, built API and worker,
  PostgreSQL and Mailpit in throwaway containers; desktop and 375 px widths, keyboard-only
  journey and automated WCAG 2.1 AA checks.
- Key invariant tests were checked by breaking the code on purpose (for example removing the
  notification row lock, the refund key void, or a UI fix) and confirming the test fails.

## Business requirements (brief §7)

| Requirement                                             | Implementation                                                                | Tests                                                                                                      |
| ------------------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Browse products; order several products in quantities   | `GET /api/products`; catalogue and basket pages; 1–50 lines × 1–99            | `catalog-and-quotes`, `orders`; e2e `catalogue` (stock limits, backorders)                                 |
| Email required; unknown customer cannot order           | Contract validation; `422 CUSTOMER_NOT_FOUND`, nothing written                | `catalog-and-quotes`, `orders`; e2e `checkout`                                                             |
| Apply an eligible coupon                                | Per-customer, single-use, category rules; reserved atomically                 | `pricing.test`, `catalog-and-quotes`, `orders-concurrency`, `payments`, `expiry`; e2e `checkout`, `orders` |
| UK and Ireland; standard VAT of the delivery country    | VAT rates table (GB 20 %, IE 23 %), snapshotted on the order                  | `pricing.test`, `catalog-and-quotes`, `orders` (snapshots); e2e `checkout` (GBP/EUR, UK/IE)                |
| Review products, quantities, discounts, taxes, total    | `POST /api/quotes` (read-only); review hidden when inputs change              | `catalog-and-quotes` (quotes write nothing); e2e `checkout` (exact totals, stale review)                   |
| Simulate successful and failed payments                 | `POST /api/orders/:id/payment-attempts`; failure keeps the order payable      | `payments`; e2e `orders` (fail, then pay)                                                                  |
| Unpaid after 10 min → payment status `expired`          | Deadline set by the DB clock; expiry transition releases stock and coupon     | `expiry`, `payments` (deadline, exact boundary); e2e `orders` (status `expired`)                           |
| Expiry independent of customer activity                 | Delayed job + minute sweeper in the worker; deadline also enforced on payment | `expiry` (worker process, restart, lost job); e2e `orders` (page left open, no interaction)                |
| Confirmation email with order details after payment     | Notification row + job in the payment transaction; email from the snapshot    | `email-smtp`, `confirmation-email.test`; e2e `orders` (Mailpit)                                            |
| Email must not delay payment                            | Payment only inserts the row and job; the worker sends                        | `email-isolation` (payment completes while SMTP hangs)                                                     |
| Email failure must not affect payment or order          | Separate notification state; never written back to the order                  | `email-smtp`, `email-isolation`; e2e `orders` (SMTP down, then recovers)                                   |
| Temporary email failures without losing notifications   | Transactional enqueue, retries with backoff, dead-letter → `failed`           | `transactional-enqueue`, `email-smtp` (recovery, exhaustion, crashed worker)                               |
| Full refund of a paid order, simulated                  | `POST /api/orders/:id/refunds` → worker → simulated provider                  | `refunds` (16 cases incl. concurrency, crash, unknown outcome); e2e `orders` (refund once)                 |
| List orders; order details; statuses; available actions | `POST /api/orders/search`, `GET /api/orders/:id` with `availableActions`      | `orders`; e2e `orders` (history), all order-page journeys                                                  |

## Technical requirements (brief §2–§5)

| Requirement                                                | How it is met                                                              | Evidence                                                             |
| ---------------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Node.js + TypeScript backend; React frontend; any database | Fastify on Node 24, strict TypeScript; React 19; PostgreSQL 17             | CI typecheck and build                                               |
| Runs locally; no deployment; no real integrations          | README setup; Mailpit for SMTP; simulated payment and refund provider      | Clean-setup check before submission                                  |
| Works across devices; usability over visual design         | Responsive layout, accessible components                                   | e2e `accessibility`, `catalogue` (320–1280 px)                       |
| Multiple instances; concurrent customers                   | Stateless API; row locks and conditional updates; `SKIP LOCKED` jobs       | `orders-concurrency`, `payments`, `refunds`, `expiry` (races)        |
| Different workloads; work independent of requests          | Separate API and worker processes; queue and schedules                     | `expiry`, `email-smtp`, `refunds` (real worker)                      |
| Restarts and temporary failures                            | Durable jobs, transactional enqueue, idempotent handlers, retries, sweeper | `transactional-enqueue`, `expiry`, `email-smtp`, `refunds`, `health` |
| Data integrity                                             | Constraints on money, statuses, stock, coupons; deferred totals trigger    | `schema-constraints` (33 cases), `seed-and-migrations`               |
| Idempotent writes                                          | Idempotency keys in the business transaction                               | `orders-concurrency`, `payments`, `refunds`                          |

## Not covered by automated tests

- A real 10-minute wait (tests move the deadline in the database instead).
- Browsers other than Chromium, and screen readers (axe and a keyboard-only run only).
- Refund declines and provider outages through the UI: the running app's simulated provider
  always succeeds, so these are covered by integration tests only.
