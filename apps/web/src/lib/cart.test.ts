import { MAX_LINE_QUANTITY } from '@fena/contracts';
import { describe, expect, it } from 'vitest';

import { cartReducer, parseStoredCart } from './cart';

describe('cartReducer', () => {
  it('adds, merges and caps quantities at the product limit and 99', () => {
    let items = cartReducer([], { type: 'add', productId: 'a', quantity: 2, max: 5 });
    items = cartReducer(items, { type: 'add', productId: 'a', quantity: 10, max: 5 });
    expect(items).toEqual([{ productId: 'a', quantity: 5 }]);
    items = cartReducer(items, { type: 'add', productId: 'b', quantity: 500, max: 99 });
    expect(items[1]).toEqual({ productId: 'b', quantity: MAX_LINE_QUANTITY });
  });

  it('never stores a zero, negative or fractional quantity, and ignores unorderable products', () => {
    let items = cartReducer([], { type: 'add', productId: 'a', quantity: 3, max: 10 });
    items = cartReducer(items, { type: 'set', productId: 'a', quantity: 0, max: 10 });
    expect(items).toEqual([{ productId: 'a', quantity: 1 }]);
    items = cartReducer(items, { type: 'set', productId: 'a', quantity: 2.7, max: 10 });
    expect(items).toEqual([{ productId: 'a', quantity: 2 }]);
    expect(cartReducer([], { type: 'add', productId: 'x', quantity: 1, max: 0 })).toEqual([]);
  });

  it('removes and clears', () => {
    const items = cartReducer(
      [
        { productId: 'a', quantity: 1 },
        { productId: 'b', quantity: 1 },
      ],
      {
        type: 'remove',
        productId: 'a',
      },
    );
    expect(items).toEqual([{ productId: 'b', quantity: 1 }]);
    expect(cartReducer(items, { type: 'clear' })).toEqual([]);
  });
});

describe('parseStoredCart', () => {
  it('keeps only valid, unique id/quantity pairs (never prices)', () => {
    const raw = JSON.stringify([
      { productId: 'a', quantity: 2 },
      { productId: 'a', quantity: 3 },
      { productId: 'b', quantity: 0 },
      { productId: 'c', quantity: 1, priceMinor: 1 },
      'junk',
      { productId: 'd', quantity: 4 },
    ]);
    expect(parseStoredCart(raw)).toEqual([
      { productId: 'a', quantity: 2 },
      { productId: 'd', quantity: 4 },
    ]);
    expect(parseStoredCart('{not json')).toEqual([]);
    expect(parseStoredCart(null)).toEqual([]);
  });
});
