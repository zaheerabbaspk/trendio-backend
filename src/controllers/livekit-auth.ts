import { Request, RequestHandler } from 'express';
import { deleteApp, getApps, initializeApp } from 'firebase-admin/app';
import { DecodedIdToken, getAuth } from 'firebase-admin/auth';

export interface FirebaseRequest extends Request {
  firebaseUser?: DecodedIdToken;
}

// Always clear GOOGLE_APPLICATION_CREDENTIALS at module load time so the SDK
// never auto-discovers a service account that belongs to a different project.
delete process.env['GOOGLE_APPLICATION_CREDENTIALS'];

let _authInitialized = false;

async function getFirebaseAdminAuth() {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  if (!projectId) throw new Error('FIREBASE_PROJECT_ID is not set');

  if (!_authInitialized) {
    // Delete any stale app instances left from hot-reload cycles
    for (const app of getApps()) {
      try { await deleteApp(app); } catch { /* ignore */ }
    }

    // Initialize with projectId only — Firebase Admin verifies ID tokens
    // by fetching Google's public JWKS keys. No service account needed.
    initializeApp({ projectId });
    _authInitialized = true;
    console.log(`[LIVE AUTH] Firebase Admin initialized for project: ${projectId}`);
  }

  return getAuth(getApps()[0]);
}

export const requireFirebaseAuth: RequestHandler = async (req, res, next) => {
  if (!process.env.FIREBASE_PROJECT_ID) {
    res.status(503).json({ error: 'FIREBASE_PROJECT_ID is not configured on the server' });
    return;
  }

  const authorization = req.header('authorization');
  const match = authorization?.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    res.status(401).json({ error: 'Missing Authorization: Bearer <token> header' });
    return;
  }

  try {
    const auth = await getFirebaseAdminAuth();
    // checkRevoked=false avoids a network round-trip to Firebase per request
    const decoded = await auth.verifyIdToken(match[1], false);
    (req as FirebaseRequest).firebaseUser = decoded;
    next();
  } catch (error: any) {
    const code = String(error?.code || 'unknown');
    console.warn(`[LIVE AUTH] Token verification failed: ${code}`);

    if (code === 'auth/id-token-revoked') {
      res.status(401).json({ error: 'Session was revoked. Please sign in again.' });
      return;
    }
    if (code === 'auth/id-token-expired') {
      res.status(401).json({ error: 'Token expired. Please sign in again.' });
      return;
    }
    if (code === 'auth/argument-error' || code === 'auth/invalid-argument') {
      res.status(401).json({ error: 'Malformed ID token.' });
      return;
    }
    res.status(401).json({ error: 'Invalid Firebase ID token.' });
  }
};
