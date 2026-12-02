import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';
import type { MenuItem } from '../types/models';
import { buildCartItem, validateItemSelections } from '../utils/cartPricing';
import { cartService, type CartContextMeta } from './cartService';
import { getRestaurantOperatingStatus } from './restaurantStatusService';

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

function makeDish(overrides: Partial<MenuItem> & { id: string; name: string; price: number }): MenuItem {
  return {
    id: overrides.id,
    restaurantId: overrides.restaurantId ?? 'rest_alpha',
    categoryId: overrides.categoryId ?? 'cat_starters',
    name: overrides.name,
    description: overrides.description ?? 'Freshly prepared',
    price: overrides.price,
    imageUrl: '',
    isAvailable: overrides.isAvailable ?? true,
    isPublished: overrides.isPublished ?? true,
    isVegetarian: true,
    isVegan: false,
    isSpicy: false,
    featured: false,
    tags: [],
    variants: overrides.variants ?? [],
    addOns: overrides.addOns ?? [],
    sortOrder: 0,
    createdAt: null,
    updatedAt: null,
  };
}

describe('Customer Add to Cart & Cart Persistence Flow', () => {
  beforeEach(() => {
    const localStorage = createMemoryStorage();
    const listeners = new Map<string, Set<() => void>>();
    (globalThis as unknown as Record<string, unknown>).window = {
      localStorage,
      dispatchEvent: (ev: { type?: string }) => {
        const set = listeners.get(ev.type || '');
        if (set) for (const fn of set) fn();
      },
      addEventListener: (type: string, fn: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
    if (typeof (globalThis as unknown as Record<string, unknown>).Event === 'undefined') {
      (globalThis as unknown as Record<string, unknown>).Event = class {
        type: string;
        constructor(type: string) {
          this.type = type;
        }
      };
    }
  });

  it('allows adding multiple items while table is loading and merges them when table resolves', () => {
    const loadingMeta: CartContextMeta = {
      restaurantId: 'rest_alpha',
      restaurantSlug: 'spice-route',
      restaurantName: 'Spice Route',
      tableId: null,
      tableNumber: null,
      tableName: null,
      qrToken: 'tok_pending_12345678901234',
      currency: 'INR',
    };

    const dish1 = makeDish({ id: 'item_1', name: 'Paneer Tikka', price: 280 });
    const dish2 = makeDish({ id: 'item_2', name: 'Dal Makhani', price: 240 });
    const dish3 = makeDish({ id: 'item_3', name: 'Butter Naan', price: 60 });

    cartService.addToCart(loadingMeta, buildCartItem(dish1, [], [], 1, ''));
    cartService.addToCart(loadingMeta, buildCartItem(dish2, [], [], 1, ''));
    cartService.addToCart(loadingMeta, buildCartItem(dish3, [], [], 2, ''));

    const beforeResolve = cartService.getCart('rest_alpha', null);
    assert.ok(beforeResolve);
    assert.equal(beforeResolve.items.length, 3);
    assert.equal(beforeResolve.itemCount, 4);
    assert.equal(beforeResolve.qrToken, 'tok_pending_12345678901234');

    // Now table verification finishes asynchronously
    const resolvedMeta: CartContextMeta = {
      ...loadingMeta,
      tableId: 'tbl_5',
      tableNumber: 5,
      tableName: 'Patio',
    };
    const synced = cartService.syncCartContext(resolvedMeta);
    assert.ok(synced);
    assert.equal(synced.tableId, 'tbl_5');
    assert.equal(synced.tableNumber, 5);
    assert.equal(synced.items.length, 3);
    assert.equal(synced.itemCount, 4);

    // Navigating back to menu before tableId re-resolves still keeps the same-restaurant cart visible
    const duringNav = cartService.getCart('rest_alpha', null);
    assert.ok(duringNav);
    assert.equal(duringNav.items.length, 3);
    assert.equal(duringNav.tableId, 'tbl_5');
  });

  it('merges newly added browse items into an existing table cart without losing either item', () => {
    const tableMeta: CartContextMeta = {
      restaurantId: 'rest_alpha',
      restaurantSlug: 'spice-route',
      restaurantName: 'Spice Route',
      tableId: 'tbl_2',
      tableNumber: 2,
      tableName: 'Window',
      qrToken: 'tok_table2_12345678901234',
      currency: 'INR',
    };
    const loadingMeta: CartContextMeta = {
      ...tableMeta,
      tableId: null,
      tableNumber: null,
      tableName: null,
    };

    const dish1 = makeDish({ id: 'item_1', name: 'Paneer Tikka', price: 280 });
    const dish2 = makeDish({ id: 'item_2', name: 'Garlic Naan', price: 75 });

    cartService.addToCart(tableMeta, buildCartItem(dish1, [], [], 1, ''));
    cartService.addToCart(loadingMeta, buildCartItem(dish2, [], [], 1, ''));

    const merged = cartService.syncCartContext(tableMeta);
    assert.ok(merged);
    assert.equal(merged.items.length, 2);
    assert.equal(merged.subtotal, 355);
  });

  it('allows client-side cart additions even when restaurant is PAUSED or CLOSED while Place Order status blocks ordering', () => {
    const pausedStatus = getRestaurantOperatingStatus({
      isOpen: true,
      orderingSettings: { orderingPaused: true, orderingPauseReason: 'Kitchen busy' },
    });
    assert.equal(pausedStatus.orderingStatus, 'PAUSED');
    assert.equal(pausedStatus.canOrder, false);

    const closedStatus = getRestaurantOperatingStatus({
      isOpen: false,
      manualStatusOverride: 'FORCE_CLOSED',
      orderingSettings: { allowOrderingWhenClosed: false },
    });
    assert.equal(closedStatus.orderingStatus, 'CLOSED');
    assert.equal(closedStatus.canOrder, false);

    // Adding an available dish to the client cart still succeeds cleanly
    const dish = makeDish({ id: 'item_1', name: 'Paneer Tikka', price: 280, isAvailable: true });
    const check = validateItemSelections(dish, {}, new Set());
    assert.equal(check.valid, true);

    const cart = cartService.addToCart(
      {
        restaurantId: 'rest_alpha',
        restaurantSlug: 'spice-route',
        restaurantName: 'Spice Route',
        tableId: null,
        tableNumber: null,
        tableName: null,
        qrToken: null,
        currency: 'INR',
      },
      buildCartItem(dish, [], [], 1, '')
    );
    assert.equal(cart.itemCount, 1);
  });

  it('maintains cross-restaurant isolation without leaking items across tenants', () => {
    const dish = makeDish({ id: 'item_1', name: 'Paneer Tikka', price: 280 });
    cartService.addToCart(
      {
        restaurantId: 'rest_alpha',
        restaurantSlug: 'spice-route',
        restaurantName: 'Spice Route',
        tableId: 'tbl_1',
        tableNumber: 1,
        tableName: null,
        qrToken: 'tok_alpha_123456789012345',
        currency: 'INR',
      },
      buildCartItem(dish, [], [], 1, '')
    );

    assert.equal(cartService.getCart('rest_beta', null), null);
    const conflict = cartService.checkRestaurantConflict('rest_beta');
    assert.equal(conflict.hasConflict, true);
    assert.equal(conflict.existingRestaurantId, 'rest_alpha');
  });
});
