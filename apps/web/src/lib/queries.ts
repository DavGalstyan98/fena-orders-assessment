import {
  type OrderDetail,
  orderDetailSchema,
  orderSearchResponseSchema,
  type PaymentAttemptRequest,
  paymentAttemptResponseSchema,
  productListSchema,
  type QuoteRequest,
  quoteResponseSchema,
  refundResponseSchema,
} from '@fena/contracts';
import {
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useRef } from 'react';

import { api, ApiError } from './api';
import { IntentKey } from './idempotency';

export const queryKeys = {
  products: ['products'] as const,
  order: (id: string) => ['order', id] as const,
  orders: (email: string) => ['orders', email] as const,
};

/** GETs retry twice on network/5xx errors, never on a 4xx answer. Mutations never auto-retry. */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && !error.outcomeUnknown) return false;
  return failureCount < 2;
}

export function useProducts() {
  return useQuery({
    queryKey: queryKeys.products,
    queryFn: () => api('/products', { schema: productListSchema }),
    select: (data) => data.products,
    staleTime: 30_000,
  });
}

/** Poll while the server may still change the order on its own (expiry, refund, email). */
export function shouldPoll(
  order: Pick<OrderDetail, 'orderStatus' | 'refund' | 'confirmationEmail'> | undefined,
): boolean {
  if (!order) return false;
  return (
    order.orderStatus === 'awaiting_payment' ||
    order.refund?.status === 'requested' ||
    order.confirmationEmail?.status === 'pending' ||
    order.confirmationEmail?.status === 'retrying'
  );
}

export const POLL_INTERVAL_MS = 3_000;

export function useOrder(orderId: string) {
  return useQuery({
    queryKey: queryKeys.order(orderId),
    queryFn: () => api(`/orders/${orderId}`, { schema: orderDetailSchema }),
    refetchInterval: (query) => (shouldPoll(query.state.data) ? POLL_INTERVAL_MS : false),
  });
}

export function useOrderSearch(email: string | null) {
  return useInfiniteQuery({
    queryKey: queryKeys.orders(email ?? ''),
    enabled: email !== null,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api('/orders/search', {
        method: 'POST',
        body: { email, limit: 20, ...(pageParam ? { cursor: pageParam } : {}) },
        schema: orderSearchResponseSchema,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

export function useQuote() {
  return useMutation({
    mutationFn: (request: QuoteRequest) =>
      api('/quotes', { method: 'POST', body: request, schema: quoteResponseSchema }),
  });
}

/**
 * A mutation with a stable idempotency key per intent (see IntentKey), and a guard against a
 * second submission while one is in flight.
 */
function useIntentMutation<TPayload, TResult>(
  send: (payload: TPayload, key: string) => Promise<TResult>,
  onSuccess: (result: TResult, client: QueryClient) => void,
) {
  const client = useQueryClient();
  const intent = useRef(new IntentKey());
  const mutation = useMutation({
    mutationFn: async (payload: TPayload) => {
      const key = intent.current.keyFor(payload);
      try {
        const result = await send(payload, key);
        intent.current.settle();
        return result;
      } catch (error: unknown) {
        intent.current.settle(error);
        throw error;
      }
    },
    onSuccess: (result) => {
      onSuccess(result, client);
    },
  });
  return {
    ...mutation,
    /** Ignored while a submission is in flight (double click, Enter twice). */
    submit: (payload: TPayload, callbacks?: { onSuccess?: (result: TResult) => void }) => {
      if (mutation.isPending) return;
      const onSuccess = callbacks?.onSuccess;
      if (onSuccess) mutation.mutate(payload, { onSuccess });
      else mutation.mutate(payload);
    },
  };
}

export function usePlaceOrder() {
  return useIntentMutation(
    (request: QuoteRequest, key: string) =>
      api('/orders', {
        method: 'POST',
        body: request,
        idempotencyKey: key,
        schema: orderDetailSchema,
      }),
    (order, client) => {
      client.setQueryData(queryKeys.order(order.id), order);
    },
  );
}

export function usePayment(orderId: string) {
  return useIntentMutation(
    (request: PaymentAttemptRequest, key: string) =>
      api(`/orders/${orderId}/payment-attempts`, {
        method: 'POST',
        body: request,
        idempotencyKey: key,
        schema: paymentAttemptResponseSchema,
      }),
    (result, client) => {
      client.setQueryData(queryKeys.order(orderId), result.order);
    },
  );
}

export function useRefund(orderId: string) {
  return useIntentMutation(
    (_: null, key: string) =>
      api(`/orders/${orderId}/refunds`, {
        method: 'POST',
        body: {},
        idempotencyKey: key,
        schema: refundResponseSchema,
      }),
    (result, client) => {
      client.setQueryData(queryKeys.order(orderId), result.order);
    },
  );
}
