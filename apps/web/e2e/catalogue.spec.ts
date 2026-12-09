import { addToBasket, expect, hasHorizontalOverflow, product, test } from './support';

test.describe('catalogue, stock limits and backorders', () => {
  test('shows availability, backorder and pricing per currency', async ({ page }) => {
    await page.goto('/');
    await expect(product(page, 'Oak Dining Table').getByText('In stock')).toBeVisible();
    await expect(product(page, 'Desk Lamp').getByText('Out of stock')).toBeVisible();
    await expect(product(page, 'Desk Lamp').getByText('Currently unavailable.')).toBeVisible();
    const desk = product(page, 'Standing Desk');
    await expect(desk.getByText('Available on backorder')).toBeVisible();
    await expect(desk.getByText('Ships when back in stock. Payment is taken now.')).toBeVisible();
    await expect(desk.getByText('£399.00')).toBeVisible();
    await expect(product(page, '27-inch 4K Monitor').getByText('£329.99')).toBeVisible();
    await expect(product(page, 'USB-C Travel Adapter').getByText('Not sold in GBP')).toBeVisible();

    await page.getByRole('radio', { name: 'EUR' }).check();
    await expect(desk.getByText('€459.00')).toBeVisible();
    await expect(product(page, '27-inch 4K Monitor').getByText('Not sold in EUR')).toBeVisible();
    await expect(product(page, 'USB-C Travel Adapter').getByText('€24.99')).toBeVisible();
  });

  test('never lets the basket exceed available stock', async ({ page }) => {
    await page.goto('/');
    const chair = product(page, 'Ergonomic Office Chair');
    await addToBasket(page, 'Ergonomic Office Chair', 1);
    await expect(chair.getByText('Maximum quantity (1) is in your basket.')).toBeVisible();
    await expect(chair.getByRole('button', { name: 'Add to basket' })).toBeDisabled();

    // Typing more than the stock is clamped to what is left.
    const table = product(page, 'Oak Dining Table');
    await table.getByLabel('Quantity of Oak Dining Table').fill('9');
    await expect(table.getByLabel('Quantity of Oak Dining Table')).toHaveValue('5');
    await table.getByRole('button', { name: 'Add to basket' }).click();
    await expect(table.getByText('Maximum quantity (5) is in your basket.')).toBeVisible();

    await page.getByRole('link', { name: /^Basket/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Basket' })).toBeVisible();
    await expect(
      page.getByRole('listitem').filter({ hasText: 'Oak Dining Table' }).getByLabel('Quantity'),
    ).toHaveValue('5');
  });

  // UI-001: the long backorder badge must stay inside its card at every width.
  for (const width of [320, 375, 768, 1024, 1280]) {
    test(`badges stay inside product cards at ${String(width)}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/');
      await expect(product(page, 'Standing Desk')).toBeVisible();
      const escaped = await page.$$eval('article.product', (cards) =>
        cards.flatMap((card) => {
          const box = card.getBoundingClientRect();
          return [...card.querySelectorAll('.badge, h2')]
            .filter((el) => {
              const r = el.getBoundingClientRect();
              return (
                r.left < box.left - 0.5 ||
                r.right > box.right + 0.5 ||
                el.scrollWidth > el.clientWidth + 1
              );
            })
            .map((el) => el.textContent);
        }),
      );
      expect(escaped).toEqual([]);
      expect(await hasHorizontalOverflow(page)).toBe(false);
    });
  }
});
