import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasProvisionedFirebaseStorageBucket,
  resolveFirebaseRuntimeConfig,
} from './firebaseConfigUtils';

const SAMPLE_APPLET_CONFIG = {
  projectId: 'gen-lang-client-0677288893',
  appId: '1:846467115718:web:8985a02b2381046cbc05c7',
  apiKey: 'AIzaSyTestAppletKey',
  authDomain: 'gen-lang-client-0677288893.firebaseapp.com',
  firestoreDatabaseId: 'ai-studio-4023e310-8e1a-4103-97d3-4c47450d12f0',
  storageBucket: 'gen-lang-client-0677288893.firebasestorage.app',
  messagingSenderId: '846467115718',
};

const SAMPLE_PROD_ENV_CONFIG = {
  projectId: 'norse-studio-mdrm3',
  appId: '1:1234567890:web:abcdef123456',
  apiKey: 'AIzaSyProdKey',
  authDomain: 'norse-studio-mdrm3.firebaseapp.com',
  storageBucket: 'norse-studio-mdrm3.firebasestorage.app',
  messagingSenderId: '1234567890',
  firestoreDatabaseId: '',
};

test('resolveFirebaseRuntimeConfig prioritizes explicit production VITE_FIREBASE_* env vars over applet config', () => {
  const resolved = resolveFirebaseRuntimeConfig(SAMPLE_PROD_ENV_CONFIG, SAMPLE_APPLET_CONFIG);
  assert.equal(resolved.source, 'env');
  assert.equal(resolved.projectId, 'norse-studio-mdrm3');
  assert.equal(resolved.storageBucket, 'norse-studio-mdrm3.firebasestorage.app');
  assert.equal(resolved.firestoreDatabaseId, undefined);
  assert.equal(hasProvisionedFirebaseStorageBucket(resolved), true);
});

test('resolveFirebaseRuntimeConfig falls back to applet config when env vars are unset and disables unprovisioned starter Storage calls', () => {
  const resolved = resolveFirebaseRuntimeConfig({}, SAMPLE_APPLET_CONFIG);
  assert.equal(resolved.source, 'applet-config');
  assert.equal(resolved.projectId, 'gen-lang-client-0677288893');
  assert.equal(resolved.firestoreDatabaseId, 'ai-studio-4023e310-8e1a-4103-97d3-4c47450d12f0');
  assert.equal(hasProvisionedFirebaseStorageBucket(resolved), false);
});

test('resolveFirebaseRuntimeConfig ignores stale gen-lang-client env vars in favor of provisioned applet config', () => {
  const staleStarterEnv = {
    projectId: 'gen-lang-client-0894437771',
    appId: '1:595973226064:web:637eac5fd4af9fc7e49b55',
    apiKey: 'AIzaSyStaleKey',
    authDomain: 'gen-lang-client-0894437771.firebaseapp.com',
    storageBucket: 'gen-lang-client-0894437771.firebasestorage.app',
    messagingSenderId: '595973226064',
    firestoreDatabaseId: 'Blank',
  };
  const resolved = resolveFirebaseRuntimeConfig(staleStarterEnv, SAMPLE_APPLET_CONFIG);
  assert.equal(resolved.source, 'applet-config');
  assert.equal(resolved.projectId, 'gen-lang-client-0677288893');
  assert.equal(resolved.firestoreDatabaseId, 'ai-studio-4023e310-8e1a-4103-97d3-4c47450d12f0');
  assert.equal(hasProvisionedFirebaseStorageBucket(resolved), false);
});

test('hasProvisionedFirebaseStorageBucket returns true for user-owned projects in applet config and false when bucket is empty', () => {
  const userOwnedApplet = resolveFirebaseRuntimeConfig(
    {},
    {
      ...SAMPLE_PROD_ENV_CONFIG,
      firestoreDatabaseId: '',
    }
  );
  assert.equal(hasProvisionedFirebaseStorageBucket(userOwnedApplet), true);

  const missingBucket = resolveFirebaseRuntimeConfig(
    { ...SAMPLE_PROD_ENV_CONFIG, storageBucket: '' },
    SAMPLE_APPLET_CONFIG
  );
  assert.equal(hasProvisionedFirebaseStorageBucket(missingBucket), false);
});

test('resolveFirebaseRuntimeConfig treats NA, N/A, -, and empty database IDs as default database', () => {
  for (const placeholder of ['NA', 'na', 'N/A', '-', 'empty', '(default)', 'Blank']) {
    const resolved = resolveFirebaseRuntimeConfig(
      { ...SAMPLE_PROD_ENV_CONFIG, firestoreDatabaseId: placeholder },
      SAMPLE_APPLET_CONFIG
    );
    assert.equal(
      resolved.firestoreDatabaseId,
      undefined,
      `Expected placeholder "${placeholder}" to resolve to undefined`
    );
  }
});
