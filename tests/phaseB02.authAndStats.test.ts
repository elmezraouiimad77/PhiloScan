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
import crypto from 'node:crypto';

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'philoscan-b02-test-'));
process.env.PHILOSCAN_DISABLE_AUTO_LISTEN = '1';
process.env.PHILOSCAN_DATA_DIR = tempDataDir;
process.env.ADMIN_SECRET_KEY = 'TestB02AdminSecret_Strict_987654321';
process.env.ANALYSIS_HMAC_SECRET = 'TestB02AnalysisHmacSecret_987654321';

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
        sessionId: 'SESS-ADM',
        ownerRef: 'own_cccccccccccccccccccccccccccccccc',
        teacherId: 'uid_admin_owner',
        teacherEmail: 'admin.owner@example.ma',
        institution: 'ثانوية المركز',
        level: 'ثانية باك',
        stream: 'علوم إنسانية',
        classNumber: '2',
        title: 'جلسة المدير الشخصية',
        province: 'الرباط',
        isActive: true,
        createdAt: '2026-12-01T09:30:00.000Z',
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
        answers: { philosophyMeaning: 'سؤال نقدي مفتوح' },
        analysis: { classification: 'خوف معرفي', metrics: { cognitiveFear: 80, cognitiveCuriosity: 20, shallowThinking: 30, criticalThinking: 25 } },
        submittedAt: '2026-12-01T10:00:00.000Z',
      },
      {
        id: 'SESS-ADM_stu_2',
        sessionId: 'SESS-ADM',
        studentName: 'تلميذ المدير',
        studentAuthUid: 'stu_2',
        teacherId: 'uid_admin_owner',
        teacherEmail: 'admin.owner@example.ma',
        answers: { philosophyMeaning: 'بحث عقلاني حجاجي' },
        analysis: { classification: 'تفكير نقدي', metrics: { cognitiveFear: 15, cognitiveCuriosity: 80, shallowThinking: 15, criticalThinking: 85 } },
        submittedAt: '2026-12-01T10:15:00.000Z',
      },
    ],
    null,
    2
  )
);

fs.writeFileSync(
  path.join(tempDataDir, 'notifications.json'),
  JSON.stringify(
    [
      {
        id: 'notif_a_1',
        teacherId: 'uid_teacher_a',
        teacherEmail: 'teacher.a@example.ma',
        title: 'تنبيه خاص بالأستاذ أ',
        indicatorType: 'cognitive_fear_elevation',
        indicatorLabel: 'ارتفاع التخوف',
        category: 'class_alert',
        sessionId: 'SESS-A1',
        sessionTitle: 'جلسة أ',
        classNameLabel: '1',
        gradeLevel: 'جذع مشترك',
        summary: 'ملخص خاص',
        priority: 'مهم',
        recommendation: 'توصية',
        reportPath: '/reports/SESS-A1',
        isRead: false,
        deliveryLog: { inApp: true },
        createdAt: '2026-12-01T11:00:00.000Z',
      },
      {
        id: 'notif_b_1',
        teacherId: 'uid_teacher_b',
        teacherEmail: 'teacher.b@example.ma',
        title: 'تنبيه خاص بالأستاذ ب',
        indicatorType: 'argumentation_weakness',
        indicatorLabel: 'ضعف الحجاج',
        category: 'class_alert',
        sessionId: 'SESS-B1',
        sessionTitle: 'جلسة ب',
        classNameLabel: '2',
        gradeLevel: 'ثانية باك',
        summary: 'ملخص سري ب',
        priority: 'عادي',
        recommendation: 'توصية ب',
        reportPath: '/reports/SESS-B1',
        isRead: false,
        deliveryLog: { inApp: true },
        createdAt: '2026-12-01T11:05:00.000Z',
      },
      {
        id: 'notif_adm_1',
        teacherId: 'uid_admin_owner',
        teacherEmail: 'admin.owner@example.ma',
        title: 'تنبيه خاص بجلسة المدير',
        indicatorType: 'class_level_disparity',
        indicatorLabel: 'تفاوت المستوى',
        category: 'class_alert',
        sessionId: 'SESS-ADM',
        sessionTitle: 'جلسة المدير الشخصية',
        classNameLabel: '2',
        gradeLevel: 'ثانية باك',
        summary: 'ملخص المدير الخاص',
        priority: 'عادي',
        recommendation: 'توصية المدير',
        reportPath: '/reports/SESS-ADM',
        isRead: false,
        deliveryLog: { inApp: true },
        createdAt: '2026-12-01T11:10:00.000Z',
      },
    ],
    null,
    2
  )
);

fs.writeFileSync(
  path.join(tempDataDir, 'notification_settings.json'),
  JSON.stringify(
    [
      {
        teacherId: 'uid_teacher_a',
        teacherEmail: 'teacher.a@example.ma',
        consentAccepted: true,
        disableAllExternal: false,
        channels: { inApp: true, email: true, whatsapp: true },
        emailConfig: { address: 'private.a@example.ma', verified: true },
        whatsappConfig: { countryCode: '+212', phoneNumber: '600000001', e164Phone: '+212600000001', consentAccepted: true, verified: true },
        messageTypes: { classAlerts: true, studentAlerts: true, aiRecommendations: true, sessionSummaries: true },
        updatedAt: '2026-12-01T08:00:00.000Z',
      },
      {
        teacherId: 'uid_admin_owner',
        teacherEmail: 'admin.owner@example.ma',
        consentAccepted: true,
        disableAllExternal: true,
        channels: { inApp: true, email: false, whatsapp: false },
        emailConfig: { address: 'admin.owner@example.ma', verified: true },
        whatsappConfig: { countryCode: '+212', phoneNumber: '', e164Phone: '', consentAccepted: false, verified: false },
        messageTypes: { classAlerts: true, studentAlerts: true, aiRecommendations: true, sessionSummaries: true },
        updatedAt: '2026-12-01T08:00:00.000Z',
      },
    ],
    null,
    2
  )
);

fs.writeFileSync(path.join(tempDataDir, 'forms.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'reports.json'), JSON.stringify([], null, 2));

const { app, setSecurityTestHooks, resetSecurityTestHooks } = await import('../server.ts');
const { signAnalysisEnvelope } = await import('../src/server/canonicalSigning.ts');

let server: http.Server;
let baseUrl = '';

const TOKEN_A = 'hdr.pay.teacherA';
const TOKEN_B = 'hdr.pay.teacherB';
const TOKEN_ADMIN_FB = 'hdr.pay.adminFirebase';
const ADMIN_SECRET = process.env.ADMIN_SECRET_KEY!;

test.before(async () => {
  setSecurityTestHooks({
    verifyIdToken: async (token: string) => {
      const now = Math.floor(Date.now() / 1000);
      if (token === TOKEN_A) {
        return { uid: 'uid_teacher_a', email: 'teacher.a@example.ma', emailVerified: true, signInProvider: 'google.com', isAnonymous: false, authTime: now - 30, issuedAt: now - 10, expiresAt: now + 3600, rawClaims: {} };
      }
      if (token === TOKEN_B) {
        return { uid: 'uid_teacher_b', email: 'teacher.b@example.ma', emailVerified: true, signInProvider: 'google.com', isAnonymous: false, authTime: now - 30, issuedAt: now - 10, expiresAt: now + 3600, rawClaims: {} };
      }
      if (token === TOKEN_ADMIN_FB) {
        return { uid: 'uid_admin_owner', email: 'admin.owner@example.ma', emailVerified: true, signInProvider: 'google.com', isAnonymous: false, authTime: now - 30, issuedAt: now - 10, expiresAt: now + 3600, rawClaims: {} };
      }
      return null;
    },
    checkTeacherActive: async (uid: string) => {
      if (['uid_teacher_a', 'uid_teacher_b', 'uid_admin_owner'].includes(uid)) {
        return { exists: true, isDisabled: false };
      }
      return { exists: false, isDisabled: true };
    },
    checkAdminActive: async (uid: string) => uid === 'uid_admin_owner',
    fetchFirestoreDoc: async (docPath: string) => {
      if (docPath === 'sessions/SESS-A1') {
        return { ok: true, status: 200, data: { sessionId: 'SESS-A1', teacherId: 'uid_teacher_a', teacherEmail: 'teacher.a@example.ma', isActive: true } };
      }
      if (docPath === 'sessions/SESS-ADM') {
        return { ok: true, status: 200, data: { sessionId: 'SESS-ADM', teacherId: 'uid_admin_owner', teacherEmail: 'admin.owner@example.ma', isActive: true } };
      }
      if (docPath === 'submissions/SUB-A1') {
        return {
          ok: true,
          status: 200,
          data: {
            id: 'SUB-A1',
            sessionId: 'SESS-A1',
            teacherId: 'uid_teacher_a',
            teacherEmail: 'teacher.a@example.ma',
            studentName: 'تلميذ أ',
            studentAuthUid: 'stu_a_1',
            answers: { philosophyMeaning: 'بحث في المعنى' },
            analysis: { classification: 'تفكير نقدي' },
          },
        };
      }
      if (docPath === 'submissions/SUB-UNOWNED-SESSION') {
        // Claims teacher A in submission, but parent session belongs to Teacher B!
        return {
          ok: true,
          status: 200,
          data: {
            id: 'SUB-UNOWNED-SESSION',
            sessionId: 'SESS-B-REAL',
            studentName: 'تلميذ ب',
            studentAuthUid: 'stu_b_1',
            answers: { philosophyMeaning: 'محاولة تخطي الجلسة' },
          },
        };
      }
      if (docPath === 'sessions/SESS-B-REAL') {
        return { ok: true, status: 200, data: { sessionId: 'SESS-B-REAL', teacherId: 'uid_teacher_b', teacherEmail: 'teacher.b@example.ma', isActive: true } };
      }
      if (docPath === 'submissions/SUB-ADM-OWN') {
        return {
          ok: true,
          status: 200,
          data: {
            id: 'SUB-ADM-OWN',
            sessionId: 'SESS-ADM',
            teacherId: 'uid_admin_owner',
            teacherEmail: 'admin.owner@example.ma',
            studentName: 'تلميذ المدير',
            studentAuthUid: 'stu_adm_1',
            answers: { philosophyMeaning: 'تفكير نقدي حر' },
            analysis: { classification: 'تفكير نقدي' },
          },
        };
      }
      return { ok: false, status: 404, data: null };
    },
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  resetSecurityTestHooks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

test('B0.2 (1-4): Notifications & settings strictly enforce ownership for teachers AND admins', async () => {
  // Teacher A reads only own notifications
  const listA = await fetch(`${baseUrl}/api/notifications`, {
    headers: { Authorization: `Bearer ${TOKEN_A}` },
  });
  assert.equal(listA.status, 200);
  const bodyA = (await listA.json()) as any;
  assert.deepEqual(bodyA.notifications.map((n: any) => n.id), ['notif_a_1']);

  // Teacher A cannot read Teacher B's notifications or settings
  const crossList = await fetch(`${baseUrl}/api/notifications?email=teacher.b@example.ma`, {
    headers: { Authorization: `Bearer ${TOKEN_A}` },
  });
  assert.equal(crossList.status, 403);

  const crossRead = await fetch(`${baseUrl}/api/notifications/notif_b_1/read`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${TOKEN_A}` },
  });
  assert.equal(crossRead.status, 403);

  const crossDelete = await fetch(`${baseUrl}/api/notifications/notif_b_1`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${TOKEN_A}` },
  });
  assert.equal(crossDelete.status, 403);

  // Admin (verified Firebase JWT) reads ONLY own notifications, NEVER Teacher A/B's
  const adminList = await fetch(`${baseUrl}/api/notifications`, {
    headers: { Authorization: `Bearer ${TOKEN_ADMIN_FB}` },
  });
  assert.equal(adminList.status, 200);
  const adminListBody = (await adminList.json()) as any;
  assert.deepEqual(adminListBody.notifications.map((n: any) => n.id), ['notif_adm_1']);

  // Admin cannot query Teacher A's notifications or private settings (phone/email)
  const adminCrossNotifs = await fetch(`${baseUrl}/api/notifications?email=teacher.a@example.ma`, {
    headers: { Authorization: `Bearer ${TOKEN_ADMIN_FB}` },
  });
  assert.equal(adminCrossNotifs.status, 403);

  const adminCrossSettings = await fetch(`${baseUrl}/api/notifications/settings?email=teacher.a@example.ma`, {
    headers: { Authorization: `Bearer ${TOKEN_ADMIN_FB}` },
  });
  assert.equal(adminCrossSettings.status, 403);

  const secretCrossSettings = await fetch(`${baseUrl}/api/notifications/settings?email=teacher.a@example.ma`, {
    headers: { 'x-admin-secret': ADMIN_SECRET },
  });
  assert.equal(secretCrossSettings.status, 403);

  // Admin cannot mark Teacher A's notification read or delete it
  const adminCrossRead = await fetch(`${baseUrl}/api/notifications/notif_a_1/read`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${TOKEN_ADMIN_FB}` },
  });
  assert.equal(adminCrossRead.status, 403);

  const adminCrossDelete = await fetch(`${baseUrl}/api/notifications/notif_a_1`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${TOKEN_ADMIN_FB}` },
  });
  assert.equal(adminCrossDelete.status, 403);

  // Admin mark-all-read only marks admin's OWN notification, NOT Teacher A/B
  const adminMarkAll = await fetch(`${baseUrl}/api/notifications/mark-all-read`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${TOKEN_ADMIN_FB}` },
  });
  assert.equal(adminMarkAll.status, 200);

  const checkAAfterAdminMarkAll = await fetch(`${baseUrl}/api/notifications`, {
    headers: { Authorization: `Bearer ${TOKEN_A}` },
  });
  const bodyAAfter = (await checkAAfterAdminMarkAll.json()) as any;
  assert.equal(bodyAAfter.notifications[0].isRead, false, 'Teacher A notification must remain unread');

  // Admin CAN read own settings & delete own notification
  const adminOwnSettings = await fetch(`${baseUrl}/api/notifications/settings`, {
    headers: { Authorization: `Bearer ${TOKEN_ADMIN_FB}` },
  });
  assert.equal(adminOwnSettings.status, 200);
  const adminOwnSettingsBody = (await adminOwnSettings.json()) as any;
  assert.equal(adminOwnSettingsBody.settings.teacherEmail, 'admin.owner@example.ma');

  const adminOwnDelete = await fetch(`${baseUrl}/api/notifications/notif_adm_1`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${TOKEN_ADMIN_FB}` },
  });
  assert.equal(adminOwnDelete.status, 200);

  // Teacher A CAN mark own notification read and delete own notification
  const ownRead = await fetch(`${baseUrl}/api/notifications/notif_a_1/read`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${TOKEN_A}` },
  });
  assert.equal(ownRead.status, 200);
  const ownDelete = await fetch(`${baseUrl}/api/notifications/notif_a_1`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${TOKEN_A}` },
  });
  assert.equal(ownDelete.status, 200);
});

test('B0.2 (5-7): analyze-gemini rejects non-owners, admins on foreign submissions, and unsynced client submissions', async () => {
  // Teacher B cannot analyze Teacher A's submission -> 403
  const teacherBCross = await fetch(`${baseUrl}/api/submissions/SUB-A1/analyze-gemini`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN_B}` },
    body: JSON.stringify({ submission: { id: 'SUB-A1', sessionId: 'SESS-A1', teacherId: 'uid_teacher_b' } }),
  });
  assert.equal(teacherBCross.status, 403);

  // Teacher A cannot analyze a submission whose parent Firestore session belongs to Teacher B -> 403
  const parentMismatch = await fetch(`${baseUrl}/api/submissions/SUB-UNOWNED-SESSION/analyze-gemini`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN_A}` },
    body: JSON.stringify({}),
  });
  assert.equal(parentMismatch.status, 403);

  // Admin (verified Firebase JWT) CANNOT analyze Teacher A's submission -> 403
  const adminCross = await fetch(`${baseUrl}/api/submissions/SUB-A1/analyze-gemini`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN_ADMIN_FB}` },
    body: JSON.stringify({}),
  });
  assert.equal(adminCross.status, 403);

  // Admin secret fallback (no Firebase ID token) CANNOT analyze anything -> 403
  const adminSecretNoFb = await fetch(`${baseUrl}/api/submissions/SUB-A1/analyze-gemini`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ submission: { id: 'SUB-A1', sessionId: 'SESS-A1', answers: { philosophyMeaning: 'fake' } } }),
  });
  assert.equal(adminSecretNoFb.status, 403);

  // Unsynced local-only submission passed via req.body.submission is rejected -> 404 asking to sync first
  const unsynced = await fetch(`${baseUrl}/api/submissions/LOCAL-ONLY-99/analyze-gemini`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN_A}` },
    body: JSON.stringify({
      submission: {
        id: 'LOCAL-ONLY-99',
        sessionId: 'SESS-A1',
        teacherId: 'uid_teacher_a',
        teacherEmail: 'teacher.a@example.ma',
        answers: { philosophyMeaning: 'غير متزامنة' },
      },
    }),
  });
  assert.equal(unsynced.status, 404);
  const unsyncedJson = (await unsynced.json()) as any;
  assert.match(String(unsyncedJson.error || ''), /مزامنة/);
});

test('B0.2 (4, 8): verify-analysis and evaluate-session allow owner (including admin on own session) and deny all others', async () => {
  const answers = { philosophyMeaning: 'تفكير نقدي حر' };
  const analysis = { classification: 'تفكير نقدي' };
  const ownEnv = signAnalysisEnvelope({
    submissionId: 'SUB-ADM-OWN',
    sessionId: 'SESS-ADM',
    studentAuthUid: 'stu_adm_1',
    answers,
    analysis,
    analysisOrigin: 'heuristic',
    jti: crypto.randomUUID(),
    secret: process.env.ANALYSIS_HMAC_SECRET,
  });

  // Admin CAN verify own submission -> 200
  const adminVerifyOwn = await fetch(`${baseUrl}/api/submissions/SUB-ADM-OWN/verify-analysis`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN_ADMIN_FB}` },
    body: JSON.stringify({
      envelope: ownEnv,
      submissionId: 'SUB-ADM-OWN',
      sessionId: 'SESS-ADM',
      studentAuthUid: 'stu_adm_1',
      answers,
      analysis,
      requireDeterministicSubmissionId: false,
    }),
  });
  const adminVerifyOwnBody = (await adminVerifyOwn.json()) as any;
  assert.equal(adminVerifyOwn.status, 200, `Expected 200, got ${adminVerifyOwn.status}: ${JSON.stringify(adminVerifyOwnBody)}`);

  // Admin CANNOT verify Teacher A's submission -> 403
  const adminVerifyForeign = await fetch(`${baseUrl}/api/submissions/SUB-A1/verify-analysis`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN_ADMIN_FB}` },
    body: JSON.stringify({ sessionId: 'SESS-A1', envelope: ownEnv, answers, analysis }),
  });
  assert.equal(adminVerifyForeign.status, 403);

  // x-admin-secret (no Firebase ID token) CANNOT verify -> 403
  const secretVerify = await fetch(`${baseUrl}/api/submissions/SUB-A1/verify-analysis`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ sessionId: 'SESS-A1', envelope: ownEnv, answers, analysis }),
  });
  assert.equal(secretVerify.status, 403);

  // evaluate-session: Teacher B denied on SESS-A1 -> 403
  const evalB = await fetch(`${baseUrl}/api/notifications/evaluate-session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN_B}` },
    body: JSON.stringify({ sessionId: 'SESS-A1' }),
  });
  assert.equal(evalB.status, 403);

  // evaluate-session: Admin denied on Teacher A's SESS-A1 -> 403
  const evalAdminForeign = await fetch(`${baseUrl}/api/notifications/evaluate-session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN_ADMIN_FB}` },
    body: JSON.stringify({ sessionId: 'SESS-A1' }),
  });
  assert.equal(evalAdminForeign.status, 403);

  // evaluate-session: x-admin-secret without Firebase ID token denied -> 403
  const evalSecret = await fetch(`${baseUrl}/api/notifications/evaluate-session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ sessionId: 'SESS-ADM' }),
  });
  assert.equal(evalSecret.status, 403);

  // evaluate-session: Admin ALLOWED on own SESS-ADM -> 200
  const evalAdminOwn = await fetch(`${baseUrl}/api/notifications/evaluate-session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN_ADMIN_FB}` },
    body: JSON.stringify({ sessionId: 'SESS-ADM' }),
  });
  assert.equal(evalAdminOwn.status, 200);
});

test('B0.2 (9-10): Public stats return unavailable/null with zero hardcoded numbers and zero client stats/public writes', async () => {
  const resp = await fetch(`${baseUrl}/api/public/stats`);
  assert.equal(resp.status, 200);
  const data = (await resp.json()) as any;
  assert.equal(data.available, false);
  assert.equal(data.source, 'unavailable');
  assert.equal(data.teachersCount, null);
  assert.equal(data.schoolsCount, null);
  assert.equal(data.sessionsCount, null);
  assert.equal(data.submissionsCount, null);
  assert.equal(data.studentsCount, null);

  const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
  assert.equal(serverSrc.includes('Math.max(submissions.length, 156)'), false);
  assert.equal(serverSrc.includes('Math.max(studentNames.size, 142)'), false);
  assert.equal(serverSrc.includes('Math.max(teachers.length, 12)'), false);
  assert.equal(serverSrc.includes('Math.max(schoolsSet.size, 8)'), false);
  assert.equal(serverSrc.includes('Math.max(sessions.length, 24)'), false);

  const landingSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/LandingPage.tsx'), 'utf8');
  assert.equal(landingSrc.includes('submissionsCount: 156'), false);
  assert.equal(landingSrc.includes('studentsCount: 142'), false);
  assert.equal(landingSrc.includes('|| 156'), false);
  assert.equal(landingSrc.includes('|| 142'), false);
  assert.ok(landingSrc.includes('غير متاح'));

  const tdSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/TeacherDashboard.tsx'), 'utf8');
  assert.equal(tdSrc.includes("doc(db, 'stats', 'public')"), false);
  assert.equal(tdSrc.includes('setDoc(statsDocRef'), false);
});
