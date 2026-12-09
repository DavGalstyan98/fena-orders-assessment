import { ApiError, type ClientErrorCode } from './api';

const MESSAGES: Partial<Record<ClientErrorCode, string>> = {
  CUSTOMER_NOT_FOUND: 'No customer account uses this email address.',
  UNSUPPORTED_DELIVERY_COUNTRY: 'We cannot deliver to this customer’s country.',
  COUPON_NOT_FOUND: 'This coupon code is not valid for this customer.',
  COUPON_EXPIRED: 'This coupon has expired.',
  COUPON_ALREADY_USED: 'This coupon has already been used.',
  COUPON_IN_USE:
    'This coupon is reserved by another unpaid order. Pay or let that order expire first.',
  COUPON_NOT_APPLICABLE: 'This coupon does not apply to any item in your basket.',
  PRODUCT_NOT_FOUND: 'Some items are no longer available. Please review your basket.',
  PRODUCT_NOT_AVAILABLE_IN_CURRENCY: 'Some items are not sold in your account’s currency.',
  INSUFFICIENT_STOCK: 'Some items no longer have enough stock. Please review your order again.',
  DUPLICATE_PRODUCT: 'The same product appears twice in your basket.',
  ORDER_NOT_FOUND: 'Order not found.',
  ORDER_ALREADY_PAID: 'This order has already been paid.',
  ORDER_EXPIRED: 'The payment window for this order has closed.',
  ORDER_REFUNDED: 'This order has been refunded.',
  ORDER_NOT_PAID: 'Only paid orders can be refunded.',
  REFUND_ALREADY_REQUESTED: 'A refund for this order is already in progress.',
  RATE_LIMITED: 'Too many requests. Please wait a moment and try again.',
  NETWORK_ERROR: 'Could not reach the server. Check your connection and try again.',
};

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    return (
      MESSAGES[error.code] ??
      (error.status >= 500 ? 'Something went wrong on our side. Please try again.' : error.message)
    );
  }
  return 'Something went wrong. Please try again.';
}

export const COUPON_ERRORS: readonly ClientErrorCode[] = [
  'COUPON_NOT_FOUND',
  'COUPON_EXPIRED',
  'COUPON_ALREADY_USED',
  'COUPON_IN_USE',
  'COUPON_NOT_APPLICABLE',
];
export const EMAIL_ERRORS: readonly ClientErrorCode[] = [
  'CUSTOMER_NOT_FOUND',
  'UNSUPPORTED_DELIVERY_COUNTRY',
];

export function codeOf(error: unknown): ClientErrorCode | null {
  return error instanceof ApiError ? error.code : null;
}
