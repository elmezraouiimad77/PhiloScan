/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import { resolveApiUrl } from './apiClient';
import { getAuth, signInAnonymously, signOut, User } from 'firebase/auth';
import { getFirestore, doc, getDocFromServer } from 'firebase/firestore';
import { initializeAppCheck, ReCaptchaEnterpriseProvider, getToken, AppCheck } from 'firebase/app-check';
import firebaseConfig from '../../firebase-applet-config.json';

const databaseId = (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId;

export const app: FirebaseApp = getApps().some((a) => a.name === '[DEFAULT]')
  ? getApp('[DEFAULT]')
  : initializeApp(firebaseConfig);

export const db = getFirestore(app, databaseId); /* CRITICAL: The app will break without this line */
export const firestore = db;
export const auth = getAuth(app);

// Secondary isolated Firebase instance for anonymous student sessions so teacher auth is never clobbered
export const studentApp: FirebaseApp = getApps().some((a) => a.name === 'philoscan-student')
  ? getApp('philoscan-student')
  : initializeApp(firebaseConfig, 'philoscan-student');

export const studentDb = getFirestore(studentApp, databaseId);
export const studentAuth = getAuth(studentApp);

let appCheckInstance: AppCheck | null = null;
let studentAppCheckInstance: AppCheck | null = null;

function initAppCheckSafe() {
  if (typeof window === 'undefined') return;
  const siteKey = String((import.meta as any).env?.VITE_FIREBASE_APP_CHECK_SITE_KEY || '').trim();
  if (!siteKey) return;
  try {
    if (!appCheckInstance) {
      appCheckInstance = initializeAppCheck(app, {
        provider: new ReCaptchaEnterpriseProvider(siteKey),
        isTokenAutoRefreshEnabled: true,
      });
    }
    if (!studentAppCheckInstance) {
      studentAppCheckInstance = initializeAppCheck(studentApp, {
        provider: new ReCaptchaEnterpriseProvider(siteKey),
        isTokenAutoRefreshEnabled: true,
      });
    }
  } catch (err) {
    console.warn('App Check initialization skipped:', err);
  }
}
initAppCheckSafe();

export async function getAppCheckTokenHeader(useStudentApp = false): Promise<Record<string, string>> {
  const target = useStudentApp ? studentAppCheckInstance || appCheckInstance : appCheckInstance;
  if (!target) return {};
  try {
    const res = await getToken(target, false);
    if (res?.token) {
      return { 'X-Firebase-AppCheck': res.token };
    }
  } catch {
    // Graceful fallback when App Check site key is not active in local dev
  }
  return {};
}

const GUEST_STUDENT_UID_STORAGE_KEY = 'philoscan_guest_student_uid';
const GUEST_STUDENT_UID_RE = /^stu_g_[a-f0-9]{16,40}$/;
let anonymousAuthUnavailable = false;
let lastAnonymousAuthErrorCode: string | null = null;
let studentIdentityGeneration = 0;
const studentGuestTokenCache = new Map<string, { token: string; uid: string; expiresAtMs: number }>();
let lastStudentSessionError: { message: string; status: number } | null = null;

export function isStudentAnonymousAuthUnavailable(): boolean {
  return anonymousAuthUnavailable;
}

export function getStudentAnonymousAuthErrorCode(): string | null {
  return lastAnonymousAuthErrorCode;
}

export function getStudentIdentityGeneration(): number {
  return studentIdentityGeneration;
}

export function getLastStudentSessionError(): { message: string; status: number } | null {
  return lastStudentSessionError;
}

export function clearLastStudentSessionError(): void {
  lastStudentSessionError = null;
}

export function invalidateStudentGuestToken(sessionId?: string): void {
  if (sessionId) {
    const cleanSessionId = String(sessionId).toUpperCase().trim();
    studentGuestTokenCache.delete(cleanSessionId);
    if (typeof sessionStorage !== 'undefined') {
      try {
        sessionStorage.removeItem(`philoscan_guest_tok_${cleanSessionId}`);
      } catch {
        // ignore
      }
    }
    return;
  }

  studentGuestTokenCache.clear();
  if (typeof sessionStorage !== 'undefined') {
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        if (k && k.startsWith('philoscan_guest_tok_')) {
          keysToRemove.push(k);
        }
      }
      keysToRemove.forEach((k) => sessionStorage.removeItem(k));
    } catch {
      // ignore
    }
  }
}

function generateFreshGuestUid(): string {
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const generated =
    'stu_g_' +
    Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(GUEST_STUDENT_UID_STORAGE_KEY, generated);
    } catch {
      // ignore storage errors
    }
  }
  return generated;
}

export function isValidGuestStudentUid(uid?: string | null): boolean {
  return typeof uid === 'string' && GUEST_STUDENT_UID_RE.test(uid.trim());
}

export function getOrCreateStudentGuestUid(): string {
  if (typeof localStorage !== 'undefined') {
    try {
      const existing = String(localStorage.getItem(GUEST_STUDENT_UID_STORAGE_KEY) || '').trim();
      if (GUEST_STUDENT_UID_RE.test(existing)) {
        return existing;
      }
    } catch {
      // ignore storage errors
    }
  }
  return generateFreshGuestUid();
}

/**
 * Rotates the local student submission identity after a completed submission
 * so shared classroom devices / kiosk mode ("تعبئة استمارة أخرى") can submit
 * a fresh record without colliding with deterministic docId rules.
 */
export async function rotateStudentSubmissionIdentityAfterCompletion(): Promise<{
  rotated: boolean;
  previousUid: string | null;
  nextUid: string | null;
  isFirebaseAnon: boolean;
}> {
  const previousUid = studentAuth.currentUser?.uid || null;
  invalidateStudentGuestToken();
  clearLastStudentSessionError();
  studentIdentityGeneration += 1;
  generateFreshGuestUid();
  let nextUid: string | null = null;
  let isFirebaseAnon = false;
  if (studentAuth.currentUser) {
    try {
      await signOut(studentAuth);
    } catch {
      // ignore signOut errors
    }
    const nextUser = await ensureStudentAnonymousAuth().catch(() => null);
    if (nextUser?.uid) {
      nextUid = nextUser.uid;
      isFirebaseAnon = true;
    }
  }
  return {
    rotated: previousUid !== nextUid || Boolean(previousUid === null),
    previousUid,
    nextUid,
    isFirebaseAnon,
  };
}

export async function ensureStudentAnonymousAuth(): Promise<User | null> {
  if (studentAuth.currentUser) {
    anonymousAuthUnavailable = false;
    lastAnonymousAuthErrorCode = null;
    return studentAuth.currentUser;
  }
  if (anonymousAuthUnavailable) {
    return null;
  }
  try {
    const cred = await signInAnonymously(studentAuth);
    anonymousAuthUnavailable = false;
    lastAnonymousAuthErrorCode = null;
    return cred.user;
  } catch (err: any) {
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    lastAnonymousAuthErrorCode = code || msg || 'anonymous-auth-failed';
    if (
      code === 'auth/admin-restricted-operation' ||
      code === 'auth/operation-not-allowed' ||
      msg.includes('ADMIN_ONLY_OPERATION')
    ) {
      anonymousAuthUnavailable = true;
    }
    console.warn('Student anonymous Firebase Auth unavailable:', code || msg);
    return null;
  }
}

export async function resolveActiveStudentIdentity(): Promise<{
  uid: string;
  isFirebaseAnon: boolean;
  firebaseUser: User | null;
}> {
  const firebaseUser = studentAuth.currentUser || (await ensureStudentAnonymousAuth());
  if (firebaseUser?.uid) {
    return {
      uid: firebaseUser.uid,
      isFirebaseAnon: true,
      firebaseUser,
    };
  }
  return {
    uid: getOrCreateStudentGuestUid(),
    isFirebaseAnon: false,
    firebaseUser: null,
  };
}

async function getOrIssueStudentGuestToken(
  sessionId?: string,
  appCheckHeaders: Record<string, string> = {},
  forceRefresh = false
): Promise<string | null> {
  const cleanSessionId = String(sessionId || '').toUpperCase().trim();
  if (!cleanSessionId || cleanSessionId === 'PUBLIC') return null;
  const now = Date.now();

  if (forceRefresh) {
    invalidateStudentGuestToken(cleanSessionId);
  } else {
    const memCached = studentGuestTokenCache.get(cleanSessionId);
    if (memCached && memCached.expiresAtMs - 60_000 > now) {
      return memCached.token;
    }

    if (typeof sessionStorage !== 'undefined') {
      try {
        const raw = sessionStorage.getItem(`philoscan_guest_tok_${cleanSessionId}`);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (
            parsed?.token &&
            typeof parsed?.uid === 'string' &&
            GUEST_STUDENT_UID_RE.test(parsed.uid) &&
            typeof parsed?.expiresAtMs === 'number' &&
            parsed.expiresAtMs - 60_000 > now
          ) {
            studentGuestTokenCache.set(cleanSessionId, parsed);
            return String(parsed.token);
          }
        }
      } catch {
        // ignore invalid cache
      }
    }
  }

  if (typeof fetch !== 'function') return null;

  try {
    // Phase C1.3: Never send a client-generated guestUid; the server issues and binds the identity.
    const resp = await fetch(resolveApiUrl('/api/student-session'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...appCheckHeaders,
      },
      body: JSON.stringify({
        sessionId: cleanSessionId,
      }),
    });
    if (!resp.ok) {
      const errData = await resp.json().catch(() => ({}));
      lastStudentSessionError = {
        status: resp.status,
        message: String(errData?.error || 'تعذر تفعيل جلسة التلميذ المؤقتة حالياً.'),
      };
      return null;
    }
    const data = await resp.json();
    const issuedUid = String(data?.studentAuthUid || '').trim();
    if (
      data?.token &&
      typeof data.token === 'string' &&
      GUEST_STUDENT_UID_RE.test(issuedUid)
    ) {
      clearLastStudentSessionError();
      const entry = {
        token: data.token,
        uid: issuedUid,
        expiresAtMs: Number(data.expiresAtMs || now + 5 * 3600_000),
      };
      studentGuestTokenCache.set(cleanSessionId, entry);
      if (typeof sessionStorage !== 'undefined') {
        try {
          sessionStorage.setItem(`philoscan_guest_tok_${cleanSessionId}`, JSON.stringify(entry));
        } catch {
          // ignore
        }
      }
      return entry.token;
    }
  } catch {
    lastStudentSessionError = {
      status: 0,
      message: 'تعذر الاتصال بالخادم لتفعيل جلسة التلميذ.',
    };
  }
  return null;
}

export async function getStudentRequestHeaders(
  extra: Record<string, string> = {},
  sessionId?: string,
  options?: { forceRefresh?: boolean }
): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...extra };
  const [user, appCheckHeaders] = await Promise.all([
    ensureStudentAnonymousAuth(),
    getAppCheckTokenHeader(true),
  ]);
  Object.assign(headers, appCheckHeaders);
  if (user) {
    try {
      const idToken = await user.getIdToken(Boolean(options?.forceRefresh));
      if (idToken) {
        clearLastStudentSessionError();
        headers['Authorization'] = `Bearer ${idToken}`;
        headers['x-firebase-id-token'] = idToken;
        return headers;
      }
    } catch {
      // fall through to signed guest session token
    }
  }

  const guestToken = await getOrIssueStudentGuestToken(
    sessionId,
    appCheckHeaders,
    Boolean(options?.forceRefresh)
  );
  if (guestToken) {
    headers['Authorization'] = `Bearer ${guestToken}`;
    headers['x-student-guest-token'] = guestToken;
  }
  return headers;
}

export async function getTeacherRequestHeaders(
  explicitToken?: string,
  extra: Record<string, string> = {}
): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...extra };
  let storedToken = explicitToken || '';
  if (!storedToken && typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem('philoscan_teacher_session');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.token) storedToken = String(parsed.token);
      }
    } catch {
      // ignore invalid session cache
    }
  }

  let firebaseToken = '';
  if (auth.currentUser) {
    try {
      firebaseToken = await auth.currentUser.getIdToken();
    } catch {
      // ignore silent refresh error
    }
  }

  const primaryBearer = firebaseToken || storedToken;
  if (primaryBearer) {
    headers['Authorization'] = `Bearer ${primaryBearer}`;
  }
  if (firebaseToken) {
    headers['x-firebase-id-token'] = firebaseToken;
  } else if (storedToken && storedToken.split('.').length === 3) {
    headers['x-firebase-id-token'] = storedToken;
  }

  const appCheckHeaders = await getAppCheckTokenHeader(false);
  Object.assign(headers, appCheckHeaders);
  return headers;
}

export function generateOwnerRef(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return (
    'own_' +
    Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
  );
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  }
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData?.map(provider => ({
        providerId: provider.providerId,
        email: provider.email,
      })) || []
    },
    operationType,
    path
  }
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

// Operational Connection Validation check at startup against public stats document
async function testConnection() {
  if (typeof window === 'undefined') return;
  if (window.navigator && !window.navigator.onLine) return;
  try {
    await getDocFromServer(doc(db, 'stats', 'public'));
  } catch (error: any) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('the client is offline') || msg.includes('Failed to get document')) {
      console.warn('PhiloScan telemetry: Firestore direct channel unavailable, resilient server fallback is active.');
    }
  }
}
testConnection();
