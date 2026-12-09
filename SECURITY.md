# Security

Authentication is out of scope for this assessment. This file states what that means for the
Orders module as built, so the behaviour is not mistaken for access control, then lists the
other controls in place and what production requires.

## Email lookup is identification, not authentication

Checkout and "My orders" find the customer by the email address typed into the form. **Knowing
an email address is not proof of owning it.** Nothing in this module verifies that the person
making a request is the customer whose email they entered. Specifically:

| Anyone who knows (or guesses)… | …can                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------- |
| a customer's email             | place orders for that customer, using that customer's coupons and delivery country      |
| a customer's email             | list that customer's orders (`POST /api/orders/search`)                                 |
| an order ID (a random UUID)    | view that order, pay for it (simulated) and request its full refund                     |
| any email                      | learn whether it belongs to a customer (`CUSTOMER_NOT_FOUND`), i.e. enumerate customers |

## What limits the exposure today

- Order IDs are random version-4 UUIDs (122 random bits); they cannot be enumerated.
- Order responses mask the customer's email (`a***@example.com`). The order list returns no
  name, email or address, only order IDs, dates, statuses and totals.
- Emails are sent only in request bodies, never in URLs, so they do not reach access logs or
  browser history. Request bodies and email fields are redacted from application logs.
- Coupons belong to one customer; another customer's code gets the same response as an unknown
  code, so codes cannot be probed across accounts.
- Every price, discount and total is computed on the server from the database; the API rejects
  client-supplied prices.

## Rate limiting and its limits

Every `/api` route is rate limited per client IP with `@fastify/rate-limit`
(`RATE_LIMIT_MAX` requests per `RATE_LIMIT_WINDOW_SECONDS`, default 300 per 60 s, generous
enough for local development and the order page's polling). Excess requests get
`429 RATE_LIMITED` with a `Retry-After` header. Health checks are not limited.

The counters are kept **in memory in each API process**. That is deliberate (no Redis just for
this), and it means:

- With N API instances behind a load balancer, a client can make up to N × the limit, and the
  effective limit depends on how requests are balanced.
- Counters reset when a process restarts or deploys.
- Limits are per IP only: clients behind one NAT share a budget, and an attacker with many
  IPs is not slowed down. It is a brake on casual abuse, not protection against a
  determined attacker.
- `trustProxy` is off, so behind a proxy every request would appear to come from the proxy.
  It must be enabled for the real proxy addresses before deploying behind one.

Production: enforce limits at the edge (load balancer / WAF / API gateway) or in a shared store,
and add per-customer limits once customers are authenticated.

## Other controls in place

Strict Zod validation of every request (unknown fields rejected, 64 KB body limit);
response schemas that serialise only declared fields; parameterised SQL only; database
constraints on every invariant; masked emails in order responses; personal data redacted from
logs; dev tools that the config refuses to enable in production; secrets only in environment
variables.

## What production requires

- Customer authentication (session or OIDC) before checkout, with every order read and action
  authorised by `order.customer_id = session.customer_id`; "My orders" becomes `GET /me/orders`.
- Until then, at least a verified-email step (magic link) before an order can be placed.
- Rate limits at the edge and per customer, bot protection on checkout, and a cap on unpaid
  orders per customer.
- Security headers (HSTS, CSP for the web app) at the CDN or via `@fastify/helmet`; none are
  set today. CORS is not configured because the web app is served from the same origin.
- `trustProxy` set for the real load balancer addresses (it is off, so behind a proxy every
  client would share one rate-limit budget).
- Least-privilege database role for the app (no DDL); migrations run with a separate role.
- Secrets manager instead of `.env`; TLS everywhere.
- Data retention and erasure procedures for orders and logs (GDPR).
