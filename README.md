# Fena Orders

The Orders module of an e-commerce system, built for the Fena full-stack engineering assessment.
Customers browse a catalogue, review a server-priced order (GBP/EUR, UK/Irish VAT, coupons),
place it, simulate successful or failed payments, and request a full refund. Unpaid orders
expire automatically after 10 minutes. A background worker sends confirmation emails, which
arrive in a local Mailpit inbox.

**Stack:** Node.js 24 · TypeScript (strict) · Fastify · Zod · PostgreSQL 17 · Drizzle ORM ·
pg-boss (queue on PostgreSQL) · React 19 · Vite · TanStack Query · Vitest · Testcontainers ·
Playwright.

| Document                                       | Contents                                                                                |
| ---------------------------------------------- | --------------------------------------------------------------------------------------- |
| [Architecture](docs/ARCHITECTURE.md)           | Components, diagrams, order/payment/expiry/email/refund flows, implemented vs simulated |
| [Engineering decisions](docs/DECISIONS.md)     | Decisions and trade-offs, business assumptions, known limitations                       |
| [Production readiness](docs/PRODUCTION.md)     | Scaling, recovery, observability, failure handling, what production still needs         |
| [Security](SECURITY.md)                        | What "no authentication" means, controls in place, what production requires             |
| [Requirements and tests](docs/REQUIREMENTS.md) | Every assessment requirement → where it is implemented → which tests cover it           |
| [AI usage](docs/AI_USAGE.md)                   | How Claude Code and ChatGPT were used, with examples                                    |

## Prerequisites

- **Node.js 24** (see `.nvmrc`; `engines` requires `>=24.11 <25`) and **npm 11**
- **Docker** with Compose v2 (PostgreSQL and Mailpit run in containers; the integration and
  end-to-end tests start their own throwaway containers)
- Free local ports. All except the web app's are set in `.env`; the web app always uses 5173:

  | Port | Used by                   | Setting                                            |
  | ---- | ------------------------- | -------------------------------------------------- |
  | 3000 | API                       | `PORT` (the web dev server proxies to it)          |
  | 5173 | Web app (Vite dev server) | not configurable (fails to start if 5173 is taken) |
  | 5432 | PostgreSQL                | `POSTGRES_PORT` **and** the port in `DATABASE_URL` |
  | 1025 | Mailpit SMTP              | `SMTP_PORT`                                        |
  | 8025 | Mailpit inbox (web UI)    | `MAILPIT_UI_PORT`                                  |

## Run it locally

From a fresh clone, in the repository root:

```bash
npm ci
cp .env.example .env          # change ports here if 3000, 5432, 1025 or 8025 are taken
npm run infra:up              # PostgreSQL + Mailpit (docker compose), waits until healthy
npm run build:contracts       # shared API contracts used by the API and the web app
npm run db:setup -w @fena/api # migrations + seed data
```

Then start three processes, each in its own terminal (all from the repository root):

```bash
npm run dev -w @fena/api         # API on http://localhost:3000
npm run dev:worker -w @fena/api  # background worker: expiry, emails, refunds
npm run dev -w @fena/web         # web app on http://localhost:5173
```

Open **http://localhost:5173**. Confirmation emails appear in Mailpit at
**http://localhost:8025**.

Stop with `Ctrl+C` in each terminal, then `npm run infra:down`. This keeps the database.

Seeding only inserts missing rows. To start again from the original seed data, remove the
database volume and repeat `infra:up` and `db:setup`:

```bash
docker compose down -v   # removes the volume fena-orders_postgres-data
```

> **Warning:** `down -v` permanently deletes this project's local database: every order,
> payment and refund you created. It cannot be undone. It does not affect other Docker
> projects.

## Seed data and demo scenarios

The assessment mentions customer and product data, but none was attached, so the seed is
**synthetic** (`apps/api/seed/*.json`, in the original data structure from the brief). Every
customer is an `@example.com` address; no password is needed, because the email identifies the
customer (see [SECURITY.md](SECURITY.md)).

| Email                    | Delivery / currency | Coupons                                                       |
| ------------------------ | ------------------- | ------------------------------------------------------------- |
| `alice@example.com`      | GB / GBP            | `WELCOME10` 10 %, `FURN20` 20 % furniture, `SPRING15` expired |
| `siobhan@example.com`    | IE / EUR            | `ELEC15` 15 % electronics, `HALF12` 12.5 %                    |
| `ben@example.com`        | GB / EUR            | `WELCOME10` 10 %                                              |
| `aoife@example.com`      | IE / GBP            | `FREE100` 100 %                                               |
| `charlie@example.com`    | GB / GBP            | none                                                          |
| `Dana.Smith@Example.com` | GB / GBP            | `ELEC5` 5 % electronics, `OLDELEC` expired                    |

Coupons are single-use: reserved when an order is placed, used up when it is paid, released if
it expires. The catalogue includes a last-unit item (Office Chair), a backorder-only item
(Standing Desk), a sold-out item (Desk Lamp), items missing a GBP or EUR price, and a 1p item
for rounding.

Scenarios with known results (all covered by the end-to-end tests):

| Try                                                         | Expect                                                             |
| ----------------------------------------------------------- | ------------------------------------------------------------------ |
| Alice, Bookshelf + Wireless Headphones, coupon `FURN20`     | Discount on the bookshelf only; VAT 20 %; total **£232.78**        |
| Siobhán, Wireless Headphones + Ceramic Mug, coupon `ELEC15` | EUR prices, VAT 23 %, discount on the headphones only; **€161.72** |
| Ben, Ceramic Mug                                            | EUR prices with UK VAT; **€4.79**                                  |
| Aoife, Ceramic Mug × 2, coupon `FREE100`                    | **£0.00**, still goes through (simulated) payment                  |
| Siobhán with the 27-inch Monitor (no EUR price)             | Total withheld until the item is removed                           |
| Alice with `SPRING15`, or Alice with `ELEC15`               | "This coupon has expired." / "not valid for this customer"         |
| `nobody@example.com`                                        | "No customer account uses this email address."                     |

## Reviewing the application

1. **Checkout:** add items, go to Checkout, enter an email and optional coupon, select
   **Review order**. Prices, discount, VAT and total all come from the server. Changing any
   input hides the review until you update it.
2. **Payment:** on the order page, simulate a failed payment (choose a reason), then a
   successful one. The countdown runs from the server's deadline.
3. **Email:** after payment the email status changes to "Sent" without a reload; the message is
   in Mailpit. To see retries, run `docker compose stop mailpit` before paying (status
   "Delayed, retrying"), then `docker compose start mailpit`.
4. **Expiry:** an unpaid order expires 10 minutes after creation, with no browser open. To skip
   the wait, call the development-only endpoint (enabled by `ENABLE_DEV_TOOLS=true` in `.env`,
   impossible to enable in production):
   `curl -X POST http://localhost:3000/api/dev/orders/<order-id>/expire`
5. **Refund:** on a paid order, **Request full refund** and confirm. It shows "Refund
   processing", then "Refunded" once the worker has processed it.
6. **History:** **My orders** lists the orders for an email address.

## Tests and quality checks

```bash
npm run lint && npm run format:check && npm run typecheck
npm run test:unit          # pure logic (pricing, config, cart, API client); no Docker needed
npm run test:integration   # API and worker against real PostgreSQL and Mailpit (Docker)
npm run db:check           # migrations match the schema
npm run build
npm run audit:prod         # production dependencies
```

End-to-end tests (Playwright, Chromium). They start their own PostgreSQL and Mailpit
containers on random ports, plus the built API, worker and web app, so they do not touch the
development database or ports:

```bash
npx playwright install chromium   # once
npm run test:e2e
```

The report is written to `apps/web/playwright-report/`. [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md)
maps the assessment requirements to these tests.

CI is configured in `.github/workflows/ci.yml` to run all of the checks above (with
`npm audit --omit=dev --audit-level=high` for the audit) on pushes to `main` and on pull
requests. Whether a given commit passed on GitHub is shown in the repository's **Actions**
tab; this README does not claim a CI result.

## Repository layout

```
apps/api            Fastify API, background worker and migration/seed entry points
  src/modules       catalog · pricing · quotes · orders · notifications · refunds · dev
  src/jobs          pg-boss queues, enqueue helper, worker handlers
  drizzle/          generated SQL migrations
  seed/             synthetic seed data
  test/integration  Testcontainers suites
apps/web            React app; e2e/ holds the Playwright suite
packages/contracts  Zod request/response schemas and error codes shared by API and web
docs/               architecture, decisions, production readiness, requirements, AI usage
  evidence/         the pg-boss transactional-enqueue spike
```
