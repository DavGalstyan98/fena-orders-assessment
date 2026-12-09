# Architecture

A **modular monolith**: one TypeScript codebase that runs as separate processes, with
PostgreSQL as the only stateful component. PostgreSQL also holds the job queue (pg-boss), so a
business change and the jobs it causes commit in one transaction.

## Production architecture

```mermaid
flowchart LR
    U[Customer browser] -->|HTTPS| CDN[CDN / static hosting<br/>React app]
    U -->|HTTPS /api| LB[Load balancer<br/>TLS, WAF, rate limits]
    LB --> API[API instances x N<br/>stateless]
    API -->|business tx + job insert,<br/>same transaction| PGB[(PgBouncer)]
    PGB --> PG[(PostgreSQL primary<br/>orders, catalogue,<br/>pg-boss job tables)]
    W[Worker instances x N] -->|fetch jobs SKIP LOCKED,<br/>direct connections| PG
    W -->|SMTP / HTTPS| ESP[Email provider]
    W -->|refunds with<br/>idempotency key| PSP[Payment provider]
    PSP -->|payment and refund<br/>webhooks| LB
    API & W -->|logs, metrics, traces| OBS[Observability]
```

| Component                  | Responsibility                                                                                                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| React app                  | Catalogue, basket, checkout review, order page, order history. Displays server-computed money only. Polls the order while something is pending.                              |
| API (`src/api.ts`)         | HTTP: products, quotes, orders, payment attempts, refunds, order search. Validates input, changes business state in a transaction and **enqueues** jobs in it. Runs no jobs. |
| Worker (`src/worker.ts`)   | Runs jobs: order expiry, confirmation emails, refund processing and their dead-letter handlers. Owns schedules (expiry sweeper, idempotency-key cleanup).                    |
| Migrate (`src/migrate.ts`) | One-off per deploy: SQL migrations and pg-boss schema; `--seed` loads seed data (development).                                                                               |
| PostgreSQL                 | Source of truth. Constraints enforce money arithmetic, valid status pairs, stock rules and coupon lifecycle. Also stores jobs, schedules and idempotency keys.               |
| pg-boss                    | Durable queue on PostgreSQL: delayed jobs, retries with exponential backoff, dead-letter queues, cron schedules, `SKIP LOCKED` fetching across many workers.                 |

The API and worker share the domain code, so a transition (for example "expire order") is
written once and behaves identically whichever process triggers it. They scale independently:
the API by request rate, the worker by queue depth.

## Local implementation

```mermaid
flowchart LR
    B[Browser] --> WEB[Vite dev server :5173]
    WEB -->|/api proxy| API[API :3000]
    API --> PG[(PostgreSQL :5432<br/>docker compose)]
    WK[Worker] --> PG
    WK -->|SMTP :1025| MP[Mailpit<br/>inbox UI :8025]
    WK --> FRP[Simulated refund provider<br/>table in the same database]
```

### Implemented, simulated, and production alternatives

| Concern             | Locally                                                                                                                                 | Production                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Web app             | **Implemented** (Vite dev server; static build)                                                                                         | Static hosting behind a CDN                                                |
| API, worker         | **Implemented**, separate processes                                                                                                     | N replicas each; worker autoscaled on queue depth                          |
| Database            | **Implemented**, PostgreSQL 17 container                                                                                                | Managed PostgreSQL with backups, point-in-time recovery, failover          |
| Queue and schedules | **Implemented**, pg-boss on the same database                                                                                           | Same until queue load competes with order traffic; then a dedicated broker |
| Payments            | **Simulated**: the customer chooses success or failure; the API records the attempt synchronously                                       | Hosted payment page; status driven by signed provider webhooks             |
| Refunds             | **Simulated** provider: an idempotent table keyed by refund id, always succeeds at runtime (declines and outages are injected in tests) | Provider refunds API with idempotency keys, plus refund webhooks           |
| Email               | **Simulated delivery**: real SMTP to Mailpit                                                                                            | Transactional email provider with SPF/DKIM, bounce handling                |
| Authentication      | Out of scope: the email address identifies the customer                                                                                 | Required before launch ([SECURITY.md](../SECURITY.md))                     |
| Rate limiting       | **Implemented**, in memory per API process                                                                                              | Edge/WAF or a shared store                                                 |
| Observability       | JSON logs (pino) with personal data redacted; `/health/live`, `/health/ready`                                                           | Metrics, traces, dashboards and alerts ([PRODUCTION.md](PRODUCTION.md))    |
| Dev tools           | `POST /api/dev/orders/:id/expire`, only when `ENABLE_DEV_TOOLS=true`; refused in production                                             | Absent                                                                     |

## Flows

### Order creation and payment

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as API
    participant D as PostgreSQL
    B->>A: POST /api/quotes (email, items, coupon)
    A->>D: read customer, products, coupon (no writes)
    A-->>B: priced review, or why it cannot be ordered
    B->>A: POST /api/orders + Idempotency-Key
    A->>D: BEGIN: store key · re-price from current data · reserve stock<br/>(product-id order) · reserve coupon · insert order + lines (snapshots) ·<br/>enqueue order.expire at the deadline · store response · COMMIT
    A-->>B: 201 order (expiresAt = created + 10 min, DB clock)
    B->>A: POST /api/orders/:id/payment-attempts {outcome} + Idempotency-Key
    A->>D: BEGIN: lock order · deadline check · record attempt ·<br/>if succeeded: order paid, coupon consumed, completed counter +1,<br/>notification row + enqueue email.send · COMMIT
    A-->>B: attempt + current order
```

A failed attempt leaves the order payable until the deadline. A payment that reaches the
order at or after the deadline is refused (`409 ORDER_EXPIRED`) and the order is expired in
that request, even if the worker has not run.

### Expiry (no browser involved)

Three triggers call the same transition, `expireOrder`:

1. a **delayed job** `order.expire`, enqueued with the order and due one second after its deadline;
2. a **sweeper** scheduled every minute, which expires any overdue order the job missed
   (batches of 200, `FOR UPDATE SKIP LOCKED`);
3. the **payment request** itself, when it arrives after the deadline.

The transition is a conditional update (`pending`/`failed` and past `expires_at`). Only the
caller that changes the row releases stock and the coupon and increments the abandoned
counter, in the same transaction, so a release can never happen twice.

### Confirmation email

```mermaid
sequenceDiagram
    participant D as PostgreSQL
    participant W as Worker
    participant M as SMTP (Mailpit)
    Note over D: payment transaction inserted<br/>notification (pending) + email.send job
    W->>D: fetch job · BEGIN · lock notification row (SKIP LOCKED)
    W->>M: send, rendered from the order snapshot
    alt accepted
        W->>D: status sent · COMMIT
    else failure or timeout
        W->>D: status retrying, attempts +1 · COMMIT · job retried with backoff
    end
    Note over W,D: after the last retry the job moves to email.dlq,<br/>whose handler marks the notification failed
```

Email never touches the order: the payment has already committed and returned. Delivery is
at least once; see [DECISIONS.md](DECISIONS.md#email-delivery).

### Refund

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as API
    participant D as PostgreSQL
    participant W as Worker
    participant P as Refund provider (simulated)
    B->>A: POST /api/orders/:id/refunds + Idempotency-Key (no body fields)
    A->>D: BEGIN: lock order · must be paid, no refund in progress ·<br/>insert refund (amount = paid total) · enqueue refund.process · COMMIT
    A-->>B: 202 refund requested
    W->>P: refund(key = refund id)
    P-->>W: succeeded / declined (a repeat call returns the same outcome)
    W->>D: BEGIN: lock order, then refund · record outcome ·<br/>succeeded → order refunded · COMMIT
    Note over W,P: retries exhausted: void the key at the provider first,<br/>then record whichever outcome the provider holds
```

Refunds never restock items, restore the coupon or change customer counters.

## Jobs

| Queue                  | Enqueued by                  | Retries                                    | Handler is idempotent because                                                 |
| ---------------------- | ---------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------- |
| `order.expire`         | order creation (same tx)     | 5, backoff from 10 s                       | the transition only applies to unpaid orders                                  |
| `orders.sweep-expired` | schedule, every minute       | none (the next run covers it)              | same transition                                                               |
| `email.send`           | successful payment (same tx) | 8, backoff 5 s → 15 min, then `email.dlq`  | a `sent` notification is acknowledged untouched                               |
| `refund.process`       | refund request (same tx)     | 5, backoff 10 s → 5 min, then `refund.dlq` | only a `requested` refund is recorded; the provider deduplicates by refund id |
| `email.dlq`            | pg-boss after the last retry | none                                       | marks `failed` unless already `sent`                                          |
| `refund.dlq`           | pg-boss after the last retry | 10, backoff 30 s → 15 min                  | voids the key, then records the provider's outcome                            |
| `idempotency.cleanup`  | schedule, hourly             | none                                       | deletes keys older than 24 h                                                  |

pg-boss runs each schedule once per minute across all workers. A job still active after
60 s is treated as crashed and retried. On `SIGTERM` the worker stops fetching and waits up
to 30 s for running jobs.

## Failure behaviour

| Failure                   | Effect                                                                                             |
| ------------------------- | -------------------------------------------------------------------------------------------------- |
| Worker crashes mid-job    | Job retried after its 60 s expiry plus the pg-boss supervision interval; handlers are idempotent   |
| All workers down          | Payments past the deadline are still refused; expiry, emails and refunds catch up on restart       |
| API crashes after commit  | The client retries with the same Idempotency-Key and gets the stored result                        |
| API crashes before commit | PostgreSQL rolls back everything, including enqueued jobs                                          |
| Database unavailable      | `/health/ready` returns 503; requests fail without partial writes                                  |
| SMTP down                 | Notification `retrying`, then `failed`; payment and order unaffected                               |
| Refund provider down      | Refund stays `requested` and is retried; no new refund can be requested until the outcome is known |

These are covered by integration tests ([REQUIREMENTS.md](REQUIREMENTS.md)), except the worker
reconnecting after a database outage: only the API's readiness response is tested.
