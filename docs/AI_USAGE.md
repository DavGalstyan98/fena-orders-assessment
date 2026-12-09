# AI-assisted development

## Tools and roles

- **Claude Code** (Anthropic's coding agent, Claude Opus model) generated the implementation,
  tests, migrations, seed data and documentation. It also researched library behaviour, ran
  the commands and quality gates, and reported the results.
- **ChatGPT** was an additional review and advisory tool: a second opinion on the
  architecture, engineering decisions, Claude Code's implementation reports, edge cases and
  the testing strategy.
- **My role:** defining the engineering and testing standards, directing the scope and order of
  the work, reviewing proposals and reports, approving or rejecting decisions, challenging
  assumptions, and testing the application manually. I did not write the code by hand.

## Process

The work started with requirements analysis and design: a requirements matrix, business rules,
state machines, a test plan and a phased plan, with no code until I had approved them.
Implementation then ran in phases (schema, pricing, orders, payments and expiry, email,
refunds, frontend, end-to-end tests, documentation). Each phase ended with a report covering
what was built, test results with the exact commands, deviations and risks, and stopped until
I approved it. Two of the standing rules I set:

> Ensure the tests would actually fail if the relevant business invariant were broken.

> Never claim that something works unless it has actually been verified.

## Examples

**Transactional queue verification.** The design relies on jobs being enqueued in the same
database transaction as the order change. I asked for this to be proven, not assumed:

> Do not assume transactional guarantees without verifying them. If direct integration is not
> reliable, propose a simple transactional outbox alternative.

Claude Code read pg-boss's source, ran a spike against PostgreSQL
([evidence](evidence/pgboss-drizzle-tx-spike.mjs)) and turned it into a permanent integration
test. The same research found that the newest TypeScript major was not yet supported by
typescript-eslint, so the project uses TypeScript 6.0.

**Refund consistency.** Reviewing the refund phase, I raised a gap in how exhausted retries
were handled:

> If the provider outcome is unknown or a request may still be in flight, the refund must not
> become eligible for a new refund request until the original outcome is confirmed.

The first version treated "no provider record yet" as a failure, so a late success at the
provider could have led to a second refund. The handler was redesigned to void the idempotency
key at the provider before recording any outcome, with deterministic tests that hold a
provider call in flight.

**Mutation testing.** Important tests were checked by breaking the code on purpose: removing
the notification row lock, the email send deadline or the refund in-progress guard, raising
worker concurrency, and reverting UI fixes. Each test was confirmed to fail before the code
was restored. Claude Code's own statements were checked in the same spirit; for example, its
first estimate of the email retry span was wrong and was corrected after reading pg-boss's
retry SQL.

**Manual UI testing.** Claude Code guided me through starting the application with clean
data. I tested the main flows in the browser and found two issues the automated checks had
missed:

- UI-001: the "Available on backorder" badge overflowed its product card at some widths.
- UI-002: on "My orders", the previous results stayed on screen after I edited the email
  address, so they appeared to belong to the new address.

Both were fixed with regression tests that fail without the fix. The end-to-end suite added
afterwards found a third browser-only issue: on first load, focus skipped the "Skip to
content" link.
