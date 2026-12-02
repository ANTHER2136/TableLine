import {
  Timestamp,
  arrayUnion,
  collection,
  doc,
  getDoc,
  getDocs,
  limit as fbLimit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  startAfter,
  where,
  writeBatch,
  type QueryDocumentSnapshot,
  type Unsubscribe,
} from 'firebase/firestore';
import { OrderStatus, OrderType, PaymentStatus, type UserRole } from '../constants/roles';
import { auth, db } from '../lib/firebase';
import type {
  CartItem,
  MenuItem,
  Order,
  OrderStatusHistoryEntry,
  PreparationTimeAuditEntry,
  PublicOrderTimelineEntry,
  PublicOrderView,
  PublicRestaurant,
  PublicTableToken,
  RestaurantCart,
  SessionOrderReference,
} from '../types/models';
import {
  ACTIVE_ORDER_STATUSES,
  calculateAdjustedPreparationTime,
  canTransitionOrderStatus,
  getDateRangeBounds,
  toEpochMs,
  validatePreparationTimeMinutes,
  type DatePreset,
} from '../utils/orderLifecycle';
import {
  generateHumanOrderNumber,
  generateOrderAccessToken,
  recalculateAndValidateOrderItems,
  sanitizeOrderText,
  validateCustomerName,
  validateIndianPhone,
  type AuthoritativeOrderValidationResult,
  type RequestedOrderItemInput,
  type UnavailableItemDetail,
} from '../utils/orderUtils';
import {
  getRestaurantOperatingStatus,
  normalizeOrderingSettings,
} from './restaurantStatusService';
import { isValidQrTokenFormat } from '../utils/tableUtils';

const ORDER_REQUEST_TIMEOUT_MS = 20000;
const FIRESTORE_CHECK_TIMEOUT_MS = 9000;
const SESSION_ORDERS_KEY = 'tableline:session-orders:v1';

// -----------------------------------------------------------------------------
// Server Clock Synchronization (Keeps Kitchen & Customer Countdowns Aligned)
// -----------------------------------------------------------------------------
let serverClockOffsetMs = 0;
let lastServerClockSyncMs = 0;
let pendingClockSync: Promise<number> | null = null;
const CLOCK_SYNC_TTL_MS = 5 * 60 * 1000;

export function getSyncedNowMs(): number {
  return Date.now() + serverClockOffsetMs;
}

export async function syncServerClockOffset(force: boolean = false): Promise<number> {
  if (!force && lastServerClockSyncMs > 0 && Date.now() - lastServerClockSyncMs < CLOCK_SYNC_TTL_MS) {
    return serverClockOffsetMs;
  }
  if (pendingClockSync) return pendingClockSync;

  pendingClockSync = (async () => {
    try {
      const t0 = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const res = await fetch('/api/server-time', {
        cache: 'no-store',
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = (await res.json()) as { serverTimeMs?: number };
        const t1 = Date.now();
        if (typeof data.serverTimeMs === 'number' && Number.isFinite(data.serverTimeMs)) {
          const midpoint = Math.round((t0 + t1) / 2);
          serverClockOffsetMs = data.serverTimeMs - midpoint;
          lastServerClockSyncMs = Date.now();
        }
      }
    } catch {
      // Gracefully keep existing offset (0ms default) if offline
    } finally {
      pendingClockSync = null;
    }
    return serverClockOffsetMs;
  })();

  return pendingClockSync;
}

function withTimeout<T>(promise: Promise<T>, ms: number = FIRESTORE_CHECK_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('REQUEST_TIMEOUT')), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function isMissingIndexError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : '';
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    code === 'failed-precondition' ||
    message.includes('requires an index') ||
    message.includes('failed-precondition')
  );
}

function isNetworkOrOfflineError(error: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : '';
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    code === 'unavailable' ||
    msg.includes('offline') ||
    msg.includes('network') ||
    msg.includes('request_timeout') ||
    msg.includes('failed to fetch')
  );
}

function logStructuredFirestoreError(
  error: unknown,
  operationType: 'get' | 'list' | 'update' | 'write',
  path: string
): void {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: auth.currentUser?.uid ?? null,
      email: import.meta.env.DEV ? auth.currentUser?.email ?? null : null,
      emailVerified: auth.currentUser?.emailVerified ?? null,
    },
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
}

function recordOrderAuditLogBestEffort(
  restaurantId: string,
  actor: OrderActor,
  params: {
    action: 'ORDER_CANCELLED' | 'ORDER_PREP_TIME_UPDATED';
    orderId: string;
    orderNumber: string;
    summary: string;
    details?: string;
  }
): void {
  const logRef = doc(collection(db, 'restaurants', restaurantId, 'auditLogs'));
  const actorName = (auth.currentUser?.displayName || actor.role || 'Staff').trim().slice(0, 120);
  void setDoc(logRef, {
    id: logRef.id,
    restaurantId,
    action: params.action,
    actorUid: actor.uid,
    actorName,
    actorRole: actor.role,
    targetId: params.orderId.slice(0, 128),
    targetName: params.orderNumber.slice(0, 120),
    summary: params.summary.slice(0, 240),
    ...(params.details ? { details: params.details.slice(0, 500) } : {}),
    createdAt: serverTimestamp(),
  }).catch(() => {
    // Audit logging is best-effort and must never interrupt kitchen order flow
  });
}

export function cartItemsToOrderRequestItems(items: CartItem[]): RequestedOrderItemInput[] {
  return items.map((item) => ({
    menuItemId: item.menuItemId,
    name: item.name,
    quantity: item.quantity,
    selectedVariants: item.selectedVariants.map((v) => ({
      groupId: v.groupId,
      optionName: v.optionName,
    })),
    selectedAddOns: item.selectedAddOns.map((a) => ({ id: a.id })),
    specialInstructions: item.specialInstructions,
    displayedUnitPrice: item.unitPrice,
  }));
}

export interface LiveCheckoutValidationResult {
  status:
    | 'ok'
    | 'price-changed'
    | 'item-unavailable'
    | 'ordering-paused'
    | 'restaurant-closed'
    | 'restaurant-unavailable'
    | 'table-unavailable'
    | 'error';
  message: string | null;
  restaurant: PublicRestaurant | null;
  menuItemsById: Map<string, MenuItem>;
  itemValidation: AuthoritativeOrderValidationResult | null;
}

export async function validateOrderBeforeCheckout(
  cart: RestaurantCart
): Promise<LiveCheckoutValidationResult> {
  try {
    const restaurantSnap = await withTimeout(
      getDoc(doc(db, 'publicRestaurants', cart.restaurantSlug))
    );
    if (!restaurantSnap.exists()) {
      return {
        status: 'restaurant-unavailable',
        message: 'This restaurant is currently unavailable.',
        restaurant: null,
        menuItemsById: new Map(),
        itemValidation: null,
      };
    }

    const restaurant = restaurantSnap.data() as PublicRestaurant;
    if (restaurant.restaurantId !== cart.restaurantId || !restaurant.isPublished) {
      return {
        status: 'restaurant-unavailable',
        message: 'This restaurant is currently unavailable.',
        restaurant,
        menuItemsById: new Map(),
        itemValidation: null,
      };
    }

    const opStatus = getRestaurantOperatingStatus(restaurant, new Date());
    const orderingSettings = normalizeOrderingSettings(restaurant.orderingSettings);
    if (!opStatus.canOrder) {
      if (opStatus.orderingStatus === 'PAUSED') {
        return {
          status: 'ordering-paused',
          message: opStatus.reason || 'Ordering is temporarily paused.',
          restaurant,
          menuItemsById: new Map(),
          itemValidation: null,
        };
      }
      return {
        status: 'restaurant-closed',
        message:
          opStatus.reason ||
          `${restaurant.name} is currently closed and not accepting orders right now.`,
        restaurant,
        menuItemsById: new Map(),
        itemValidation: null,
      };
    }

    if (orderingSettings.requireTableForDineIn && !cart.qrToken) {
      return {
        status: 'table-unavailable',
        message: 'Please scan your table QR code to place a dine-in order.',
        restaurant,
        menuItemsById: new Map(),
        itemValidation: null,
      };
    }

    if (cart.qrToken) {
      if (!isValidQrTokenFormat(cart.qrToken)) {
        return {
          status: 'table-unavailable',
          message: 'Invalid table QR code.',
          restaurant,
          menuItemsById: new Map(),
          itemValidation: null,
        };
      }

      const tokenSnap = await withTimeout(
        getDoc(
          doc(db, 'restaurants', cart.restaurantId, 'publicTableTokens', cart.qrToken)
        )
      );
      if (!tokenSnap.exists()) {
        return {
          status: 'table-unavailable',
          message: 'Invalid table QR code.',
          restaurant,
          menuItemsById: new Map(),
          itemValidation: null,
        };
      }
      const tokenData = tokenSnap.data() as PublicTableToken;
      if (tokenData.restaurantId !== cart.restaurantId || !tokenData.isActive) {
        return {
          status: 'table-unavailable',
          message: 'This table is currently unavailable.',
          restaurant,
          menuItemsById: new Map(),
          itemValidation: null,
        };
      }
    }

    const itemsSnap = await withTimeout(
      getDocs(
        query(
          collection(db, 'restaurants', cart.restaurantId, 'menuItems'),
          where('restaurantId', '==', cart.restaurantId),
          where('isPublished', '==', true),
          fbLimit(500)
        )
      )
    );

    const menuItemsById = new Map<string, MenuItem>();
    for (const d of itemsSnap.docs) {
      menuItemsById.set(d.id, { ...(d.data() as MenuItem), id: d.id });
    }

    const itemValidation = recalculateAndValidateOrderItems(
      cart.restaurantId,
      cartItemsToOrderRequestItems(cart.items),
      menuItemsById,
      {
        expectedSubtotal: cart.subtotal,
        taxRate: 0,
        serviceChargeRate: 0,
      }
    );

    if (!itemValidation.ok) {
      if (itemValidation.code === 'ITEM_UNAVAILABLE') {
        return {
          status: 'item-unavailable',
          message:
            itemValidation.message ||
            'One or more items in your cart are no longer available. Please review your cart.',
          restaurant,
          menuItemsById,
          itemValidation,
        };
      }
      if (itemValidation.code === 'PRICE_CHANGED') {
        return {
          status: 'price-changed',
          message:
            'Some items in your cart have changed in price. Please review your cart before placing the order.',
          restaurant,
          menuItemsById,
          itemValidation,
        };
      }
      return {
        status: 'error',
        message: itemValidation.message || 'Please review your cart items.',
        restaurant,
        menuItemsById,
        itemValidation,
      };
    }

    return {
      status: 'ok',
      message: null,
      restaurant,
      menuItemsById,
      itemValidation,
    };
  } catch {
    return {
      status: 'error',
      message: 'Unable to verify current menu prices right now. Check your connection and try again.',
      restaurant: null,
      menuItemsById: new Map(),
      itemValidation: null,
    };
  }
}

export interface CreateOrderPayload {
  restaurantId: string;
  restaurantSlug: string;
  tableId: string | null;
  tableToken: string | null;
  items: CartItem[];
  customer: {
    name: string;
    phone: string;
  };
  notes: string;
  requestId: string;
  expectedSubtotal: number;
}

export type CreateOrderResponse =
  | {
      ok: true;
      order: PublicOrderView;
    }
  | {
      ok: false;
      code: string;
      message: string;
      unavailableItems?: UnavailableItemDetail[];
      refreshedCartItems?: CartItem[];
      subtotal?: number;
      total?: number;
    };

const inFlightOrderCreations = new Map<string, Promise<CreateOrderResponse>>();

/**
 * Authoritative direct Firestore order creation.
 * Works reliably across dev preview, shared preview, mobile QR scans, and static deployments
 * without relying on `/api/orders`.
 * Re-reads live restaurant status, table token, and published menu prices directly from
 * Firestore before atomically writing `orders/{orderId}` + `publicOrderViews/{accessToken}`.
 */
async function createOrderDirectInFirestore(
  payload: CreateOrderPayload
): Promise<CreateOrderResponse> {
  const restaurantId = (payload.restaurantId || '').trim();
  const restaurantSlug = (payload.restaurantSlug || '').trim().toLowerCase();

  if (!restaurantId || !restaurantSlug) {
    return {
      ok: false,
      code: 'INVALID_RESTAURANT',
      message: 'This restaurant could not be verified. Please refresh the menu and try again.',
    };
  }

  if (!Array.isArray(payload.items) || payload.items.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_CART',
      message: 'Your cart is empty.',
    };
  }

  let step = 'restaurant';
  try {
    const pubRestSnap = await withTimeout(
      getDoc(doc(db, 'publicRestaurants', restaurantSlug)),
      ORDER_REQUEST_TIMEOUT_MS
    );
    if (!pubRestSnap.exists()) {
      return {
        ok: false,
        code: 'RESTAURANT_UNAVAILABLE',
        message: 'This restaurant is currently unavailable.',
      };
    }

    const publicRestaurant = pubRestSnap.data() as PublicRestaurant;
    if (
      publicRestaurant.restaurantId !== restaurantId ||
      !publicRestaurant.isPublished
    ) {
      return {
        ok: false,
        code: 'RESTAURANT_UNAVAILABLE',
        message: 'This restaurant is currently unavailable.',
      };
    }

    const orderingSettings = normalizeOrderingSettings(publicRestaurant.orderingSettings);
    const opStatus = getRestaurantOperatingStatus(publicRestaurant, new Date());
    if (!opStatus.canOrder) {
      return {
        ok: false,
        code: opStatus.orderingStatus === 'PAUSED' ? 'ORDERING_PAUSED' : 'RESTAURANT_CLOSED',
        message:
          opStatus.reason ||
          'Ordering is currently unavailable. Please try again shortly.',
      };
    }

    const rawName = (payload.customer.name || '').trim();
    let normalizedCustomerName = 'Guest';
    if (orderingSettings.requireCustomerName || rawName.length > 0) {
      const nameCheck = validateCustomerName(rawName);
      if (!nameCheck.valid) {
        return {
          ok: false,
          code: 'INVALID_CUSTOMER_NAME',
          message: nameCheck.error || 'Please enter your name.',
        };
      }
      normalizedCustomerName = nameCheck.normalized;
    }

    const rawPhone = (payload.customer.phone || '').trim();
    let normalizedCustomerPhone = '';
    if (orderingSettings.requireCustomerPhone || rawPhone.length > 0) {
      const phoneCheck = validateIndianPhone(rawPhone);
      if (!phoneCheck.valid) {
        return {
          ok: false,
          code: 'INVALID_CUSTOMER_PHONE',
          message: phoneCheck.error || 'Please enter a valid mobile number.',
        };
      }
      normalizedCustomerPhone = phoneCheck.normalized;
    }

    const cleanNotes = orderingSettings.allowSpecialInstructions
      ? sanitizeOrderText(payload.notes ?? '', 300)
      : '';

    let verifiedTableId: string | null = null;
    let verifiedTableNumber: number | null = null;
    const rawTableToken = (payload.tableToken || '').trim();

    if (!rawTableToken && orderingSettings.requireTableForDineIn) {
      return {
        ok: false,
        code: 'TABLE_UNAVAILABLE',
        message: 'Please scan a valid table QR code to place a dine-in order.',
      };
    }

    if (rawTableToken) {
      step = 'table';
      if (!isValidQrTokenFormat(rawTableToken)) {
        return {
          ok: false,
          code: 'TABLE_UNAVAILABLE',
          message: 'Invalid table QR code.',
        };
      }
      const tokenSnap = await withTimeout(
        getDoc(
          doc(db, 'restaurants', restaurantId, 'publicTableTokens', rawTableToken)
        ),
        ORDER_REQUEST_TIMEOUT_MS
      );
      if (!tokenSnap.exists()) {
        return {
          ok: false,
          code: 'TABLE_UNAVAILABLE',
          message: 'Invalid table QR code.',
        };
      }
      const tokenData = tokenSnap.data() as PublicTableToken;
      if (
        tokenData.restaurantId !== restaurantId ||
        !tokenData.isActive ||
        (payload.tableId && tokenData.tableId !== payload.tableId)
      ) {
        return {
          ok: false,
          code: 'TABLE_UNAVAILABLE',
          message: 'This table is currently unavailable.',
        };
      }
      verifiedTableId = tokenData.tableId;
      const parsedTableNumber = Number(tokenData.tableNumber);
      verifiedTableNumber =
        Number.isFinite(parsedTableNumber) &&
        parsedTableNumber >= 1 &&
        parsedTableNumber <= 9999
          ? Math.floor(parsedTableNumber)
          : null;
    }

    step = 'menu';
    const itemsQuery = query(
      collection(db, 'restaurants', restaurantId, 'menuItems'),
      where('restaurantId', '==', restaurantId),
      where('isPublished', '==', true),
      fbLimit(500)
    );
    const categoriesQuery = query(
      collection(db, 'restaurants', restaurantId, 'categories'),
      where('restaurantId', '==', restaurantId),
      where('isPublished', '==', true),
      where('isActive', '==', true),
      fbLimit(200)
    );
    const [itemsSnap, categoriesSnap] = await withTimeout(
      Promise.all([getDocs(itemsQuery), getDocs(categoriesQuery).catch(() => null)]),
      ORDER_REQUEST_TIMEOUT_MS
    );

    const authoritativeMenuById = new Map<string, MenuItem>();
    for (const d of itemsSnap.docs) {
      authoritativeMenuById.set(d.id, { ...(d.data() as MenuItem), id: d.id });
    }

    const categoriesById = new Map<string, { name: string }>();
    if (categoriesSnap) {
      for (const d of categoriesSnap.docs) {
        const data = d.data() as { name?: string };
        if (typeof data.name === 'string' && data.name.trim()) {
          categoriesById.set(d.id, { name: data.name.trim() });
        }
      }
    }

    const validation = recalculateAndValidateOrderItems(
      restaurantId,
      cartItemsToOrderRequestItems(payload.items),
      authoritativeMenuById,
      {
        expectedSubtotal: payload.expectedSubtotal,
        taxRate: 0,
        serviceChargeRate: 0,
        categoriesById,
      }
    );

    if (!validation.ok) {
      return {
        ok: false,
        code: validation.code,
        message: validation.message || 'Please review your cart and try again.',
        unavailableItems: validation.unavailableItems,
        refreshedCartItems: validation.refreshedCartItems,
        subtotal: validation.subtotal,
        total: validation.total,
      };
    }

    const safeRequestId =
      payload.requestId && payload.requestId.trim().length >= 8
        ? payload.requestId.trim().slice(0, 128)
        : `req_${generateOrderAccessToken(24)}`;

    // Use a fresh Firestore document ID so retries can never collide with an existing
    // order document and accidentally invoke Firestore update rules.
    const orderRef = doc(collection(db, 'restaurants', restaurantId, 'orders'));
    const orderId = orderRef.id;
    const orderNumber = generateHumanOrderNumber();
    const accessToken = generateOrderAccessToken(32);
    const publicOrderRef = doc(
      db,
      'restaurants',
      restaurantId,
      'publicOrderViews',
      accessToken
    );

    const rawCurrency = (publicRestaurant.currency || 'INR').trim().slice(0, 10);
    const currency = rawCurrency.length >= 1 ? rawCurrency : 'INR';
    const safeSlug = (publicRestaurant.slug || restaurantSlug).trim().toLowerCase();
    const safeRestaurantName = (publicRestaurant.name || 'Restaurant').trim().slice(0, 120) || 'Restaurant';
    const initialHistoryTimestamp = new Date().toISOString();
    const resolvedOrderType = verifiedTableId
      ? OrderType.DINE_IN
      : orderingSettings.enableCounterOrdering
        ? OrderType.COUNTER
        : OrderType.DINE_IN;

    const orderDoc = {
      id: orderId,
      restaurantId,
      tableId: verifiedTableId,
      tableNumber: verifiedTableNumber,
      orderNumber,
      accessToken,
      requestId: safeRequestId,
      customer: {
        name: normalizedCustomerName,
        phone: normalizedCustomerPhone,
      },
      items: validation.validatedItems,
      subtotal: validation.subtotal,
      tax: validation.tax,
      serviceCharge: validation.serviceCharge,
      total: validation.total,
      currency,
      orderType: resolvedOrderType,
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.UNPAID,
      notes: cleanNotes,
      statusHistory: [
        {
          status: OrderStatus.PENDING,
          timestamp: initialHistoryTimestamp,
        },
      ],
      preparationTimeMinutes: null,
      preparationStartedAt: null,
      estimatedReadyAt: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    const publicOrderViewDoc = {
      orderId,
      restaurantId,
      restaurantSlug: safeSlug,
      restaurantName: safeRestaurantName,
      accessToken,
      orderNumber,
      tableId: verifiedTableId,
      tableNumber: verifiedTableNumber,
      customerName: normalizedCustomerName,
      items: validation.validatedItems,
      subtotal: validation.subtotal,
      tax: validation.tax,
      serviceCharge: validation.serviceCharge,
      total: validation.total,
      currency,
      orderType: resolvedOrderType,
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.UNPAID,
      notes: cleanNotes,
      preparationTimeMinutes: null,
      preparationStartedAt: null,
      estimatedReadyAt: null,
      statusTimeline: [
        {
          status: OrderStatus.PENDING,
          timestamp: initialHistoryTimestamp,
        },
      ],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    step = 'commit';
    const batch = writeBatch(db);
    batch.set(orderRef, orderDoc);
    batch.set(publicOrderRef, publicOrderViewDoc);
    await withTimeout(batch.commit(), ORDER_REQUEST_TIMEOUT_MS);

    const createdView: PublicOrderView = {
      orderId,
      restaurantId,
      restaurantSlug: safeSlug,
      restaurantName: safeRestaurantName,
      accessToken,
      orderNumber,
      tableId: verifiedTableId,
      tableNumber: verifiedTableNumber,
      customerName: normalizedCustomerName,
      items: validation.validatedItems,
      subtotal: validation.subtotal,
      tax: validation.tax,
      serviceCharge: validation.serviceCharge,
      total: validation.total,
      currency,
      orderType: resolvedOrderType,
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.UNPAID,
      notes: cleanNotes,
      preparationTimeMinutes: null,
      preparationStartedAt: null,
      estimatedReadyAt: null,
      statusTimeline: [
        {
          status: OrderStatus.PENDING,
          timestamp: initialHistoryTimestamp,
        },
      ],
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    };

    return {
      ok: true,
      order: createdView,
    };
  } catch (err) {
    logStructuredFirestoreError(err, 'write', `restaurants/${restaurantId}/orders (${step})`);
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code || '').toLowerCase()
        : '';
    if (code === 'already-exists') {
      return {
        ok: false,
        code: 'DUPLICATE_OR_BLOCKED_ORDER',
        message:
          'This order was already submitted. Please check your order status before trying again.',
      };
    }
    if (code === 'permission-denied') {
      return {
        ok: false,
        code: 'PERMISSION_DENIED',
        message: "We couldn't place your order right now. Please try again.",
      };
    }
    if (isNetworkOrOfflineError(err)) {
      return {
        ok: false,
        code: 'NETWORK_ERROR',
        message: 'Unable to place your order. Check your connection and try again.',
      };
    }
    return {
      ok: false,
      code: 'ORDER_CREATION_FAILED',
      message: "We couldn't place your order. Please try again.",
    };
  }
}

export async function createOrder(
  payload: CreateOrderPayload
): Promise<CreateOrderResponse> {
  const dedupeKey = `${(payload.restaurantId || '').trim()}:${(payload.requestId || '').trim()}`;
  const existingInFlight = dedupeKey.length > 1 ? inFlightOrderCreations.get(dedupeKey) : undefined;
  if (existingInFlight) {
    return existingInFlight;
  }

  const runPromise = createOrderDirectInFirestore(payload).finally(() => {
    inFlightOrderCreations.delete(dedupeKey);
  });

  if (dedupeKey.length > 1) {
    inFlightOrderCreations.set(dedupeKey, runPromise);
  }

  return runPromise;
}

export async function getOrder(
  restaurantId: string,
  accessToken: string
): Promise<PublicOrderView | null> {
  if (!restaurantId || !accessToken) return null;
  const snap = await withTimeout(
    getDoc(doc(db, 'restaurants', restaurantId, 'publicOrderViews', accessToken))
  );
  if (!snap.exists()) return null;
  return snap.data() as PublicOrderView;
}

export function subscribeToOrder(
  restaurantId: string,
  accessToken: string,
  onUpdate: (order: PublicOrderView | null) => void,
  onError: (message: string) => void
): Unsubscribe {
  const ref = doc(db, 'restaurants', restaurantId, 'publicOrderViews', accessToken);
  return onSnapshot(
    ref,
    (snapshot) => {
      if (!snapshot.exists()) {
        onUpdate(null);
        return;
      }
      onUpdate(snapshot.data() as PublicOrderView);
    },
    () => {
      onError('Connection interrupted — showing last known order status.');
    }
  );
}

// -----------------------------------------------------------------------------
// Staff Real-Time Subscriptions & Paginated Order History
// -----------------------------------------------------------------------------
export interface OrderActor {
  uid: string;
  role: UserRole;
}

export interface SubscribeOrdersOptions {
  datePreset?: DatePreset;
  customDate?: string;
  maxLimit?: number;
}

function normalizeOrderDoc(docSnap: QueryDocumentSnapshot): Order {
  const data = docSnap.data() as Order;
  return {
    ...data,
    id: docSnap.id,
  };
}

/**
 * Subscribes in real time to restaurant-scoped orders.
 * Uses indexed date-range queries when available and falls back seamlessly
 * to a bounded restaurant-scoped query if composite indexes are not yet deployed.
 */
export function subscribeToOrders(
  restaurantId: string,
  options: SubscribeOrdersOptions,
  onUpdate: (orders: Order[]) => void,
  onError: (message: string) => void
): Unsubscribe {
  const ordersCol = collection(db, 'restaurants', restaurantId, 'orders');
  const maxLimit = options.maxLimit ?? 250;
  const preset = options.datePreset ?? 'today';
  const { startMs, endMs } = getDateRangeBounds(preset, options.customDate);
  // For 'today', never cap the upper bound so orders placed past midnight or with minor
  // browser-vs-server clock skew always stream in immediately.
  const effectiveEndMs = preset === 'today' ? null : endMs;

  let activeUnsub: Unsubscribe | null = null;
  let disposed = false;

  const filterAndSortClient = (raw: Order[]): Order[] => {
    const filtered = raw.filter((o) => {
      if (startMs === null && effectiveEndMs === null) return true;
      const ms = toEpochMs(o.createdAt);
      if (ms === null) return true;
      if (startMs !== null && ms < startMs) return false;
      if (effectiveEndMs !== null && ms > effectiveEndMs) return false;
      return true;
    });
    filtered.sort((a, b) => (toEpochMs(b.createdAt) ?? 0) - (toEpochMs(a.createdAt) ?? 0));
    return filtered;
  };

  const attachFallbackListener = () => {
    if (disposed) return;
    const fallbackQuery = query(
      ordersCol,
      where('restaurantId', '==', restaurantId),
      fbLimit(Math.min(350, maxLimit))
    );
    activeUnsub = onSnapshot(
      fallbackQuery,
      (snap) => {
        if (disposed) return;
        const orders = snap.docs.map(normalizeOrderDoc);
        onUpdate(filterAndSortClient(orders));
      },
      (err) => {
        if (disposed) return;
        logStructuredFirestoreError(err, 'list', `restaurants/${restaurantId}/orders`);
        onError('Unable to sync orders right now. Check your connection.');
      }
    );
  };

  const constraints = [where('restaurantId', '==', restaurantId)];
  if (startMs !== null) {
    constraints.push(where('createdAt', '>=', Timestamp.fromMillis(startMs)));
  }
  if (effectiveEndMs !== null) {
    constraints.push(where('createdAt', '<=', Timestamp.fromMillis(effectiveEndMs)));
  }

  const primaryQuery = query(
    ordersCol,
    ...constraints,
    orderBy('createdAt', 'desc'),
    fbLimit(maxLimit)
  );

  activeUnsub = onSnapshot(
    primaryQuery,
    (snap) => {
      if (disposed) return;
      onUpdate(snap.docs.map(normalizeOrderDoc));
    },
    (err) => {
      if (disposed) return;
      if (isMissingIndexError(err)) {
        attachFallbackListener();
        return;
      }
      logStructuredFirestoreError(err, 'list', `restaurants/${restaurantId}/orders`);
      onError('Unable to sync orders right now. Check your connection.');
    }
  );

  return () => {
    disposed = true;
    if (activeUnsub) activeUnsub();
  };
}

/**
 * Dedicated real-time listener for the Kitchen Display System.
 * Subscribes to all active operational statuses (PENDING, CONFIRMED, PREPARING, READY)
 * without a date-cutoff window so live orders always appear immediately regardless of
 * midnight rollover, device clock skew, or composite index deployment status.
 */
export function subscribeToActiveKitchenOrders(
  restaurantId: string,
  onUpdate: (orders: Order[]) => void,
  onError: (message: string) => void,
  maxLimit: number = 200
): Unsubscribe {
  const ordersCol = collection(db, 'restaurants', restaurantId, 'orders');
  let activeUnsub: Unsubscribe | null = null;
  let disposed = false;

  const normalizeActive = (raw: Order[]): Order[] => {
    const active = raw.filter((o) => ACTIVE_ORDER_STATUSES.includes(o.status));
    active.sort((a, b) => (toEpochMs(b.createdAt) ?? 0) - (toEpochMs(a.createdAt) ?? 0));
    return active;
  };

  const attachSingleFieldFallback = () => {
    if (disposed) return;
    const basicQuery = query(
      ordersCol,
      where('restaurantId', '==', restaurantId),
      fbLimit(350)
    );
    activeUnsub = onSnapshot(
      basicQuery,
      (snap) => {
        if (disposed) return;
        onUpdate(normalizeActive(snap.docs.map(normalizeOrderDoc)));
      },
      (err) => {
        if (disposed) return;
        logStructuredFirestoreError(err, 'list', `restaurants/${restaurantId}/orders`);
        onError('Unable to sync kitchen orders right now. Check your connection.');
      }
    );
  };

  const attachOrderedFallback = () => {
    if (disposed) return;
    const orderedQuery = query(
      ordersCol,
      where('restaurantId', '==', restaurantId),
      orderBy('createdAt', 'desc'),
      fbLimit(250)
    );
    activeUnsub = onSnapshot(
      orderedQuery,
      (snap) => {
        if (disposed) return;
        onUpdate(normalizeActive(snap.docs.map(normalizeOrderDoc)));
      },
      (err) => {
        if (disposed) return;
        if (isMissingIndexError(err)) {
          attachSingleFieldFallback();
          return;
        }
        logStructuredFirestoreError(err, 'list', `restaurants/${restaurantId}/orders`);
        onError('Unable to sync kitchen orders right now. Check your connection.');
      }
    );
  };

  const primaryQuery = query(
    ordersCol,
    where('restaurantId', '==', restaurantId),
    where('status', 'in', ACTIVE_ORDER_STATUSES),
    fbLimit(maxLimit)
  );

  activeUnsub = onSnapshot(
    primaryQuery,
    (snap) => {
      if (disposed) return;
      onUpdate(normalizeActive(snap.docs.map(normalizeOrderDoc)));
    },
    (err) => {
      if (disposed) return;
      if (isMissingIndexError(err)) {
        attachOrderedFallback();
        return;
      }
      logStructuredFirestoreError(err, 'list', `restaurants/${restaurantId}/orders`);
      onError('Unable to sync kitchen orders right now. Check your connection.');
    }
  );

  return () => {
    disposed = true;
    if (activeUnsub) activeUnsub();
  };
}

/**
 * Lightweight real-time listener strictly for PENDING orders count in the Admin sidebar badge.
 */
export function subscribeToPendingOrderCount(
  restaurantId: string,
  onCount: (count: number) => void,
  onError?: (message: string) => void
): Unsubscribe {
  const q = query(
    collection(db, 'restaurants', restaurantId, 'orders'),
    where('restaurantId', '==', restaurantId),
    where('status', '==', OrderStatus.PENDING),
    fbLimit(100)
  );

  return onSnapshot(
    q,
    (snap) => {
      onCount(snap.size);
    },
    (err) => {
      logStructuredFirestoreError(err, 'list', `restaurants/${restaurantId}/orders`);
      if (onError) onError('Unable to load pending order badge.');
    }
  );
}

export interface GetOrdersPageOptions {
  pageSize?: number;
  cursor?: QueryDocumentSnapshot | null;
  status?: 'ALL' | OrderStatus;
  datePreset?: DatePreset;
  customDate?: string;
}

export interface GetOrdersPageResult {
  orders: Order[];
  lastDoc: QueryDocumentSnapshot | null;
  hasMore: boolean;
  usedFallback: boolean;
}

/**
 * Fetches paginated historical orders for /admin/orders/history without loading unbounded collections.
 */
export async function getOrders(
  restaurantId: string,
  options: GetOrdersPageOptions = {}
): Promise<GetOrdersPageResult> {
  const pageSize = Math.min(50, Math.max(5, options.pageSize ?? 25));
  const ordersCol = collection(db, 'restaurants', restaurantId, 'orders');
  const { startMs, endMs } = getDateRangeBounds(
    options.datePreset ?? 'all',
    options.customDate
  );

  try {
    const constraints = [where('restaurantId', '==', restaurantId)];
    if (options.status && options.status !== 'ALL') {
      constraints.push(where('status', '==', options.status));
    }
    if (startMs !== null) {
      constraints.push(where('createdAt', '>=', Timestamp.fromMillis(startMs)));
    }
    if (endMs !== null) {
      constraints.push(where('createdAt', '<=', Timestamp.fromMillis(endMs)));
    }

    const q = options.cursor
      ? query(
          ordersCol,
          ...constraints,
          orderBy('createdAt', 'desc'),
          startAfter(options.cursor),
          fbLimit(pageSize + 1)
        )
      : query(
          ordersCol,
          ...constraints,
          orderBy('createdAt', 'desc'),
          fbLimit(pageSize + 1)
        );

    const snap = await withTimeout(getDocs(q));
    const hasMore = snap.docs.length > pageSize;
    const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;

    return {
      orders: pageDocs.map(normalizeOrderDoc),
      lastDoc: pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null,
      hasMore,
      usedFallback: false,
    };
  } catch (err) {
    if (!isMissingIndexError(err)) {
      logStructuredFirestoreError(err, 'list', `restaurants/${restaurantId}/orders`);
      throw new Error('Unable to load order history. Check your connection.');
    }

    // Graceful fallback when composite index is not yet created
    const fallbackSnap = await withTimeout(
      getDocs(
        query(ordersCol, where('restaurantId', '==', restaurantId), fbLimit(250))
      )
    );
    const all = fallbackSnap.docs
      .map(normalizeOrderDoc)
      .filter((o) => {
        if (options.status && options.status !== 'ALL' && o.status !== options.status) {
          return false;
        }
        if (startMs !== null && endMs !== null) {
          const ms = toEpochMs(o.createdAt);
          if (ms !== null && (ms < startMs || ms > endMs)) return false;
        }
        return true;
      })
      .sort((a, b) => (toEpochMs(b.createdAt) ?? 0) - (toEpochMs(a.createdAt) ?? 0));

    return {
      orders: all,
      lastDoc: null,
      hasMore: false,
      usedFallback: true,
    };
  }
}

// -----------------------------------------------------------------------------
// Atomic Staff Order Lifecycle Mutations (Validated + Server Timestamps)
// -----------------------------------------------------------------------------
function buildPublicTimelineFromHistory(
  history: readonly OrderStatusHistoryEntry[]
): PublicOrderTimelineEntry[] {
  const compact: PublicOrderTimelineEntry[] = [];
  for (const entry of history) {
    const ms = toEpochMs(entry.timestamp);
    const iso = ms !== null ? new Date(ms).toISOString() : new Date(getSyncedNowMs()).toISOString();
    if (!compact.some((item) => item.status === entry.status)) {
      compact.push({ status: entry.status, timestamp: iso });
    }
  }
  return compact.slice(-10);
}

function assertStaffOrderAuth(restaurantId: string, order: Order, actor: OrderActor): void {
  if (!auth.currentUser || auth.currentUser.uid !== actor.uid) {
    throw new Error('You must be signed in to update orders.');
  }
  if (!auth.currentUser.emailVerified) {
    throw new Error('Please verify your email address before updating orders.');
  }
  if (!restaurantId || order.restaurantId !== restaurantId) {
    throw new Error('This order does not belong to the active restaurant.');
  }
}

function mapStaffUpdateError(error: unknown, orderPath: string): Error {
  logStructuredFirestoreError(error, 'update', orderPath);
  if (isNetworkOrOfflineError(error)) {
    return new Error('Unable to update order. Check your connection.');
  }
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code || '').toLowerCase()
      : '';
  const msg = error instanceof Error ? error.message : String(error);
  if (code === 'permission-denied' || msg.toLowerCase().includes('permission')) {
    return new Error('You do not have permission to perform this action.');
  }
  return error instanceof Error
    ? error
    : new Error('Unable to update order. Check your connection.');
}

export async function acceptOrder(
  restaurantId: string,
  order: Order,
  actor: OrderActor
): Promise<void> {
  assertStaffOrderAuth(restaurantId, order, actor);
  if (!canTransitionOrderStatus(order.status, OrderStatus.CONFIRMED)) {
    throw new Error(`Cannot accept an order that is currently ${order.status}.`);
  }

  await syncServerClockOffset();
  const nowIso = new Date(getSyncedNowMs()).toISOString();
  const nextHistory: OrderStatusHistoryEntry[] = [
    ...(Array.isArray(order.statusHistory) ? order.statusHistory.slice(-28) : []),
    {
      status: OrderStatus.CONFIRMED,
      timestamp: nowIso,
      changedBy: actor.uid,
      changedByRole: actor.role,
    },
  ];

  const orderPath = `restaurants/${restaurantId}/orders/${order.id}`;
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'restaurants', restaurantId, 'orders', order.id), {
      status: OrderStatus.CONFIRMED,
      statusHistory: nextHistory,
      updatedAt: serverTimestamp(),
    });
    batch.update(
      doc(db, 'restaurants', restaurantId, 'publicOrderViews', order.accessToken),
      {
        status: OrderStatus.CONFIRMED,
        statusTimeline: buildPublicTimelineFromHistory(nextHistory),
        updatedAt: serverTimestamp(),
      }
    );
    await withTimeout(batch.commit());
  } catch (err) {
    throw mapStaffUpdateError(err, orderPath);
  }
}

export async function rejectOrder(
  restaurantId: string,
  order: Order,
  actor: OrderActor,
  options?: { reason?: string; note?: string }
): Promise<void> {
  assertStaffOrderAuth(restaurantId, order, actor);
  if (!canTransitionOrderStatus(order.status, OrderStatus.CANCELLED)) {
    throw new Error(`Only PENDING orders can be rejected.`);
  }

  await syncServerClockOffset();
  const nowIso = new Date(getSyncedNowMs()).toISOString();
  const cleanReason = sanitizeOrderText(options?.reason || '', 120) || null;
  const cleanNote = sanitizeOrderText(options?.note || '', 300) || null;

  const historyEntry: OrderStatusHistoryEntry = {
    status: OrderStatus.CANCELLED,
    timestamp: nowIso,
    changedBy: actor.uid,
    changedByRole: actor.role,
    ...(cleanReason ? { note: cleanReason } : {}),
  };
  const nextHistory = [
    ...(Array.isArray(order.statusHistory) ? order.statusHistory.slice(-28) : []),
    historyEntry,
  ];

  const orderPath = `restaurants/${restaurantId}/orders/${order.id}`;
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'restaurants', restaurantId, 'orders', order.id), {
      status: OrderStatus.CANCELLED,
      statusHistory: nextHistory,
      cancelReason: cleanReason,
      cancelNote: cleanNote,
      cancelledAt: serverTimestamp(),
      cancelledBy: actor.uid,
      cancelledByRole: actor.role,
      updatedAt: serverTimestamp(),
    });
    batch.update(
      doc(db, 'restaurants', restaurantId, 'publicOrderViews', order.accessToken),
      {
        status: OrderStatus.CANCELLED,
        // Never expose internal staff cancelNote to customers — friendly reason only
        cancelReason: cleanReason,
        cancelledAt: serverTimestamp(),
        statusTimeline: buildPublicTimelineFromHistory(nextHistory),
        updatedAt: serverTimestamp(),
      }
    );
    await withTimeout(batch.commit());
    recordOrderAuditLogBestEffort(restaurantId, actor, {
      action: 'ORDER_CANCELLED',
      orderId: order.id,
      orderNumber: order.orderNumber,
      summary: `Rejected order ${order.orderNumber}`,
      details: cleanReason || undefined,
    });
  } catch (err) {
    throw mapStaffUpdateError(err, orderPath);
  }
}

export async function startPreparing(
  restaurantId: string,
  order: Order,
  preparationTimeMinutes: number,
  actor: OrderActor
): Promise<void> {
  assertStaffOrderAuth(restaurantId, order, actor);
  if (!canTransitionOrderStatus(order.status, OrderStatus.PREPARING)) {
    throw new Error(`Order must be CONFIRMED before starting preparation.`);
  }

  const check = validatePreparationTimeMinutes(preparationTimeMinutes);
  if (!check.valid || check.minutes === null) {
    throw new Error(check.error || 'Invalid preparation time.');
  }

  // Refresh server clock offset so estimatedReadyAt aligns with Firestore request.time
  await syncServerClockOffset(true);
  const syncedNowMs = getSyncedNowMs();
  const estimatedReadyAt = Timestamp.fromMillis(syncedNowMs + check.minutes * 60_000);
  const nowIso = new Date(syncedNowMs).toISOString();

  const nextHistory: OrderStatusHistoryEntry[] = [
    ...(Array.isArray(order.statusHistory) ? order.statusHistory.slice(-28) : []),
    {
      status: OrderStatus.PREPARING,
      timestamp: nowIso,
      changedBy: actor.uid,
      changedByRole: actor.role,
      preparationTimeMinutes: check.minutes,
    },
  ];

  const orderPath = `restaurants/${restaurantId}/orders/${order.id}`;
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'restaurants', restaurantId, 'orders', order.id), {
      status: OrderStatus.PREPARING,
      statusHistory: nextHistory,
      preparationTimeMinutes: check.minutes,
      preparationStartedAt: serverTimestamp(),
      estimatedReadyAt,
      updatedAt: serverTimestamp(),
    });
    batch.update(
      doc(db, 'restaurants', restaurantId, 'publicOrderViews', order.accessToken),
      {
        status: OrderStatus.PREPARING,
        preparationTimeMinutes: check.minutes,
        preparationStartedAt: serverTimestamp(),
        estimatedReadyAt,
        statusTimeline: buildPublicTimelineFromHistory(nextHistory),
        updatedAt: serverTimestamp(),
      }
    );
    await withTimeout(batch.commit());
  } catch (err) {
    throw mapStaffUpdateError(err, orderPath);
  }
}

export async function adjustPreparationTime(
  restaurantId: string,
  order: Order,
  adjustment: { mode: 'EXTEND' | 'SET'; minutes: number },
  actor: OrderActor
): Promise<void> {
  assertStaffOrderAuth(restaurantId, order, actor);
  if (order.status !== OrderStatus.PREPARING) {
    throw new Error('Preparation time can only be adjusted while the order is PREPARING.');
  }

  const check = validatePreparationTimeMinutes(adjustment.minutes);
  if (!check.valid || check.minutes === null) {
    throw new Error(check.error || 'Invalid preparation time.');
  }

  await syncServerClockOffset(true);
  const syncedNowMs = getSyncedNowMs();
  const currentEstMs = toEpochMs(order.estimatedReadyAt);
  const startMs = toEpochMs(order.preparationStartedAt);

  const calc = calculateAdjustedPreparationTime({
    mode: adjustment.mode,
    minutes: check.minutes,
    nowMs: syncedNowMs,
    currentEstimatedReadyAtMs: currentEstMs,
    preparationStartedAtMs: startMs,
  });

  const newEstimatedReadyAt = Timestamp.fromMillis(calc.newEstimatedReadyAtMs);
  const auditEntry: PreparationTimeAuditEntry = {
    action: 'PREPARATION_TIME_CHANGED',
    previousEstimatedReadyAt: currentEstMs !== null ? new Date(currentEstMs).toISOString() : null,
    newEstimatedReadyAt: new Date(calc.newEstimatedReadyAtMs).toISOString(),
    previousDurationMinutes: order.preparationTimeMinutes,
    newDurationMinutes: calc.newTotalDurationMinutes,
    adjustmentType: adjustment.mode,
    changedBy: actor.uid,
    changedByRole: actor.role,
    timestamp: new Date(syncedNowMs).toISOString(),
  };

  const nextAuditHistory = [
    ...(Array.isArray(order.preparationTimeHistory)
      ? order.preparationTimeHistory.slice(-28)
      : []),
    auditEntry,
  ];

  const orderPath = `restaurants/${restaurantId}/orders/${order.id}`;
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'restaurants', restaurantId, 'orders', order.id), {
      preparationTimeMinutes: calc.newTotalDurationMinutes,
      estimatedReadyAt: newEstimatedReadyAt,
      preparationTimeHistory: nextAuditHistory,
      updatedAt: serverTimestamp(),
    });
    batch.update(
      doc(db, 'restaurants', restaurantId, 'publicOrderViews', order.accessToken),
      {
        preparationTimeMinutes: calc.newTotalDurationMinutes,
        estimatedReadyAt: newEstimatedReadyAt,
        updatedAt: serverTimestamp(),
      }
    );
    await withTimeout(batch.commit());
    recordOrderAuditLogBestEffort(restaurantId, actor, {
      action: 'ORDER_PREP_TIME_UPDATED',
      orderId: order.id,
      orderNumber: order.orderNumber,
      summary: `Adjusted prep time for ${order.orderNumber} to ${calc.newTotalDurationMinutes}m`,
      details: `${adjustment.mode} ${check.minutes}m`,
    });
  } catch (err) {
    throw mapStaffUpdateError(err, orderPath);
  }
}

export async function markReady(
  restaurantId: string,
  order: Order,
  actor: OrderActor
): Promise<void> {
  assertStaffOrderAuth(restaurantId, order, actor);
  if (!canTransitionOrderStatus(order.status, OrderStatus.READY)) {
    throw new Error('Only PREPARING orders can be marked ready.');
  }

  await syncServerClockOffset();
  const nowIso = new Date(getSyncedNowMs()).toISOString();
  const nextHistory: OrderStatusHistoryEntry[] = [
    ...(Array.isArray(order.statusHistory) ? order.statusHistory.slice(-28) : []),
    {
      status: OrderStatus.READY,
      timestamp: nowIso,
      changedBy: actor.uid,
      changedByRole: actor.role,
    },
  ];

  const orderPath = `restaurants/${restaurantId}/orders/${order.id}`;
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'restaurants', restaurantId, 'orders', order.id), {
      status: OrderStatus.READY,
      statusHistory: nextHistory,
      readyAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    batch.update(
      doc(db, 'restaurants', restaurantId, 'publicOrderViews', order.accessToken),
      {
        status: OrderStatus.READY,
        statusTimeline: buildPublicTimelineFromHistory(nextHistory),
        updatedAt: serverTimestamp(),
      }
    );
    await withTimeout(batch.commit());
  } catch (err) {
    throw mapStaffUpdateError(err, orderPath);
  }
}

export async function completeOrder(
  restaurantId: string,
  order: Order,
  actor: OrderActor
): Promise<void> {
  assertStaffOrderAuth(restaurantId, order, actor);
  if (!canTransitionOrderStatus(order.status, OrderStatus.COMPLETED)) {
    throw new Error('Only READY orders can be completed.');
  }

  await syncServerClockOffset();
  const nowIso = new Date(getSyncedNowMs()).toISOString();
  const nextHistory: OrderStatusHistoryEntry[] = [
    ...(Array.isArray(order.statusHistory) ? order.statusHistory.slice(-28) : []),
    {
      status: OrderStatus.COMPLETED,
      timestamp: nowIso,
      changedBy: actor.uid,
      changedByRole: actor.role,
    },
  ];

  const orderPath = `restaurants/${restaurantId}/orders/${order.id}`;
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'restaurants', restaurantId, 'orders', order.id), {
      status: OrderStatus.COMPLETED,
      statusHistory: nextHistory,
      completedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    batch.update(
      doc(db, 'restaurants', restaurantId, 'publicOrderViews', order.accessToken),
      {
        status: OrderStatus.COMPLETED,
        statusTimeline: buildPublicTimelineFromHistory(nextHistory),
        updatedAt: serverTimestamp(),
      }
    );
    await withTimeout(batch.commit());
  } catch (err) {
    throw mapStaffUpdateError(err, orderPath);
  }
}

/**
 * Customer self-cancellation strictly while PENDING.
 * Executes atomically directly against Firestore using the order's 32-char accessToken
 * so cancellation works reliably across all preview and deployed environments.
 */
export async function cancelOrderByCustomer(
  restaurantId: string,
  orderId: string,
  accessToken: string
): Promise<{ ok: boolean; message?: string }> {
  const cleanRestaurantId = (restaurantId || '').trim();
  const cleanOrderId = (orderId || '').trim();
  const cleanToken = (accessToken || '').trim();
  if (!cleanRestaurantId || !cleanOrderId || !cleanToken) {
    return { ok: false, message: 'Invalid order cancellation request.' };
  }

  try {
    const publicOrderRef = doc(
      db,
      'restaurants',
      cleanRestaurantId,
      'publicOrderViews',
      cleanToken
    );
    const pubSnap = await withTimeout(getDoc(publicOrderRef), ORDER_REQUEST_TIMEOUT_MS);
    if (!pubSnap.exists()) {
      return { ok: false, message: 'Order not found.' };
    }

    const pubData = pubSnap.data() as PublicOrderView;
    if (pubData.orderId !== cleanOrderId) {
      return { ok: false, message: 'Invalid order token.' };
    }
    if (pubData.status !== OrderStatus.PENDING) {
      return {
        ok: false,
        message:
          'This order has already been accepted by the restaurant and can no longer be cancelled.',
      };
    }

    const nowIso = new Date().toISOString();
    const nextTimeline = [
      ...(Array.isArray(pubData.statusTimeline) ? pubData.statusTimeline.slice(-10) : []),
      { status: OrderStatus.CANCELLED, timestamp: nowIso },
    ];

    const batch = writeBatch(db);
    batch.update(doc(db, 'restaurants', cleanRestaurantId, 'orders', cleanOrderId), {
      status: OrderStatus.CANCELLED,
      cancelReason: 'Cancelled by customer',
      cancelledAt: serverTimestamp(),
      cancelledBy: 'CUSTOMER',
      cancelledByRole: 'CUSTOMER',
      statusHistory: arrayUnion({
        status: OrderStatus.CANCELLED,
        timestamp: nowIso,
        changedBy: 'CUSTOMER',
        changedByRole: 'CUSTOMER',
      }),
      updatedAt: serverTimestamp(),
    });
    batch.update(publicOrderRef, {
      status: OrderStatus.CANCELLED,
      cancelReason: 'Cancelled by customer',
      cancelledAt: serverTimestamp(),
      statusTimeline: nextTimeline,
      updatedAt: serverTimestamp(),
    });

    await withTimeout(batch.commit(), ORDER_REQUEST_TIMEOUT_MS);
    return { ok: true };
  } catch (err) {
    logStructuredFirestoreError(err, 'update', `restaurants/${cleanRestaurantId}/orders/${cleanOrderId}`);
    if (isNetworkOrOfflineError(err)) {
      return {
        ok: false,
        message: 'Unable to cancel this order right now. Check your connection.',
      };
    }
    return {
      ok: false,
      message: 'Unable to cancel this order. It may have already been accepted by the kitchen.',
    };
  }
}

// -----------------------------------------------------------------------------
// Session-Only Recent Order Reference Store (Current Browser Session Only)
// -----------------------------------------------------------------------------
export function saveSessionOrderRef(order: PublicOrderView): void {
  if (typeof window === 'undefined') return;
  try {
    const existing = getSessionOrderRefs();
    const nextRef: SessionOrderReference = {
      orderId: order.orderId,
      orderNumber: order.orderNumber,
      restaurantId: order.restaurantId,
      restaurantSlug: order.restaurantSlug,
      restaurantName: order.restaurantName,
      accessToken: order.accessToken,
      tableNumber: order.tableNumber,
      total: order.total,
      currency: order.currency,
      createdAtMs: Date.now(),
    };
    const deduped = [
      nextRef,
      ...existing.filter((entry) => entry.orderId !== order.orderId),
    ].slice(0, 10);
    window.sessionStorage.setItem(SESSION_ORDERS_KEY, JSON.stringify(deduped));
  } catch {
    // Ignore storage errors
  }
}

export function getSessionOrderRefs(restaurantId?: string): SessionOrderReference[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.sessionStorage.getItem(SESSION_ORDERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid = parsed.filter(
      (entry): entry is SessionOrderReference =>
        Boolean(entry) &&
        typeof entry === 'object' &&
        typeof entry.orderId === 'string' &&
        typeof entry.restaurantId === 'string' &&
        typeof entry.accessToken === 'string'
    );
    return restaurantId
      ? valid.filter((entry) => entry.restaurantId === restaurantId)
      : valid;
  } catch {
    return [];
  }
}

export function findSessionOrderRef(orderId: string): SessionOrderReference | null {
  if (!orderId) return null;
  const list = getSessionOrderRefs();
  return list.find((entry) => entry.orderId === orderId) ?? null;
}

export const orderService = {
  syncServerClockOffset,
  getSyncedNowMs,
  validateOrderBeforeCheckout,
  createOrder,
  getOrder,
  subscribeToOrder,
  getOrders,
  subscribeToOrders,
  subscribeToActiveKitchenOrders,
  subscribeToPendingOrderCount,
  acceptOrder,
  rejectOrder,
  startPreparing,
  adjustPreparationTime,
  markReady,
  completeOrder,
  cancelOrderByCustomer,
  saveSessionOrderRef,
  getSessionOrderRefs,
  findSessionOrderRef,
};

