/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'fs';
import path from 'path';

const HARDCODED_PROD_PROJECT_ID = 'project-ae3ca3a5-d34f-42a5-a4a';
const HARDCODED_PROD_DATABASE_ID = 'ai-studio-d15e3b81-015e-4e2a-bd5c-ec61f18d0bde';
const DEFAULT_EMULATOR_PROJECT_ID = 'demo-philoscan-rules';

let cachedBundledConfig: { projectId?: string; firestoreDatabaseId?: string } | null | undefined;
let cachedProdConfig: { projectId: string; firestoreDatabaseId: string } | null = null;

function readBundledFirebaseConfig(): { projectId?: string; firestoreDatabaseId?: string } | null {
  if (cachedBundledConfig !== undefined) return cachedBundledConfig;
  try {
    const cfgPath = path.join(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cachedBundledConfig = {
        projectId: typeof parsed.projectId === 'string' ? parsed.projectId.trim() : undefined,
        firestoreDatabaseId:
          typeof parsed.firestoreDatabaseId === 'string' ? parsed.firestoreDatabaseId.trim() : undefined,
      };
      return cachedBundledConfig;
    }
  } catch {
    // Use fallback cleanly
  }
  cachedBundledConfig = null;
  return null;
}

export function getFirebaseRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env
): { projectId: string; firestoreDatabaseId: string } {
  const emulatorHost = (env.FIRESTORE_EMULATOR_HOST || '').trim();
  const explicitProjectId = (env.FIREBASE_PROJECT_ID || '').trim();
  const explicitDatabaseId = (env.FIRESTORE_DATABASE_ID || '').trim();

  if (emulatorHost) {
    const bundled = readBundledFirebaseConfig();
    const prodProjectId = bundled?.projectId || HARDCODED_PROD_PROJECT_ID;
    const projectId =
      explicitProjectId ||
      (env.GCLOUD_PROJECT || '').trim() ||
      DEFAULT_EMULATOR_PROJECT_ID;
    if (projectId === prodProjectId || projectId === HARDCODED_PROD_PROJECT_ID) {
      throw new Error(
        `Refusing to route FIRESTORE_EMULATOR_HOST requests to production projectId "${projectId}". Set FIREBASE_PROJECT_ID=${DEFAULT_EMULATOR_PROJECT_ID}.`
      );
    }
    const firestoreDatabaseId = explicitDatabaseId || '(default)';
    return { projectId, firestoreDatabaseId };
  }

  if (env === process.env && cachedProdConfig) return cachedProdConfig;
  if (explicitProjectId && explicitDatabaseId) {
    const resolved = {
      projectId: explicitProjectId,
      firestoreDatabaseId: explicitDatabaseId,
    };
    if (env === process.env) {
      cachedProdConfig = resolved;
    }
    return resolved;
  }
  const bundled = readBundledFirebaseConfig();
  const fallback = {
    projectId: explicitProjectId || HARDCODED_PROD_PROJECT_ID,
    firestoreDatabaseId: explicitDatabaseId || HARDCODED_PROD_DATABASE_ID,
  };
  const resolved = {
    projectId: bundled?.projectId || fallback.projectId,
    firestoreDatabaseId: bundled?.firestoreDatabaseId || fallback.firestoreDatabaseId,
  };
  if (env === process.env) {
    cachedProdConfig = resolved;
  }
  return resolved;
}

function decodeFirestoreValue(val: any): any {
  if (!val || typeof val !== 'object') return undefined;
  if ('stringValue' in val) return val.stringValue;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('timestampValue' in val) return val.timestampValue;
  if ('nullValue' in val) return null;
  if ('arrayValue' in val) {
    const arr = val.arrayValue?.values;
    return Array.isArray(arr) ? arr.map(decodeFirestoreValue) : [];
  }
  if ('mapValue' in val) {
    const fields = val.mapValue?.fields || {};
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return undefined;
}

export function decodeFirestoreDocument(docJson: any): Record<string, any> | null {
  if (!docJson || typeof docJson !== 'object' || !docJson.fields) return null;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(docJson.fields)) {
    out[k] = decodeFirestoreValue(v);
  }
  return out;
}

/**
 * Fetches a Firestore document via REST API strictly under the caller's Firebase ID Token.
 * Never uses any privileged Service Account.
 */
export async function fetchFirestoreDocWithToken(
  docPath: string,
  idToken?: string | null,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; status: number; data: Record<string, any> | null }> {
  const { projectId, firestoreDatabaseId } = getFirebaseRuntimeConfig();
  const cleanPath = docPath.replace(/^\/+/, '');
  const encodedPath = cleanPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const emulatorHost = (process.env.FIRESTORE_EMULATOR_HOST || '').trim();
  const restBase = emulatorHost ? `http://${emulatorHost}/v1` : 'https://firestore.googleapis.com/v1';
  const url = `${restBase}/projects/${encodeURIComponent(
    projectId
  )}/databases/${encodeURIComponent(firestoreDatabaseId)}/documents/${encodedPath}`;

  const headers: Record<string, string> = {};
  if (idToken) {
    headers.Authorization = `Bearer ${idToken}`;
  }

  try {
    const resp = await fetchImpl(url, { headers });
    if (!resp.ok) {
      return { ok: false, status: resp.status, data: null };
    }
    const json = await resp.json();
    return { ok: true, status: resp.status, data: decodeFirestoreDocument(json) };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

export async function isTeacherActiveViaRest(
  uid: string,
  idToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ exists: boolean; isDisabled: boolean; role?: string }> {
  if (!uid || !idToken) {
    return { exists: false, isDisabled: true };
  }
  const res = await fetchFirestoreDocWithToken(`teachers/${uid}`, idToken, fetchImpl);
  if (!res.ok || !res.data) {
    return { exists: false, isDisabled: true };
  }
  return {
    exists: true,
    isDisabled: res.data.isDisabled === true,
    role: typeof res.data.role === 'string' ? res.data.role : 'teacher',
  };
}

export async function isAdminActiveViaRest(
  uid: string,
  email: string,
  emailVerified: boolean,
  idToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<boolean> {
  if (!uid || !emailVerified || !idToken) return false;
  const cleanEmail = email.toLowerCase().trim();
  const teacherState = await isTeacherActiveViaRest(uid, idToken, fetchImpl);
  if (teacherState.exists && teacherState.isDisabled) {
    // Fails closed if user's teacher record is disabled
    return false;
  }
  // Authoritative check: Firebase UID mapped to /admins/{uid} document
  const adminDoc = await fetchFirestoreDocWithToken(`admins/${uid}`, idToken, fetchImpl);
  if (adminDoc.ok && adminDoc.data) {
    return adminDoc.data.isDisabled === false;
  }
  // TRANSITIONAL_BOOTSTRAP_ADMIN_EMAIL: retained strictly to avoid locking out the platform owner
  // before /admins/{uid} is provisioned and verified. Never grants access if teacher/admin doc is disabled.
  if (adminDoc.status === 404 && cleanEmail === 'phillofikr@gmail.com') {
    return true;
  }
  return false;
}
