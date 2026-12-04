import assert from 'node:assert/strict';
import test from 'node:test';
import { mapFirebaseError } from './errorMapper.ts';

test('maps structured FirestoreErrorInfo JSON permission-denied accurately', () => {
  const err = new Error(
    JSON.stringify({
      error: 'FirebaseError: Missing or insufficient permissions (permission-denied)',
      operationType: 'create',
      path: 'restaurants/abc',
      authInfo: { userId: 'u1' },
    })
  );
  const mapped = mapFirebaseError(err);
  assert.equal(mapped.code, 'permission-denied');
  assert.equal(mapped.title, 'Access restricted');
});

test('maps firestore/already-exists and slug-taken cleanly without permission message', () => {
  const alreadyExists = mapFirebaseError({ code: 'firestore/already-exists' });
  assert.equal(alreadyExists.code, 'slug-taken');
  assert.match(alreadyExists.message, /already in use/i);

  const slugTaken = mapFirebaseError({
    code: 'slug-taken',
    userMessage: 'The menu address "/menu/surya" is already taken. Please choose another slug.',
  });
  assert.equal(slugTaken.code, 'slug-taken');
  assert.equal(slugTaken.title, 'Menu link already taken');
  assert.match(slugTaken.message, /surya/);
});

test('maps restaurant-exists, unauthenticated, unavailable, deadline-exceeded, resource-exhausted distinctively', () => {
  assert.equal(mapFirebaseError({ code: 'restaurant-exists' }).code, 'restaurant-exists');
  assert.equal(mapFirebaseError({ code: 'firestore/unauthenticated' }).code, 'unauthenticated');
  assert.equal(mapFirebaseError({ code: 'firestore/unavailable' }).code, 'unavailable');
  assert.equal(mapFirebaseError({ code: 'firestore/deadline-exceeded' }).code, 'deadline-exceeded');
  assert.equal(mapFirebaseError({ code: 'firestore/resource-exhausted' }).code, 'resource-exhausted');
});

test('preserves AppServiceError userMessage for validation errors', () => {
  const mapped = mapFirebaseError({
    code: 'validation-error',
    userMessage: 'Restaurant name must be at least 2 characters.',
  });
  assert.equal(mapped.code, 'validation-error');
  assert.equal(mapped.title, 'Check your details');
  assert.equal(mapped.message, 'Restaurant name must be at least 2 characters.');
});
