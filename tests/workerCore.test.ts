/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  canonicalJson,
  computeSha256Hex,
  signAnalysisEnvelope,
} from '../src/server/canonicalSigning';
import {
  canonicalJsonWeb,
  hmacSha256HexWeb,
  sha256HexWeb,
  verifyAppCheckTokenViaJwkWeb,
  verifyFirebaseIdTokenViaJwkWeb,
} from '../src/server/webCrypto';
import {
  getHttpNotificationProviderStatus,
  sendResendEmailHttp,
  sendWhatsAppMessageHttp,
} from '../src/server/notificationsHttp';
import { handleWorkerRequest, type PhiloScanWorkerEnv } from '../src/worker';

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function createSignedTestJwt(
  privateKey: crypto.KeyObject,
  header: Record<string, any>,
  payload: Record<string, any>
): string {
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(
    JSON.stringify(payload)
  )}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  const sig = signer.sign(privateKey);
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

const TEST_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';

test('webCrypto matches Node canonicalSigning byte-for-byte', async () => {
  const sample = { z: 1, a: [true, null, 'مرحبا', -0, { b: '2', a: 3 }] };
  assert.equal(canonicalJsonWeb(sample), canonicalJson(sample));
  assert.equal(await sha256HexWeb(sample), computeSha256Hex(sample));

  const canonical = canonicalJson(sample);
  const expectedHmac = crypto
    .createHmac('sha256', TEST_SECRET)
    .update(canonical, 'utf8')
    .digest('hex');
  assert.equal(await hmacSha256HexWeb(TEST_SECRET, canonical), expectedHmac);
});

test('webCrypto verifies Firebase Auth & App Check JWTs via JWK and fails closed', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as JsonWebKey & { kid?: string };
  jwk.kid = 'test-kid-1';
  const nowSec = Math.floor(Date.now() / 1000);

  const authToken = createSignedTestJwt(
    privateKey,
    { alg: 'RS256', kid: 'test-kid-1', typ: 'JWT' },
    {
      iss: 'https://securetoken.google.com/demo-proj',
      aud: 'demo-proj',
      sub: 'teacher_uid_123',
      iat: nowSec - 10,
      exp: nowSec + 3600,
    }
  );
  const authOk = await verifyFirebaseIdTokenViaJwkWeb({
    token: authToken,
    projectId: 'demo-proj',
    jwksOverride: [jwk],
    nowSeconds: nowSec,
  });
  assert.equal(authOk.valid, true);
  assert.equal(authOk.payload?.sub, 'teacher_uid_123');

  const authBadAud = await verifyFirebaseIdTokenViaJwkWeb({
    token: authToken,
    projectId: 'wrong-proj',
    jwksOverride: [jwk],
    nowSeconds: nowSec,
  });
  assert.equal(authBadAud.valid, false);
  assert.equal(authBadAud.error, 'invalid_issuer');

  const authTampered = `${authToken.slice(0, -2)}AA`;
  const authBadSig = await verifyFirebaseIdTokenViaJwkWeb({
    token: authTampered,
    projectId: 'demo-proj',
    jwksOverride: [jwk],
    nowSeconds: nowSec,
  });
  assert.equal(authBadSig.valid, false);
  assert.equal(authBadSig.error, 'invalid_signature');

  const appCheckToken = createSignedTestJwt(
    privateKey,
    { alg: 'RS256', kid: 'test-kid-1', typ: 'JWT' },
    {
      iss: 'https://firebaseappcheck.googleapis.com/123456',
      aud: ['projects/123456', 'projects/demo-proj'],
      iat: nowSec - 5,
      exp: nowSec + 1800,
    }
  );
  const appCheckOk = await verifyAppCheckTokenViaJwkWeb({
    token: appCheckToken,
    projectNumberOrId: 'demo-proj',
    jwksOverride: [jwk],
    nowSeconds: nowSec,
  });
  assert.equal(appCheckOk.valid, true);

  const expiredAppCheck = createSignedTestJwt(
    privateKey,
    { alg: 'RS256', kid: 'test-kid-1', typ: 'JWT' },
    {
      iss: 'https://firebaseappcheck.googleapis.com/123456',
      aud: ['projects/demo-proj'],
      iat: nowSec - 3600,
      exp: nowSec - 10,
    }
  );
  const expiredRes = await verifyAppCheckTokenViaJwkWeb({
    token: expiredAppCheck,
    projectNumberOrId: 'demo-proj',
    jwksOverride: [jwk],
    nowSeconds: nowSec,
  });
  assert.equal(expiredRes.valid, false);
  assert.equal(expiredRes.error, 'token_expired');
});

test('worker enforces strict CORS, security headers, health safety, and fail-closed envelope verification', async () => {
  const env: PhiloScanWorkerEnv = {
    NODE_ENV: 'production',
    FIREBASE_PROJECT_ID: 'demo-proj',
    ALLOWED_CORS_ORIGINS: 'https://demo-proj.web.app,https://demo-proj.firebaseapp.com',
    ANALYSIS_HMAC_SECRET: TEST_SECRET,
    REQUIRE_APP_CHECK: 'true',
    ALLOW_MISSING_APP_CHECK_IN_DEV: 'false',
  };

  // Disallowed CORS preflight -> 403 without wildcard
  const badPreflight = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/health', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com' },
    }),
    env
  );
  assert.equal(badPreflight.status, 403);
  assert.equal(badPreflight.headers.get('access-control-allow-origin'), null);

  // Allowed Hosting CORS preflight -> 204 cached for 24h
  const goodPreflight = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/health', {
      method: 'OPTIONS',
      headers: { Origin: 'https://demo-proj.web.app' },
    }),
    env
  );
  assert.equal(goodPreflight.status, 204);
  assert.equal(goodPreflight.headers.get('access-control-allow-origin'), 'https://demo-proj.web.app');
  assert.equal(goodPreflight.headers.get('access-control-max-age'), '86400');

  // Health endpoint never leaks secrets
  const healthRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/health', {
      headers: { Origin: 'https://demo-proj.web.app' },
    }),
    env
  );
  assert.equal(healthRes.status, 200);
  const healthText = await healthRes.text();
  assert.equal(healthText.includes(TEST_SECRET), false);
  const healthJson = JSON.parse(healthText);
  assert.equal(healthJson.runtime, 'cloudflare-worker');
  assert.equal(healthJson.hmacConfigured, true);
  assert.equal(healthJson.appCheckRequired, true);
  assert.equal(healthJson.realtimeTransport, 'firestore-onSnapshot');

  // Missing App Check fails closed
  const noAppCheckRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/verify-envelope', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }),
    env
  );
  assert.equal(noAppCheckRes.status, 401);

  // Valid envelope signed by Node canonicalSigning passes Web Crypto Worker verification
  const devEnv: PhiloScanWorkerEnv = {
    ...env,
    REQUIRE_APP_CHECK: 'false',
    ALLOW_MISSING_APP_CHECK_IN_DEV: 'true',
  };
  const answers = { q1: 'إجابة فلسفية' };
  const analysis = { category: 'critical' };
  const envelope = signAnalysisEnvelope({
    submissionId: 'SESS1_stu1',
    sessionId: 'SESS1',
    studentAuthUid: 'stu1',
    answers,
    analysis,
    analysisOrigin: 'heuristic',
    secret: TEST_SECRET,
  });

  const validRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/verify-envelope', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        envelope,
        submissionId: 'SESS1_stu1',
        sessionId: 'SESS1',
        studentAuthUid: 'stu1',
        answers,
        analysis,
      }),
    }),
    devEnv
  );
  assert.equal(validRes.status, 200);
  const validJson = await validRes.json();
  assert.equal(validJson.valid, true);
  assert.equal(validJson.signatureIntegrity, 'valid');

  // Tampered answers rejected
  const tamperedRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/verify-envelope', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        envelope,
        submissionId: 'SESS1_stu1',
        sessionId: 'SESS1',
        studentAuthUid: 'stu1',
        answers: { q1: 'معدلة' },
        analysis,
      }),
    }),
    devEnv
  );
  const tamperedJson = await tamperedRes.json();
  assert.equal(tamperedJson.valid, false);
  assert.equal(tamperedJson.signatureIntegrity, 'tampered');

  // SSE endpoint explicitly signals 501 for stateless Workers
  const sseRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/realtime/teacher-stream'),
    env
  );
  assert.equal(sseRes.status, 501);
});

test('notificationsHttp works purely via fetch without nodemailer or fs', async () => {
  const unconfigured = getHttpNotificationProviderStatus({});
  assert.equal(unconfigured.email.configured, false);
  assert.equal(unconfigured.email.smtpSupportedOnWorkers, false);
  assert.equal(unconfigured.whatsapp.configured, false);

  const skippedEmail = await sendResendEmailHttp(
    { to: 't@example.ma', subject: 'Test', html: '<p>Hi</p>' },
    {}
  );
  assert.equal(skippedEmail.status, 'skipped');

  const mockOkFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
  const sentEmail = await sendResendEmailHttp(
    { to: 't@example.ma', subject: 'Test', html: '<p>Hi</p>' },
    { RESEND_API_KEY: 're_test_key_123' },
    mockOkFetch
  );
  assert.equal(sentEmail.ok, true);
  assert.equal(sentEmail.provider, 'resend');

  const sentWa = await sendWhatsAppMessageHttp(
    { e164Phone: '+212600000000', bodyText: 'Hello' },
    { WHATSAPP_CLOUD_TOKEN: 'wa_tok', WHATSAPP_PHONE_NUMBER_ID: '12345' },
    mockOkFetch
  );
  assert.equal(sentWa.ok, true);
  assert.equal(sentWa.provider, 'whatsapp');
});

test('worker AI, AI Lab, and HTTP notification routes enforce strict auth, PII redaction, and deterministic contracts', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as JsonWebKey & { kid?: string };
  jwk.kid = 'worker-kid-1';
  const nowSec = Math.floor(Date.now() / 1000);

  const teacherToken = createSignedTestJwt(
    privateKey,
    { alg: 'RS256', kid: 'worker-kid-1', typ: 'JWT' },
    {
      iss: 'https://securetoken.google.com/demo-proj',
      aud: 'demo-proj',
      sub: 'tch_active_1',
      email: 'prof@example.ma',
      email_verified: true,
      firebase: { sign_in_provider: 'google.com' },
      iat: nowSec - 10,
      exp: nowSec + 3600,
    }
  );
  const anonToken = createSignedTestJwt(
    privateKey,
    { alg: 'RS256', kid: 'worker-kid-1', typ: 'JWT' },
    {
      iss: 'https://securetoken.google.com/demo-proj',
      aud: 'demo-proj',
      sub: 'stu_anon_1',
      email_verified: false,
      firebase: { sign_in_provider: 'anonymous' },
      iat: nowSec - 10,
      exp: nowSec + 3600,
    }
  );

  let disabledFlag = false;
  const mockFetch: typeof fetch = async (input) => {
    const u = String(input);
    if (u.includes('/documents/teachers/tch_active_1')) {
      return new Response(
        JSON.stringify({ fields: { isDisabled: { booleanValue: disabledFlag } } }),
        { status: 200 }
      );
    }
    if (u.includes('api.resend.com/emails')) {
      return new Response(JSON.stringify({ id: 're_msg_1' }), { status: 200 });
    }
    if (u.includes('graph.facebook.com')) {
      return new Response(JSON.stringify({ messages: [{ id: 'wa_msg_1' }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
  };

  let lastInteractionPayload: any = null;
  const mockGeminiFactory = () => ({
    interactions: {
      create: async (args: any) => {
        lastInteractionPayload = args;
        return {
          output_text: 'إرشاد بيداغوجي دقيق ومختصر.',
          outputs: [
            {
              type: 'text',
              annotations: [{ type: 'url_citation', url: 'https://example.edu/philo', title: 'Philo Ref' }],
            },
          ],
        };
      },
    },
    decisions: {
      create: async (args: any) => {
        if (args.questions?.problem_clarity) {
          return {
            answers: {
              problem_clarity: { type: 'score', score: 2.5, confidence: 0.9, probabilities: { '3': 0.6, '2': 0.4 } },
              argument_depth: { type: 'score', score: 2.0, confidence: 0.85, probabilities: { '2': 0.7 } },
              representation_profile: { type: 'choice', choice: 'critical_thinking', confidence: 0.88, probabilities: {} },
              intervention_priority: { type: 'choice', choice: 'enrichment', confidence: 0.8, probabilities: {} },
              needs_immediate_support: { type: 'noul', noul: 0.1, confidence: 0.9 },
              shows_critical_questioning: { type: 'noul', noul: 0.85, confidence: 0.85 },
            },
          };
        }
        return {
          answers: {
            is_clear: { type: 'noul', noul: 0.9, confidence: 0.9 },
            is_neutral: { type: 'noul', noul: 0.85, confidence: 0.85 },
            cognitive_depth: { type: 'score', score: 2.2, confidence: 0.8, probabilities: {} },
            primary_dimension: { type: 'choice', choice: 'critical_thinking', confidence: 0.9, probabilities: {} },
          },
        };
      },
    },
    models: {
      embedContent: async ({ contents }: { contents: string[] }) => ({
        embeddings: contents.map((_, i) => ({
          values: i === 0 ? [1, 0, 0] : i === 1 ? [0.95, 0.05, 0] : [0, 1, 0],
        })),
      }),
    },
  });

  const baseEnv: PhiloScanWorkerEnv = {
    NODE_ENV: 'production',
    FIREBASE_PROJECT_ID: 'demo-proj',
    FIRESTORE_DATABASE_ID: 'demo-db',
    GEMINI_API_KEY: 'mock-gemini-key',
    RESEND_API_KEY: 're_mock_123',
    WHATSAPP_CLOUD_TOKEN: 'wa_mock_123',
    WHATSAPP_PHONE_NUMBER_ID: '100200300',
    REQUIRE_APP_CHECK: 'false',
    ALLOW_MISSING_APP_CHECK_IN_DEV: 'true',
  };
  const overrides = {
    fetchImpl: mockFetch,
    authJwksOverride: [jwk],
    createGeminiClient: mockGeminiFactory,
    nowSeconds: nowSec,
  };
  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${teacherToken}`,
  };

  // 1. Unauthenticated -> 401
  const noAuth = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/ai/teacher-chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ sender: 'user', text: 'مرحبا' }] }),
    }),
    baseEnv,
    overrides
  );
  assert.equal(noAuth.status, 401);

  // 2. Anonymous -> 403
  const anonRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/ai/teacher-chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${anonToken}` },
      body: JSON.stringify({ messages: [{ sender: 'user', text: 'مرحبا' }] }),
    }),
    baseEnv,
    overrides
  );
  assert.equal(anonRes.status, 403);

  // 3. Disabled teacher -> 403
  disabledFlag = true;
  const disabledRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/ai/teacher-chat', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ messages: [{ sender: 'user', text: 'مرحبا' }] }),
    }),
    baseEnv,
    overrides
  );
  assert.equal(disabledRes.status, 403);
  disabledFlag = false;

  // 4. Teacher chat redacts PII and rejects unknown model name
  const chatRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/ai/teacher-chat', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'forbidden-paid-model',
        useWebSearch: true,
        messages: [{ sender: 'user', text: 'البريد: student@test.ma والهاتف: 0612345678' }],
      }),
    }),
    baseEnv,
    overrides
  );
  assert.equal(chatRes.status, 200);
  const chatJson = await chatRes.json();
  assert.equal(chatJson.model, 'gemini-helium');
  assert.equal(String(lastInteractionPayload?.input).includes('student@test.ma'), false);
  assert.equal(String(lastInteractionPayload?.input).includes('0612345678'), false);

  // 5. Score submissions
  const scoreRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/ai/lab/score-submissions', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ items: [{ id: 's1', label: 'Student 1', text: 'الحرية مسؤولية إنسانية.' }] }),
    }),
    baseEnv,
    overrides
  );
  assert.equal(scoreRes.status, 200);
  const scoreJson = await scoreRes.json();
  assert.equal(scoreJson.model, 'gemini-decision-2');
  assert.equal(scoreJson.evaluations.length, 1);

  // 6. Audit questions
  const auditRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/ai/lab/audit-questions', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ questions: [{ id: 'q1', label: 'ما علاقة الحرية بالضرورة؟' }] }),
    }),
    baseEnv,
    overrides
  );
  assert.equal(auditRes.status, 200);
  const auditJson = await auditRes.json();
  assert.equal(auditJson.results.length, 1);

  // 7. Semantic search
  const semRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/ai/lab/semantic-search', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        mode: 'search',
        query: 'الحرية',
        items: [
          { id: 'i1', sourceType: 'submission', title: 'A', text: 'الحرية والوعي' },
          { id: 'i2', sourceType: 'submission', title: 'B', text: 'الدولة والحق' },
        ],
      }),
    }),
    baseEnv,
    overrides
  );
  assert.equal(semRes.status, 200);
  const semJson = await semRes.json();
  assert.equal(semJson.mode, 'search');
  assert.equal(semJson.hits[0].id, 'i1');

  // 8. Web search
  const webRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/ai/lab/web-search', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ query: 'ديدكتيك الفلسفة' }),
    }),
    baseEnv,
    overrides
  );
  assert.equal(webRes.status, 200);
  const webJson = await webRes.json();
  assert.equal(webJson.model, 'gemini-helium');

  // 9. Notification provider status + test-email + test-whatsapp
  const pStatusRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/notifications/provider-status', {
      headers: { Authorization: `Bearer ${teacherToken}` },
    }),
    baseEnv,
    overrides
  );
  assert.equal(pStatusRes.status, 200);
  const pStatusJson = await pStatusRes.json();
  assert.equal(pStatusJson.email.configured, true);
  assert.equal(pStatusJson.email.smtpSupportedOnWorkers, false);

  const testEmailRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/notifications/test-email', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ to: 'prof@example.ma' }),
    }),
    baseEnv,
    overrides
  );
  assert.equal(testEmailRes.status, 200);

  const testWaRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/notifications/test-whatsapp', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ e164Phone: '+212612345678' }),
    }),
    baseEnv,
    overrides
  );
  assert.equal(testWaRes.status, 200);

  // 10. analyze-document stays explicitly 501 until live wrangler dev RAM/CPU test
  const docRes = await handleWorkerRequest(
    new Request('https://api.example.workers.dev/api/ai/lab/analyze-document', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    }),
    baseEnv,
    overrides
  );
  assert.equal(docRes.status, 501);
});

