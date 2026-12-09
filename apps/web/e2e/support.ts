import AxeBuilder from '@axe-core/playwright';
import { test as base, expect, type Locator, type Page } from '@playwright/test';
import pg from 'pg';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set: run the suite through playwright.config.ts`);
  return value;
}

export interface MailpitMessage {
  readonly ID: string;
  readonly Subject: string;
  readonly To: readonly { Address: string }[];
}

export class Mailpit {
  constructor(private readonly api: string) {}

  private async json<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(this.api + path, init);
    if (!response.ok) throw new Error(`Mailpit ${path}: ${String(response.status)}`);
    return (await response.json()) as T;
  }

  async messagesTo(address: string): Promise<MailpitMessage[]> {
    const { messages } = await this.json<{ messages: MailpitMessage[] }>('/messages?limit=500');
    return messages.filter((message) => message.To.some((to) => to.Address === address));
  }

  async text(id: string): Promise<string> {
    return (await this.json<{ Text: string }>(`/message/${id}`)).Text;
  }

  /** Makes SMTP reject every recipient with a temporary 451 error (or stop doing so). */
  async failRecipients(enabled: boolean): Promise<void> {
    await this.json('/chaos', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Recipient: { ErrorCode: 451, Probability: enabled ? 100 : 0 } }),
    });
  }
}

/** Direct database access, used only to assert outcomes and to move a deadline into the past. */
export class Db {
  constructor(private readonly pool: pg.Pool) {}

  async query<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.pool.query<T>(sql, params)).rows;
  }

  async count(sql: string, params: unknown[] = []): Promise<number> {
    const rows = await this.query<{ n: string }>(sql, params);
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * Simulates the passage of the payment window: the deadline and the scheduled expiry job are
   * moved to now. Nothing else is touched: the worker must notice and expire the order itself.
   */
  async endPaymentWindow(orderId: string): Promise<void> {
    await this.pool.query(`UPDATE orders SET expires_at = now() WHERE id = $1`, [orderId]);
    await this.pool.query(
      `UPDATE pgboss.job SET start_after = now()
        WHERE name = 'order.expire' AND data->>'orderId' = $1 AND state = 'created'`,
      [orderId],
    );
  }
}

export const test = base.extend<{ db: Db; mailpit: Mailpit }, { pool: pg.Pool }>({
  baseURL: async ({}, use) => {
    await use(required('E2E_BASE_URL'));
  },
  pool: [
    async ({}, use) => {
      const pool = new pg.Pool({ connectionString: required('E2E_DATABASE_URL'), max: 2 });
      await use(pool);
      await pool.end();
    },
    { scope: 'worker' },
  ],
  db: async ({ pool }, use) => {
    await use(new Db(pool));
  },
  mailpit: async ({}, use) => {
    const mailpit = new Mailpit(required('E2E_MAILPIT_API'));
    await use(mailpit);
    await mailpit.failRecipients(false);
  },
});

export { expect };

export const product = (page: Page, name: string): Locator =>
  page.getByRole('article', { name, exact: true });

export async function addToBasket(page: Page, name: string, quantity = 1): Promise<void> {
  if (!page.url().endsWith('/')) await page.goto('/');
  const card = product(page, name);
  await card.getByLabel(`Quantity of ${name}`).fill(String(quantity));
  await card.getByRole('button', { name: 'Add to basket' }).click();
  // Either the confirmation, or (when this filled the stock) the maximum-reached note.
  const done = new RegExp(
    `^(Added ${String(quantity)} × ${name} to your basket\\.|Maximum quantity \\(\\d+\\) is in your basket\\.)$`,
  );
  await expect(card.getByText(done)).toBeVisible();
}

export async function review(page: Page, email: string, coupon = ''): Promise<void> {
  await page.goto('/checkout');
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Coupon code (optional)').fill(coupon);
  await page.getByRole('button', { name: /^(Review order|Update review)$/ }).click();
}

export const reviewSection = (page: Page): Locator =>
  page.getByRole('region', { name: 'Review your order' });

/** Reads a total from the review's or order page's definition list, e.g. "Total to pay". */
export async function totalValue(scope: Locator, term: string | RegExp): Promise<string> {
  const dt = scope.locator('dt').filter({ hasText: term });
  return (await dt.locator('xpath=following-sibling::dd[1]').innerText()).trim();
}

/** Places the reviewed order and returns its id from the order page URL. */
export async function placeOrder(page: Page): Promise<string> {
  await reviewSection(page).getByRole('button', { name: 'Place order' }).click();
  await page.waitForURL(/\/orders\/[0-9a-f-]{36}$/);
  return orderIdFromUrl(page);
}

export function orderIdFromUrl(page: Page): string {
  const id = /\/orders\/([0-9a-f-]{36})$/.exec(page.url())?.[1];
  if (!id) throw new Error(`not an order page: ${page.url()}`);
  return id;
}

export async function orderAs(
  page: Page,
  email: string,
  items: readonly [string, number][],
  coupon = '',
): Promise<string> {
  await page.goto('/');
  for (const [name, quantity] of items) await addToBasket(page, name, quantity);
  await review(page, email, coupon);
  await expect(reviewSection(page)).toBeVisible();
  return placeOrder(page);
}

export async function pay(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Pay .* \(simulated success\)$/ }).click();
  await expect(statusBadge(page)).toHaveText('Paid');
}

export const statusBadge = (page: Page): Locator => page.locator('.page-head .badge').first();

/** WCAG 2.1 A/AA checks; returns violations as readable strings so failures say what broke. */
export async function accessibilityViolations(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  return results.violations.map(
    (v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`,
  );
}

/** True when the page scrolls sideways at the current viewport width. */
export async function hasHorizontalOverflow(page: Page): Promise<boolean> {
  return page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
}
