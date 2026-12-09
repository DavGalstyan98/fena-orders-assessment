import {
  couponCodeSchema,
  emailSchema,
  type QuoteLine,
  type QuoteRequest,
  type QuoteResponse,
} from '@fena/contracts';
import { useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';

import { Alert, Button, Field } from '../components/ui';
import { codeOf, COUPON_ERRORS, EMAIL_ERRORS, errorMessage } from '../lib/errors';
import { COUNTRY_NAMES, formatMoney, formatPercent } from '../lib/money';
import { usePlaceOrder, useQuote } from '../lib/queries';
import { rememberedEmail, useStore } from '../lib/store';

interface Quoted {
  readonly requestKey: string;
  readonly request: QuoteRequest;
  readonly quote: QuoteResponse;
}

function unavailableText(line: QuoteLine, currency: string): string | null {
  const reason = line.unavailableReason;
  if (!reason) return null;
  return reason.code === 'NOT_PRICED_IN_CURRENCY'
    ? `Not sold in ${currency}. Remove it to continue.`
    : reason.available === 0
      ? 'Out of stock. Remove it to continue.'
      : `Only ${String(reason.available)} available. Reduce the quantity or remove it.`;
}

function Review({
  quoted,
  onRemove,
  onPlace,
  placing,
}: {
  readonly quoted: Quoted;
  readonly onRemove: (productId: string) => void;
  readonly onPlace: () => void;
  readonly placing: boolean;
}) {
  const { quote } = quoted;
  const money = (minor: number) => formatMoney(minor, quote.currency);
  return (
    <section className="card review" aria-labelledby="review-heading">
      <h2 id="review-heading">Review your order</h2>
      <p>
        Prices in <strong>{quote.currency}</strong> (your account currency), delivered to{' '}
        <strong>{COUNTRY_NAMES[quote.deliveryCountry]}</strong>, VAT{' '}
        {formatPercent(quote.vatRateBps)}.
        {quote.coupon && (
          <>
            {' '}
            Coupon <strong>{quote.coupon.code}</strong>: {formatPercent(quote.coupon.discountBps)}{' '}
            off
            {quote.coupon.category ? ` ${quote.coupon.category} items` : ''}.
          </>
        )}
      </p>
      <div className="table-wrap">
        <table>
          <caption className="visually-hidden">Order lines</caption>
          <thead>
            <tr>
              <th scope="col">Item</th>
              <th scope="col" className="num">
                Qty
              </th>
              <th scope="col" className="num">
                Unit price excl. VAT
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
            {quote.lines.map((line) => {
              const problem = unavailableText(line, quote.currency);
              return (
                <tr key={line.productId} className={problem ? 'row-problem' : undefined}>
                  <th scope="row">
                    {line.name}
                    {line.backorderedQuantity > 0 && (
                      <span className="note block">
                        {line.backorderedQuantity} of {line.quantity} on backorder
                      </span>
                    )}
                    {problem && (
                      <span className="field-error block">
                        {problem}{' '}
                        <Button
                          variant="link"
                          onClick={() => {
                            onRemove(line.productId);
                          }}
                        >
                          Remove {line.name}
                        </Button>
                      </span>
                    )}
                  </th>
                  <td className="num">{line.quantity}</td>
                  <td className="num">
                    {line.unitPriceMinor === null ? '—' : money(line.unitPriceMinor)}
                  </td>
                  <td className="num">
                    {line.amounts && line.amounts.discountMinor > 0
                      ? `−${money(line.amounts.discountMinor)}`
                      : '—'}
                  </td>
                  <td className="num">{line.amounts ? money(line.amounts.vatMinor) : '—'}</td>
                  <td className="num">{line.amounts ? money(line.amounts.totalMinor) : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {quote.canPlaceOrder ? (
        <>
          <dl className="totals">
            <dt>Subtotal excl. VAT</dt>
            <dd>{money(quote.totals.subtotalMinor)}</dd>
            {quote.totals.discountMinor > 0 && (
              <>
                <dt>Discount</dt>
                <dd>−{money(quote.totals.discountMinor)}</dd>
              </>
            )}
            <dt>VAT ({formatPercent(quote.vatRateBps)})</dt>
            <dd>{money(quote.totals.vatMinor)}</dd>
            <dt className="grand">Total to pay</dt>
            <dd className="grand">{money(quote.totals.totalMinor)}</dd>
          </dl>
          <p className="muted small">
            Placing the order reserves the items for 10 minutes while you pay.
          </p>
          <div className="actions">
            <Button onClick={onPlace} busy={placing}>
              Place order
            </Button>
          </div>
        </>
      ) : (
        <Alert tone="warning" title="Some items cannot be ordered">
          No total is shown until every item can be bought. Remove or change the items marked above.
        </Alert>
      )}
    </section>
  );
}

export function Checkout() {
  const { items, dispatch, setCurrency } = useStore();
  const navigate = useNavigate();
  const [email, setEmail] = useState(rememberedEmail.get);
  const [coupon, setCoupon] = useState('');
  const [errors, setErrors] = useState<{ email?: string; coupon?: string }>({});
  const [quoted, setQuoted] = useState<Quoted | null>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const couponRef = useRef<HTMLInputElement>(null);
  const quote = useQuote();
  const placeOrder = usePlaceOrder();

  /** Validated, normalised request from the current form and basket, or null. */
  function buildRequest(itemsOverride = items): QuoteRequest | null {
    const nextErrors: { email?: string; coupon?: string } = {};
    const parsedEmail = emailSchema.safeParse(email);
    if (!parsedEmail.success) nextErrors.email = 'Enter a valid email address.';
    const parsedCoupon = coupon.trim() === '' ? null : couponCodeSchema.safeParse(coupon);
    if (parsedCoupon && !parsedCoupon.success) {
      nextErrors.coupon = 'Coupon codes contain 1–32 letters, digits, - or _.';
    }
    setErrors(nextErrors);
    if (nextErrors.email) emailRef.current?.focus();
    else if (nextErrors.coupon) couponRef.current?.focus();
    if (!parsedEmail.success || (parsedCoupon && !parsedCoupon.success)) return null;
    return {
      email: parsedEmail.data,
      items: itemsOverride.map((item) => ({ productId: item.productId, quantity: item.quantity })),
      ...(parsedCoupon ? { couponCode: parsedCoupon.data } : {}),
    };
  }

  function requestQuote(request: QuoteRequest) {
    quote.mutate(request, {
      onSuccess: (response) => {
        rememberedEmail.set(request.email);
        setCurrency(response.currency); // the customer's currency decides the prices
        setQuoted({ requestKey: JSON.stringify(request), request, quote: response });
      },
      onError: (error) => {
        setQuoted(null);
        const code = codeOf(error);
        if (code && EMAIL_ERRORS.includes(code)) {
          setErrors({ email: errorMessage(error) });
          emailRef.current?.focus();
        } else if (code && COUPON_ERRORS.includes(code)) {
          setErrors({ coupon: errorMessage(error) });
          couponRef.current?.focus();
        }
      },
    });
  }

  // The review is only valid for exactly the request it was made for.
  const currentKey = JSON.stringify({
    email: email.trim().toLowerCase(),
    items: items.map((item) => ({ productId: item.productId, quantity: item.quantity })),
    ...(coupon.trim() ? { couponCode: coupon.trim().toUpperCase() } : {}),
  });
  const reviewIsCurrent = quoted !== null && quoted.requestKey === currentKey;
  // Email and coupon errors are shown under their fields; anything else as a banner.
  const quoteCode = codeOf(quote.error);
  const fieldError = quoteCode !== null && [...EMAIL_ERRORS, ...COUPON_ERRORS].includes(quoteCode);
  const quoteError = quote.isError && !fieldError ? quote.error : null;

  if (items.length === 0 && !placeOrder.isSuccess) {
    return (
      <>
        <h1 tabIndex={-1}>Checkout</h1>
        <Alert
          tone="info"
          title="Your basket is empty"
          action={<Link to="/">Browse the catalogue</Link>}
        />
      </>
    );
  }

  return (
    <>
      <h1 tabIndex={-1}>Checkout</h1>
      <form
        className="card form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          const request = buildRequest();
          if (request) requestQuote(request);
        }}
      >
        <Field
          label="Email address"
          hint="We use it to find your customer account."
          error={errors.email}
        >
          {(props) => (
            <input
              {...props}
              ref={emailRef}
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
              }}
            />
          )}
        </Field>
        <Field label="Coupon code (optional)" error={errors.coupon}>
          {(props) => (
            <input
              {...props}
              ref={couponRef}
              autoCapitalize="characters"
              spellCheck={false}
              value={coupon}
              onChange={(event) => {
                setCoupon(event.target.value);
              }}
            />
          )}
        </Field>
        <div className="actions">
          <Button
            type="submit"
            variant={reviewIsCurrent ? 'secondary' : 'primary'}
            busy={quote.isPending}
          >
            {quoted ? 'Update review' : 'Review order'}
          </Button>
          {errors.coupon && coupon.trim() !== '' && (
            <Button
              variant="link"
              onClick={() => {
                setCoupon('');
                setErrors({});
              }}
            >
              Remove coupon
            </Button>
          )}
        </div>
      </form>

      {quoteError && (
        <Alert tone="danger" title="Could not review your order">
          {errorMessage(quoteError)}
        </Alert>
      )}
      {quoted && !reviewIsCurrent && (
        <Alert tone="info">
          Your details or basket changed. Select “Update review” to see current prices.
        </Alert>
      )}
      {placeOrder.isError && (
        <Alert
          tone="danger"
          title="Your order was not placed"
          action={
            quoted && (
              <Button
                variant="secondary"
                onClick={() => {
                  requestQuote(quoted.request);
                }}
              >
                Review again
              </Button>
            )
          }
        >
          {errorMessage(placeOrder.error)}
        </Alert>
      )}
      {quoted && reviewIsCurrent && (
        <Review
          quoted={quoted}
          placing={placeOrder.isPending}
          onRemove={(productId) => {
            dispatch({ type: 'remove', productId });
            const remaining = items.filter((item) => item.productId !== productId);
            if (remaining.length === 0) {
              setQuoted(null);
              return;
            }
            const request = buildRequest(remaining);
            if (request) requestQuote(request);
          }}
          onPlace={() => {
            placeOrder.submit(quoted.request, {
              onSuccess: (order) => {
                dispatch({ type: 'clear' });
                void navigate(`/orders/${order.id}`, { state: { placed: true } });
              },
            });
          }}
        />
      )}
    </>
  );
}
