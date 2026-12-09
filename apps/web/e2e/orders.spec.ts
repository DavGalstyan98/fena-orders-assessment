import {
  addToBasket,
  expect,
  orderAs,
  orderIdFromUrl,
  pay,
  review,
  reviewSection,
  statusBadge,
  test,
  totalValue,
} from './support';

const emailStatus = (page: import('@playwright/test').Page) =>
  page.getByRole('region', { name: 'Confirmation email' });

test.describe('order lifecycle', () => {
  test('creates exactly one order on a double submission, then fails and succeeds payment', async ({
    page,
    db,
    mailpit,
  }) => {
    await page.goto('/');
    await addToBasket(page, 'Ceramic Mug', 2);
    await review(page, 'charlie@example.com');
    const before = await db.count(`SELECT count(*) AS n FROM orders WHERE customer_id = 'cus_005'`);

    await reviewSection(page).getByRole('button', { name: 'Place order' }).dblclick();
    await page.waitForURL(/\/orders\/[0-9a-f-]{36}$/);
    const orderId = orderIdFromUrl(page);
    expect(await db.count(`SELECT count(*) AS n FROM orders WHERE customer_id = 'cus_005'`)).toBe(
      before + 1,
    );
    await expect(statusBadge(page)).toHaveText('Awaiting payment');
    await expect(
      page.getByText('Order placed. Your items are reserved while you pay.'),
    ).toBeVisible();
    await expect(page.getByText(/^Time left to pay: (10:00|9:5\d)/)).toBeVisible();
    await expect(page.getByRole('link', { name: /^Basket/ })).not.toContainText(/\d/);

    // A failed payment keeps the order payable and says why.
    await page.getByLabel('Failure reason').selectOption('insufficient_funds');
    await page.getByRole('button', { name: 'Simulate failed payment' }).click();
    await expect(page.getByText('Insufficient funds. You can try again.')).toBeVisible();
    await expect(statusBadge(page)).toHaveText('Payment failed');

    // Double-clicking Pay charges once.
    await page.getByRole('button', { name: 'Pay £7.99 (simulated success)' }).dblclick();
    await expect(statusBadge(page)).toHaveText('Paid');
    expect(
      await db.count(
        `SELECT count(*) AS n FROM payment_attempts WHERE order_id = $1 AND outcome = 'succeeded'`,
        [orderId],
      ),
    ).toBe(1);
    const attempts = page.getByRole('region', { name: 'Payment attempts' });
    await expect(attempts.getByRole('listitem')).toHaveCount(2);
    await expect(attempts.getByRole('listitem').first()).toContainText('Insufficient funds');

    // The worker sends the confirmation email; the page picks it up without a reload.
    await expect(emailStatus(page).getByText('Sent', { exact: true })).toBeVisible();
    const messages = await mailpit.messagesTo('charlie@example.com');
    const confirmation = messages.find((m) =>
      m.Subject.includes(orderId.slice(0, 8).toUpperCase()),
    );
    expect(confirmation?.Subject).toContain('£7.99');
    const body = await mailpit.text(confirmation?.ID ?? '');
    expect(body).toContain('Ceramic Mug');
    expect(body).toContain('£7.99');
    expect(messages.filter((m) => m === confirmation)).toHaveLength(1);
  });

  test('expires an unpaid order automatically and releases its stock and coupon', async ({
    page,
    db,
  }) => {
    const stock = () => db.count(`SELECT in_stock AS n FROM products WHERE id = 'prd_004'`);
    const before = await stock();
    const orderId = await orderAs(page, 'ben@example.com', [['Bookshelf', 2]], 'WELCOME10');
    expect(await stock()).toBe(before - 2);

    // While the order holds the coupon, it cannot be used elsewhere.
    const other = await page.context().newPage();
    await other.goto('/');
    await addToBasket(other, 'Ceramic Mug');
    await review(other, 'ben@example.com', 'WELCOME10');
    await expect(
      other.getByText('This coupon is reserved by another unpaid order.', { exact: false }),
    ).toBeVisible();

    // The deadline passes; nobody touches the order page. The worker expires it.
    await db.endPaymentWindow(orderId);
    await expect
      .poll(() =>
        db.count(
          `SELECT count(*) AS n FROM orders
               WHERE id = $1 AND order_status = 'cancelled' AND payment_status = 'expired'`,
          [orderId],
        ),
      )
      .toBe(1);
    expect(await stock()).toBe(before);

    // The page that stayed open updates by itself.
    await expect(statusBadge(page)).toHaveText('Expired');
    await expect(
      page.getByText(
        'The payment window expired. The order was cancelled and its items were released.',
      ),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /simulated success/ })).toHaveCount(0);

    // The coupon is free again.
    await review(other, 'ben@example.com', 'WELCOME10');
    await expect(reviewSection(other)).toContainText('WELCOME10');
  });

  test('refunds a paid order in full exactly once', async ({ page, db, request }) => {
    const orderId = await orderAs(page, 'alice@example.com', [['Bookshelf', 1]], 'WELCOME10');
    await pay(page);
    const stockAfterPay = await db.count(`SELECT in_stock AS n FROM products WHERE id = 'prd_004'`);

    const refund = page.getByRole('region', { name: 'Refund' });
    await refund.getByRole('button', { name: 'Request full refund' }).click();
    const dialog = page.getByRole('dialog', { name: 'Request a full refund?' });
    await expect(dialog).toContainText('£86.39 will be refunded');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(refund.getByRole('button', { name: 'Request full refund' })).toBeFocused();

    await refund.getByRole('button', { name: 'Request full refund' }).click();
    await dialog.getByRole('button', { name: 'Refund £86.39' }).dblclick();
    await expect(statusBadge(page)).toHaveText('Refunded');
    await expect(
      refund.getByText('£86.39 was refunded to the original payment method'),
    ).toBeVisible();
    await expect(refund.getByRole('button', { name: 'Request full refund' })).toHaveCount(0);

    expect(await db.count(`SELECT count(*) AS n FROM refunds WHERE order_id = $1`, [orderId])).toBe(
      1,
    );
    expect(
      await db.count(
        `SELECT count(*) AS n FROM fake_provider_refunds f JOIN refunds r ON r.id = f.refund_id
                       WHERE r.order_id = $1 AND f.outcome = 'succeeded'`,
        [orderId],
      ),
    ).toBe(1);

    // A second request, e.g. from another tab or a replayed click, is refused.
    const again = await request.post(`/api/orders/${orderId}/refunds`, {
      headers: { 'idempotency-key': crypto.randomUUID() },
      data: {},
    });
    expect(again.status()).toBe(409);
    expect(((await again.json()) as { code: string }).code).toBe('ORDER_REFUNDED');

    // A refund does not restock items or give the coupon back.
    expect(await db.count(`SELECT in_stock AS n FROM products WHERE id = 'prd_004'`)).toBe(
      stockAfterPay,
    );
    await page.goto('/');
    await addToBasket(page, 'Ceramic Mug');
    await review(page, 'alice@example.com', 'WELCOME10');
    await expect(page.getByText('This coupon has already been used.')).toBeVisible();
  });

  test('a zero-total order can be completed', async ({ page, mailpit }) => {
    await orderAs(page, 'aoife@example.com', [['Ceramic Mug', 2]], 'FREE100');
    const totals = page.getByRole('region', { name: 'Items' });
    expect(await totalValue(totals, /^Total$/)).toBe('£0.00');
    await page.getByRole('button', { name: 'Pay £0.00 (simulated success)' }).click();
    await expect(statusBadge(page)).toHaveText('Paid');
    await expect(emailStatus(page).getByText('Sent', { exact: true })).toBeVisible();
    expect(await mailpit.messagesTo('aoife@example.com')).toHaveLength(1);
  });

  test('shows email delivery delays and recovers when SMTP comes back', async ({
    page,
    mailpit,
  }) => {
    await orderAs(page, 'siobhan@example.com', [['Ceramic Mug', 1]]);
    await mailpit.failRecipients(true);
    await page.getByRole('button', { name: /simulated success/ }).click();
    await expect(statusBadge(page)).toHaveText('Paid');
    await expect(emailStatus(page).getByText('Delayed, retrying', { exact: true })).toBeVisible();
    expect(await mailpit.messagesTo('siobhan@example.com')).toHaveLength(0);

    await mailpit.failRecipients(false);
    await expect(emailStatus(page).getByText('Sent', { exact: true })).toBeVisible();
    expect(await mailpit.messagesTo('siobhan@example.com')).toHaveLength(1);
  });
});

test.describe('order history', () => {
  test('lists a customer’s orders and never shows them under another email (UI-002)', async ({
    page,
  }) => {
    // Charlie and Alice have orders from the lifecycle specs; place one here so this spec
    // stands alone too.
    const orderId = await orderAs(page, 'charlie@example.com', [['Sticker', 3]]);
    await page.getByRole('link', { name: 'My orders' }).click();

    const email = page.getByLabel('Email address');
    await email.fill('charlie@example.com');
    await page.getByRole('button', { name: 'Show orders' }).click();
    const table = page.getByRole('table', { name: 'Orders for charlie@example.com' });
    const row = table.getByRole('row', { name: new RegExp(orderId.slice(0, 8), 'i') });
    await expect(row).toContainText('Awaiting payment');
    await expect(row).toContainText('£0.04');

    // Editing the field hides Charlie's orders until the new search is run.
    await email.fill('aoife@example.com');
    await expect(table).toHaveCount(0);
    await expect(
      page.getByText('Select “Show orders” to see the orders for this email address.'),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Show orders' }).click();
    await expect(page.getByRole('table', { name: 'Orders for aoife@example.com' })).toBeVisible();
    await expect(
      page.getByRole('table', { name: 'Orders for aoife@example.com' }),
    ).not.toContainText(orderId.slice(0, 8).toUpperCase());

    await email.fill('nobody-here@example.com');
    await page.getByRole('button', { name: 'Show orders' }).click();
    await expect(page.getByText('No customer account uses this email address.')).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);

    await email.fill('charlie@example.com');
    await page.getByRole('button', { name: 'Show orders' }).click();
    await table.getByRole('link', { name: orderId.slice(0, 8).toUpperCase() }).click();
    await expect(page).toHaveURL(new RegExp(`/orders/${orderId}$`));
  });
});
