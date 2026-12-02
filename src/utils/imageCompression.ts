import {
  normalizeImageMimeType,
  validateUploadImageFile,
} from './storageUploadUtils';

export interface ImageCompressionOptions {
  maxWidth: number;
  maxHeight: number;
  quality?: number;
  /** Optional upper byte ceiling; when set, adaptively reduces quality/scale until the output fits. */
  maxBytes?: number;
}

export interface BrandingImageValidationResult {
  valid: boolean;
  error?: string;
}

export function validateBrandingImageFile(file: {
  type: string;
  size: number;
  name?: string;
}): BrandingImageValidationResult {
  const result = validateUploadImageFile(file);
  return { valid: result.valid, error: result.error };
}

async function encodeCanvasBlob(
  canvas: HTMLCanvasElement,
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp',
  quality?: number
): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => {
    canvas.toBlob((result) => resolve(result), mimeType, quality);
  });
}

/**
 * Optimizes an uploaded image client-side via Canvas to keep storefront pages fast on mobile networks.
 * Preserves PNG transparency when PNG is uploaded; when maxBytes is specified and PNG exceeds the cap,
 * encodes to WEBP (which preserves alpha transparency) or JPEG so uploads never exceed storage budgets.
 */
export async function compressImageFile(
  file: File,
  options: ImageCompressionOptions
): Promise<File> {
  const normalizedType = normalizeImageMimeType(file.type, file.name) || 'image/jpeg';

  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof createImageBitmap === 'undefined'
  ) {
    return file;
  }

  try {
    const bitmap = await createImageBitmap(file);
    const { width, height } = bitmap;

    const baseScale = Math.min(1, options.maxWidth / width, options.maxHeight / height);
    const targetWidth = Math.max(1, Math.round(width * baseScale));
    const targetHeight = Math.max(1, Math.round(height * baseScale));

    const maxBytes = options.maxBytes;

    // Skip re-encoding if image already fits target dimensions and byte budget
    if (
      baseScale === 1 &&
      file.size <= (maxBytes ? Math.min(250 * 1024, maxBytes) : 250 * 1024)
    ) {
      bitmap.close();
      return file;
    }

    const renderAt = (w: number, h: number): HTMLCanvasElement | null => {
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, w);
      canvas.height = Math.max(1, h);
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      return canvas;
    };

    const primaryCanvas = renderAt(targetWidth, targetHeight);
    if (!primaryCanvas) {
      bitmap.close();
      return file;
    }

    const preferredQuality =
      normalizedType === 'image/png' ? undefined : (options.quality ?? 0.84);
    let bestBlob = await encodeCanvasBlob(primaryCanvas, normalizedType, preferredQuality);
    let bestMime: 'image/jpeg' | 'image/png' | 'image/webp' = normalizedType;

    // If maxBytes is enforced and output still exceeds maxBytes, adaptively compress
    if (maxBytes && (!bestBlob || bestBlob.size > maxBytes)) {
      const candidateMimes: ('image/webp' | 'image/jpeg')[] =
        normalizedType === 'image/png'
          ? ['image/webp', 'image/jpeg']
          : [normalizedType === 'image/webp' ? 'image/webp' : 'image/jpeg', 'image/jpeg'];
      const scales = [1, 0.85, 0.7, 0.55];
      const qualities = [0.82, 0.72, 0.62, 0.52];

      outer: for (const scaleFactor of scales) {
        const canvas =
          scaleFactor === 1
            ? primaryCanvas
            : renderAt(
                Math.round(targetWidth * scaleFactor),
                Math.round(targetHeight * scaleFactor)
              );
        if (!canvas) continue;

        for (const mime of candidateMimes) {
          for (const q of qualities) {
            const candidate = await encodeCanvasBlob(canvas, mime, q);
            if (!candidate || candidate.size === 0) continue;
            if (!bestBlob || candidate.size < bestBlob.size) {
              bestBlob = candidate;
              bestMime = mime;
            }
            if (candidate.size <= maxBytes) {
              break outer;
            }
          }
        }
      }
    }

    bitmap.close();

    if (!bestBlob || bestBlob.size === 0) {
      return file;
    }

    // Without maxBytes, keep original if re-encoding didn't shrink the file
    if (!maxBytes && bestBlob.size >= file.size && baseScale === 1) {
      return file;
    }

    const ext = bestMime === 'image/png' ? 'png' : bestMime === 'image/webp' ? 'webp' : 'jpg';
    const baseName = (file.name || 'image').replace(/\.[^.]+$/, '');
    return new File([bestBlob], `${baseName}.${ext}`, {
      type: bestMime,
      lastModified: Date.now(),
    });
  } catch {
    return file;
  }
}
