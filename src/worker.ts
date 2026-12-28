/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  buildSecurityHeaders,
  isOriginAllowedByCors,
  isPersistentHmacSecretConfigured,
  parseAllowedCorsOrigins,
  shouldBypassMissingAppCheckHeader,
} from './server/deploymentConfig';
import {
  getHttpNotificationProviderStatus,
  sendResendEmailHttp,
  sendWhatsAppMessageHttp,
  type WorkerNotificationEnv,
} from './server/notificationsHttp';
import {
  canonicalJsonWeb,
  sha256HexWeb,
  verifyAppCheckTokenViaJwkWeb,
  verifyFirebaseIdTokenViaJwkWeb,
  verifyHmacSha256HexWeb,
} from './server/webCrypto';
import {
  handleWorkerAuditQuestions,
  handleWorkerScoreSubmissions,
  handleWorkerSemanticSearch,
  handleWorkerTeacherChat,
  handleWorkerWebSearch,
  type WorkerGeminiClientFactory,
} from './server/workerAiRoutes';

/**
 * Cloudflare Workers Free entry point for PhiloScan backend.
 * Uses pure Web Standards (fetch, Request, Response, crypto.subtle).
 * Intentionally excludes Express, fs, path, nodemailer, and dotenv.
 */

export interface PhiloScanWorkerEnv extends WorkerNotificationEnv {
  NODE_ENV?: string;
  ALLOWED_CORS_ORIGINS?: string;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_PROJECT_NUMBER?: string;
  FIRESTORE_DATABASE_ID?: string;
  ANALYSIS_HMAC_SECRET?: string;
  AUTH_TOKEN_SECRET?: string;
  GEMINI_API_KEY?: string;
  REQUIRE_APP_CHECK?: string;
  ALLOW_MISSING_APP_CHECK_IN_DEV?: string;
  VITE_FIREBASE_APP_CHECK_SITE_KEY?: string;
}

export interface WorkerRuntimeOverrides {
  fetchImpl?: typeof fetch;
  authJwksOverride?: JsonWebKey[];
  appCheckJwksOverride?: JsonWebKey[];
  createGeminiClient?: WorkerGeminiClientFactory;
  nowSeconds?: number;
}

const DEFAULT_MAX_ENVELOPE_AGE_MS = 24 * 60 * 60 * 1000;
const ENVELOPE_SCHEMA_VERSION = 1;

function buildCorsHeaders(
  request: Request,
  env: PhiloScanWorkerEnv
): Record<string, string> {
  const origin = request.headers.get('origin') || undefined;
  const allowedOrigins = parseAllowedCorsOrigins(env.ALLOWED_CORS_ORIGINS);
  const requestHost = new URL(request.url).host;

  if (!isOriginAllowedByCors(origin, allowedOrigins, requestHost) || !origin) {
    return {};
  }

  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Authorization, X-Firebase-AppCheck, X-Teacher-Session, X-Request-Id',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function jsonResponse(
  body: unknown,
  status: number,
  request: Request,
  env: PhiloScanWorkerEnv,
  extraHeaders?: Record<string, string>
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'X-PhiloScan-Runtime': 'cloudflare-worker',
    ...buildSecurityHeaders({ includeHsts: true }),
    ...buildCorsHeaders(request, env),
    ...(extraHeaders || {}),
  });
  return new Response(JSON.stringify(body), { status, headers });
}

function resolveWorkerHmacSecret(env: PhiloScanWorkerEnv): string | null {
  if (!isPersistentHmacSecretConfigured(env as NodeJS.ProcessEnv)) {
    return null;
  }
  const secret =
    String(env.ANALYSIS_HMAC_SECRET || '').trim() ||
    String(env.AUTH_TOKEN_SECRET || '').trim();
  return secret || null;
}

async function checkAppCheckHeader(
  request: Request,
  env: PhiloScanWorkerEnv,
  overrides: WorkerRuntimeOverrides
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const appCheckToken = (request.headers.get('x-firebase-appcheck') || '').trim();
  if (!appCheckToken) {
    if (shouldBypassMissingAppCheckHeader(env as NodeJS.ProcessEnv)) {
      return { ok: true };
    }
    return { ok: false, status: 401, error: 'Missing X-Firebase-AppCheck header.' };
  }

  const projectRef =
    String(env.FIREBASE_PROJECT_NUMBER || '').trim() ||
    String(env.FIREBASE_PROJECT_ID || '').trim();
  if (!projectRef) {
    return { ok: false, status: 500, error: 'FIREBASE_PROJECT_ID is not configured.' };
  }

  const verified = await verifyAppCheckTokenViaJwkWeb({
    token: appCheckToken,
    projectNumberOrId: projectRef,
    fetchImpl: overrides.fetchImpl,
    jwksOverride: overrides.appCheckJwksOverride,
    nowSeconds: overrides.nowSeconds,
  });
  if (!verified.valid) {
    return { ok: false, status: 401, error: `Invalid App Check token: ${verified.error}` };
  }
  return { ok: true };
}

function extractBearerIdToken(request: Request): string {
  const custom = (request.headers.get('x-firebase-id-token') || '').trim();
  if (custom) return custom;
  const authHeader = (request.headers.get('authorization') || '').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

async function fetchFirestoreDocViaWebRest(
  docPath: string,
  idToken: string,
  env: PhiloScanWorkerEnv,
  fetchImpl: typeof fetch
): Promise<{ ok: boolean; status: number; fields: Record<string, any> | null }> {
  const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();
  const databaseId = String(env.FIRESTORE_DATABASE_ID || '').trim() || '(default)';
  if (!projectId) return { ok: false, status: 0, fields: null };
  const encodedPath = docPath
    .replace(/^\/+/, '')
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    projectId
  )}/databases/${encodeURIComponent(databaseId)}/documents/${encodedPath}`;
  try {
    const resp = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!resp.ok) return { ok: false, status: resp.status, fields: null };
    const json = (await resp.json()) as { fields?: Record<string, any> };
    return { ok: true, status: resp.status, fields: json?.fields || null };
  } catch {
    return { ok: false, status: 0, fields: null };
  }
}

async function requireWorkerTeacherAuth(
  request: Request,
  env: PhiloScanWorkerEnv,
  overrides: WorkerRuntimeOverrides
): Promise<{ ok: true; uid: string; email: string } | { ok: false; status: number; error: string }> {
  const appCheck = await checkAppCheckHeader(request, env, overrides);
  if (!appCheck.ok) {
    return { ok: false, status: appCheck.status || 401, error: appCheck.error || 'App Check failed.' };
  }
  const token = extractBearerIdToken(request);
  const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();
  if (!token || !projectId) {
    return { ok: false, status: 401, error: 'Authentication required.' };
  }
  const verified = await verifyFirebaseIdTokenViaJwkWeb({
    token,
    projectId,
    fetchImpl: overrides.fetchImpl,
    jwksOverride: overrides.authJwksOverride,
    nowSeconds: overrides.nowSeconds,
  });
  if (!verified.valid || !verified.payload) {
    return { ok: false, status: 401, error: `Invalid Firebase ID token: ${verified.error}` };
  }
  const provider = verified.payload?.firebase?.sign_in_provider;
  if (provider === 'anonymous') {
    return { ok: false, status: 403, error: 'Anonymous users cannot access teacher endpoints.' };
  }
  if (verified.payload?.email_verified !== true) {
    return { ok: false, status: 403, error: 'Verified email is required.' };
  }
  const uid = String(verified.payload.sub || '').trim();
  const email = String(verified.payload.email || '').trim().toLowerCase();
  const fetchImpl = overrides.fetchImpl || fetch;
  const teacherDoc = await fetchFirestoreDocViaWebRest(`teachers/${uid}`, token, env, fetchImpl);
  if (teacherDoc.ok && teacherDoc.fields) {
    const isDisabled = teacherDoc.fields.isDisabled?.booleanValue === true;
    if (isDisabled) {
      return { ok: false, status: 403, error: 'Teacher account is disabled.' };
    }
    return { ok: true, uid, email };
  }
  const adminDoc = await fetchFirestoreDocViaWebRest(`admins/${uid}`, token, env, fetchImpl);
  if (adminDoc.ok && adminDoc.fields && adminDoc.fields.isDisabled?.booleanValue === false) {
    return { ok: true, uid, email };
  }
  return { ok: false, status: 403, error: 'Active teacher or admin record not found.' };
}

async function handleVerifyEnvelope(
  request: Request,
  env: PhiloScanWorkerEnv,
  overrides: WorkerRuntimeOverrides
): Promise<Response> {
  const appCheck = await checkAppCheckHeader(request, env, overrides);
  if (!appCheck.ok) {
    return jsonResponse({ valid: false, error: appCheck.error }, appCheck.status || 401, request, env);
  }

  const secret = resolveWorkerHmacSecret(env);
  if (!secret) {
    return jsonResponse(
      {
        valid: false,
        error: 'ANALYSIS_HMAC_SECRET is not configured with a valid persistent secret.',
      },
      500,
      request,
      env
    );
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ valid: false, error: 'Invalid JSON request body.' }, 400, request, env);
  }

  const envelope = body?.envelope;
  const submissionId = String(body?.submissionId || '').trim();
  const sessionId = String(body?.sessionId || '').trim();
  const studentAuthUid = String(body?.studentAuthUid || '').trim();

  if (!envelope || typeof envelope !== 'object') {
    return jsonResponse(
      { valid: false, signatureIntegrity: 'unsigned', error: 'Missing signed envelope.' },
      200,
      request,
      env
    );
  }

  if (
    envelope.schemaVersion !== ENVELOPE_SCHEMA_VERSION ||
    !envelope.submissionId ||
    !envelope.sessionId ||
    !envelope.studentAuthUid ||
    !envelope.answersHash ||
    !envelope.analysisHash ||
    !envelope.signedAt ||
    !envelope.jti ||
    !envelope.hmac
  ) {
    return jsonResponse(
      { valid: false, signatureIntegrity: 'invalid', error: 'Incomplete signed envelope.' },
      200,
      request,
      env
    );
  }

  if (
    envelope.submissionId !== submissionId ||
    envelope.sessionId !== sessionId ||
    envelope.studentAuthUid !== studentAuthUid ||
    submissionId !== `${sessionId}_${studentAuthUid}`
  ) {
    return jsonResponse(
      { valid: false, signatureIntegrity: 'tampered', error: 'Identifier binding mismatch.' },
      200,
      request,
      env
    );
  }

  const signedAtMs = Date.parse(envelope.signedAt);
  const nowMs = overrides.nowSeconds ? overrides.nowSeconds * 1000 : Date.now();
  if (!Number.isFinite(signedAtMs) || signedAtMs > nowMs + 60_000 || nowMs - signedAtMs > DEFAULT_MAX_ENVELOPE_AGE_MS) {
    return jsonResponse(
      { valid: false, signatureIntegrity: 'expired', error: 'Envelope timestamp out of window.' },
      200,
      request,
      env
    );
  }

  const expectedAnswersHash = await sha256HexWeb(body?.answers);
  const expectedAnalysisHash = await sha256HexWeb(body?.analysis);
  if (expectedAnswersHash !== envelope.answersHash || expectedAnalysisHash !== envelope.analysisHash) {
    return jsonResponse(
      {
        valid: false,
        signatureIntegrity: 'tampered',
        answersHashMatch: expectedAnswersHash === envelope.answersHash,
        analysisHashMatch: expectedAnalysisHash === envelope.analysisHash,
      },
      200,
      request,
      env
    );
  }

  const canonicalPayload = canonicalJsonWeb({
    schemaVersion: Number(envelope.schemaVersion),
    submissionId: String(envelope.submissionId),
    sessionId: String(envelope.sessionId),
    studentAuthUid: String(envelope.studentAuthUid),
    answersHash: String(envelope.answersHash),
    analysisHash: String(envelope.analysisHash),
    signedAt: String(envelope.signedAt),
    jti: String(envelope.jti),
  });

  const hmacOk = await verifyHmacSha256HexWeb(secret, canonicalPayload, String(envelope.hmac));
  if (!hmacOk) {
    return jsonResponse(
      {
        valid: false,
        signatureIntegrity: 'invalid',
        answersHashMatch: true,
        analysisHashMatch: true,
      },
      200,
      request,
      env
    );
  }

  return jsonResponse(
    {
      valid: true,
      signatureIntegrity: 'valid',
      analysisOrigin:
        envelope.analysisOrigin === 'gemini' || envelope.analysisOrigin === 'heuristic'
          ? envelope.analysisOrigin
          : 'unknown',
      answersHashMatch: true,
      analysisHashMatch: true,
      submissionId: envelope.submissionId,
      sessionId: envelope.sessionId,
      studentAuthUid: envelope.studentAuthUid,
      replayProtection: 'stateless-worker-requires-firestore-jti-check',
    },
    200,
    request,
    env
  );
}

export async function handleWorkerRequest(
  request: Request,
  env: PhiloScanWorkerEnv,
  fetchImplOrOverrides: typeof fetch | WorkerRuntimeOverrides = fetch
): Promise<Response> {
  const overrides: WorkerRuntimeOverrides =
    typeof fetchImplOrOverrides === 'function'
      ? { fetchImpl: fetchImplOrOverrides }
      : fetchImplOrOverrides || {};
  const fetchImpl = overrides.fetchImpl || fetch;
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    const cors = buildCorsHeaders(request, env);
    if (!cors['Access-Control-Allow-Origin']) {
      return new Response(null, {
        status: 403,
        headers: {
          'X-PhiloScan-Runtime': 'cloudflare-worker',
          ...buildSecurityHeaders({ includeHsts: true }),
        },
      });
    }
    return new Response(null, {
      status: 204,
      headers: {
        'X-PhiloScan-Runtime': 'cloudflare-worker',
        ...buildSecurityHeaders({ includeHsts: true }),
        ...cors,
      },
    });
  }

  if (method === 'GET' && (url.pathname === '/api/health' || url.pathname === '/healthz')) {
    const notif = getHttpNotificationProviderStatus(env);
    return jsonResponse(
      {
        ok: true,
        runtime: 'cloudflare-worker',
        timestamp: new Date().toISOString(),
        hmacConfigured: isPersistentHmacSecretConfigured(env as NodeJS.ProcessEnv),
        geminiConfigured: Boolean(String(env.GEMINI_API_KEY || '').trim()),
        appCheckRequired: !shouldBypassMissingAppCheckHeader(env as NodeJS.ProcessEnv),
        realtimeTransport: 'firestore-onSnapshot',
        notifications: {
          emailConfigured: notif.email.configured,
          emailProvider: notif.email.activeProvider,
          whatsappConfigured: notif.whatsapp.configured,
          smtpSupportedOnWorkers: false,
        },
      },
      200,
      request,
      env
    );
  }

  if (method === 'POST' && url.pathname === '/api/verify-envelope') {
    return handleVerifyEnvelope(request, env, overrides);
  }

  if (method === 'POST' && url.pathname === '/api/auth/verify-token') {
    const token = extractBearerIdToken(request);
    const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();
    if (!token || !projectId) {
      return jsonResponse(
        { valid: false, error: 'Bearer token and FIREBASE_PROJECT_ID are required.' },
        400,
        request,
        env
      );
    }
    const result = await verifyFirebaseIdTokenViaJwkWeb({
      token,
      projectId,
      fetchImpl,
      jwksOverride: overrides.authJwksOverride,
      nowSeconds: overrides.nowSeconds,
    });
    return jsonResponse(
      result.valid
        ? {
            valid: true,
            uid: result.payload?.sub,
            emailVerified: result.payload?.email_verified === true,
            signInProvider: result.payload?.firebase?.sign_in_provider || null,
          }
        : { valid: false, error: result.error },
      result.valid ? 200 : 401,
      request,
      env
    );
  }

  // Ported authenticated Teacher AI & AI Lab endpoints (pure @google/genai main entry + PII redaction)
  const aiRouteMap: Record<string, (body: any, ctx: { apiKey?: string; createGeminiClient?: WorkerGeminiClientFactory }) => Promise<{ status: number; body: Record<string, unknown> }>> = {
    '/api/ai/teacher-chat': handleWorkerTeacherChat,
    '/api/ai/lab/score-submissions': handleWorkerScoreSubmissions,
    '/api/ai/lab/audit-questions': handleWorkerAuditQuestions,
    '/api/ai/lab/semantic-search': handleWorkerSemanticSearch,
    '/api/ai/lab/web-search': handleWorkerWebSearch,
  };
  if (method === 'POST' && url.pathname in aiRouteMap) {
    const authRes = await requireWorkerTeacherAuth(request, env, overrides);
    if ('error' in authRes) {
      return jsonResponse({ error: authRes.error }, authRes.status, request, env);
    }
    let body: any;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON request body.' }, 400, request, env);
    }
    const result = await aiRouteMap[url.pathname](body, {
      apiKey: env.GEMINI_API_KEY,
      createGeminiClient: overrides.createGeminiClient,
    });
    return jsonResponse(result.body, result.status, request, env);
  }

  // Ported HTTP Notification endpoints (Resend HTTP + WhatsApp Cloud API — zero nodemailer/fs)
  if (method === 'GET' && url.pathname === '/api/notifications/provider-status') {
    const authRes = await requireWorkerTeacherAuth(request, env, overrides);
    if ('error' in authRes) {
      return jsonResponse({ error: authRes.error }, authRes.status, request, env);
    }
    return jsonResponse(getHttpNotificationProviderStatus(env), 200, request, env);
  }

  if (method === 'POST' && url.pathname === '/api/notifications/test-email') {
    const authRes = await requireWorkerTeacherAuth(request, env, overrides);
    if ('error' in authRes) {
      return jsonResponse({ error: authRes.error }, authRes.status, request, env);
    }
    let body: any;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON request body.' }, 400, request, env);
    }
    const to = String(body?.to || body?.email || authRes.email || '').trim();
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      return jsonResponse({ error: 'يرجى توفير بريد إلكتروني صالح للاختبار.' }, 400, request, env);
    }
    const sendRes = await sendResendEmailHttp(
      {
        to,
        subject: 'اختبار إشعارات PhiloScan',
        html: '<p>تم إرسال رسالة الاختبار بنجاح عبر Resend HTTP API من بيئة Cloudflare Workers.</p>',
      },
      env,
      fetchImpl
    );
    return jsonResponse(sendRes, sendRes.ok ? 200 : 400, request, env);
  }

  if (method === 'POST' && url.pathname === '/api/notifications/test-whatsapp') {
    const authRes = await requireWorkerTeacherAuth(request, env, overrides);
    if ('error' in authRes) {
      return jsonResponse({ error: authRes.error }, authRes.status, request, env);
    }
    let body: any;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON request body.' }, 400, request, env);
    }
    const e164Phone = String(body?.e164Phone || body?.phone || '').trim();
    if (!/^\+\d{8,15}$/.test(e164Phone)) {
      return jsonResponse({ error: 'يرجى توفير رقم هاتف بصيغة دولية صالحة (+...).' }, 400, request, env);
    }
    const sendRes = await sendWhatsAppMessageHttp(
      {
        e164Phone,
        bodyText: 'اختبار إشعارات PhiloScan عبر WhatsApp Cloud API.',
      },
      env,
      fetchImpl
    );
    return jsonResponse(sendRes, sendRes.ok ? 200 : 400, request, env);
  }

  if (url.pathname === '/api/realtime/teacher-stream') {
    return jsonResponse(
      {
        error: 'SSE is disabled on stateless Cloudflare Workers; use Firestore onSnapshot.',
        realtimeTransport: 'firestore-onSnapshot',
      },
      501,
      request,
      env
    );
  }

  if (url.pathname === '/api/ai/lab/analyze-document') {
    return jsonResponse(
      {
        error: 'Document analysis requires streaming/memory verification under wrangler dev (128 MB RAM limit).',
        path: url.pathname,
        method,
      },
      501,
      request,
      env
    );
  }

  if (url.pathname.startsWith('/api/')) {
    return jsonResponse(
      {
        error: 'Route not yet migrated to the Cloudflare Worker adapter.',
        path: url.pathname,
        method,
      },
      501,
      request,
      env
    );
  }

  return jsonResponse({ error: 'Not found.' }, 404, request, env);
}

export default {
  fetch(request: Request, env: PhiloScanWorkerEnv): Promise<Response> {
    return handleWorkerRequest(request, env);
  },
};
