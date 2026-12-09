/**
 * Order confirmation email, rendered only from the order's own snapshot columns (orders and
 * order_lines), never from products, customers, coupons or VAT tables, so later catalogue or
 * customer changes cannot alter what the email says about a completed purchase.
 */
import { asc, eq } from 'drizzle-orm';

import type { Executor } from '../../db/client.js';
import { orderLines, orders } from '../../db/schema.js';

export interface ConfirmationSnapshot {
  readonly orderId: string;
  readonly customerName: string;
  readonly customerEmail: string;
  readonly deliveryCountry: 'GB' | 'IE';
  readonly currency: 'GBP' | 'EUR';
  readonly vatRateBps: number;
  readonly couponCode: string | null;
  readonly couponDiscountBps: number | null;
  readonly paidAt: Date;
  readonly lines: readonly {
    readonly productName: string;
    readonly quantity: number;
    readonly backorderedQuantity: number;
    readonly unitPriceMinor: number;
    readonly lineTotalMinor: number;
  }[];
  readonly subtotalMinor: number;
  readonly discountMinor: number;
  readonly vatMinor: number;
  readonly totalMinor: number;
}

export interface RenderedEmail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

export async function loadConfirmationSnapshot(
  db: Executor,
  orderId: string,
): Promise<ConfirmationSnapshot> {
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) throw new Error(`order ${orderId} not found`);
  if (order.paidAt === null) throw new Error(`order ${orderId} has no payment time`);
  const lines = await db
    .select()
    .from(orderLines)
    .where(eq(orderLines.orderId, orderId))
    .orderBy(asc(orderLines.productName), asc(orderLines.productId));
  return {
    orderId: order.id,
    customerName: order.customerName,
    customerEmail: order.customerEmail,
    deliveryCountry: order.deliveryCountry,
    currency: order.currency,
    vatRateBps: order.vatRateBps,
    couponCode: order.couponCode,
    couponDiscountBps: order.couponDiscountBps,
    paidAt: order.paidAt,
    lines: lines.map((line) => ({
      productName: line.productName,
      quantity: line.quantity,
      backorderedQuantity: line.backorderedQuantity,
      unitPriceMinor: line.unitPriceMinor,
      lineTotalMinor: line.lineTotalMinor,
    })),
    subtotalMinor: order.subtotalMinor,
    discountMinor: order.discountMinor,
    vatMinor: order.vatMinor,
    totalMinor: order.totalMinor,
  };
}

const COUNTRY_NAMES = { GB: 'United Kingdom', IE: 'Ireland' } as const;

/** Display only. Both currencies have 2 minor digits; the integer is split, not divided. */
export function formatMoney(minor: number, currency: 'GBP' | 'EUR'): string {
  const symbol = currency === 'GBP' ? '£' : '€';
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  const major = Math.floor(abs / 100).toLocaleString('en-GB');
  return `${sign}${symbol}${major}.${String(abs % 100).padStart(2, '0')}`;
}

/** 2000 → "20%", 1250 → "12.5%". */
export function formatBps(bps: number): string {
  return `${String(bps / 100)}%`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderConfirmationEmail(s: ConfirmationSnapshot): RenderedEmail {
  const money = (minor: number) => formatMoney(minor, s.currency);
  const reference = s.orderId.slice(0, 8).toUpperCase();
  const paid = s.paidAt.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const discountLabel =
    s.couponCode !== null && s.couponDiscountBps !== null
      ? `Discount (${s.couponCode}, ${formatBps(s.couponDiscountBps)})`
      : 'Discount';
  const backorderNote = (line: ConfirmationSnapshot['lines'][number]) =>
    line.backorderedQuantity > 0
      ? `${String(line.backorderedQuantity)} of ${String(line.quantity)} on backorder, shipped when back in stock`
      : null;

  const totals: [string, string][] = [
    ['Subtotal (excl. VAT)', money(s.subtotalMinor)],
    ...(s.discountMinor > 0
      ? [[discountLabel, `-${money(s.discountMinor)}`] as [string, string]]
      : []),
    [`VAT (${formatBps(s.vatRateBps)})`, money(s.vatMinor)],
    ['Total paid', money(s.totalMinor)],
  ];

  const text = [
    `Hello ${s.customerName},`,
    '',
    `Thank you for your order. Your payment was received on ${paid}.`,
    '',
    `Order ${reference} (${s.orderId})`,
    `Delivery country: ${COUNTRY_NAMES[s.deliveryCountry]}`,
    '',
    ...s.lines.flatMap((line) => {
      const note = backorderNote(line);
      return [
        `${String(line.quantity)} × ${line.productName} @ ${money(line.unitPriceMinor)} excl. VAT = ${money(line.lineTotalMinor)} incl. VAT`,
        ...(note ? [`    (${note})`] : []),
      ];
    }),
    '',
    ...totals.map(([label, value]) => `${label}: ${value}`),
    '',
    'Prices are in ' + s.currency + '. VAT is charged on the price after discount.',
  ].join('\n');

  const row = (cells: string[], tag = 'td') =>
    `<tr>${cells.map((c, i) => `<${tag} style="padding:4px 8px;text-align:${i === 0 ? 'left' : 'right'}">${c}</${tag}>`).join('')}</tr>`;
  const html = `<!doctype html><html><body style="font-family:sans-serif;color:#222">
<p>Hello ${escapeHtml(s.customerName)},</p>
<p>Thank you for your order. Your payment was received on ${paid}.</p>
<p><strong>Order ${reference}</strong> (${s.orderId})<br>Delivery country: ${COUNTRY_NAMES[s.deliveryCountry]}</p>
<table style="border-collapse:collapse">
${row(['Item', 'Qty', 'Unit price (excl. VAT)', 'Total incl. VAT'], 'th')}
${s.lines
  .map((line) => {
    const note = backorderNote(line);
    return row([
      escapeHtml(line.productName) + (note ? `<br><small>${note}</small>` : ''),
      String(line.quantity),
      money(line.unitPriceMinor),
      money(line.lineTotalMinor),
    ]);
  })
  .join('\n')}
</table>
<table style="border-collapse:collapse;margin-top:12px">
${totals.map(([label, value]) => row([escapeHtml(label), value])).join('\n')}
</table>
<p>Prices are in ${s.currency}. VAT is charged on the price after discount.</p>
</body></html>`;

  return { subject: `Order ${reference} confirmed: ${money(s.totalMinor)}`, text, html };
}
