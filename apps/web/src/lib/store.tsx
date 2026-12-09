/** Client-only state: the basket and the browsing currency, persisted in localStorage. */
import type { Currency } from '@fena/contracts';
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useState,
} from 'react';

import { type CartAction, type CartItem, cartReducer, parseStoredCart } from './cart';

const CART_KEY = 'fena.cart.v1';
const CURRENCY_KEY = 'fena.currency';
const EMAIL_KEY = 'fena.email';

interface Store {
  readonly items: readonly CartItem[];
  readonly dispatch: (action: CartAction) => void;
  readonly itemCount: number;
  readonly currency: Currency;
  readonly setCurrency: (currency: Currency) => void;
}

const StoreContext = createContext<Store | null>(null);

function storedCurrency(): Currency {
  const value = localStorage.getItem(CURRENCY_KEY);
  return value === 'EUR' ? 'EUR' : 'GBP';
}

export function StoreProvider({ children }: { readonly children: ReactNode }) {
  const [items, dispatch] = useReducer(cartReducer, null, () =>
    parseStoredCart(localStorage.getItem(CART_KEY)),
  );
  const [currency, setCurrency] = useState<Currency>(storedCurrency);

  useEffect(() => {
    localStorage.setItem(CART_KEY, JSON.stringify(items));
  }, [items]);
  useEffect(() => {
    localStorage.setItem(CURRENCY_KEY, currency);
  }, [currency]);

  const value = useMemo<Store>(
    () => ({
      items,
      dispatch,
      itemCount: items.reduce((sum, item) => sum + item.quantity, 0),
      currency,
      setCurrency,
    }),
    [items, currency],
  );
  return <StoreContext value={value}>{children}</StoreContext>;
}

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (!store) throw new Error('useStore outside StoreProvider');
  return store;
}

/** The last email used, for this browser tab only (never in URLs or localStorage). */
export const rememberedEmail = {
  get: (): string => sessionStorage.getItem(EMAIL_KEY) ?? '',
  set: (email: string): void => {
    sessionStorage.setItem(EMAIL_KEY, email);
  },
};
