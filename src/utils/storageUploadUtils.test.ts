import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRestaurantMediaUrl,
  detectImageMagicBytes,
  generateSafeMediaAssetId,
  INVALID_IMAGE_FILE_MESSAGE,
  mapStorageErrorCode,
  MAX_IMAGE_UPLOAD_BYTES,
  normalizeImageMimeType,
  parseRestaurantMediaUrl,
  validateUploadImageFile,
} from './storageUploadUtils';
import { validateBrandingImageFile } from './imageCompression';

test('validateUploadImageFile accepts JPG, PNG, and WEBP under 5 MB', () => {
  assert.deepEqual(
    validateUploadImageFile({ type: 'image/jpeg', size: 120_000, name: 'logo.jpg' }),
    { valid: true, normalizedType: 'image/jpeg' }
  );
  assert.deepEqual(
    validateUploadImageFile({ type: 'image/jpg', size: 120_000, name: 'logo.jpeg' }),
    { valid: true, normalizedType: 'image/jpeg' }
  );
  assert.deepEqual(
    validateUploadImageFile({ type: 'image/png', size: 512_000, name: 'logo.png' }),
    { valid: true, normalizedType: 'image/png' }
  );
  assert.deepEqual(
    validateUploadImageFile({ type: 'image/webp', size: MAX_IMAGE_UPLOAD_BYTES, name: 'cover.webp' }),
    { valid: true, normalizedType: 'image/webp' }
  );
});

test('validateUploadImageFile falls back to file extension only when browser omits MIME type', () => {
  assert.equal(normalizeImageMimeType('', 'banner.WEBP'), 'image/webp');
  assert.equal(normalizeImageMimeType('', 'photo.JPEG'), 'image/jpeg');
  assert.equal(normalizeImageMimeType('', 'logo.png'), 'image/png');
  assert.equal(normalizeImageMimeType('', 'malware.svg'), null);
});

test('validateUploadImageFile rejects invalid MIME types, empty files, and >5 MB files', () => {
  const gif = validateUploadImageFile({ type: 'image/gif', size: 1000, name: 'anim.gif' });
  assert.equal(gif.valid, false);
  assert.equal(gif.error, INVALID_IMAGE_FILE_MESSAGE);

  const pdf = validateBrandingImageFile({ type: 'application/pdf', size: 5000, name: 'menu.pdf' });
  assert.equal(pdf.valid, false);
  assert.equal(pdf.error, INVALID_IMAGE_FILE_MESSAGE);

  const svg = validateBrandingImageFile({ type: 'image/svg+xml', size: 1000, name: 'xss.svg' });
  assert.equal(svg.valid, false);

  const empty = validateUploadImageFile({ type: 'image/png', size: 0, name: 'empty.png' });
  assert.equal(empty.valid, false);

  const oversize = validateUploadImageFile({
    type: 'image/jpeg',
    size: MAX_IMAGE_UPLOAD_BYTES + 1,
    name: 'huge.jpg',
  });
  assert.equal(oversize.valid, false);
  assert.equal(oversize.error, INVALID_IMAGE_FILE_MESSAGE);
});

test('mapStorageErrorCode maps all Firebase Storage error codes accurately', () => {
  const unauth = mapStorageErrorCode('storage/unauthorized');
  assert.equal(unauth.isBucketUnavailable, false);
  assert.match(unauth.message, /permission/i);

  const unauthenticated = mapStorageErrorCode('storage/unauthenticated');
  assert.equal(unauthenticated.isBucketUnavailable, false);
  assert.match(unauthenticated.message, /sign in/i);

  const quota = mapStorageErrorCode('storage/quota-exceeded');
  assert.equal(quota.isBucketUnavailable, false);
  assert.match(quota.message, /quota/i);

  const canceled = mapStorageErrorCode('storage/canceled');
  assert.equal(canceled.isBucketUnavailable, false);
  assert.match(canceled.message, /cancelled/i);

  const checksum = mapStorageErrorCode('storage/invalid-checksum');
  assert.equal(checksum.isBucketUnavailable, false);

  const bucketMissing = mapStorageErrorCode('storage/bucket-not-found');
  assert.equal(bucketMissing.isBucketUnavailable, true);

  const retryLimit = mapStorageErrorCode('storage/retry-limit-exceeded');
  assert.equal(retryLimit.isBucketUnavailable, true);

  const timeout = mapStorageErrorCode('storage/timeout');
  assert.equal(timeout.isBucketUnavailable, true);

  const unknown404 = mapStorageErrorCode('storage/unknown', 'HTTP 404 Not Found');
  assert.equal(unknown404.isBucketUnavailable, true);

  const unknownGeneric = mapStorageErrorCode('storage/unknown', 'Internal error');
  assert.equal(unknownGeneric.isBucketUnavailable, false);
});

test('buildRestaurantMediaUrl and parseRestaurantMediaUrl handle valid and invalid URLs', () => {
  const assetId = generateSafeMediaAssetId('logo');
  assert.match(assetId, /^logo-[a-z0-9]+-[a-f0-9]+$/);

  const url = buildRestaurantMediaUrl('MXkURV03aaW6JQRnkVUW', assetId);
  assert.equal(url, `/api/media/restaurants/MXkURV03aaW6JQRnkVUW/${assetId}`);
  assert.equal(url.includes('localhost'), false);

  assert.deepEqual(parseRestaurantMediaUrl(url), {
    restaurantId: 'MXkURV03aaW6JQRnkVUW',
    assetId,
  });

  // Reject path traversal, external URLs, or malformed paths
  assert.equal(parseRestaurantMediaUrl('https://firebasestorage.googleapis.com/v0/b/x/o/y'), null);
  assert.equal(parseRestaurantMediaUrl('/api/media/restaurants/../secret/id'), null);
  assert.equal(parseRestaurantMediaUrl('/api/media/restaurants/abc/def/extra'), null);
  assert.equal(parseRestaurantMediaUrl(''), null);
});

test('detectImageMagicBytes validates JPEG, PNG, and WEBP headers and rejects forged payloads', () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(detectImageMagicBytes(jpeg), 'image/jpeg');

  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  assert.equal(detectImageMagicBytes(png), 'image/png');

  const webp = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ]);
  assert.equal(detectImageMagicBytes(webp), 'image/webp');

  const html = new TextEncoder().encode('<svg onload=alert(1)></svg>');
  assert.equal(detectImageMagicBytes(html), null);
});
