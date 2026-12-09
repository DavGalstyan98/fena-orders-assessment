import { Link } from 'react-router';

import { Alert, Badge, Button, LoadingRows } from '../components/ui';
import { errorMessage } from '../lib/errors';
import { useProducts } from '../lib/queries';
import { useStore } from '../lib/store';
import { AVAILABILITY, CurrencySwitch, PriceTag } from './Catalogue';

export function Basket() {
  const { items, dispatch, currency } = useStore();
  const products = useProducts();

  return (
    <>
      <div className="page-head">
        <h1 tabIndex={-1}>Basket</h1>
        {items.length > 0 && <CurrencySwitch />}
      </div>
      {items.length === 0 ? (
        <Alert
          tone="info"
          title="Your basket is empty"
          action={<Link to="/">Browse the catalogue</Link>}
        />
      ) : products.isPending ? (
        <LoadingRows label="Loading basket…" />
      ) : products.isError ? (
        <Alert
          tone="danger"
          title="Products could not be loaded"
          action={
            <Button variant="secondary" onClick={() => void products.refetch()}>
              Try again
            </Button>
          }
        >
          {errorMessage(products.error)}
        </Alert>
      ) : (
        <>
          <ul className="basket">
            {items.map((item) => {
              const product = products.data.find((p) => p.id === item.productId);
              const id = `basket-qty-${item.productId}`;
              const max = product?.maxOrderQuantity ?? 0;
              return (
                <li key={item.productId} className="card basket-line">
                  <div>
                    <h2 className="h3">{product?.name ?? item.productId}</h2>
                    {product ? (
                      <>
                        <PriceTag product={product} currency={currency} />{' '}
                        <Badge tone={AVAILABILITY[product.availability].tone}>
                          {AVAILABILITY[product.availability].label}
                        </Badge>
                      </>
                    ) : (
                      <span className="field-error">This product is no longer sold.</span>
                    )}
                  </div>
                  <div className="basket-controls">
                    <label htmlFor={id}>Quantity</label>
                    <input
                      id={id}
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={Math.max(1, max)}
                      value={item.quantity}
                      disabled={!product || max < 1}
                      onChange={(event) => {
                        const next = Number.parseInt(event.target.value, 10);
                        if (!Number.isNaN(next)) {
                          dispatch({ type: 'set', productId: item.productId, quantity: next, max });
                        }
                      }}
                    />
                    <Button
                      variant="link"
                      onClick={() => {
                        dispatch({ type: 'remove', productId: item.productId });
                      }}
                      aria-label={`Remove ${product?.name ?? item.productId}`}
                    >
                      Remove
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="muted">
            Final prices, discount and VAT are calculated at checkout from your account’s currency
            and delivery country.
          </p>
          <div className="actions">
            <Link className="btn btn-primary" to="/checkout">
              Continue to checkout
            </Link>
          </div>
        </>
      )}
    </>
  );
}
