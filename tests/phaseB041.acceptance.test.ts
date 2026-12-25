/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'philoscan-b041-test-'));
process.env.PHILOSCAN_DISABLE_AUTO_LISTEN = '1';
process.env.PHILOSCAN_DATA_DIR = tempDataDir;
process.env.ADMIN_SECRET_KEY = 'TestB041AdminSecret_Strict_987654321';
process.env.ANALYSIS_HMAC_SECRET = 'TestB041AnalysisHmacSecret_987654321';

fs.writeFileSync(
  path.join(tempDataDir, 'teachers.json'),
  JSON.stringify(
    [
      {
        id: 'TCH-A',
        uid: 'uid_b041_a',
        fullName: 'أستاذ أ',
        email: 'b041.a@example.ma',
        school: 'ثانوية أ',
        regionalAcademy: 'الرباط',
        province: 'الرباط',
        createdAt: '2026-12-01T08:00:00.000Z',
        isDisabled: false,
      },
      {
        id: 'TCH-B',
        uid: 'uid_b041_b',
        fullName: 'أستاذ ب',
        email: 'b041.b@example.ma',
        school: 'ثانوية ب',
        regionalAcademy: 'فاس',
        province: 'فاس',
        createdAt: '2026-12-01T08:00:00.000Z',
        isDisabled: false,
      },
      {
        id: 'TCH-ADM',
        uid: 'uid_b041_adm',
        fullName: 'مدير يدرّس أيضاً',
        email: 'b041.adm@example.ma',
        school: 'ثانوية المركز',
        regionalAcademy: 'الرباط',
        province: 'الرباط',
        createdAt: '2026-12-01T08:00:00.000Z',
        isDisabled: false,
      },
    ],
    null,
    2
  )
);

fs.writeFileSync(
  path.join(tempDataDir, 'forms.json'),
  JSON.stringify(
    [
      {
        formId: 'TPL-CENTRAL-01',
        title: 'قالب مركزي أصلي',
        isTemplate: true,
        teacherId: 'uid_b041_adm',
        teacherEmail: 'b041.adm@example.ma',
        questions: [{ id: 'q1', text: 'ما تصورك للفلسفة؟', type: 'text' }],
        createdAt: '2026-12-01T08:00:00.000Z',
      },
      {
        formId: 'PRIV-A-01',
        title: 'استمارة خاصة للأستاذ أ',
        isTemplate: false,
        teacherId: 'uid_b041_a',
        teacherEmail: 'b041.a@example.ma',
        questions: [{ id: 'q1', text: 'سؤال خاص أ', type: 'text' }],
        createdAt: '2026-12-01T08:10:00.000Z',
      },
      {
        formId: 'PRIV-B-01',
        title: 'استمارة خاصة للأستاذ ب',
        isTemplate: false,
        teacherId: 'uid_b041_b',
        teacherEmail: 'b041.b@example.ma',
        questions: [{ id: 'q1', text: 'سؤال خاص ب', type: 'text' }],
        createdAt: '2026-12-01T08:20:00.000Z',
      },
      {
        formId: 'PRIV-ADM-OWN',
        title: 'استمارة خاصة للمدير',
        isTemplate: false,
        teacherId: 'uid_b041_adm',
        teacherEmail: 'b041.adm@example.ma',
        questions: [{ id: 'q1', text: 'سؤال خاص بالمدير', type: 'text' }],
        createdAt: '2026-12-01T08:30:00.000Z',
      },
    ],
    null,
    2
  )
);

fs.writeFileSync(
  path.join(tempDataDir, 'sessions.json'),
  JSON.stringify(
    [
      {
        sessionId: 'SESS-CLOUD-CHECK',
        ownerRef: 'own_b041cloudcheck0000000000000000000',
        teacherId: 'uid_b041_a',
        teacherEmail: 'b041.a@example.ma',
        title: 'عنوان محلي لا يجب استخدامه',
        level: 'جذع مشترك',
        classNumber: '9',
        isActive: true,
        createdAt: '2026-12-01T09:00:00.000Z',
      },
    ],
    null,
    2
  )
);

fs.writeFileSync(path.join(tempDataDir, 'submissions.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'notifications.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'notification_settings.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'reports.json'), JSON.stringify([], null, 2));

const { app, setSecurityTestHooks, resetSecurityTestHooks } = await import('../server.ts');

let server: http.Server;
let baseUrl = '';
let whatsappCalls = 0;
let emailCalls = 0;

const TOKEN_A = 'hdr.pay.b041A';
const TOKEN_B = 'hdr.pay.b041B';
const TOKEN_ADM = 'hdr.pay.b041Adm';

test.before(async () => {
  setSecurityTestHooks({
    verifyIdToken: async (token: string) => {
      const now = Math.floor(Date.now() / 1000);
      const map: Record<string, { uid: string; email: string }> = {
        [TOKEN_A]: { uid: 'uid_b041_a', email: 'b041.a@example.ma' },
        [TOKEN_B]: { uid: 'uid_b041_b', email: 'b041.b@example.ma' },
        [TOKEN_ADM]: { uid: 'uid_b041_adm', email: 'b041.adm@example.ma' },
      };
      const entry = map[token];
      if (!entry) return null;
      return {
        uid: entry.uid,
        email: entry.email,
        emailVerified: true,
        signInProvider: 'google.com',
        isAnonymous: false,
        authTime: now - 30,
        issuedAt: now - 10,
        expiresAt: now + 3600,
        rawClaims: {},
      };
    },
    verifyAppCheck: async () => ({ valid: true, bypassedInDev: true }),
    checkTeacherActive: async () => ({ exists: true, isDisabled: false }),
    checkAdminActive: async (uid: string) => uid === 'uid_b041_adm',
    fetchFirestoreDoc: async (docPath: string) => {
      if (docPath === 'sessions/SESS-CLOUD-CHECK') {
        return {
          ok: true,
          status: 200,
          data: {
            sessionId: 'SESS-CLOUD-CHECK',
            teacherId: 'uid_b041_a',
            teacherEmail: 'b041.a@example.ma',
            title: 'عنوان موثوق من Firestore',
            level: 'ثانية باك',
            classNumber: '1',
          },
        };
      }
      return { ok: false, status: 404, data: null };
    },
    sendWhatsApp: async () => {
      whatsappCalls += 1;
      return { ok: true, status: 'sent', provider: 'meta_cloud_api', messageId: 'must-never-send' };
    },
    sendEmail: async () => {
      emailCalls += 1;
      return { ok: true, status: 'sent', provider: 'smtp', messageId: 'mock-email-ok' };
    },
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

test.after(async () => {
  resetSecurityTestHooks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

async function apiJson(
  method: string,
  route: string,
  options: { token?: string; body?: any; headers?: Record<string, string> } = {}
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

function readFormsOnDisk(): any[] {
  return JSON.parse(fs.readFileSync(path.join(tempDataDir, 'forms.json'), 'utf8'));
}

test('B0.4.1-01: test-whatsapp is disabled (503) without verified phone ownership and never calls provider or trusts consentAccepted', async () => {
  const beforeWa = whatsappCalls;
  const res = await apiJson('POST', '/api/notifications/test-whatsapp', {
    token: TOKEN_A,
    body: { countryCode: '+212', phoneNumber: '612345678', consentAccepted: true },
  });
  assert.equal(res.status, 503);
  assert.equal(res.json.success, false);
  assert.equal(res.json.deliveryStatus, 'verification_required');
  assert.equal(res.json.verified, false);
  assert.equal(res.json.ownershipVerified, false);
  assert.equal(whatsappCalls, beforeWa, 'WhatsApp provider mock must never be invoked');
});

test('B0.4.1-02: messagingRateLimiter still shares 3/hr quota across test-whatsapp (503) and test-email (200)', async () => {
  const r2 = await apiJson('POST', '/api/notifications/test-email', {
    token: TOKEN_A,
    body: {},
  });
  const r3 = await apiJson('POST', '/api/notifications/test-whatsapp', {
    token: TOKEN_A,
    body: { countryCode: '+212', phoneNumber: '612345678', consentAccepted: true },
  });
  const r4 = await apiJson('POST', '/api/notifications/test-email', {
    token: TOKEN_A,
    body: {},
  });
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 503);
  assert.equal(r4.status, 429, 'Fourth combined request must hit shared messagingRateLimiter');
  assert.equal(emailCalls >= 1, true);
});

test('B0.4.1-03: isTemplate Case 1 — teacher cannot create a central template directly (403)', async () => {
  const res = await apiJson('POST', '/api/forms', {
    token: TOKEN_A,
    body: {
      formId: 'TEACHER-FORGED-TPL',
      title: 'محاولة إنشاء قالب مركزي',
      isTemplate: true,
      questions: [{ id: 'q1', text: 'سؤال', type: 'text' }],
    },
  });
  assert.equal(res.status, 403);
  assert.ok(!readFormsOnDisk().some((f) => f.formId === 'TEACHER-FORGED-TPL'));
});

test('B0.4.1-04: isTemplate Case 2 — teacher cannot promote own private form to central template (403)', async () => {
  const res = await apiJson('POST', '/api/forms', {
    token: TOKEN_A,
    body: {
      formId: 'PRIV-A-01',
      title: 'محاولة ترقية استمارة خاصة',
      isTemplate: true,
      questions: [{ id: 'q1', text: 'سؤال', type: 'text' }],
    },
  });
  assert.equal(res.status, 403);
  const stored = readFormsOnDisk().find((f) => f.formId === 'PRIV-A-01');
  assert.equal(stored.isTemplate, false);
});

test('B0.4.1-05: isTemplate Case 3 — teacher cannot edit or delete central template (403)', async () => {
  const editRes = await apiJson('POST', '/api/forms', {
    token: TOKEN_A,
    body: {
      formId: 'TPL-CENTRAL-01',
      title: 'تعديل مرفوض على قالب مركزي',
      isTemplate: true,
      questions: [{ id: 'q1', text: 'تعديل', type: 'text' }],
    },
  });
  assert.equal(editRes.status, 403);

  const delRes = await apiJson('DELETE', '/api/forms/TPL-CENTRAL-01', { token: TOKEN_A });
  assert.equal(delRes.status, 403);
});

test('B0.4.1-06: isTemplate Case 4 — teacher cannot convert another teachers form to central template (403)', async () => {
  const res = await apiJson('POST', '/api/forms', {
    token: TOKEN_A,
    body: {
      formId: 'PRIV-B-01',
      title: 'محاولة تحويل استمارة الغير',
      isTemplate: true,
      questions: [{ id: 'q1', text: 'مرفوض', type: 'text' }],
    },
  });
  assert.equal(res.status, 403);
  const stored = readFormsOnDisk().find((f) => f.formId === 'PRIV-B-01');
  assert.equal(stored.isTemplate, false);
});

test('B0.4.1-07: isTemplate Case 5 — admin cannot promote any private form (foreign OR own) to central template (403)', async () => {
  const foreignRes = await apiJson('POST', '/api/forms', {
    token: TOKEN_ADM,
    body: {
      formId: 'PRIV-A-01',
      title: 'ترقية إدارية مرفوضة لاستمارة خاصة',
      isTemplate: true,
      questions: [{ id: 'q1', text: 'مرفوض', type: 'text' }],
    },
  });
  assert.equal(foreignRes.status, 403);

  const ownPrivateRes = await apiJson('POST', '/api/forms', {
    token: TOKEN_ADM,
    body: {
      formId: 'PRIV-ADM-OWN',
      title: 'ترقية إدارية مرفوضة لاستمارته الخاصة',
      isTemplate: true,
      questions: [{ id: 'q1', text: 'مرفوض', type: 'text' }],
    },
  });
  assert.equal(ownPrivateRes.status, 403);

  const forms = readFormsOnDisk();
  assert.equal(forms.find((f) => f.formId === 'PRIV-A-01').isTemplate, false);
  assert.equal(forms.find((f) => f.formId === 'PRIV-ADM-OWN').isTemplate, false);
});

test('B0.4.1-08: isTemplate Case 6 & 7 — admin creates/manages central templates; teachers read them & manage only own private forms', async () => {
  const createTpl = await apiJson('POST', '/api/forms', {
    token: TOKEN_ADM,
    body: {
      formId: 'TPL-CENTRAL-NEW',
      title: 'قالب مركزي جديد',
      isTemplate: true,
      questions: [{ id: 'q1', text: 'ما غاية السؤال الفلسفي؟', type: 'text' }],
    },
  });
  assert.equal(createTpl.status, 200);
  assert.equal(createTpl.json.form.isTemplate, true);

  const updateTpl = await apiJson('POST', '/api/forms', {
    token: TOKEN_ADM,
    body: {
      formId: 'TPL-CENTRAL-NEW',
      title: 'قالب مركزي جديد محدّث',
      isTemplate: true,
      questions: [{ id: 'q1', text: 'ما غاية السؤال الفلسفي؟', type: 'text' }],
    },
  });
  assert.equal(updateTpl.status, 200);
  assert.equal(updateTpl.json.form.isTemplate, true);

  const teacherList = await apiJson('GET', '/api/forms', { token: TOKEN_B });
  assert.equal(teacherList.status, 200);
  const teacherIds = (teacherList.json.forms || []).map((f: any) => f.formId);
  assert.ok(teacherIds.includes('TPL-CENTRAL-01'));
  assert.ok(teacherIds.includes('TPL-CENTRAL-NEW'));
  assert.ok(teacherIds.includes('PRIV-B-01'));
  assert.ok(!teacherIds.includes('PRIV-A-01'));

  const createOwn = await apiJson('POST', '/api/forms', {
    token: TOKEN_B,
    body: {
      formId: 'PRIV-B-NEW',
      title: 'استمارة الأستاذ ب الجديدة',
      questions: [{ id: 'q1', text: 'سؤال جديد', type: 'text' }],
    },
  });
  assert.equal(createOwn.status, 200);
  assert.equal(createOwn.json.form.isTemplate, false);
});

test('B0.4.1-09: security hooks cannot be controlled over HTTP and setSecurityTestHooks throws in production', async () => {
  // No public route exposes PUT /api/forms or hook mutation endpoints
  const putForms = await apiJson('PUT', '/api/forms/PRIV-A-01', {
    token: TOKEN_A,
    body: { isTemplate: true },
  });
  assert.equal(putForms.status, 404);

  const hookEndpoint = await apiJson('POST', '/api/security/hooks', {
    token: TOKEN_ADM,
    body: { sendWhatsApp: 'override' },
  });
  assert.equal(hookEndpoint.status, 404);

  // Passing hook-override headers/fields on test-whatsapp must still return 503
  const hijackWa = await apiJson('POST', '/api/notifications/test-whatsapp', {
    token: TOKEN_B,
    headers: { 'x-test-hooks': 'true', 'x-security-hooks': '{}' },
    body: {
      countryCode: '+212',
      phoneNumber: '612345678',
      consentAccepted: true,
      hooks: { sendWhatsApp: true },
    },
  });
  assert.equal(hijackWa.status, 503);
  assert.equal(whatsappCalls, 0);

  // Verify production runtime guard on setSecurityTestHooks
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(
      () => setSecurityTestHooks({}),
      /cannot be overridden in production/i,
      'setSecurityTestHooks must refuse execution when NODE_ENV=production'
    );
  } finally {
    process.env.NODE_ENV = prevEnv;
  }
});

test('B0.4.1-10: evaluate-session relies exclusively on Firestore session data and rejects missing cloud session', async () => {
  const missingRes = await apiJson('POST', '/api/notifications/evaluate-session', {
    token: TOKEN_A,
    body: { sessionId: 'SESS-NOT-IN-CLOUD' },
  });
  assert.equal(missingRes.status, 404);

  const okRes = await apiJson('POST', '/api/notifications/evaluate-session', {
    token: TOKEN_A,
    body: { sessionId: 'SESS-CLOUD-CHECK' },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.success, true);
});
