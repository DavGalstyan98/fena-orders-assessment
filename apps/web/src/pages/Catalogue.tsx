import { type Currency, type Product } from '@fena/contracts';
import { useState } from 'react';
import { Link } from 'react-router';

import { Alert, Badge, Button, LoadingRows } from '../components/ui';
import { errorMessage } from '../lib/errors';
import { formatMoney } from '../lib/money';
import { useProducts } from '../lib/queries';
import { useStore } from '../lib/store';

export const AVAILABILITY = {
  in_stock: { label: 'In stock', tone: 'success' },
  backorder: { label: 'Available on backorder', tone: 'warning' },
  out_of_stock: { label: 'Out of stock', tone: 'neutral' },
} as const;

export function CurrencySwitch() {
  const { currency, setCurrency } = useStore();
  return (
    <fieldset className="segmented">
      <legend>Show prices in</legend>
      {(['GBP', 'EUR'] as const).map((option) => (
        <label key={option}>
          <input
            type="radio"
            name="currency"
            value={option}
            checked={currency === option}
            onChange={() => {
              setCurrency(option);
            }}
          />
          {option}
        </label>
      ))}
    </fieldset>
  );
}

export function PriceTag({
  product,
  currency,
}: {
  readonly product: Product;
  readonly currency: Currency;
}) {
  const price = product.prices[currency];
  return price === null ? (
    <span className="muted">Not sold in {currency}</span>
  ) : (
    <span>
      <span className="price">{formatMoney(price, currency)}</span>{' '}
      <span className="muted">excl. VAT</span>
    </span>
  );
}

function ProductCard({ product }: { readonly product: Product }) {
  const { currency, items, dispatch } = useStore();
  const [quantity, setQuantity] = useState(1);
  const [added, setAdded] = useState<string | null>(null);
  const inBasket = items.find((item) => item.productId === product.id)?.quantity ?? 0;
  const max = Math.max(0, product.maxOrderQuantity - inBasket);
  const availability = AVAILABILITY[product.availability];
  const inputId = `qty-${product.id}`;

  return (
    <article className="card product" aria-labelledby={`name-${product.id}`}>
      <div className="product-head">
        <h2 id={`name-${product.id}`}>{product.name}</h2>
        <Badge tone={availability.tone}>{availability.label}</Badge>
      </div>
      <p className="muted">{product.shortDescription}</p>
      {product.category && <p className="category">{product.category}</p>}
      <p>
        <PriceTag product={product} currency={currency} />
      </p>
      {product.availability === 'backorder' && (
        <p className="note">Ships when back in stock. Payment is taken now.</p>
      )}
      {product.maxOrderQuantity === 0 ? (
        <p className="muted">Currently unavailable.</p>
      ) : (
        <form
          className="add-row"
          onSubmit={(event) => {
            event.preventDefault();
            if (max < 1) return;
            const qty = Math.min(quantity, max);
            dispatch({
              type: 'add',
              productId: product.id,
              quantity: qty,
              max: product.maxOrderQuantity,
            });
            setAdded(`Added ${String(qty)} × ${product.name} to your basket.`);
            setQuantity(1);
          }}
        >
          <label htmlFor={inputId} className="visually-hidden">
            Quantity of {product.name}
          </label>
          <input
            id={inputId}
            type="number"
            inputMode="numeric"
            min={1}
            max={Math.max(1, max)}
            value={quantity}
            disabled={max < 1}
            onChange={(event) => {
              const next = Number.parseInt(event.target.value, 10);
              setQuantity(Number.isNaN(next) ? 1 : Math.max(1, Math.min(next, Math.max(1, max))));
            }}
          />
          <Button type="submit" disabled={max < 1}>
            Add to basket
          </Button>
        </form>
      )}
      <p className="small muted" aria-live="polite">
        {max < 1 && inBasket > 0
          ? `Maximum quantity (${String(inBasket)}) is in your basket.`
          : (added ?? (inBasket > 0 ? `${String(inBasket)} in your basket` : ''))}
      </p>
    </article>
  );
}

export function Catalogue() {
  const products = useProducts();
  const { itemCount } = useStore();
  return (
    <>
      <div className="page-head">
        <h1 tabIndex={-1}>Catalogue</h1>
        <CurrencySwitch />
      </div>
      <p className="muted">
        Prices exclude VAT. Your account’s currency, VAT and any coupon are applied at checkout.
      </p>
      {products.isPending && <LoadingRows label="Loading products…" />}
      {products.isError && (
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
      )}
      {products.isSuccess && products.data.length === 0 && (
        <Alert tone="info">No products are available right now.</Alert>
      )}
      {products.isSuccess && (
        <div className="grid">
          {products.data.map((product) => (
            <ProductCard key={product.id} product={product} />
          ))}
        </div>
      )}
      {itemCount > 0 && (
        <div className="sticky-cta">
          <Link className="btn btn-primary" to="/basket">
            View basket ({itemCount})
          </Link>
        </div>
      )}
    </>
  );
}
