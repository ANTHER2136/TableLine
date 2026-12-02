import { IMAGE_UPLOAD_CONSTRAINTS, VALIDATION_LIMITS } from '../constants/defaults';

export type AllowedImageMimeType = 'image/jpeg' | 'image/png' | 'image/webp';

export const MAX_IMAGE_UPLOAD_BYTES = IMAGE_UPLOAD_CONSTRAINTS.MAX_SIZE_BYTES; // 5 MB
export const MAX_FIRESTORE_MEDIA_BASE64_LENGTH = 650_000; // ~487 KB binary, safely under 1 MB doc cap
export const MEDIA_ROUTE_PREFIX = '/api/media/restaurants/';

export const INVALID_IMAGE_FILE_MESSAGE =
  'Please upload a JPG, PNG, or WEBP image under 5 MB.';

export interface ImageFileValidationResult {
  valid: boolean;
  normalizedType?: AllowedImageMimeType;
  error?: string;
}

export function normalizeImageMimeType(
  mimeType: string | undefined,
  fileName?: string
): AllowedImageMimeType | null {
  const lowerMime = (mimeType || '').trim().toLowerCase();
  if (lowerMime === 'image/jpeg' || lowerMime === 'image/jpg') {
    return 'image/jpeg';
  }
  if (lowerMime === 'image/png') {
    return 'image/png';
  }
  if (lowerMime === 'image/webp') {
    return 'image/webp';
  }

  // Fallback to file extension only when browser omits file.type
  if (!lowerMime && fileName) {
    const lowerName = fileName.trim().toLowerCase();
    if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
      return 'image/jpeg';
    }
    if (lowerName.endsWith('.png')) {
      return 'image/png';
    }
    if (lowerName.endsWith('.webp')) {
      return 'image/webp';
    }
  }

  return null;
}

export function validateUploadImageFile(file: {
  type: string;
  size: number;
  name?: string;
} | null | undefined): ImageFileValidationResult {
  if (!file) {
    return { valid: false, error: INVALID_IMAGE_FILE_MESSAGE };
  }

  const normalizedType = normalizeImageMimeType(file.type, file.name);
  if (!normalizedType) {
    return { valid: false, error: INVALID_IMAGE_FILE_MESSAGE };
  }

  if (typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size <= 0) {
    return { valid: false, error: 'The selected image file is empty.' };
  }

  if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
    return { valid: false, error: INVALID_IMAGE_FILE_MESSAGE };
  }

  return { valid: true, normalizedType };
}

export interface MappedStorageError {
  code: string;
  message: string;
  isBucketUnavailable: boolean;
}

export function mapStorageErrorCode(
  code: string | undefined,
  rawMessage?: string
): MappedStorageError {
  const normalizedCode = (code || '').trim().toLowerCase();
  const lowerMsg = (rawMessage || '').toLowerCase();

  switch (normalizedCode) {
    case 'storage/unauthorized':
      return {
        code: 'storage/unauthorized',
        message: 'You do not have permission to upload images for this restaurant.',
        isBucketUnavailable: false,
      };
    case 'storage/unauthenticated':
      return {
        code: 'storage/unauthenticated',
        message: 'Your session expired. Please sign in again to upload images.',
        isBucketUnavailable: false,
      };
    case 'storage/quota-exceeded':
      return {
        code: 'storage/quota-exceeded',
        message: 'Storage quota has been reached. Please try again later.',
        isBucketUnavailable: false,
      };
    case 'storage/canceled':
      return {
        code: 'storage/canceled',
        message: 'Upload was cancelled.',
        isBucketUnavailable: false,
      };
    case 'storage/retry-limit-exceeded':
      return {
        code: 'storage/retry-limit-exceeded',
        message: 'Upload timed out. Please check your connection and try again.',
        isBucketUnavailable: true,
      };
    case 'storage/invalid-checksum':
      return {
        code: 'storage/invalid-checksum',
        message: 'The image could not be verified during upload. Please try again.',
        isBucketUnavailable: false,
      };
    case 'storage/bucket-not-found':
    case 'storage/project-not-found':
      return {
        code: normalizedCode,
        message: 'Cloud storage is not provisioned for this project.',
        isBucketUnavailable: true,
      };
    case 'storage/timeout':
      return {
        code: 'storage/timeout',
        message: 'Image upload timed out. Please check your connection and try again.',
        isBucketUnavailable: true,
      };
    case 'storage/unknown': {
      const looksLikeMissingBucket =
        lowerMsg.includes('404') ||
        lowerMsg.includes('not found') ||
        lowerMsg.includes('bucket');
      return {
        code: 'storage/unknown',
        message: 'Could not upload the image right now. Please try again.',
        isBucketUnavailable: looksLikeMissingBucket,
      };
    }
    default: {
      const looksLikeMissingBucket =
        lowerMsg.includes('404') ||
        lowerMsg.includes('bucket') ||
        lowerMsg.includes('not found');
      return {
        code: normalizedCode || 'storage/upload-failed',
        message: 'Could not upload the image. Please check your connection and try again.',
        isBucketUnavailable: looksLikeMissingBucket,
      };
    }
  }
}

export function generateSafeMediaAssetId(prefix: string): string {
  const cleanPrefix = prefix
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '')
    .slice(0, 24) || 'asset';
  const ts = Date.now().toString(36);
  let rand = '';
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint8Array(8);
    crypto.getRandomValues(buf);
    rand = Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
  } else {
    rand = Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 8);
  }
  return `${cleanPrefix}-${ts}-${rand}`.slice(0, 96);
}

export function buildRestaurantMediaUrl(restaurantId: string, assetId: string): string {
  return `${MEDIA_ROUTE_PREFIX}${restaurantId}/${assetId}`;
}

export function parseRestaurantMediaUrl(
  url: string
): { restaurantId: string; assetId: string } | null {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed.startsWith(MEDIA_ROUTE_PREFIX)) return null;
  const rest = trimmed.slice(MEDIA_ROUTE_PREFIX.length);
  const parts = rest.split('/');
  if (parts.length !== 2) return null;
  const [restaurantId, assetId] = parts;
  if (
    !restaurantId ||
    !assetId ||
    restaurantId.length > 128 ||
    assetId.length > 128 ||
    !VALIDATION_LIMITS.ID_PATTERN.test(restaurantId) ||
    !VALIDATION_LIMITS.ID_PATTERN.test(assetId)
  ) {
    return null;
  }
  return { restaurantId, assetId };
}

/**
 * Inspects leading binary magic bytes to verify genuine JPEG, PNG, or WEBP payloads.
 */
export function detectImageMagicBytes(bytes: Uint8Array): AllowedImageMimeType | null {
  if (!bytes || bytes.length < 12) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WEBP: "RIFF" .... "WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}
