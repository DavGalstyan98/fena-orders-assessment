/** The cart holds product ids and quantities only; prices always come from the server. */
import { MAX_LINE_QUANTITY, MAX_ORDER_LINES, orderItemSchema } from '@fena/contracts';

export interface CartItem {
  readonly productId: string;
  readonly quantity: number;
}

export type CartAction =
  | {
      readonly type: 'add';
      readonly productId: string;
      readonly quantity: number;
      readonly max: number;
    }
  | {
      readonly type: 'set';
      readonly productId: string;
      readonly quantity: number;
      readonly max: number;
    }
  | { readonly type: 'remove'; readonly productId: string }
  | { readonly type: 'clear' };

const clamp = (quantity: number, max: number) =>
  Math.max(1, Math.min(Math.floor(quantity), max, MAX_LINE_QUANTITY));

export function cartReducer(items: readonly CartItem[], action: CartAction): readonly CartItem[] {
  switch (action.type) {
    case 'add': {
      if (action.max < 1) return items;
      const existing = items.find((item) => item.productId === action.productId);
      if (existing) {
        return items.map((item) =>
          item === existing
            ? { ...item, quantity: clamp(item.quantity + action.quantity, action.max) }
            : item,
        );
      }
      if (items.length >= MAX_ORDER_LINES) return items;
      return [
        ...items,
        { productId: action.productId, quantity: clamp(action.quantity, action.max) },
      ];
    }
    case 'set':
      return items.map((item) =>
        item.productId === action.productId
          ? { ...item, quantity: clamp(action.quantity, action.max) }
          : item,
      );
    case 'remove':
      return items.filter((item) => item.productId !== action.productId);
    case 'clear':
      return [];
  }
}

/** Restores a stored cart, dropping anything malformed (e.g. edited by hand or an old format). */
export function parseStoredCart(raw: string | null): readonly CartItem[] {
  if (!raw) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  const items: CartItem[] = [];
  for (const entry of data) {
    const parsed = orderItemSchema.safeParse(entry);
    if (parsed.success && !seen.has(parsed.data.productId)) {
      seen.add(parsed.data.productId);
      items.push(parsed.data);
    }
  }
  return items.slice(0, MAX_ORDER_LINES);
}
