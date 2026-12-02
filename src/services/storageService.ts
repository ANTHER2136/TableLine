import {
  deleteObject,
  getDownloadURL,
  ref,
  uploadBytesResumable,
} from 'firebase/storage';
import { deleteDoc, doc, serverTimestamp, setDoc } from 'firebase/firestore';
import {
  auth,
  db,
  isNativeFirebaseStorageAvailable,
  storage,
} from '../lib/firebase';
import { AppServiceError } from '../lib/firestoreError';
import { validateMenuScanFile } from '../utils/menuHelpers';
import { compressImageFile } from '../utils/imageCompression';
import {
  buildRestaurantMediaUrl,
  generateSafeMediaAssetId,
  INVALID_IMAGE_FILE_MESSAGE,
  mapStorageErrorCode,
  MAX_FIRESTORE_MEDIA_BASE64_LENGTH,
  normalizeImageMimeType,
  parseRestaurantMediaUrl,
  validateUploadImageFile,
} from '../utils/storageUploadUtils';

const IS_DEV = Boolean(import.meta.env?.DEV);
const DEFAULT_STALL_TIMEOUT_MS = 6000;
const DEFAULT_TOTAL_UPLOAD_TIMEOUT_MS = 35000;
const FIRESTORE_MEDIA_MAX_BINARY_BYTES = 440 * 1024; // ~586 KB base64, safely under 650 KB rule cap

function devLog(message: string, details?: unknown): void {
  if (IS_DEV) {
    console.warn(`[storageService] ${message}`, details ?? '');
  }
}

function sanitizeFileName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .slice(0, 80);
}

function ensureAuthenticatedUser() {
  const user = auth.currentUser;
  if (!user) {
    throw new AppServiceError(
      'storage/unauthenticated',
      'Your session expired. Please sign in again to upload images.'
    );
  }
  return user;
}

interface UploadWithProgressOptions {
  onProgress?: (percent: number) => void;
  timeoutMs?: number;
  stallTimeoutMs?: number;
  signal?: AbortSignal;
  contentType?: string;
}

function uploadFileWithProgress(
  storagePath: string,
  file: File,
  options: UploadWithProgressOptions = {}
): Promise<{ downloadUrl: string; storagePath: string }> {
  const {
    onProgress,
    timeoutMs = DEFAULT_TOTAL_UPLOAD_TIMEOUT_MS,
    stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
    signal,
    contentType,
  } = options;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AppServiceError('storage/canceled', 'Upload was cancelled.'));
      return;
    }

    const fileRef = ref(storage, storagePath);
    const task = uploadBytesResumable(fileRef, file, {
      contentType: contentType || file.type || 'application/octet-stream',
      cacheControl: 'public,max-age=31536000',
    });

    let settled = false;
    let sawAnyProgressBytes = false;
    let totalTimer: ReturnType<typeof setTimeout> | null = null;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', handleAbort);
      }
    };

    const failAndCancel = (code: string, userMessage: string, technicalMessage?: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        task.cancel();
      } catch {
        // Ignore cancellation error
      }
      reject(new AppServiceError(code, userMessage, technicalMessage));
    };

    const handleAbort = () => {
      failAndCancel('storage/canceled', 'Upload was cancelled.');
    };

    if (signal) {
      signal.addEventListener('abort', handleAbort, { once: true });
    }

    if (stallTimeoutMs > 0) {
      stallTimer = setTimeout(() => {
        if (!settled && !sawAnyProgressBytes) {
          devLog(`Upload stalled at 0% for ${stallTimeoutMs}ms on path ${storagePath}`);
          failAndCancel(
            'storage/timeout',
            'Image upload timed out. Please check your connection and try again.',
            'Upload stalled at 0% bytes transferred'
          );
        }
      }, stallTimeoutMs);
    }

    if (timeoutMs > 0) {
      totalTimer = setTimeout(() => {
        if (!settled) {
          devLog(`Upload exceeded total timeout (${timeoutMs}ms) on path ${storagePath}`);
          failAndCancel(
            'storage/timeout',
            'Image upload timed out. Please check your connection and try again.',
            'Upload exceeded total timeout'
          );
        }
      }, timeoutMs);
    }

    task.on(
      'state_changed',
      (snapshot) => {
        if (settled) return;
        if (snapshot.bytesTransferred > 0) {
          sawAnyProgressBytes = true;
          if (stallTimer) {
            clearTimeout(stallTimer);
            stallTimer = null;
          }
        }
        if (onProgress && snapshot.totalBytes > 0) {
          const pct = Math.min(
            99,
            Math.max(0, Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100))
          );
          onProgress(pct);
        }
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        const mapped = mapStorageErrorCode(error.code, error.message);
        devLog(`Firebase Storage upload error (${mapped.code}):`, error.message);
        reject(new AppServiceError(mapped.code, mapped.message, error.message));
      },
      async () => {
        if (settled) return;
        try {
          const downloadUrl = await getDownloadURL(task.snapshot.ref);
          settled = true;
          cleanup();
          onProgress?.(100);
          resolve({ downloadUrl, storagePath });
        } catch (err) {
          settled = true;
          cleanup();
          const technical = err instanceof Error ? err.message : String(err);
          devLog('getDownloadURL failed:', technical);
          reject(
            new AppServiceError(
              'storage/url-failed',
              'File uploaded, but its public URL could not be retrieved.',
              technical
            )
          );
        }
      }
    );
  });
}

function fileToBase64(file: File, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AppServiceError('storage/canceled', 'Upload was cancelled.'));
      return;
    }

    const reader = new FileReader();

    const onAbort = () => {
      try {
        reader.abort();
      } catch {
        // Ignore abort error
      }
      reject(new AppServiceError('storage/canceled', 'Upload was cancelled.'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    reader.onload = () => {
      signal?.removeEventListener('abort', onAbort);
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      const base64 = commaIdx >= 0 ? result.slice(commaIdx + 1) : result;
      if (!base64) {
        reject(new AppServiceError('invalid-image', 'Could not read the selected image file.'));
        return;
      }
      resolve(base64);
    };

    reader.onerror = () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new AppServiceError('invalid-image', 'Could not read the selected image file.'));
    };

    reader.readAsDataURL(file);
  });
}

interface FirestoreMediaUploadOptions {
  restaurantId: string;
  category: 'branding' | 'menu-item' | 'category';
  assetType: 'logo' | 'cover' | 'menu-item' | 'category';
  file: File;
  maxWidth: number;
  maxHeight: number;
  quality: number;
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
}

/**
 * Persistent Firestore-backed media storage used automatically when the Firebase project does not
 * have a provisioned Cloud Storage bucket. Assets are stored in an authenticated, tenant-scoped
 * subcollection (`restaurants/{restaurantId}/mediaAssets/{assetId}`) and served at
 * `/api/media/restaurants/{restaurantId}/{assetId}` so images persist across refreshes and render
 * reliably across localhost, preview, and custom production domains.
 */
async function uploadImageToFirestoreMediaFallback(
  opts: FirestoreMediaUploadOptions
): Promise<{ downloadUrl: string; storagePath: string }> {
  const user = ensureAuthenticatedUser();
  if (opts.signal?.aborted) {
    throw new AppServiceError('storage/canceled', 'Upload was cancelled.');
  }

  opts.onProgress?.(15);

  const compactFile = await compressImageFile(opts.file, {
    maxWidth: opts.maxWidth,
    maxHeight: opts.maxHeight,
    quality: opts.quality,
    maxBytes: FIRESTORE_MEDIA_MAX_BINARY_BYTES,
  });

  if (opts.signal?.aborted) {
    throw new AppServiceError('storage/canceled', 'Upload was cancelled.');
  }

  const normalizedMime = normalizeImageMimeType(compactFile.type, compactFile.name);
  if (!normalizedMime) {
    throw new AppServiceError('invalid-image', INVALID_IMAGE_FILE_MESSAGE);
  }

  opts.onProgress?.(45);

  const dataBase64 = await fileToBase64(compactFile, opts.signal);
  if (dataBase64.length > MAX_FIRESTORE_MEDIA_BASE64_LENGTH) {
    throw new AppServiceError(
      'invalid-image',
      'Image is still too large after optimization. Please choose a smaller JPG, PNG, or WEBP image.'
    );
  }

  if (opts.signal?.aborted) {
    throw new AppServiceError('storage/canceled', 'Upload was cancelled.');
  }

  opts.onProgress?.(75);

  const assetId = generateSafeMediaAssetId(opts.assetType);
  const storagePath = `restaurants/${opts.restaurantId}/mediaAssets/${assetId}`;

  try {
    await setDoc(doc(db, 'restaurants', opts.restaurantId, 'mediaAssets', assetId), {
      id: assetId,
      restaurantId: opts.restaurantId,
      category: opts.category,
      assetType: opts.assetType,
      contentType: normalizedMime,
      dataBase64,
      sizeBytes: compactFile.size,
      uploadedBy: user.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    const rawCode =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : '';
    const technical = err instanceof Error ? err.message : String(err);
    devLog('Firestore media asset write failed:', technical);

    if (
      rawCode.includes('permission-denied') ||
      technical.toLowerCase().includes('permission')
    ) {
      throw new AppServiceError(
        'storage/unauthorized',
        'You do not have permission to upload images for this restaurant.',
        technical
      );
    }
    throw new AppServiceError(
      'storage/upload-failed',
      'Could not save the uploaded image. Please check your connection and try again.',
      technical
    );
  }

  opts.onProgress?.(100);
  return {
    downloadUrl: buildRestaurantMediaUrl(opts.restaurantId, assetId),
    storagePath,
  };
}

interface ResilientImageUploadParams {
  restaurantId: string;
  category: 'branding' | 'menu-item' | 'category';
  assetType: 'logo' | 'cover' | 'menu-item' | 'category';
  storagePath: string;
  file: File;
  maxWidth: number;
  maxHeight: number;
  quality: number;
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
}

async function uploadImageResilient(
  params: ResilientImageUploadParams
): Promise<{ downloadUrl: string; storagePath: string }> {
  ensureAuthenticatedUser();

  const check = validateUploadImageFile(params.file);
  if (!check.valid || !check.normalizedType) {
    throw new AppServiceError(
      params.category === 'branding' ? 'invalid-branding-image' : 'invalid-image',
      check.error || INVALID_IMAGE_FILE_MESSAGE
    );
  }

  if (params.signal?.aborted) {
    throw new AppServiceError('storage/canceled', 'Upload was cancelled.');
  }

  params.onProgress?.(5);

  const optimized = await compressImageFile(params.file, {
    maxWidth: params.maxWidth,
    maxHeight: params.maxHeight,
    quality: params.quality,
  });

  if (params.signal?.aborted) {
    throw new AppServiceError('storage/canceled', 'Upload was cancelled.');
  }

  if (!isNativeFirebaseStorageAvailable) {
    return uploadImageToFirestoreMediaFallback({
      restaurantId: params.restaurantId,
      category: params.category,
      assetType: params.assetType,
      file: optimized,
      maxWidth: params.maxWidth,
      maxHeight: params.maxHeight,
      quality: params.quality,
      onProgress: params.onProgress,
      signal: params.signal,
    });
  }

  const normalizedType =
    normalizeImageMimeType(optimized.type, optimized.name) || check.normalizedType;
  return uploadFileWithProgress(params.storagePath, optimized, {
    onProgress: params.onProgress,
    signal: params.signal,
    contentType: normalizedType,
  });
}

export async function uploadMenuItemImage(
  restaurantId: string,
  menuItemId: string,
  file: File,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal
): Promise<{ downloadUrl: string; storagePath: string }> {
  const safeName = sanitizeFileName(file.name || 'item-image.jpg');
  const storagePath = `restaurants/${restaurantId}/menu-items/${menuItemId}/${Date.now()}-${safeName}`;
  return uploadImageResilient({
    restaurantId,
    category: 'menu-item',
    assetType: 'menu-item',
    storagePath,
    file,
    maxWidth: 1200,
    maxHeight: 1200,
    quality: 0.84,
    onProgress,
    signal,
  });
}

export async function uploadCategoryImage(
  restaurantId: string,
  categoryId: string,
  file: File,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal
): Promise<{ downloadUrl: string; storagePath: string }> {
  const safeName = sanitizeFileName(file.name || 'category-image.jpg');
  const storagePath = `restaurants/${restaurantId}/categories/${categoryId}/${Date.now()}-${safeName}`;
  return uploadImageResilient({
    restaurantId,
    category: 'category',
    assetType: 'category',
    storagePath,
    file,
    maxWidth: 1200,
    maxHeight: 800,
    quality: 0.84,
    onProgress,
    signal,
  });
}

export async function uploadRestaurantBrandingImage(
  restaurantId: string,
  assetType: 'logo' | 'cover',
  file: File,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal
): Promise<{ downloadUrl: string; storagePath: string }> {
  const safeName = sanitizeFileName(file.name || `${assetType}.jpg`);
  const storagePath = `restaurants/${restaurantId}/branding/${assetType}/${Date.now()}-${safeName}`;
  const dimensions =
    assetType === 'logo'
      ? { maxWidth: 512, maxHeight: 512, quality: 0.88 }
      : { maxWidth: 1600, maxHeight: 700, quality: 0.84 };

  return uploadImageResilient({
    restaurantId,
    category: 'branding',
    assetType,
    storagePath,
    file,
    maxWidth: dimensions.maxWidth,
    maxHeight: dimensions.maxHeight,
    quality: dimensions.quality,
    onProgress,
    signal,
  });
}

export async function uploadMenuScanSource(
  restaurantId: string,
  scanId: string,
  file: File,
  onProgress?: (percent: number) => void,
  timeoutMs: number = 5000
): Promise<{ downloadUrl: string; storagePath: string }> {
  ensureAuthenticatedUser();
  const check = validateMenuScanFile(file);
  if (!check.valid) {
    throw new AppServiceError('invalid-scan-file', check.error || 'Invalid menu file.');
  }

  if (!isNativeFirebaseStorageAvailable) {
    throw new AppServiceError(
      'storage/bucket-not-found',
      'Cloud storage bucket is not configured for this project.'
    );
  }

  const safeName = sanitizeFileName(file.name || 'menu-source');
  const storagePath = `restaurants/${restaurantId}/menu-scans/${scanId}/source-${safeName}`;
  return uploadFileWithProgress(storagePath, file, {
    onProgress,
    timeoutMs,
    stallTimeoutMs: Math.min(timeoutMs, DEFAULT_STALL_TIMEOUT_MS),
    contentType: file.type,
  });
}

/**
 * Safely deletes an image stored in Firebase Storage or the tenant mediaAssets subcollection.
 * Non-fatal if the object does not exist or is an external URL.
 */
export async function deleteStorageFileByUrl(fileUrl: string): Promise<void> {
  if (!fileUrl) return;

  const parsedMedia = parseRestaurantMediaUrl(fileUrl);
  if (parsedMedia) {
    try {
      await deleteDoc(
        doc(db, 'restaurants', parsedMedia.restaurantId, 'mediaAssets', parsedMedia.assetId)
      );
    } catch {
      // Gracefully ignore missing documents so Firestore mutations are never blocked
    }
    return;
  }

  if (!fileUrl.includes('firebasestorage')) return;
  try {
    const fileRef = ref(storage, fileUrl);
    await deleteObject(fileRef);
  } catch {
    // Gracefully ignore missing objects so Firestore mutations are never blocked
  }
}
