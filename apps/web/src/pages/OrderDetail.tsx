import type { OrderDetail as Order, PaymentAttemptRequest } from '@fena/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router';

import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  formatDuration,
  LoadingRows,
  useSecondsLeft,
} from '../components/ui';
import { ApiError } from '../lib/api';
import { errorMessage } from '../lib/errors';
import { COUNTRY_NAMES, formatMoney, formatPercent } from '../lib/money';
import { queryKeys, useOrder, usePayment, useRefund } from '../lib/queries';
import {
  EMAIL_STATUS_LABELS,
  orderStatusBadge,
  orderStatusSentence,
  PAYMENT_FAILURE_TEXT,
  REFUND_FAILURE_TEXT,
  shortRef,
} from '../lib/status';

const dateTime = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const formatDate = (iso: string) => dateTime.format(new Date(iso));

function PaymentPanel({
  order,
  secondsLeft,
}: {
  readonly order: Order;
  readonly secondsLeft: number;
}) {
  const payment = usePayment(order.id);
  const [reason, setReason] = useState<'card_declined' | 'insufficient_funds'>('card_declined');
  const money = (minor: number) => formatMoney(minor, order.currency);
  const pay = (request: PaymentAttemptRequest) => {
    payment.submit(request);
  };
  const windowOpen = secondsLeft > 0;

  return (
    <section className="card" aria-labelledby="pay-heading">
      <h2 id="pay-heading">Payment</h2>
      <p className="countdown" aria-live="off">
        {windowOpen ? (
          <>
            Time left to pay: <strong className="mono">{formatDuration(secondsLeft)}</strong>
            <span className="muted"> (until {formatDate(order.expiresAt)})</span>
          </>
        ) : (
          <strong>The payment window has closed. Updating…</strong>
        )}
      </p>
      <p className="muted small">Payments are simulated. No real card is charged.</p>
      {payment.isError && (
        <Alert tone="danger" title="Payment was not processed">
          {errorMessage(payment.error)}
          {payment.error instanceof ApiError &&
            payment.error.outcomeUnknown &&
            ' Retrying is safe: you will not be charged twice.'}
        </Alert>
      )}
      {payment.data?.attempt.outcome === 'failed' && !payment.isPending && (
        <Alert tone="warning" title="Payment declined">
          {payment.data.attempt.failureReason
            ? `${PAYMENT_FAILURE_TEXT[payment.data.attempt.failureReason]}.`
            : 'The payment failed.'}{' '}
          You can try again.
        </Alert>
      )}
      <div className="actions wrap">
        <Button
          onClick={() => {
            pay({ outcome: 'succeeded' });
          }}
          busy={payment.isPending && payment.variables.outcome === 'succeeded'}
          disabled={!windowOpen || payment.isPending}
        >
          Pay {money(order.totals.totalMinor)} (simulated success)
        </Button>
      </div>
      <fieldset className="simulate-failure">
        <legend>Simulate a failed payment</legend>
        <label htmlFor="failure-reason">Failure reason</label>
        <select
          id="failure-reason"
          value={reason}
          onChange={(event) => {
            setReason(
              event.target.value === 'insufficient_funds' ? 'insufficient_funds' : 'card_declined',
            );
          }}
        >
          <option value="card_declined">Card declined</option>
          <option value="insufficient_funds">Insufficient funds</option>
        </select>
        <Button
          variant="secondary"
          onClick={() => {
            pay({ outcome: 'failed', failureReason: reason });
          }}
          busy={payment.isPending && payment.variables.outcome === 'failed'}
          disabled={!windowOpen || payment.isPending}
        >
          Simulate failed payment
        </Button>
      </fieldset>
    </section>
  );
}

function RefundPanel({ order }: { readonly order: Order }) {
  const refund = useRefund(order.id);
  const [confirming, setConfirming] = useState(false);
  const amount = formatMoney(order.totals.totalMinor, order.currency);
  const canRequest = order.availableActions.includes('requestRefund');
  const current = order.refund;
  if (!canRequest && !current) return null;

  return (
    <section className="card" aria-labelledby="refund-heading">
      <h2 id="refund-heading">Refund</h2>
      {current?.status === 'requested' && (
        <Alert tone="info" title="Refund processing">
          A full refund of {formatMoney(current.amountMinor, order.currency)} was requested on{' '}
          {formatDate(current.createdAt)}. This page updates automatically.
        </Alert>
      )}
      {current?.status === 'succeeded' && (
        <Alert tone="success" title="Refunded">
          {formatMoney(current.amountMinor, order.currency)} was refunded to the original payment
          method{current.completedAt ? ` on ${formatDate(current.completedAt)}` : ''}.
        </Alert>
      )}
      {current?.status === 'failed' && (
        <Alert tone="warning" title="The last refund attempt failed">
          {current.failureReason
            ? REFUND_FAILURE_TEXT[current.failureReason]
            : 'The refund failed.'}{' '}
          No money was refunded. You can request the refund again.
        </Alert>
      )}
      {refund.isError && (
        <Alert tone="danger" title="Refund not requested">
          {errorMessage(refund.error)}
        </Alert>
      )}
      {canRequest && (
        <>
          <p>Refunds are always for the full amount paid ({amount}).</p>
          <Button
            variant="secondary"
            onClick={() => {
              setConfirming(true);
            }}
          >
            Request full refund
          </Button>
        </>
      )}
      <ConfirmDialog
        open={confirming}
        title="Request a full refund?"
        confirmLabel={`Refund ${amount}`}
        busy={refund.isPending}
        onCancel={() => {
          setConfirming(false);
        }}
        onConfirm={() => {
          refund.submit(null, {
            onSuccess: () => {
              setConfirming(false);
            },
          });
        }}
      >
        <p>{amount} will be refunded to the original payment method. This cannot be undone.</p>
        {refund.isError && <p className="field-error">{errorMessage(refund.error)}</p>}
      </ConfirmDialog>
    </section>
  );
}

export function OrderDetail() {
  const { orderId = '' } = useParams();
  const location = useLocation();
  const client = useQueryClient();
  const order = useOrder(orderId);
  const awaiting = order.data?.orderStatus === 'awaiting_payment';
  const secondsLeft = useSecondsLeft(order.data?.expiresAt ?? new Date(0).toISOString(), awaiting);
  const placed = (location.state as { placed?: boolean } | null)?.placed === true;

  // When the deadline passes, fetch at once rather than waiting for the next poll.
  useEffect(() => {
    if (awaiting && secondsLeft === 0) {
      void client.invalidateQueries({ queryKey: queryKeys.order(orderId) });
    }
  }, [awaiting, secondsLeft, client, orderId]);

  if (order.isPending) return <LoadingRows label="Loading order…" />;
  // A failed first load replaces the page; a failed background refresh keeps the last data.
  if (order.isLoadingError) {
    const notFound = order.error instanceof ApiError && order.error.status === 404;
    return (
      <>
        <h1 tabIndex={-1}>{notFound ? 'Order not found' : 'Order could not be loaded'}</h1>
        <Alert
          tone={notFound ? 'info' : 'danger'}
          action={
            notFound ? (
              <Link to="/orders">Find your orders</Link>
            ) : (
              <Button variant="secondary" onClick={() => void order.refetch()}>
                Try again
              </Button>
            )
          }
        >
          {notFound ? 'Check the link, or look the order up by email.' : errorMessage(order.error)}
        </Alert>
      </>
    );
  }

  const o = order.data;
  const money = (minor: number) => formatMoney(minor, o.currency);
  const badge = orderStatusBadge(o);
  return (
    <>
      <div className="page-head">
        <h1 tabIndex={-1}>Order {shortRef(o.id)}</h1>
        <Badge tone={badge.tone}>{badge.label}</Badge>
      </div>
      {placed && o.orderStatus === 'awaiting_payment' && (
        <Alert tone="success">Order placed. Your items are reserved while you pay.</Alert>
      )}
      <p className="status-line" aria-live="polite">
        {orderStatusSentence(o)}
      </p>
      {order.isRefetchError && (
        <Alert tone="warning">Could not refresh the order. Showing the last known state.</Alert>
      )}

      <div className="two-col">
        <div className="stack">
          {o.availableActions.includes('pay') && (
            <PaymentPanel order={o} secondsLeft={secondsLeft} />
          )}
          {o.orderStatus === 'awaiting_payment' && !o.availableActions.includes('pay') && (
            <Alert tone="neutral" title="Payment window closed">
              This order can no longer be paid and will be cancelled shortly. Its items will be
              released.
            </Alert>
          )}
          {o.orderStatus === 'cancelled' && (
            <Alert tone="neutral" title="Payment window expired">
              Expired {o.expiredAt ? formatDate(o.expiredAt) : ''}. Items and any coupon were
              released.
            </Alert>
          )}
          <RefundPanel order={o} />

          <section className="card" aria-labelledby="items-heading">
            <h2 id="items-heading">Items</h2>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Item</th>
                    <th scope="col" className="num">
                      Qty
                    </th>
                    <th scope="col" className="num">
                      Unit excl. VAT
                    </th>
                    <th scope="col" className="num">
                      Discount
                    </th>
                    <th scope="col" className="num">
                      VAT
                    </th>
                    <th scope="col" className="num">
                      Total
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {o.lines.map((line) => (
                    <tr key={line.productId}>
                      <th scope="row">
                        {line.productName}
                        {line.backorderedQuantity > 0 && (
                          <span className="note block">
                            {line.backorderedQuantity} of {line.quantity} on backorder
                          </span>
                        )}
                      </th>
                      <td className="num">{line.quantity}</td>
                      <td className="num">{money(line.unitPriceMinor)}</td>
                      <td className="num">
                        {line.amounts.discountMinor > 0
                          ? `−${money(line.amounts.discountMinor)}`
                          : '—'}
                      </td>
                      <td className="num">{money(line.amounts.vatMinor)}</td>
                      <td className="num">{money(line.amounts.totalMinor)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <dl className="totals">
              <dt>Subtotal excl. VAT</dt>
              <dd>{money(o.totals.subtotalMinor)}</dd>
              {o.totals.discountMinor > 0 && (
                <>
                  <dt>
                    Discount
                    {o.coupon ? ` (${o.coupon.code}, ${formatPercent(o.coupon.discountBps)})` : ''}
                  </dt>
                  <dd>−{money(o.totals.discountMinor)}</dd>
                </>
              )}
              <dt>VAT ({formatPercent(o.vatRateBps)})</dt>
              <dd>{money(o.totals.vatMinor)}</dd>
              <dt className="grand">Total</dt>
              <dd className="grand">{money(o.totals.totalMinor)}</dd>
            </dl>
          </section>
        </div>

        <aside className="stack">
          <section className="card" aria-labelledby="details-heading">
            <h2 id="details-heading">Details</h2>
            <dl className="details">
              <dt>Customer</dt>
              <dd>
                {o.customer.name}
                <br />
                <span className="muted">{o.customer.maskedEmail}</span>
              </dd>
              <dt>Delivery country</dt>
              <dd>{COUNTRY_NAMES[o.deliveryCountry]}</dd>
              <dt>Currency</dt>
              <dd>{o.currency}</dd>
              <dt>Placed</dt>
              <dd>{formatDate(o.createdAt)}</dd>
              {o.paidAt && (
                <>
                  <dt>Paid</dt>
                  <dd>{formatDate(o.paidAt)}</dd>
                </>
              )}
              {o.refundedAt && (
                <>
                  <dt>Refunded</dt>
                  <dd>{formatDate(o.refundedAt)}</dd>
                </>
              )}
              <dt>Order ID</dt>
              <dd className="mono small">{o.id}</dd>
            </dl>
          </section>

          <section className="card" aria-labelledby="email-heading">
            <h2 id="email-heading">Confirmation email</h2>
            {o.confirmationEmail ? (
              <p aria-live="polite">
                <Badge
                  tone={
                    o.confirmationEmail.status === 'sent'
                      ? 'success'
                      : o.confirmationEmail.status === 'failed'
                        ? 'danger'
                        : 'info'
                  }
                >
                  {EMAIL_STATUS_LABELS[o.confirmationEmail.status]}
                </Badge>{' '}
                {o.confirmationEmail.sentAt
                  ? `to ${o.customer.maskedEmail} on ${formatDate(o.confirmationEmail.sentAt)}`
                  : `to ${o.customer.maskedEmail}`}
              </p>
            ) : (
              <p className="muted">Sent after payment.</p>
            )}
          </section>

          {o.paymentAttempts.length > 0 && (
            <section className="card" aria-labelledby="attempts-heading">
              <h2 id="attempts-heading">Payment attempts</h2>
              <ol className="attempts">
                {o.paymentAttempts.map((attempt) => (
                  <li key={attempt.id}>
                    <Badge tone={attempt.outcome === 'succeeded' ? 'success' : 'warning'}>
                      {attempt.outcome === 'succeeded' ? 'Succeeded' : 'Failed'}
                    </Badge>{' '}
                    {money(attempt.amountMinor)}
                    {attempt.failureReason && ` · ${PAYMENT_FAILURE_TEXT[attempt.failureReason]}`}
                    <span className="muted block small">{formatDate(attempt.createdAt)}</span>
                  </li>
                ))}
              </ol>
            </section>
          )}
        </aside>
      </div>
    </>
  );
}
