import { emailSchema } from '@fena/contracts';
import { useRef, useState } from 'react';
import { Link } from 'react-router';

import { Alert, Badge, Button, Field, LoadingRows } from '../components/ui';
import { codeOf, errorMessage } from '../lib/errors';
import { formatMoney } from '../lib/money';
import { useOrderSearch } from '../lib/queries';
import { orderStatusBadge, resultsEmail, shortRef } from '../lib/status';
import { rememberedEmail } from '../lib/store';

const date = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

export function Orders() {
  const [input, setInput] = useState(rememberedEmail.get);
  const [email, setEmail] = useState<string | null>(() => {
    const parsed = emailSchema.safeParse(rememberedEmail.get());
    return parsed.success ? parsed.data : null;
  });
  const [inputError, setInputError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const search = useOrderSearch(email);
  // Results belong to the submitted address; once the field is edited they are hidden, not
  // left under a different email.
  const shownFor = resultsEmail(input, email);
  const stale = email !== null && shownFor === null;
  const orders = shownFor ? (search.data?.pages.flatMap((page) => page.orders) ?? []) : [];

  return (
    <>
      <h1 tabIndex={-1}>My orders</h1>
      <form
        className="card form inline-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          const parsed = emailSchema.safeParse(input);
          if (!parsed.success) {
            setInputError('Enter a valid email address.');
            inputRef.current?.focus();
            return;
          }
          setInputError(null);
          rememberedEmail.set(parsed.data);
          setEmail(parsed.data);
        }}
      >
        <Field label="Email address" error={inputError}>
          {(props) => (
            <input
              {...props}
              ref={inputRef}
              type="email"
              autoComplete="email"
              value={input}
              onChange={(event) => {
                setInput(event.target.value);
              }}
            />
          )}
        </Field>
        <Button type="submit" busy={search.isFetching && !search.isFetchingNextPage}>
          Show orders
        </Button>
      </form>

      {stale && (
        <Alert tone="neutral">Select “Show orders” to see the orders for this email address.</Alert>
      )}
      {shownFor && search.isPending && <LoadingRows label="Loading orders…" />}
      {shownFor && search.isError && codeOf(search.error) === 'CUSTOMER_NOT_FOUND' && (
        <Alert tone="info">{errorMessage(search.error)}</Alert>
      )}
      {shownFor && search.isError && codeOf(search.error) !== 'CUSTOMER_NOT_FOUND' && (
        <Alert
          tone="danger"
          title="Orders could not be loaded"
          action={
            <Button variant="secondary" onClick={() => void search.refetch()}>
              Try again
            </Button>
          }
        >
          {errorMessage(search.error)}
        </Alert>
      )}
      {shownFor && search.isSuccess && orders.length === 0 && (
        <Alert tone="info">No orders for {shownFor} yet.</Alert>
      )}
      {orders.length > 0 && (
        <div className="table-wrap card">
          <table className="orders-table">
            <caption className="table-caption">Orders for {shownFor}</caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Placed</th>
                <th scope="col" className="num">
                  Items
                </th>
                <th scope="col" className="num">
                  Total
                </th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => {
                const badge = orderStatusBadge(order);
                return (
                  <tr key={order.id}>
                    <th scope="row">
                      <Link to={`/orders/${order.id}`}>{shortRef(order.id)}</Link>
                    </th>
                    <td>{date.format(new Date(order.createdAt))}</td>
                    <td className="num">{order.itemCount}</td>
                    <td className="num">{formatMoney(order.totalMinor, order.currency)}</td>
                    <td>
                      <Badge tone={badge.tone}>{badge.label}</Badge>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {shownFor && search.hasNextPage && (
        <div className="actions">
          <Button
            variant="secondary"
            busy={search.isFetchingNextPage}
            onClick={() => void search.fetchNextPage()}
          >
            Load more orders
          </Button>
        </div>
      )}
    </>
  );
}
