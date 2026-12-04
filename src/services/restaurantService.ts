import type { User } from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit as fbLimit,
  query,
  serverTimestamp,
  where,
  writeBatch,
} from 'firebase/firestore';
import { auth, db } from '../lib/firebase';
import { AppServiceError, handleFirestoreError, OperationType } from '../lib/firestoreError';
import { MemberStatus, UserRole } from '../constants/roles';
import { VALIDATION_LIMITS } from '../constants/defaults';
import { syncUserProfile } from './authService';
import type {
  CreateRestaurantInput,
  MenuCategory,
  MenuItem,
  PublicRestaurant,
  Restaurant,
  UpdateRestaurantProfileInput,
  UserMembership,
} from '../types/models';
import { generateSlug, isValidSlug } from '../utils/slug';
import { sanitizeCreateRestaurantInput, validateCreateRestaurantInput } from '../utils/validators';

export interface CreateRestaurantOptions {
  allowAdditional?: boolean;
}

const inFlightCreateByUid = new Map<string, Promise<{ restaurantId: string; slug: string }>>();

function getFirebaseErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const raw = String((error as { code?: unknown }).code || '').trim();
    if (raw) return raw.replace(/^firestore\//, '');
  }
  if (error instanceof Error) {
    const lower = error.message.toLowerCase();
    if (lower.includes('permission-denied') || lower.includes('missing or insufficient permissions')) {
      return 'permission-denied';
    }
    if (lower.includes('unauthenticated')) return 'unauthenticated';
    if (lower.includes('already-exists')) return 'already-exists';
    if (lower.includes('unavailable') || lower.includes('offline')) return 'unavailable';
    if (lower.includes('deadline-exceeded')) return 'deadline-exceeded';
    if (lower.includes('resource-exhausted')) return 'resource-exhausted';
  }
  return 'unknown';
}

function logRestaurantCreateDiag(step: string, path: string, errorCode?: string): void {
  if (!import.meta.env.DEV) return;
  console.info(`[RESTAURANT CREATE] step: ${step}`);
  console.info(`[RESTAURANT CREATE] path: ${path}`);
  if (errorCode) {
    console.error(`[RESTAURANT CREATE] Firebase error code: ${errorCode}`);
  }
}

/**
 * Checks if a public restaurant slug is available via single-document lookup (never lists restaurants).
 */
export async function checkSlugAvailability(rawSlug: string): Promise<boolean> {
  const slug = generateSlug(rawSlug);
  if (!isValidSlug(slug)) {
    return false;
  }

  const path = `publicRestaurants/${slug}`;
  logRestaurantCreateDiag('check-slug-availability', path);
  try {
    const snap = await getDoc(doc(db, 'publicRestaurants', slug));
    return !snap.exists();
  } catch (error) {
    const code = getFirebaseErrorCode(error);
    logRestaurantCreateDiag('check-slug-availability', path, code);
    if (code === 'permission-denied') {
      // Unpublished storefront owned by another tenant denies public get — treat slug as taken
      return false;
    }
    if (code === 'unavailable' || code === 'deadline-exceeded') {
      throw new AppServiceError(
        code,
        'Unable to verify slug availability right now. Please check your connection and try again.',
        error instanceof Error ? error.message : String(error),
        OperationType.GET,
        path
      );
    }
    handleFirestoreError(error, OperationType.GET, path);
  }
}

/**
 * Atomically creates a multi-tenant restaurant workspace, OWNER staff record,
 * public storefront record, and user membership index in a single writeBatch.
 */
export async function createRestaurant(
  user: User,
  input: CreateRestaurantInput,
  options?: CreateRestaurantOptions
): Promise<{ restaurantId: string; slug: string }> {
  const uid = user?.uid?.trim();
  const activeAuthUser = auth.currentUser;
  if (!uid || !activeAuthUser || activeAuthUser.uid !== uid) {
    logRestaurantCreateDiag('verify-auth', 'auth/currentUser', 'unauthenticated');
    throw new AppServiceError(
      'unauthenticated',
      'Your sign-in session is missing or expired. Please sign in again before creating a restaurant.'
    );
  }

  const existingPromise = inFlightCreateByUid.get(uid);
  if (existingPromise) {
    return existingPromise;
  }

  const run = (async (): Promise<{ restaurantId: string; slug: string }> => {
    // 1. Validate inputs
    const validationErrors = validateCreateRestaurantInput(input);
    const firstError = Object.values(validationErrors)[0];
    if (firstError) {
      throw new AppServiceError('validation-error', firstError);
    }

    const ownerEmail = (activeAuthUser.email || user.email || '')
      .trim()
      .slice(0, VALIDATION_LIMITS.EMAIL_MAX);
    if (ownerEmail.length < 3) {
      throw new AppServiceError(
        'validation-error',
        'A valid account email is required to register as restaurant Owner.'
      );
    }

    const sanitized = sanitizeCreateRestaurantInput(input);

    // 2. Check whether user already has a restaurant membership (prevents accidental duplicate first-owner writes)
    const membershipsPath = `userMemberships/${uid}/restaurants`;
    logRestaurantCreateDiag('check-existing-membership', membershipsPath);
    try {
      const existingMemberships = await getUserMemberships(uid);
      if (!options?.allowAdditional && existingMemberships.length > 0) {
        logRestaurantCreateDiag('check-existing-membership', membershipsPath, 'restaurant-exists');
        throw new AppServiceError(
          'restaurant-exists',
          `You already have a restaurant workspace (${existingMemberships[0].restaurantName}).`,
          undefined,
          OperationType.LIST,
          membershipsPath
        );
      }
    } catch (error) {
      if (error instanceof AppServiceError) throw error;
      const code = getFirebaseErrorCode(error);
      logRestaurantCreateDiag('check-existing-membership', membershipsPath, code);
      if (code === 'unavailable' || code === 'deadline-exceeded') {
        throw new AppServiceError(
          code,
          'Unable to reach Firestore to check existing workspaces. Check your connection and try again.',
          error instanceof Error ? error.message : String(error),
          OperationType.LIST,
          membershipsPath
        );
      }
      throw new AppServiceError(
        code,
        'Could not check your existing restaurant memberships before creating a new restaurant.',
        error instanceof Error ? error.message : String(error),
        OperationType.LIST,
        membershipsPath
      );
    }

    // 3. Ensure user profile exists in /users/{uid} (non-blocking if already synced)
    logRestaurantCreateDiag('sync-user-profile', `users/${uid}`);
    await syncUserProfile(activeAuthUser);

    // 4. Single-document slug availability check (zero collection listing)
    const slugPath = `publicRestaurants/${sanitized.slug}`;
    const available = await checkSlugAvailability(sanitized.slug);
    if (!available) {
      logRestaurantCreateDiag('check-slug-availability', slugPath, 'slug-taken');
      throw new AppServiceError(
        'slug-taken',
        `The menu address "/menu/${sanitized.slug}" is already taken. Please choose another slug.`
      );
    }

    // 5. Prepare atomic 4-document writeBatch (restaurant + OWNER staff + public storefront + user membership)
    const restaurantRef = doc(collection(db, 'restaurants'));
    const restaurantId = restaurantRef.id;
    const staffRef = doc(db, 'restaurants', restaurantId, 'staff', uid);
    const publicRef = doc(db, 'publicRestaurants', sanitized.slug);
    const membershipRef = doc(db, 'userMemberships', uid, 'restaurants', restaurantId);

    const ownerName = (
      activeAuthUser.displayName?.trim() ||
      user.displayName?.trim() ||
      ownerEmail.split('@')[0]?.trim() ||
      'Owner'
    ).slice(0, VALIDATION_LIMITS.USER_NAME_MAX);

    const now = serverTimestamp();
    const batch = writeBatch(db);

    batch.set(restaurantRef, {
      restaurantId,
      ownerId: uid,
      name: sanitized.name,
      slug: sanitized.slug,
      description: sanitized.description,
      logoUrl: sanitized.logoUrl,
      coverImageUrl: sanitized.coverImageUrl,
      phone: sanitized.phone,
      email: sanitized.email || ownerEmail,
      address: sanitized.address,
      city: sanitized.city,
      state: sanitized.state,
      country: sanitized.country,
      currency: sanitized.currency,
      timezone: sanitized.timezone,
      isPublished: sanitized.isPublished,
      isOpen: sanitized.isOpen,
      createdAt: now,
      updatedAt: now,
    });

    batch.set(staffRef, {
      uid,
      restaurantId,
      name: ownerName,
      email: ownerEmail,
      role: UserRole.OWNER,
      status: MemberStatus.ACTIVE,
      createdAt: now,
      updatedAt: now,
    });

    batch.set(publicRef, {
      restaurantId,
      ownerId: uid,
      name: sanitized.name,
      slug: sanitized.slug,
      description: sanitized.description,
      logoUrl: sanitized.logoUrl,
      coverImageUrl: sanitized.coverImageUrl,
      city: sanitized.city,
      state: sanitized.state,
      country: sanitized.country,
      currency: sanitized.currency,
      timezone: sanitized.timezone,
      isPublished: sanitized.isPublished,
      isOpen: sanitized.isOpen,
      createdAt: now,
      updatedAt: now,
    });

    batch.set(membershipRef, {
      restaurantId,
      restaurantName: sanitized.name,
      restaurantSlug: sanitized.slug,
      role: UserRole.OWNER,
      status: MemberStatus.ACTIVE,
      createdAt: now,
      updatedAt: now,
    });

    const batchPaths = [
      `restaurants/${restaurantId}`,
      `restaurants/${restaurantId}/staff/${uid}`,
      slugPath,
      `userMemberships/${uid}/restaurants/${restaurantId}`,
    ].join(', ');

    logRestaurantCreateDiag('commit-batch', batchPaths);

    try {
      await batch.commit();
      logRestaurantCreateDiag('completed', `restaurants/${restaurantId}`);
      return { restaurantId, slug: sanitized.slug };
    } catch (error) {
      const code = getFirebaseErrorCode(error);
      logRestaurantCreateDiag('commit-batch', batchPaths, code);

      if (code === 'already-exists') {
        throw new AppServiceError(
          'slug-taken',
          `The menu address "/menu/${sanitized.slug}" was just claimed. Please choose another slug.`,
          error instanceof Error ? error.message : String(error),
          OperationType.CREATE,
          slugPath
        );
      }

      if (code === 'unavailable' || code === 'deadline-exceeded') {
        throw new AppServiceError(
          code,
          'Could not save your restaurant because Firestore is currently unreachable. Please check your connection and try again.',
          error instanceof Error ? error.message : String(error),
          OperationType.CREATE,
          `restaurants/${restaurantId}`
        );
      }

      if (code === 'unauthenticated') {
        throw new AppServiceError(
          'unauthenticated',
          'Your authentication session expired. Please sign in again and retry.',
          error instanceof Error ? error.message : String(error),
          OperationType.CREATE,
          `restaurants/${restaurantId}`
        );
      }

      if (code === 'resource-exhausted') {
        throw new AppServiceError(
          'resource-exhausted',
          'The Firebase database daily quota has been reached. Please try again later.',
          error instanceof Error ? error.message : String(error),
          OperationType.CREATE,
          `restaurants/${restaurantId}`
        );
      }

      if (code === 'permission-denied') {
        // Distinguish slug race condition from genuine security-rule rejection
        const slugStillAvailable = await checkSlugAvailability(sanitized.slug).catch(() => true);
        if (!slugStillAvailable) {
          throw new AppServiceError(
            'slug-taken',
            `The menu address "/menu/${sanitized.slug}" was just taken. Please pick another slug.`,
            error instanceof Error ? error.message : String(error),
            OperationType.CREATE,
            slugPath
          );
        }
        throw new AppServiceError(
          'permission-denied',
          'Firestore rejected restaurant creation under the active security rules. Verify your account is signed in and try again.',
          error instanceof Error ? error.message : String(error),
          OperationType.CREATE,
          `restaurants/${restaurantId}`
        );
      }

      handleFirestoreError(error, OperationType.CREATE, `restaurants/${restaurantId}`);
    }
  })();

  inFlightCreateByUid.set(uid, run);
  try {
    return await run;
  } finally {
    inFlightCreateByUid.delete(uid);
  }
}

/**
 * Atomically updates restaurant publication status across private tenant and public storefront.
 */
export async function updateRestaurantPublication(
  restaurantId: string,
  slug: string,
  isPublished: boolean
): Promise<void> {
  const path = `restaurants/${restaurantId}`;
  const batch = writeBatch(db);
  const now = serverTimestamp();

  batch.update(doc(db, 'restaurants', restaurantId), {
    isPublished,
    updatedAt: now,
  });

  batch.update(doc(db, 'publicRestaurants', slug), {
    isPublished,
    updatedAt: now,
  });

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

/**
 * Atomically updates restaurant profile details across private record, public storefront, and user membership.
 */
export async function updateRestaurantProfile(
  restaurantId: string,
  slug: string,
  uid: string,
  input: UpdateRestaurantProfileInput
): Promise<void> {
  const cleanName = input.name.trim().slice(0, VALIDATION_LIMITS.RESTAURANT_NAME_MAX);
  if (cleanName.length < VALIDATION_LIMITS.RESTAURANT_NAME_MIN) {
    throw new AppServiceError(
      'validation-error',
      `Restaurant name must be at least ${VALIDATION_LIMITS.RESTAURANT_NAME_MIN} characters.`
    );
  }

  const now = serverTimestamp();
  const batch = writeBatch(db);

  const sharedPublic = {
    name: cleanName,
    description: input.description.trim().slice(0, VALIDATION_LIMITS.DESCRIPTION_MAX),
    city: input.city.trim().slice(0, VALIDATION_LIMITS.CITY_MAX),
    state: input.state.trim().slice(0, VALIDATION_LIMITS.STATE_MAX),
    country: input.country.trim().slice(0, VALIDATION_LIMITS.COUNTRY_MAX) || 'India',
    currency: input.currency.trim().slice(0, VALIDATION_LIMITS.CURRENCY_MAX) || 'INR',
    timezone: input.timezone.trim().slice(0, VALIDATION_LIMITS.TIMEZONE_MAX) || 'Asia/Kolkata',
    isPublished: Boolean(input.isPublished),
    isOpen: Boolean(input.isOpen),
    updatedAt: now,
  };

  batch.update(doc(db, 'restaurants', restaurantId), {
    ...sharedPublic,
    phone: input.phone.trim().slice(0, VALIDATION_LIMITS.PHONE_MAX),
    email: input.email.trim().slice(0, VALIDATION_LIMITS.EMAIL_MAX),
    address: input.address.trim().slice(0, VALIDATION_LIMITS.ADDRESS_MAX),
  });

  batch.update(doc(db, 'publicRestaurants', slug), sharedPublic);

  batch.update(doc(db, 'userMemberships', uid, 'restaurants', restaurantId), {
    restaurantName: cleanName,
    updatedAt: now,
  });

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `restaurants/${restaurantId}`);
  }
}

export async function getUserMemberships(uid: string): Promise<UserMembership[]> {
  const path = `userMemberships/${uid}/restaurants`;
  try {
    const snapshot = await getDocs(
      query(collection(db, 'userMemberships', uid, 'restaurants'), fbLimit(100))
    );
    return snapshot.docs.map((docSnap) => docSnap.data() as UserMembership);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function getRestaurantById(restaurantId: string): Promise<Restaurant | null> {
  const path = `restaurants/${restaurantId}`;
  try {
    const snap = await getDoc(doc(db, 'restaurants', restaurantId));
    if (!snap.exists()) return null;
    return snap.data() as Restaurant;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

/**
 * Fetches public-only storefront data by URL slug for the Customer Portal.
 * Respects isPublished: returns null if the restaurant is unpublished for non-owners.
 */
export async function getPublicRestaurantBySlug(slug: string): Promise<PublicRestaurant | null> {
  const normalizedSlug = generateSlug(slug);
  if (!isValidSlug(normalizedSlug)) {
    return null;
  }

  const path = `publicRestaurants/${normalizedSlug}`;
  try {
    const snap = await getDoc(doc(db, 'publicRestaurants', normalizedSlug));
    if (!snap.exists()) return null;
    const data = snap.data() as PublicRestaurant;
    if (!data.isPublished) return null;
    return data;
  } catch (error) {
    // If unpublished restaurant denied by security rules for public visitors, show friendly not-found
    const msg = error instanceof Error ? error.message.toLowerCase() : '';
    if (msg.includes('permission')) {
      return null;
    }
    handleFirestoreError(error, OperationType.GET, path);
  }
}

/**
 * Fetches ONLY published categories and published menu items scoped strictly to restaurantId.
 */
export async function getPublicMenuByRestaurantId(
  restaurantId: string
): Promise<{ categories: MenuCategory[]; items: MenuItem[] }> {
  const categoriesPath = `restaurants/${restaurantId}/categories`;
  const menuPath = `restaurants/${restaurantId}/menuItems`;

  try {
    const [categoriesSnap, itemsSnap] = await Promise.all([
      getDocs(
        query(
          collection(db, 'restaurants', restaurantId, 'categories'),
          where('restaurantId', '==', restaurantId),
          where('isPublished', '==', true),
          where('isActive', '==', true),
          fbLimit(200)
        )
      ),
      getDocs(
        query(
          collection(db, 'restaurants', restaurantId, 'menuItems'),
          where('restaurantId', '==', restaurantId),
          where('isPublished', '==', true),
          fbLimit(500)
        )
      ),
    ]);

    const categories = categoriesSnap.docs
      .map((d) => d.data() as MenuCategory)
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const publishedCatIds = new Set(categories.map((c) => c.id));

    const items = itemsSnap.docs
      .map((d) => d.data() as MenuItem)
      .filter((item) => publishedCatIds.has(item.categoryId))
      .sort((a, b) => a.sortOrder - b.sortOrder);

    return { categories, items };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, `${categoriesPath}|${menuPath}`);
  }
}
