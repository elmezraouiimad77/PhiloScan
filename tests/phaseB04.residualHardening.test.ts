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

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'philoscan-b04-test-'));
process.env.PHILOSCAN_DISABLE_AUTO_LISTEN = '1';
process.env.PHILOSCAN_DATA_DIR = tempDataDir;
process.env.ADMIN_SECRET_KEY = 'TestB04AdminSecret_Strict_123456789';
process.env.ANALYSIS_HMAC_SECRET = 'TestB04AnalysisHmacSecret_123456789';

// Seed isolated fixtures (never touches /data/*.json)
fs.writeFileSync(
  path.join(tempDataDir, 'teachers.json'),
  JSON.stringify(
    [
      {
        id: 'TCH-A',
        uid: 'uid_teacher_a',
        fullName: 'أستاذ أ',
        email: 'teacher.a@example.ma',
        school: 'ثانوية أ',
        regionalAcademy: 'الرباط',
        province: 'الرباط',
        createdAt: '2026-12-01T08:00:00.000Z',
        isDisabled: false,
      },
      {
        id: 'TCH-B',
        uid: 'uid_teacher_b',
        fullName: 'أستاذ ب',
        email: 'teacher.b@example.ma',
        school: 'ثانوية ب',
        regionalAcademy: 'فاس',
        province: 'فاس',
        createdAt: '2026-12-01T08:00:00.000Z',
        isDisabled: false,
      },
      {
        id: 'TCH-RATE',
        uid: 'uid_teacher_rate',
        fullName: 'أستاذ اختبار الحد',
        email: 'teacher.rate@example.ma',
        school: 'ثانوية الحد',
        regionalAcademy: 'مراكش',
        province: 'مراكش',
        createdAt: '2026-12-01T08:00:00.000Z',
        isDisabled: false,
      },
      {
        id: 'TCH-MSG',
        uid: 'uid_teacher_msg',
        fullName: 'أستاذ اختبار الرسائل',
        email: 'teacher.msg@example.ma',
        school: 'ثانوية الرسائل',
        regionalAcademy: 'طنجة',
        province: 'طنجة',
        createdAt: '2026-12-01T08:00:00.000Z',
        isDisabled: false,
      },
      {
        id: 'TCH-ADM',
        uid: 'uid_admin_owner',
        fullName: 'مدير يدرّس أيضاً',
        email: 'admin.owner@example.ma',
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
  path.join(tempDataDir, 'sessions.json'),
  JSON.stringify(
    [
      {
        sessionId: 'SESS-A1',
        ownerRef: 'own_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        teacherId: 'uid_teacher_a',
        teacherEmail: 'teacher.a@example.ma',
        institution: 'ثانوية أ',
        level: 'جذع مشترك',
        stream: 'آداب',
        classNumber: '1',
        title: 'جلسة أ',
        province: 'الرباط',
        isActive: true,
        createdAt: '2026-12-01T09:00:00.000Z',
      },
      {
        sessionId: 'SESS-LOCAL-ONLY',
        ownerRef: 'own_localonly00000000000000000000000',
        teacherId: 'uid_teacher_a',
        teacherEmail: 'teacher.a@example.ma',
        institution: 'ثانوية أ',
        level: 'جذع مشترك',
        stream: 'آداب',
        classNumber: '3',
        title: 'جلسة محلية فقط غير موجودة في Firestore',
        province: 'الرباط',
        isActive: true,
        createdAt: '2026-12-01T09:10:00.000Z',
      },
      {
        sessionId: 'SESS-LEGACY',
        ownerRef: 'own_legacy00000000000000000000000000',
        teacherEmail: '  TEACHER.A@Example.MA  ',
        institution: 'ثانوية أ',
        level: 'أولى باك',
        stream: 'علوم',
        classNumber: '2',
        title: 'جلسة قديمة بدون UID',
        province: 'الرباط',
        isActive: true,
        createdAt: '2026-11-01T09:00:00.000Z',
      },
    ],
    null,
    2
  )
);

fs.writeFileSync(
  path.join(tempDataDir, 'submissions.json'),
  JSON.stringify(
    [
      {
        id: 'SESS-A1_stu_1',
        sessionId: 'SESS-A1',
        studentName: 'تلميذ أ',
        studentAuthUid: 'stu_1',
        teacherId: 'uid_teacher_a',
        teacherEmail: 'teacher.a@example.ma',
        answers: {
          philosophyMeaning: 'الفلسفة سؤال نقدي وبناء مفاهيم لفهم الذات والعالم.',
          feelingWhenHearing: 'فضول',
          feelingJustification: 'أحب طرح الأسئلة غير المألوفة.',
        },
        analysis: {
          classification: 'فضول معرفي',
          metrics: { cognitiveFear: 20, cognitiveCuriosity: 75, shallowThinking: 20, criticalThinking: 65 },
        },
        reliabilityIndex: 92,
        submittedAt: '2026-12-01T10:00:00.000Z',
      },
      {
        id: 'SUB-UID-CONFLICT',
        sessionId: 'SESS-A1',
        studentName: 'تلميذ بتعارض UID',
        studentAuthUid: 'stu_conflict',
        teacherId: 'uid_other_real_owner',
        teacherEmail: 'teacher.a@example.ma',
        answers: { philosophyMeaning: 'سجل يحمل teacherId مخالفاً مع نفس البريد.' },
        analysis: {
          classification: 'تفكير سطحي',
          metrics: { cognitiveFear: 30, cognitiveCuriosity: 30, shallowThinking: 60, criticalThinking: 25 },
        },
        submittedAt: '2026-12-01T10:05:00.000Z',
      },
      {
        id: 'SUB-LEGACY-NO-UID',
        sessionId: 'SESS-LEGACY',
        studentName: 'تلميذ قديم بدون UID',
        studentAuthUid: 'stu_legacy',
        teacherEmail: '  TEACHER.A@Example.MA  ',
        answers: { philosophyMeaning: 'سجل قديم يعتمد على البريد فقط.' },
        analysis: {
          classification: 'خوف معرفي',
          metrics: { cognitiveFear: 75, cognitiveCuriosity: 20, shallowThinking: 35, criticalThinking: 20 },
        },
        submittedAt: '2026-11-01T10:05:00.000Z',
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
        formId: 'FORM-TPL-1',
        title: 'نموذج تشخيصي مركزي معتمد',
        isTemplate: true,
        teacherId: 'uid_admin_owner',
        teacherEmail: 'admin.owner@example.ma',
        questions: [{ id: 'q1', text: 'ما معنى الفلسفة لديك؟', type: 'text' }],
        createdAt: '2026-12-01T08:00:00.000Z',
      },
      {
        formId: 'FORM-PRIVATE-A',
        title: 'استمارة الأستاذ أ الخاصة',
        isTemplate: false,
        teacherId: 'uid_teacher_a',
        teacherEmail: 'teacher.a@example.ma',
        questions: [{ id: 'q1', text: 'سؤال خاص بالأستاذ أ', type: 'text' }],
        createdAt: '2026-12-01T08:30:00.000Z',
      },
      {
        formId: 'FORM-PRIVATE-B',
        title: 'استمارة الأستاذ ب الخاصة',
        isTemplate: false,
        teacherId: 'uid_teacher_b',
        teacherEmail: 'teacher.b@example.ma',
        questions: [{ id: 'q1', text: 'سؤال خاص بالأستاذ ب', type: 'text' }],
        createdAt: '2026-12-01T08:40:00.000Z',
      },
    ],
    null,
    2
  )
);

fs.writeFileSync(path.join(tempDataDir, 'notifications.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'notification_settings.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'reports.json'), JSON.stringify([], null, 2));

const { app, setSecurityTestHooks, resetSecurityTestHooks } = await import('../server.ts');
const { signAnalysisEnvelope } = await import('../src/server/canonicalSigning.ts');

let server: http.Server;
let baseUrl = '';
let signedAdminToken = '';

const TOKEN_A = 'hdr.pay.teacherA';
const TOKEN_B = 'hdr.pay.teacherB';
const TOKEN_RATE = 'hdr.pay.teacherRate';
const TOKEN_MSG = 'hdr.pay.teacherMsg';
const TOKEN_ADMIN_FB = 'hdr.pay.adminFirebase';
const ADMIN_SECRET = process.env.ADMIN_SECRET_KEY!;

let firestoreMode: 'normal' | 'missing' | 'network_error' | 'server_error' = 'normal';
let emailSendCalls: any[] = [];
let whatsappSendCalls: any[] = [];
let geminiCalls: any[] = [];

const baseSubmissions: Record<string, any> = {
  'SESS-A1_stu_1': {
    id: 'SESS-A1_stu_1',
    sessionId: 'SESS-A1',
    studentName: 'تلميذ أ',
    studentAuthUid: 'stu_1',
    teacherId: 'uid_teacher_a',
    teacherEmail: 'teacher.a@example.ma',
    answers: {
      philosophyMeaning: 'الفلسفة سؤال نقدي وبناء مفاهيم لفهم الذات والعالم.',
      feelingWhenHearing: 'فضول',
      feelingJustification: 'أحب طرح الأسئلة غير المألوفة.',
    },
    analysis: {
      classification: 'فضول معرفي',
      metrics: { cognitiveFear: 20, cognitiveCuriosity: 75, shallowThinking: 20, criticalThinking: 65 },
    },
    reliabilityIndex: 92,
  },
};

test.before(async () => {
  setSecurityTestHooks({
    verifyIdToken: async (token: string) => {
      const now = Math.floor(Date.now() / 1000);
      const map: Record<string, { uid: string; email: string }> = {
        [TOKEN_A]: { uid: 'uid_teacher_a', email: 'teacher.a@example.ma' },
        [TOKEN_B]: { uid: 'uid_teacher_b', email: 'teacher.b@example.ma' },
        [TOKEN_RATE]: { uid: 'uid_teacher_rate', email: 'teacher.rate@example.ma' },
        [TOKEN_MSG]: { uid: 'uid_teacher_msg', email: 'teacher.msg@example.ma' },
        [TOKEN_ADMIN_FB]: { uid: 'uid_admin_owner', email: 'admin.owner@example.ma' },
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
    checkAdminActive: async (uid: string) => uid === 'uid_admin_owner',
    fetchFirestoreDoc: async (docPath: string) => {
      if (firestoreMode === 'network_error') {
        return { ok: false, status: 0, error: 'Simulated network failure' };
      }
      if (firestoreMode === 'server_error') {
        return { ok: false, status: 500, error: 'Simulated Firestore 500' };
      }
      if (docPath === 'sessions/SESS-LOCAL-ONLY' || firestoreMode === 'missing') {
        return { ok: false, status: 404, data: null };
      }
      if (docPath === 'sessions/SESS-A1') {
        return {
          ok: true,
          status: 200,
          data: {
            sessionId: 'SESS-A1',
            teacherId: 'uid_teacher_a',
            teacherEmail: 'teacher.a@example.ma',
            title: 'جلسة أ',
            level: 'جذع مشترك',
            classNumber: '1',
          },
        };
      }
      if (docPath.startsWith('submissions/')) {
        const subId = docPath.slice('submissions/'.length);
        const rec = baseSubmissions[subId];
        if (!rec) return { ok: false, status: 404, data: null };
        return { ok: true, status: 200, data: rec };
      }
      return { ok: false, status: 404, data: null };
    },
    getGeminiClient: () => ({ mock: true }) as any,
    generateContent: async (_client: any, args: any) => {
      geminiCalls.push(args);
      return {
        text: JSON.stringify({
          classification: 'تفكير نقدي',
          explanation: 'يُظهر المتعلم ميلاً واضحاً للمساءلة العقلية وبناء المفاهيم بأسلوب متوازن.',
          pedagogicalRecommendationsList: [
            'توجيه المتعلم لصياغة إشكالات فلسفية مركبة انطلاقاً من نصوص قصيرة.',
            'تكليفه بدور المسائل النقدي أثناء المناقشات الجماعية داخل القسم.',
            'تزويده بشبكة مقارنة بين المواقف الفلسفية لتعزيز الدقة الحجاجية.',
          ],
        }),
      };
    },
    sendEmail: async (params) => {
      emailSendCalls.push(params);
      return { ok: true, status: 'sent', provider: 'smtp', messageId: 'mock-email-1' };
    },
    sendWhatsApp: async (params) => {
      whatsappSendCalls.push(params);
      return { ok: true, status: 'sent', provider: 'meta_cloud_api', messageId: 'mock-wa-1' };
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

  // Obtain a genuinely signed ps_adm_ token via POST /api/teacher/login
  const loginRes = await fetch(`${baseUrl}/api/teacher/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'admin', adminSecret: ADMIN_SECRET }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = (await loginRes.json()) as any;
  assert.equal(typeof loginBody.token, 'string');
  assert.ok(loginBody.token.startsWith('ps_adm_'), 'Expected genuinely signed ps_adm_ token');
  signedAdminToken = loginBody.token;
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
  return { status: res.status, json, headers: res.headers };
}

test('B0.4-01: rejects ownership when teacherId mismatches despite matching teacherEmail', async () => {
  const putRes = await apiJson('PUT', '/api/submissions/SUB-UID-CONFLICT', {
    token: TOKEN_A,
    body: { teacherNotes: 'محاولة تعديل غير مصرح بها' },
  });
  assert.equal(putRes.status, 403);

  const listRes = await apiJson('GET', '/api/submissions', { token: TOKEN_A });
  assert.equal(listRes.status, 200);
  const ids = (listRes.json.submissions || []).map((s: any) => s.id);
  assert.ok(!ids.includes('SUB-UID-CONFLICT'), 'UID mismatch record must be excluded despite matching email');
});

test('B0.4-02: accepts legacy record with no UID when normalized verified email matches', async () => {
  const putRes = await apiJson('PUT', '/api/submissions/SUB-LEGACY-NO-UID', {
    token: TOKEN_A,
    body: { teacherNotes: 'تحديث سجل قديم موثوق بالبريد' },
  });
  assert.equal(putRes.status, 200);
  assert.equal(putRes.json.success, true);

  const listRes = await apiJson('GET', '/api/submissions', { token: TOKEN_A });
  assert.equal(listRes.status, 200);
  const ids = (listRes.json.submissions || []).map((s: any) => s.id);
  assert.ok(ids.includes('SUB-LEGACY-NO-UID'), 'Legacy record without UID should match normalized email');
});

test('B0.4-03: evaluate-session returns 404 when Firestore session is missing (no local JSON fallback)', async () => {
  firestoreMode = 'normal';
  const res = await apiJson('POST', '/api/notifications/evaluate-session', {
    token: TOKEN_A,
    body: { sessionId: 'SESS-LOCAL-ONLY' },
  });
  assert.equal(res.status, 404);
});

test('B0.4-04: evaluate-session returns 503 on Firestore network or server error', async () => {
  firestoreMode = 'network_error';
  const netRes = await apiJson('POST', '/api/notifications/evaluate-session', {
    token: TOKEN_A,
    body: { sessionId: 'SESS-A1' },
  });
  assert.equal(netRes.status, 503);

  firestoreMode = 'server_error';
  const srvRes = await apiJson('POST', '/api/notifications/evaluate-session', {
    token: TOKEN_A,
    body: { sessionId: 'SESS-A1' },
  });
  assert.equal(srvRes.status, 503);
  firestoreMode = 'normal';
});

test('B0.4-05: evaluate-session returns 200 for owner when Firestore session exists and ownership is verified', async () => {
  firestoreMode = 'normal';
  const res = await apiJson('POST', '/api/notifications/evaluate-session', {
    token: TOKEN_A,
    body: { sessionId: 'SESS-A1' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.success, true);
  assert.equal(typeof res.json.evaluatedCount, 'number');
});

test('B0.4-06: messagingRateLimiter enforces shared 3/hr quota across test-email and test-whatsapp', async () => {
  const r1 = await apiJson('POST', '/api/notifications/test-email', {
    token: TOKEN_RATE,
    body: { email: 'teacher.rate@example.ma' },
  });
  const r2 = await apiJson('POST', '/api/notifications/test-whatsapp', {
    token: TOKEN_RATE,
    body: { countryCode: '+212', phoneNumber: '612345678', consentAccepted: true },
  });
  const r3 = await apiJson('POST', '/api/notifications/test-email', {
    token: TOKEN_RATE,
    body: {},
  });
  const r4 = await apiJson('POST', '/api/notifications/test-whatsapp', {
    token: TOKEN_RATE,
    body: { countryCode: '+212', phoneNumber: '612345678', consentAccepted: true },
  });

  assert.equal(r1.status, 200);
  assert.equal(r2.status, 503); // Phase B0.4.1: WhatsApp dispatch disabled pending independent verification
  assert.equal(r3.status, 200);
  assert.equal(r4.status, 429, 'Fourth combined messaging request must be rate-limited with HTTP 429');
});

test('B0.4-07: test-email rejects arbitrary recipient emails different from actor.email', async () => {
  const beforeCalls = emailSendCalls.length;
  const res = await apiJson('POST', '/api/notifications/test-email', {
    token: TOKEN_MSG,
    body: { email: 'victim@external-domain.org' },
  });
  assert.equal(res.status, 403);
  assert.equal(emailSendCalls.length, beforeCalls, 'Email provider must not be called for arbitrary recipient');
});

test('B0.4-08 & B0.4-09: test-email and test-whatsapp never set verified=true on send success or consentAccepted', async () => {
  const emailRes = await apiJson('POST', '/api/notifications/test-email', {
    token: TOKEN_MSG,
    body: {},
  });
  assert.equal(emailRes.status, 200);
  assert.equal(emailRes.json.verified, false);
  assert.equal(emailRes.json.ownershipVerified, false);

  const waBefore = whatsappSendCalls.length;
  const waRes = await apiJson('POST', '/api/notifications/test-whatsapp', {
    token: TOKEN_MSG,
    body: { countryCode: '+212', phoneNumber: '698765432', consentAccepted: true },
  });
  assert.equal(waRes.status, 503);
  assert.equal(waRes.json.verified, false);
  assert.equal(waRes.json.ownershipVerified, false);
  assert.equal(whatsappSendCalls.length, waBefore, 'WhatsApp provider must not be called without phone verification');

  const settings = JSON.parse(
    fs.readFileSync(path.join(tempDataDir, 'notification_settings.json'), 'utf8')
  );
  const msgTeacherSettings = settings.find((s: any) => s.teacherEmail === 'teacher.msg@example.ma');
  assert.ok(msgTeacherSettings, 'Expected notification settings entry for teacher.msg@example.ma');
  assert.equal(msgTeacherSettings.emailConfig.verified, false, 'Email send success must NOT set verified: true');
  assert.equal(
    msgTeacherSettings.whatsappConfig.verified,
    false,
    'WhatsApp consentAccepted must NOT set verified: true'
  );
});

test('B0.4-10: verify-analysis uses authoritative storedRecord.sessionId and rejects conflicting client sessionId', async () => {
  const sub = baseSubmissions['SESS-A1_stu_1'];
  const envelope = signAnalysisEnvelope({
    submissionId: sub.id,
    sessionId: sub.sessionId,
    studentAuthUid: sub.studentAuthUid,
    answers: sub.answers,
    analysis: sub.analysis,
    analysisOrigin: 'heuristic',
  });

  const conflictRes = await apiJson('POST', `/api/submissions/${sub.id}/verify-analysis`, {
    token: TOKEN_A,
    body: {
      envelope,
      submissionId: sub.id,
      sessionId: 'SESS-FORGED-OTHER',
      studentAuthUid: sub.studentAuthUid,
      answers: sub.answers,
      analysis: sub.analysis,
      requireDeterministicSubmissionId: false,
    },
  });
  assert.equal(conflictRes.status, 422);
  assert.equal(conflictRes.json.valid, false);
  assert.equal(conflictRes.json.signatureIntegrity, 'tampered');

  const okRes = await apiJson('POST', `/api/submissions/${sub.id}/verify-analysis`, {
    token: TOKEN_A,
    body: {
      envelope,
      submissionId: sub.id,
      studentAuthUid: sub.studentAuthUid,
      answers: sub.answers,
      analysis: sub.analysis,
      requireDeterministicSubmissionId: false,
    },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.valid, true);
});

test('B0.4-11 & B0.4-12: admin Firebase token accesses only central templates and never other teachers private forms', async () => {
  const getRes = await apiJson('GET', '/api/forms', { token: TOKEN_ADMIN_FB });
  assert.equal(getRes.status, 200);
  const formIds = (getRes.json.forms || []).map((f: any) => f.formId);
  assert.ok(formIds.includes('FORM-TPL-1'), 'Admin must see central template');
  assert.ok(!formIds.includes('FORM-PRIVATE-A'), 'Admin must NOT see teacher A private form');
  assert.ok(!formIds.includes('FORM-PRIVATE-B'), 'Admin must NOT see teacher B private form');

  const editPrivateRes = await apiJson('POST', '/api/forms', {
    token: TOKEN_ADMIN_FB,
    body: {
      formId: 'FORM-PRIVATE-A',
      title: 'تعديل إداري غير مصرح به',
      questions: [{ id: 'q1', text: 'تعديل', type: 'text' }],
    },
  });
  assert.equal(editPrivateRes.status, 403);

  const editTplRes = await apiJson('POST', '/api/forms', {
    token: TOKEN_ADMIN_FB,
    body: {
      formId: 'FORM-TPL-1',
      title: 'نموذج تشخيصي مركزي محدّث',
      isTemplate: true,
      questions: [{ id: 'q1', text: 'ما معنى الفلسفة لديك؟', type: 'text' }],
    },
  });
  assert.equal(editTplRes.status, 200);
  assert.equal(editTplRes.json.form.isTemplate, true);

  const delPrivateRes = await apiJson('DELETE', '/api/forms/FORM-PRIVATE-A', { token: TOKEN_ADMIN_FB });
  assert.equal(delPrivateRes.status, 403);
});

test('B0.4-13: teachers can create, read, update own forms and read central templates', async () => {
  const listRes = await apiJson('GET', '/api/forms', { token: TOKEN_A });
  assert.equal(listRes.status, 200);
  const ids = (listRes.json.forms || []).map((f: any) => f.formId);
  assert.ok(ids.includes('FORM-TPL-1'));
  assert.ok(ids.includes('FORM-PRIVATE-A'));
  assert.ok(!ids.includes('FORM-PRIVATE-B'));

  const rejectedTemplateCreate = await apiJson('POST', '/api/forms', {
    token: TOKEN_A,
    body: {
      formId: 'FORM-A-FORGED-TPL',
      title: 'محاولة إنشاء قالب مركزي من أستاذ',
      isTemplate: true, // Phase B0.4.1: Teacher must be rejected with 403
      questions: [{ id: 'q1', text: 'سؤال تشخيصي', type: 'text' }],
    },
  });
  assert.equal(rejectedTemplateCreate.status, 403);

  const createRes = await apiJson('POST', '/api/forms', {
    token: TOKEN_A,
    body: {
      formId: 'FORM-A-NEW',
      title: 'استمارة جديدة للأستاذ أ',
      questions: [{ id: 'q1', text: 'سؤال تشخيصي', type: 'text' }],
    },
  });
  assert.equal(createRes.status, 200);
  assert.equal(createRes.json.form.isTemplate, false);

  const updateOwnRes = await apiJson('POST', '/api/forms', {
    token: TOKEN_A,
    body: {
      formId: 'FORM-A-NEW',
      title: 'استمارة محدثة للأستاذ أ',
      questions: [{ id: 'q1', text: 'سؤال تشخيصي محدث', type: 'text' }],
    },
  });
  assert.equal(updateOwnRes.status, 200);

  const editOtherRes = await apiJson('POST', '/api/forms', {
    token: TOKEN_A,
    body: {
      formId: 'FORM-PRIVATE-B',
      title: 'محاولة تعديل',
      questions: [{ id: 'q1', text: 'مرفوض', type: 'text' }],
    },
  });
  assert.equal(editOtherRes.status, 403);

  const editTplRes = await apiJson('POST', '/api/forms', {
    token: TOKEN_A,
    body: {
      formId: 'FORM-TPL-1',
      title: 'محاولة تعديل قالب مركزي',
      questions: [{ id: 'q1', text: 'مرفوض', type: 'text' }],
    },
  });
  assert.equal(editTplRes.status, 403);
});

test('B0.4-14: genuinely signed ps_adm_ token manages templates but is blocked from private teacher resources', async () => {
  assert.ok(signedAdminToken.startsWith('ps_adm_'));

  const getFormsRes = await apiJson('GET', '/api/forms', { token: signedAdminToken });
  assert.equal(getFormsRes.status, 200);
  const formIds = (getFormsRes.json.forms || []).map((f: any) => f.formId);
  assert.ok(formIds.includes('FORM-TPL-1'));
  assert.ok(!formIds.includes('FORM-PRIVATE-A'));
  assert.ok(!formIds.includes('FORM-PRIVATE-B'));

  const editPrivateFormRes = await apiJson('POST', '/api/forms', {
    token: signedAdminToken,
    body: {
      formId: 'FORM-PRIVATE-B',
      title: 'محاولة تعديل باستخدام ps_adm_',
      questions: [{ id: 'q1', text: 'مرفوض', type: 'text' }],
    },
  });
  assert.equal(editPrivateFormRes.status, 403);

  const putSubRes = await apiJson('PUT', '/api/submissions/SESS-A1_stu_1', {
    token: signedAdminToken,
    body: { teacherNotes: 'مرفوض لـ ps_adm_' },
  });
  assert.equal(putSubRes.status, 403);

  const delSubRes = await apiJson('DELETE', '/api/submissions/SESS-A1_stu_1', {
    token: signedAdminToken,
  });
  assert.equal(delSubRes.status, 403);
});

test('B0.4-15: PUT and DELETE /api/submissions/:id deny Firebase admin modifying or deleting another teachers submission', async () => {
  const putRes = await apiJson('PUT', '/api/submissions/SESS-A1_stu_1', {
    token: TOKEN_ADMIN_FB,
    body: { teacherNotes: 'محاولة تعديل إدارية' },
  });
  assert.equal(putRes.status, 403);

  const delRes = await apiJson('DELETE', '/api/submissions/SESS-A1_stu_1', {
    token: TOKEN_ADMIN_FB,
  });
  assert.equal(delRes.status, 403);

  const onDisk = JSON.parse(fs.readFileSync(path.join(tempDataDir, 'submissions.json'), 'utf8'));
  assert.ok(
    onDisk.some((s: any) => s.id === 'SESS-A1_stu_1'),
    'Submission must remain intact after denied admin PUT/DELETE'
  );
});

test('B0.4-16: analyze-gemini succeeds (200) for verified owner using Gemini mock hook', async () => {
  firestoreMode = 'normal';
  const beforeGemini = geminiCalls.length;
  const res = await apiJson('POST', '/api/submissions/SESS-A1_stu_1/analyze-gemini', {
    token: TOKEN_A,
    body: {},
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.success, true);
  assert.equal(res.json.analysisOrigin, 'gemini');
  assert.equal(res.json.signatureIntegrity, 'valid');
  assert.ok(res.json.signedEnvelope, 'Expected signed analysis envelope');
  assert.equal(geminiCalls.length, beforeGemini + 1);
});
