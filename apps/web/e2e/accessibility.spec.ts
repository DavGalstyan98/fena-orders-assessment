import {
  accessibilityViolations,
  addToBasket,
  expect,
  hasHorizontalOverflow,
  orderAs,
  review,
  reviewSection,
  test,
} from './support';

test.describe('accessibility and responsiveness', () => {
  test('every page passes automated WCAG 2.1 AA checks', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('article', { name: 'Standing Desk' })).toBeVisible();
    expect(await accessibilityViolations(page)).toEqual([]);

    await addToBasket(page, 'Ceramic Mug');
    await page.goto('/basket');
    await expect(page.getByRole('heading', { level: 1, name: 'Basket' })).toBeVisible();
    expect(await accessibilityViolations(page)).toEqual([]);

    await review(page, 'nobody@example.com', 'SPRING15'); // field error state
    await expect(page.getByText('No customer account uses this email address.')).toBeVisible();
    expect(await accessibilityViolations(page)).toEqual([]);

    await review(page, 'charlie@example.com');
    await expect(reviewSection(page)).toBeVisible();
    expect(await accessibilityViolations(page)).toEqual([]);

    await reviewSection(page).getByRole('button', { name: 'Place order' }).click();
    await expect(page.getByRole('region', { name: 'Payment' })).toBeVisible();
    expect(await accessibilityViolations(page)).toEqual([]);

    await page.getByRole('link', { name: 'My orders' }).click();
    await page.getByLabel('Email address').fill('charlie@example.com');
    await page.getByRole('button', { name: 'Show orders' }).click();
    await expect(page.getByRole('table', { name: 'Orders for charlie@example.com' })).toBeVisible();
    expect(await accessibilityViolations(page)).toEqual([]);

    await page.goto('/no-such-page');
    expect(await accessibilityViolations(page)).toEqual([]);
  });

  test('checkout and payment can be completed with the keyboard alone', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('article', { name: 'Ceramic Mug' })).toBeVisible();

    await page.keyboard.press('Tab');
    const skip = page.getByRole('link', { name: 'Skip to content' });
    await expect(skip).toBeFocused();
    await page.keyboard.press('Enter');

    // Reach the mug's quantity field by tabbing, set 2, add with Enter.
    const quantity = page.getByLabel('Quantity of Ceramic Mug');
    for (
      let i = 0;
      i < 80 && !(await quantity.evaluate((el) => el === document.activeElement));
      i++
    ) {
      await page.keyboard.press('Tab');
    }
    await expect(quantity).toBeFocused();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('2');
    await page.keyboard.press('Tab');
    await expect(
      page
        .getByRole('article', { name: 'Ceramic Mug' })
        .getByRole('button', { name: 'Add to basket' }),
    ).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Added 2 × Ceramic Mug to your basket.')).toBeVisible();

    await page.goto('/checkout');
    await page.getByLabel('Email address').focus();
    await page.keyboard.type('dana.smith@example.com');
    await page.keyboard.press('Enter'); // submits the form
    const place = reviewSection(page).getByRole('button', { name: 'Place order' });
    await expect(place).toBeVisible();
    await place.focus();
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/orders\//);
    // Focus moves to the new page's heading for screen readers.
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();

    const payButton = page.getByRole('button', { name: /simulated success/ });
    await payButton.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.page-head .badge')).toHaveText('Paid');
  });

  test('pages fit a 375px phone screen without sideways scrolling', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/');
    await expect(page.getByRole('article', { name: 'Standing Desk' })).toBeVisible();
    expect(await hasHorizontalOverflow(page)).toBe(false);

    await addToBasket(page, 'Wireless Headphones');
    await page.goto('/basket');
    await expect(page.getByRole('heading', { level: 1, name: 'Basket' })).toBeVisible();
    expect(await hasHorizontalOverflow(page)).toBe(false);

    await review(page, 'siobhan@example.com', 'ELEC15');
    await expect(reviewSection(page)).toBeVisible();
    expect(await hasHorizontalOverflow(page)).toBe(false);

    const orderId = await orderAs(page, 'charlie@example.com', [['Ceramic Mug', 1]]);
    await expect(page.getByRole('region', { name: 'Payment' })).toBeVisible();
    expect(await hasHorizontalOverflow(page)).toBe(false);

    await page.goto('/orders');
    await page.getByLabel('Email address').fill('charlie@example.com');
    await page.getByRole('button', { name: 'Show orders' }).click();
    await expect(page.getByRole('link', { name: orderId.slice(0, 8).toUpperCase() })).toBeVisible();
    expect(await hasHorizontalOverflow(page)).toBe(false);
  });
});
