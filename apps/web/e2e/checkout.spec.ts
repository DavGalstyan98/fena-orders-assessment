import { addToBasket, expect, review, reviewSection, test, totalValue } from './support';

test.describe('customer validation and coupon eligibility', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await addToBasket(page, 'Wireless Headphones');
  });

  test('rejects an invalid or unknown email next to the field', async ({ page }) => {
    const email = page.getByLabel('Email address');
    await review(page, 'not-an-email');
    await expect(page.getByText('Enter a valid email address.')).toBeVisible();
    await expect(email).toBeFocused();
    await expect(email).toHaveAttribute('aria-invalid', 'true');

    await review(page, 'nobody@example.com');
    await expect(page.getByText('No customer account uses this email address.')).toBeVisible();
    await expect(email).toBeFocused();
    await expect(reviewSection(page)).toHaveCount(0);
  });

  test('matches the customer email case-insensitively', async ({ page }) => {
    await review(page, '  DANA.SMITH@example.COM ', 'elec5');
    await expect(reviewSection(page)).toBeVisible();
    await expect(reviewSection(page)).toContainText('ELEC5');
  });

  const ineligible = [
    ['alice@example.com', 'SPRING15', 'This coupon has expired.'],
    ['alice@example.com', 'ELEC15', 'This coupon code is not valid for this customer.'],
    ['dana.smith@example.com', 'OLDELEC', 'This coupon has expired.'],
    ['alice@example.com', 'BAD CODE!', 'Coupon codes contain 1–32 letters, digits, - or _.'],
  ] as const;
  for (const [email, code, message] of ineligible) {
    test(`explains why ${code} cannot be used by ${email}`, async ({ page }) => {
      await review(page, email, code);
      const coupon = page.getByLabel('Coupon code (optional)');
      await expect(page.getByText(message)).toBeVisible();
      await expect(coupon).toBeFocused();
      await expect(coupon).toHaveAttribute('aria-invalid', 'true');
      await expect(reviewSection(page)).toHaveCount(0);
    });
  }

  test('rejects a category coupon when no item is in that category', async ({ page }) => {
    await page.goto('/basket');
    await page.getByRole('button', { name: 'Remove Wireless Headphones' }).click();
    await addToBasket(page, 'Ceramic Mug');
    await review(page, 'dana.smith@example.com', 'ELEC5');
    await expect(
      page.getByText('This coupon does not apply to any item in your basket.'),
    ).toBeVisible();
  });
});

test.describe('pricing, VAT and category discounts', () => {
  test('GBP with UK VAT and a furniture-only discount', async ({ page }) => {
    await page.goto('/');
    await addToBasket(page, 'Bookshelf');
    await addToBasket(page, 'Wireless Headphones');
    await review(page, 'alice@example.com', 'furn20');
    const section = reviewSection(page);
    await expect(section).toBeVisible();
    const lines = section.getByRole('table');
    await expect(lines.getByRole('row', { name: /Bookshelf/ })).toContainText('−£16.00');
    await expect(lines.getByRole('row', { name: /Wireless Headphones/ })).not.toContainText('−£');
    expect(await totalValue(section, 'Subtotal excl. VAT')).toBe('£209.98');
    expect(await totalValue(section, 'Discount')).toBe('−£16.00');
    expect(await totalValue(section, 'VAT (20%)')).toBe('£38.80');
    expect(await totalValue(section, 'Total to pay')).toBe('£232.78');
  });

  test('EUR with Irish VAT and an electronics-only discount', async ({ page }) => {
    await page.goto('/');
    await addToBasket(page, 'Wireless Headphones');
    await addToBasket(page, 'Ceramic Mug');
    await review(page, 'siobhan@example.com', 'ELEC15');
    const section = reviewSection(page);
    await expect(section).toBeVisible();
    await expect(section.getByRole('row', { name: /Wireless Headphones/ })).toContainText(
      '−€22.50',
    );
    await expect(section.getByRole('row', { name: /Ceramic Mug/ })).not.toContainText('−€');
    expect(await totalValue(section, 'Subtotal excl. VAT')).toBe('€153.98');
    expect(await totalValue(section, 'Discount')).toBe('−€22.50');
    expect(await totalValue(section, 'VAT (23%)')).toBe('€30.24');
    expect(await totalValue(section, 'Total to pay')).toBe('€161.72');
    // The customer's currency becomes the browsing currency.
    await page.goto('/');
    await expect(page.getByRole('radio', { name: 'EUR' })).toBeChecked();
  });

  test('currency comes from the customer, VAT from the delivery country', async ({ page }) => {
    await page.goto('/');
    await addToBasket(page, 'Ceramic Mug');
    // Ben: delivers to GB but orders in EUR.
    await review(page, 'ben@example.com');
    const section = reviewSection(page);
    expect(await totalValue(section, 'VAT (20%)')).toBe('€0.80');
    expect(await totalValue(section, 'Total to pay')).toBe('€4.79');
  });

  test('withholds the total while an item is not sold in the customer currency', async ({
    page,
  }) => {
    await page.goto('/');
    await addToBasket(page, '27-inch 4K Monitor');
    await addToBasket(page, 'Ceramic Mug');
    await review(page, 'siobhan@example.com');
    const section = reviewSection(page);
    await expect(section.getByText('Some items cannot be ordered')).toBeVisible();
    await expect(section.getByRole('button', { name: 'Place order' })).toHaveCount(0);
    await section.getByRole('button', { name: 'Remove 27-inch 4K Monitor' }).click();
    await expect(section.getByRole('button', { name: 'Place order' })).toBeVisible();
    expect(await totalValue(section, 'Total to pay')).toBe('€4.91');
  });
});

test.describe('stale checkout review protection', () => {
  test('hides the review and the Place order button once inputs change', async ({ page }) => {
    await page.goto('/');
    await addToBasket(page, 'Bookshelf');
    await review(page, 'dana.smith@example.com');
    const section = reviewSection(page);
    await expect(section.getByRole('button', { name: 'Place order' })).toBeVisible();

    await page.getByLabel('Coupon code (optional)').fill('ELEC5');
    await expect(section).toHaveCount(0);
    await expect(page.getByText('Your details or basket changed.')).toBeVisible();

    await page.getByLabel('Coupon code (optional)').fill('');
    await expect(section).toBeVisible(); // identical request again: the review is current

    await page.getByLabel('Email address').fill('alice@example.com');
    await expect(section).toHaveCount(0);
    await page.getByRole('button', { name: 'Update review' }).click();
    await expect(section.getByRole('button', { name: 'Place order' })).toBeVisible();
  });

  test('placing fails safely when stock changed after the review', async ({
    page,
    request,
    db,
  }) => {
    await page.goto('/');
    await addToBasket(page, 'Oak Dining Table', 5);
    await review(page, 'dana.smith@example.com');
    await expect(reviewSection(page).getByRole('button', { name: 'Place order' })).toBeVisible();

    const danaOrders = () =>
      db.count(`SELECT count(*) AS n FROM orders WHERE customer_id = 'cus_006'`);
    const before = await danaOrders();

    // Someone else reserves one table between the review and Place order.
    const other = await request.post('/api/orders', {
      headers: { 'idempotency-key': crypto.randomUUID() },
      data: { email: 'charlie@example.com', items: [{ productId: 'prd_001', quantity: 1 }] },
    });
    expect(other.status()).toBe(201);
    const otherId = ((await other.json()) as { id: string }).id;

    await reviewSection(page).getByRole('button', { name: 'Place order' }).click();
    await expect(page.getByText('Your order was not placed')).toBeVisible();
    await expect(
      page.getByText('Some items no longer have enough stock. Please review your order again.'),
    ).toBeVisible();
    await expect(page).toHaveURL(/\/checkout$/);
    expect(await danaOrders()).toBe(before);

    // Release the other reservation so later specs see the seeded stock.
    await db.endPaymentWindow(otherId);
    await expect
      .poll(() => db.count(`SELECT in_stock AS n FROM products WHERE id = 'prd_001'`))
      .toBe(5);
  });
});
