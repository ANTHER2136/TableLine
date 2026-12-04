export interface FriendlyError {
  code: string;
  title: string;
  message: string;
}

function extractErrorCode(error: unknown): string {
  if (!error) return 'unknown';

  if (typeof error === 'object' && error !== null) {
    const maybeCode = (error as { code?: unknown }).code;
    if (typeof maybeCode === 'string' && maybeCode.trim().length > 0) {
      return maybeCode.trim().replace(/^firestore\//, '');
    }
  }

  if (error instanceof Error) {
    const msg = error.message;
    // Check if structured FirestoreErrorInfo JSON was thrown
    if (msg.startsWith('{') && msg.includes('"operationType"')) {
      try {
        const parsed = JSON.parse(msg) as { error?: string };
        const inner = (parsed.error || '').toLowerCase();
        if (inner.includes('permission-denied') || inner.includes('missing or insufficient permissions')) {
          return 'permission-denied';
        }
        if (inner.includes('unauthenticated')) {
          return 'unauthenticated';
        }
        if (inner.includes('already-exists')) {
          return 'already-exists';
        }
        if (inner.includes('offline') || inner.includes('unavailable')) {
          return 'unavailable';
        }
        if (inner.includes('deadline-exceeded') || inner.includes('timeout')) {
          return 'deadline-exceeded';
        }
        if (inner.includes('quota exceeded') || inner.includes('resource-exhausted')) {
          return 'resource-exhausted';
        }
      } catch {
        // Fall through to substring checks
      }
    }

    if (msg.includes('auth/')) {
      const match = msg.match(/auth\/[a-z-]+/);
      if (match) return match[0];
    }
    const lower = msg.toLowerCase();
    if (lower.includes('unauthenticated')) return 'unauthenticated';
    if (lower.includes('already exists') || lower.includes('already-exists')) return 'already-exists';
    if (lower.includes('permission-denied') || lower.includes('missing or insufficient permissions')) {
      return 'permission-denied';
    }
    if (lower.includes('offline') || lower.includes('network')) {
      return 'network-error';
    }
    if (lower.includes('quota exceeded') || lower.includes('resource-exhausted')) {
      return 'resource-exhausted';
    }
  }

  return 'unknown';
}

export function mapFirebaseError(error: unknown, fallbackMessage?: string): FriendlyError {
  if (
    typeof error === 'object' &&
    error !== null &&
    'userMessage' in error &&
    typeof (error as { userMessage?: unknown }).userMessage === 'string' &&
    (error as { userMessage: string }).userMessage.trim().length > 0
  ) {
    const code = extractErrorCode(error);
    const userMessage = (error as { userMessage: string }).userMessage.trim();
    const titleByCode: Record<string, string> = {
      'validation-error': 'Check your details',
      'slug-taken': 'Menu link already taken',
      'restaurant-exists': 'Restaurant already exists',
      unauthenticated: 'Session expired',
      'invalid-file': 'Invalid file',
      'invalid-file-type': 'Invalid file',
      'invalid-file-content': 'Invalid file',
      'file-too-large': 'File too large',
      'ai-not-configured': 'AI scanning unavailable',
      'ai-unavailable': 'AI scanning unavailable',
      'ai-rate-limited': 'AI scanner busy',
      'ai-extraction-failed': 'Menu scan failed',
      'invalid-ai-response': 'Unable to read menu',
      'no-menu-detected': 'No menu detected',
      'network-error': 'Network connection failed',
      unavailable: 'Connection unavailable',
      'deadline-exceeded': 'Request timed out',
      'resource-exhausted': 'Service quota reached',
      'permission-denied': 'Permission denied',
      unauthorized: 'Session expired',
      forbidden: 'Access restricted',
      'email-not-verified': 'Email verification required',
      'missing-price': 'Missing item prices',
      'nothing-to-import': 'Nothing selected',
      'invalid-image': 'Invalid image',
      'invalid-branding-image': 'Invalid image',
      'storage/unauthorized': 'Upload permission denied',
      'storage/unauthenticated': 'Session expired',
      'storage/quota-exceeded': 'Storage quota reached',
      'storage/canceled': 'Upload cancelled',
      'storage/retry-limit-exceeded': 'Upload timed out',
      'storage/invalid-checksum': 'Upload verification failed',
      'storage/bucket-not-found': 'Storage unavailable',
      'storage/timeout': 'Upload timed out',
      'storage/unknown': 'Upload failed',
      'storage/upload-failed': 'Upload failed',
    };
    return {
      code,
      title: titleByCode[code] || 'Action could not be completed',
      message: userMessage,
    };
  }

  const code = extractErrorCode(error);

  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return {
        code,
        title: 'Invalid credentials',
        message: 'We could not match that email and password. Please double-check and try again.',
      };
    case 'auth/email-already-in-use':
      return {
        code,
        title: 'Account already exists',
        message: 'An account with this email is already registered. Sign in instead.',
      };
    case 'auth/weak-password':
      return {
        code,
        title: 'Password is too weak',
        message: 'Choose a stronger password with at least 8 characters.',
      };
    case 'auth/invalid-email':
      return {
        code,
        title: 'Invalid email address',
        message: 'Please enter a valid email address.',
      };
    case 'auth/too-many-requests':
      return {
        code,
        title: 'Too many attempts',
        message: 'Access is temporarily paused after repeated attempts. Wait a moment and try again.',
      };
    case 'auth/operation-not-allowed':
      return {
        code,
        title: 'Sign-in method not enabled',
        message:
          'Email & Password sign-in needs to be enabled in Firebase Console (Authentication → Sign-in method). You can sign in with Google right now.',
      };
    case 'auth/popup-closed-by-user':
      return {
        code,
        title: 'Sign-in cancelled',
        message: 'The sign-in window was closed before completing authentication.',
      };
    case 'auth/popup-blocked':
      return {
        code,
        title: 'Popup blocked',
        message: 'Your browser blocked the sign-in popup. Allow popups for this site and try again.',
      };
    case 'unauthenticated':
      return {
        code,
        title: 'Session expired',
        message: 'Your sign-in session is missing or expired. Please sign in again and retry.',
      };
    case 'auth/network-request-failed':
    case 'network-error':
    case 'unavailable':
    case 'deadline-exceeded':
      return {
        code,
        title: 'Connection unavailable',
        message: 'Network connection failed or timed out. Please check your connection and try again.',
      };
    case 'permission-denied':
      return {
        code,
        title: 'Access restricted',
        message: 'You do not have permission to perform this action or view this restaurant record.',
      };
    case 'resource-exhausted':
      return {
        code,
        title: 'Service quota reached',
        message: 'The daily database quota has been reached. Please try again later.',
      };
    case 'already-exists':
    case 'slug-taken':
      return {
        code: 'slug-taken',
        title: 'Menu link already taken',
        message: 'That restaurant web address is already in use. Choose another slug to continue.',
      };
    case 'restaurant-exists':
      return {
        code,
        title: 'Restaurant already created',
        message: 'Your account already has a restaurant workspace. Opening your dashboard instead.',
      };
    case 'email-not-verified':
      return {
        code,
        title: 'Email verification required',
        message: 'Please verify your email address before creating a restaurant workspace.',
      };
    case 'restaurant-not-found':
      return {
        code,
        title: 'Restaurant not found',
        message: 'We could not find a published restaurant menu at this link.',
      };
    default:
      return {
        code,
        title: 'Something went wrong',
        message:
          fallbackMessage ||
          'An unexpected issue occurred while completing your request. Please try again.',
      };
  }
}
