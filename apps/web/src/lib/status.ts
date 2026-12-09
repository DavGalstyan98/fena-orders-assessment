import { emailSchema, type OrderDetail, type OrderSummary } from '@fena/contracts';

export type Tone = 'info' | 'success' | 'warning' | 'danger' | 'neutral';

export function orderStatusBadge(order: Pick<OrderSummary, 'orderStatus' | 'paymentStatus'>): {
  label: string;
  tone: Tone;
} {
  switch (order.orderStatus) {
    case 'awaiting_payment':
      return order.paymentStatus === 'failed'
        ? { label: 'Payment failed', tone: 'warning' }
        : { label: 'Awaiting payment', tone: 'info' };
    case 'confirmed':
      return { label: 'Paid', tone: 'success' };
    case 'cancelled':
      return { label: 'Expired', tone: 'neutral' };
    case 'refunded':
      return { label: 'Refunded', tone: 'neutral' };
  }
}

/** One-sentence explanation of where the order stands, announced to screen readers on change. */
export function orderStatusSentence(order: OrderDetail): string {
  switch (order.orderStatus) {
    case 'awaiting_payment':
      if (!order.availableActions.includes('pay')) return 'The payment window has closed.';
      return order.paymentStatus === 'failed'
        ? 'The last payment attempt failed. You can try again before the payment window closes.'
        : 'Your order is reserved. Complete payment before the payment window closes.';
    case 'confirmed':
      return order.refund?.status === 'requested'
        ? 'Payment received. Your refund is being processed.'
        : 'Payment received. Your order is confirmed.';
    case 'cancelled':
      return 'The payment window expired. The order was cancelled and its items were released.';
    case 'refunded':
      return 'This order was refunded in full.';
  }
}

export const EMAIL_STATUS_LABELS = {
  pending: 'Sending',
  retrying: 'Delayed, retrying',
  sent: 'Sent',
  failed: 'Could not be sent',
} as const;

export const REFUND_FAILURE_TEXT = {
  provider_declined: 'The payment provider declined the refund.',
  provider_unavailable: 'The payment provider could not be reached.',
} as const;

export const PAYMENT_FAILURE_TEXT = {
  card_declined: 'Card declined',
  insufficient_funds: 'Insufficient funds',
} as const;

export const shortRef = (id: string): string => id.slice(0, 8).toUpperCase();

/**
 * The email whose results may be shown: only the searched one, and only while the field still
 * holds it (after normalisation). Results must never sit under a different, edited address.
 */
export function resultsEmail(input: string, searched: string | null): string | null {
  if (searched === null) return null;
  const parsed = emailSchema.safeParse(input);
  return parsed.success && parsed.data === searched ? searched : null;
}
