export interface FirebaseRuntimeConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  firestoreDatabaseId?: string;
  source: 'env' | 'applet-config' | 'none';
}

export interface FirebaseConfigInput {
  apiKey?: string;
  authDomain?: string;
  projectId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  firestoreDatabaseId?: string;
}

export function normalizeFirestoreDatabaseId(value: string | undefined): string | undefined {
  const trimmed = (value || '').trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (
    lower === 'blank' ||
    lower === 'none' ||
    lower === 'null' ||
    lower === 'undefined' ||
    lower === 'default' ||
    lower === '(default)' ||
    lower === 'na' ||
    lower === 'n/a' ||
    lower === 'empty' ||
    lower === '-'
  ) {
    return undefined;
  }
  return trimmed;
}

export function isPlaceholderFirebaseProjectId(projectId: string | undefined): boolean {
  const trimmed = (projectId || '').trim().toLowerCase();
  return !trimmed || trimmed === 'remixed-project-id' || trimmed.includes('your_');
}

function isUsableConfig(cfg: FirebaseConfigInput | null | undefined): boolean {
  if (!cfg) return false;
  return Boolean(
    (cfg.apiKey || '').trim() &&
      (cfg.appId || '').trim() &&
      !isPlaceholderFirebaseProjectId(cfg.projectId)
  );
}

function isAiStudioStarterProjectId(projectId: string | undefined): boolean {
  return (projectId || '').trim().toLowerCase().startsWith('gen-lang-client-');
}

/**
 * Resolves the active Firebase configuration safely across AI Studio preview and custom-domain production:
 *
 * 1. Explicit user-owned production environment variables (e.g. `VITE_FIREBASE_PROJECT_ID=norse-studio-mdrm3`,
 *    not a temporary `gen-lang-client-*` starter project) take highest precedence so production deploys
 *    never use `firebase-applet-config.json`.
 * 2. In AI Studio preview, the provisioned `firebase-applet-config.json` takes precedence over any
 *    stale `gen-lang-client-*` container env vars so Auth and the provisioned Firestore database stay connected.
 * 3. Falls back to usable `VITE_FIREBASE_*` env vars if `firebase-applet-config.json` is absent.
 */
export function resolveFirebaseRuntimeConfig(
  envConfig: FirebaseConfigInput | null | undefined,
  appletConfig: FirebaseConfigInput | null | undefined
): FirebaseRuntimeConfig {
  const hasUsableEnv = isUsableConfig(envConfig);
  const hasCustomProdEnv =
    hasUsableEnv && !isAiStudioStarterProjectId(envConfig?.projectId);

  if (hasCustomProdEnv) {
    const projectId = (envConfig!.projectId || '').trim();
    return {
      apiKey: (envConfig!.apiKey || '').trim(),
      authDomain: (envConfig!.authDomain || '').trim(),
      projectId,
      storageBucket: (envConfig!.storageBucket || '').trim(),
      messagingSenderId: (envConfig!.messagingSenderId || '').trim(),
      appId: (envConfig!.appId || '').trim(),
      firestoreDatabaseId: normalizeFirestoreDatabaseId(envConfig!.firestoreDatabaseId),
      source: 'env',
    };
  }

  if (isUsableConfig(appletConfig)) {
    const projectId = (appletConfig!.projectId || '').trim();
    return {
      apiKey: (appletConfig!.apiKey || '').trim(),
      authDomain: (appletConfig!.authDomain || '').trim(),
      projectId,
      storageBucket: (appletConfig!.storageBucket || '').trim(),
      messagingSenderId: (appletConfig!.messagingSenderId || '').trim(),
      appId: (appletConfig!.appId || '').trim(),
      firestoreDatabaseId: normalizeFirestoreDatabaseId(appletConfig!.firestoreDatabaseId),
      source: 'applet-config',
    };
  }

  if (hasUsableEnv) {
    const projectId = (envConfig!.projectId || '').trim();
    return {
      apiKey: (envConfig!.apiKey || '').trim(),
      authDomain: (envConfig!.authDomain || '').trim(),
      projectId,
      storageBucket: (envConfig!.storageBucket || '').trim(),
      messagingSenderId: (envConfig!.messagingSenderId || '').trim(),
      appId: (envConfig!.appId || '').trim(),
      firestoreDatabaseId: normalizeFirestoreDatabaseId(envConfig!.firestoreDatabaseId),
      source: 'env',
    };
  }

  return {
    apiKey: '',
    authDomain: '',
    projectId: '',
    storageBucket: '',
    messagingSenderId: '',
    appId: '',
    firestoreDatabaseId: undefined,
    source: 'none',
  };
}

/**
 * Determines whether the active Firebase configuration includes a provisioned Cloud Storage bucket.
 *
 * AI Studio's Google-hosted starter projects (`gen-lang-client-*` paired with an `ai-studio-*`
 * Firestore database) provision Firestore and Auth only — no Cloud Storage bucket exists.
 * Skipping native Storage requests for those starter configs prevents spurious HTTP 404 requests
 * to non-existent `gen-lang-client-*.firebasestorage.app` buckets while allowing any real Firebase
 * project (such as `norse-studio-mdrm3`) to use native Firebase Storage directly.
 */
export function hasProvisionedFirebaseStorageBucket(
  config: Pick<FirebaseRuntimeConfig, 'projectId' | 'storageBucket' | 'firestoreDatabaseId' | 'source'>
): boolean {
  const bucket = (config.storageBucket || '').trim();
  if (!bucket) return false;

  const isAiStudioManagedStarter =
    config.source === 'applet-config' &&
    config.projectId.startsWith('gen-lang-client-') &&
    Boolean(config.firestoreDatabaseId?.startsWith('ai-studio-'));

  return !isAiStudioManagedStarter;
}
