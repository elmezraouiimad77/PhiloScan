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
import {
  assertFails,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';

// Configure isolated temp data dir BEFORE importing server.ts (files stay empty [] throughout!)
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'philoscan-2b2-data-'));
process.env.PHILOSCAN_DISABLE_AUTO_LISTEN = '1';
process.env.PHILOSCAN_DATA_DIR = tempDataDir;
process.env.ADMIN_SECRET_KEY = 'Test2B2AdminSecretKey_Strict_123456';
process.env.ANALYSIS_HMAC_SECRET = 'Test2B2AnalysisHmacSecret_Strict_123456';

fs.writeFileSync(
  path.join(tempDataDir, 'teachers.json'),
  JSON.stringify(
    [
      {
        id: 'TCH-2B2',
        uid: 'tch_2b2',
        fullName: 'أستاذ المرحلة 2B.2',
        email: 'prof2b2@example.ma',
        school: 'ثانوية الفارابي',
        regionalAcademy: 'فاس مكناس',
        province: 'فاس',
        createdAt: '2026-11-24T08:00:00.000Z',
        isDisabled: false,
      },
    ],
    null,
    2
  )
);
fs.writeFileSync(path.join(tempDataDir, 'sessions.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'submissions.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'forms.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'reports.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'notifications.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'notification_settings.json'), JSON.stringify([], null, 2));

const {
  createSessionInFirestore,
  createStudentSubmissionInFirestore,
  deleteSubmissionInFirestore,
  fetchSubmissionsFromFirestore,
  saveSubmissionToFirestore,
  toggleSessionFreezeInFirestore,
} = await import('../src/lib/firestoreSync');
const {
  enqueueOfflineSubmission,
  enqueuePendingSubmissionSync,
  getLocalSubmissions,
  getPendingOfflineSubmissions,
  getPendingSubmissionSyncs,
  mergeSubmissionsPreferringPending,
  removePendingOfflineSubmission,
  removePendingSubmissionSync,
  saveLocalSubmission,
} = await import('../src/lib/localStore');
const { signAnalysisEnvelope } = await import('../src/server/canonicalSigning.ts');
const { app, setSecurityTestHooks, resetSecurityTestHooks } = await import('../server.ts');

const PROJECT_ID = 'project-ae3ca3a5-d34f-42a5-a4a';
const RULES_PATH = path.resolve(process.cwd(), 'DRAFT_firestore.rules');

const TEACHER_TOKEN = 'hdr.pay.2b2Teacher';
const OTHER_TEACHER_TOKEN = 'hdr.pay.2b2OtherTeacher';
const STUDENT_TOKEN = 'hdr.pay.2b2Student';
const VALID_APPCHECK = 'valid.2b2.appcheck.jwt';

let testEnv: RulesTestEnvironment;
let server: http.Server;
let baseUrl = '';

function installInMemoryLocalStorage() {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };
  return store;
}

function parseEmulatorHost(): { host?: string; port?: number } {
  const raw = (process.env.FIRESTORE_EMULATOR_HOST || '').trim();
  if (!raw) return {};
  const [host, portStr] = raw.split(':');
  const port = Number(portStr);
  return host && Number.isFinite(port) ? { host, port } : {};
}

async function seedTeacher(uid: string, email: string, isDisabled = false) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'teachers', uid), {
      uid,
      email,
      fullName: `Teacher ${uid}`,
      role: 'teacher',
      isDisabled,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  });
}

test.before(async () => {
  installInMemoryLocalStorage();
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec --only firestore "npx tsx --test tests/phase2b2.submissions.test.ts"`.'
    );
  }
  const { host, port } = parseEmulatorHost();
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync(RULES_PATH, 'utf8'),
      ...(host && port ? { host, port } : {}),
    },
  });

  setSecurityTestHooks({
    verifyIdToken: async (token: string) => {
      if (token === TEACHER_TOKEN) {
        return {
          uid: 'tch_2b2',
          email: 'prof2b2@example.ma',
          emailVerified: true,
          signInProvider: 'google.com',
          isAnonymous: false,
          authTime: Math.floor(Date.now() / 1000) - 30,
          issuedAt: Math.floor(Date.now() / 1000) - 10,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          rawClaims: {},
        };
      }
      if (token === OTHER_TEACHER_TOKEN) {
        return {
          uid: 'tch_other_2b2',
          email: 'other2b2@example.ma',
          emailVerified: true,
          signInProvider: 'google.com',
          isAnonymous: false,
          authTime: Math.floor(Date.now() / 1000) - 30,
          issuedAt: Math.floor(Date.now() / 1000) - 10,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          rawClaims: {},
        };
      }
      if (token === STUDENT_TOKEN) {
        return {
          uid: 'stu_2b2',
          email: '',
          emailVerified: false,
          signInProvider: 'anonymous',
          isAnonymous: true,
          authTime: Math.floor(Date.now() / 1000) - 20,
          issuedAt: Math.floor(Date.now() / 1000) - 10,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          rawClaims: {},
        };
      }
      return null;
    },
    verifyAppCheck: async (header) => {
      if (header === VALID_APPCHECK) {
        return { valid: true, appId: '1:161687262096:web:c538d2fd221174a4d19915' };
      }
      return { valid: false, reason: 'Invalid App Check token' };
    },
    checkTeacherActive: async (uid) => {
      if (uid === 'tch_2b2' || uid === 'tch_other_2b2') return { exists: true, isDisabled: false };
      return { exists: false, isDisabled: false };
    },
    checkAdminActive: async () => false,
    // Query the live Firestore Emulator directly using the caller's security context (zero JSON files!)
    fetchFirestoreDoc: async (docPath: string, idToken: string) => {
      try {
        const parts = docPath.split('/').filter(Boolean);
        let ctx;
        if (idToken === TEACHER_TOKEN) {
          ctx = testEnv.authenticatedContext('tch_2b2', {
            email: 'prof2b2@example.ma',
            email_verified: true,
            firebase: { sign_in_provider: 'google.com' },
          });
        } else if (idToken === OTHER_TEACHER_TOKEN) {
          ctx = testEnv.authenticatedContext('tch_other_2b2', {
            email: 'other2b2@example.ma',
            email_verified: true,
            firebase: { sign_in_provider: 'google.com' },
          });
        } else if (idToken === STUDENT_TOKEN) {
          ctx = testEnv.authenticatedContext('stu_2b2', {
            firebase: { sign_in_provider: 'anonymous' },
          });
        } else {
          ctx = testEnv.unauthenticatedContext();
        }
        const snap = await getDoc(doc(ctx.firestore(), parts[0], parts[1]));
        if (!snap.exists()) return { ok: false, status: 404 };
        return { ok: true, status: 200, data: snap.data() as Record<string, any> };
      } catch (err: any) {
        const msg = String(err?.code || err?.message || '').toLowerCase();
        if (msg.includes('permission')) return { ok: false, status: 403, error: msg };
        return { ok: false, status: 500, error: msg };
      }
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
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (testEnv) {
    await testEnv.cleanup();
  }
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

test.beforeEach(async () => {
  installInMemoryLocalStorage();
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

test('Phase 2B.2 end-to-end: analyze-public via Firestore REST -> deterministic student write -> queue deduplication -> teacher session-scoped fetch/update/verify/delete (zero JSON files)', async () => {
  await seedTeacher('tch_2b2', 'prof2b2@example.ma', false);
  await seedTeacher('tch_other_2b2', 'other2b2@example.ma', false);

  const teacherCtx = testEnv.authenticatedContext('tch_2b2', {
    email: 'prof2b2@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const studentCtx = testEnv.authenticatedContext('stu_2b2', {
    firebase: { sign_in_provider: 'anonymous' },
  });

  const teacherSyncCtx = {
    db: teacherCtx.firestore(),
    uid: 'tch_2b2',
    email: 'prof2b2@example.ma',
    isAdmin: false,
  };
  const studentSyncCtx = {
    studentDb: studentCtx.firestore(),
    uid: 'stu_2b2',
  };

  // 1. Create session in Firestore Emulator ONLY (sessions.json & submissions.json stay empty!)
  const sessionRes = await createSessionInFirestore(
    {
      institution: 'ثانوية الفارابي',
      province: 'فاس',
      level: 'الثانية باكالوريا',
      stream: 'الآداب',
      classNumber: '1',
      title: 'جلسة ترحيل المشاركات 2B.2',
      questions: [{ id: 'q1', type: 'long', label: 'ما دلالة الدهشة الفلسفية؟' }],
    },
    teacherSyncCtx
  );
  assert.equal(sessionRes.ok, true);
  const sid = sessionRes.session.sessionId;

  assert.equal(JSON.parse(fs.readFileSync(path.join(tempDataDir, 'sessions.json'), 'utf8')).length, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(tempDataDir, 'submissions.json'), 'utf8')).length, 0);

  // 2. Missing session -> 404 from analyze-public
  const missingResp = await fetch(`${baseUrl}/api/submissions/analyze-public`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${STUDENT_TOKEN}`,
      'X-Firebase-AppCheck': VALID_APPCHECK,
    },
    body: JSON.stringify({
      sessionId: 'PS-NOPE99',
      answers: { philosophyMeaning: 'سؤال فلسفي' },
    }),
  });
  assert.equal(missingResp.status, 404);

  // 3. Student calls analyze-public -> verifies publicSessions via Firestore REST & returns signedEnvelope
  const studentAnswers = {
    philosophyMeaning: 'الفلسفة مساءلة نقدية مستمرة للذات والعالم والقيم.',
    sourceOfIdea: 'القراءة والمناقشة',
    feelingWhenHearing: 'فضول',
    feelingJustification: 'رغبة في الفهم النقدي',
    reactionToFreedomQuestion: 'أحاول تحليلها بعقلانية',
    selectedPhilosophicalQuestions: ['ما معنى الحرية؟'],
    valueRating: 5,
    philosophyPrimaryGoal: 'فهم الذات والواقع',
    debateReaction: 'أستمع وأناقش بالحجة',
    expectSuccess: 'نعم بجهد ومثابرة',
  };
  const analyzeResp = await fetch(`${baseUrl}/api/submissions/analyze-public`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${STUDENT_TOKEN}`,
      'X-Firebase-AppCheck': VALID_APPCHECK,
    },
    body: JSON.stringify({
      sessionId: sid,
      answers: studentAnswers,
      reliabilityIndex: 87.6, // intentionally float to test rounding to int [0..100]
      violations: [{ type: 'تغيير التبويب', time: '10:00:00', timestamp: new Date().toISOString(), count: 1 }],
    }),
  });
  assert.equal(analyzeResp.status, 200);
  const analyzeJson = (await analyzeResp.json()) as any;
  assert.equal(analyzeJson.success, true);
  assert.equal(analyzeJson.submissionId, `${sid}_stu_2b2`);
  assert.equal(analyzeJson.ownerRef, sessionRes.session.ownerRef);
  assert.ok(analyzeJson.signedEnvelope?.hmac);
  assert.ok(analyzeJson.deliveryReceiptId);

  // 4. Student persists submission directly to Firestore Emulator (integer reliabilityIndex, zero PII)
  const candidateSub = {
    id: analyzeJson.submissionId,
    studentName: 'سلمى بنعلي',
    sessionId: sid,
    ownerRef: analyzeJson.ownerRef,
    answers: studentAnswers,
    analysis: analyzeJson.analysis,
    signedEnvelope: analyzeJson.signedEnvelope,
    reliabilityIndex: 87.6,
    violations: [{ type: 'تغيير التبويب', time: '10:00:00', timestamp: new Date().toISOString(), count: 1 }],
    deliveryChannel: 'realtime_direct' as const,
    deliveryReceiptId: analyzeJson.deliveryReceiptId,
    deliveredAt: analyzeJson.deliveredAt,
    submittedAt: analyzeJson.deliveredAt,
  };

  const createRes = await createStudentSubmissionInFirestore(candidateSub, studentSyncCtx);
  assert.equal(createRes.ok, true);
  assert.equal(createRes.alreadyExists, undefined);
  assert.equal(createRes.submission.id, `${sid}_stu_2b2`);
  assert.equal(createRes.submission.reliabilityIndex, 88);
  assert.equal(createRes.submission.syncState, 'synced');

  // Verify raw Firestore doc has zero teacherId, zero trustedAnalysis, zero analysisStatus, zero syncState
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const rawSnap = await getDoc(doc(ctx.firestore(), 'submissions', `${sid}_stu_2b2`));
    assert.equal(rawSnap.exists(), true);
    const d = rawSnap.data() as any;
    assert.equal('teacherId' in d, false);
    assert.equal('teacherEmail' in d, false);
    assert.equal('trustedAnalysis' in d, false);
    assert.equal('analysisStatus' in d, false);
    assert.equal('syncState' in d, false);
    assert.equal(d.reliabilityIndex, 88);
  });

  // Verify student still CANNOT read own submission
  await assertFails(getDoc(doc(studentCtx.firestore(), 'submissions', `${sid}_stu_2b2`)));

  // 5. Offline queue retry when deterministic doc already exists -> deduplicates (alreadyExists: true)
  await enqueueOfflineSubmission({
    localQueueId: 'q_dup_1',
    sessionId: sid,
    studentName: 'سلمى بنعلي',
    payload: { sessionId: sid, signedSubmission: candidateSub },
    queuedAt: new Date().toISOString(),
    attempts: 1,
  });
  let queuedItems = await getPendingOfflineSubmissions();
  assert.equal(queuedItems.length, 1);

  const retryRes = await createStudentSubmissionInFirestore(candidateSub, studentSyncCtx, {
    allowAlreadyExistsFallback: true,
  });
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.alreadyExists, true);
  await removePendingOfflineSubmission('q_dup_1');
  queuedItems = await getPendingOfflineSubmissions();
  assert.equal(queuedItems.length, 0);

  // Without a valid signedEnvelope, permission-denied MUST NOT falsely resolve as alreadyExists
  const forgedRetry = await createStudentSubmissionInFirestore(
    { ...candidateSub, signedEnvelope: undefined },
    studentSyncCtx,
    { allowAlreadyExistsFallback: true }
  );
  assert.equal(forgedRetry.ok, false);

  // 6. Teacher fetches submissions scoped by sessionIds -> finds student-created doc lacking teacherId!
  const fetchedList = await fetchSubmissionsFromFirestore(teacherSyncCtx, [sid]);
  assert.equal(fetchedList.length, 1);
  assert.equal(fetchedList[0].id, `${sid}_stu_2b2`);
  assert.equal(fetchedList[0].teacherId, '');

  // 7. Teacher verifies initial student envelope via Express REST (non-owner rejected with 403, owner gets 200 idempotently)
  const otherVerifyResp = await fetch(
    `${baseUrl}/api/submissions/${encodeURIComponent(fetchedList[0].id)}/verify-analysis`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OTHER_TEACHER_TOKEN}`,
      },
      body: JSON.stringify({ submission: fetchedList[0] }),
    }
  );
  assert.equal(otherVerifyResp.status, 403);

  const ownerVerifyResp = await fetch(
    `${baseUrl}/api/submissions/${encodeURIComponent(fetchedList[0].id)}/verify-analysis`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEACHER_TOKEN}`,
      },
      body: JSON.stringify({ submission: fetchedList[0] }),
    }
  );
  assert.equal(ownerVerifyResp.status, 200);
  const ownerVerifyJson = (await ownerVerifyResp.json()) as any;
  assert.equal(ownerVerifyJson.valid, true);

  // 8. Teacher updates analysis (new Gemini signedEnvelope) + notes + override -> persists & backfills teacherId
  const reAnalyzed = {
    ...fetchedList[0].analysis,
    classification: 'تفكير نقدي' as const,
    analysisSource: 'gemini' as const,
  };
  const newEnvelope = signAnalysisEnvelope({
    submissionId: fetchedList[0].id,
    sessionId: sid,
    studentAuthUid: 'stu_2b2',
    answers: studentAnswers,
    analysis: reAnalyzed,
    analysisOrigin: 'gemini',
  });

  const teacherUpdateRes = await saveSubmissionToFirestore(
    {
      ...fetchedList[0],
      analysis: reAnalyzed,
      signedEnvelope: newEnvelope,
      teacherNotes: 'ملاحظة بيداغوجية بعد إعادة التحليل',
      overriddenClassification: 'فضول معرفي',
      localUpdatedAt: new Date().toISOString(),
    },
    teacherSyncCtx
  );
  assert.equal(teacherUpdateRes.ok, true);
  assert.equal(teacherUpdateRes.submission.syncState, 'synced');
  assert.equal(teacherUpdateRes.submission.teacherId, 'tch_2b2');
  assert.equal(teacherUpdateRes.submission.teacherEmail, 'prof2b2@example.ma');

  // Re-verify updated submission from Firestore via Express REST
  const verifyUpdatedResp = await fetch(
    `${baseUrl}/api/submissions/${encodeURIComponent(fetchedList[0].id)}/verify-analysis`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEACHER_TOKEN}`,
      },
      body: JSON.stringify({ submission: teacherUpdateRes.submission }),
    }
  );
  assert.equal(verifyUpdatedResp.status, 200);
  assert.equal(((await verifyUpdatedResp.json()) as any).valid, true);

  // 9. Frozen session rejects new analyze-public calls with 403
  const freezeRes = await toggleSessionFreezeInFirestore(sid, true, teacherSyncCtx);
  assert.equal(freezeRes.ok, true);
  const frozenAnalyzeResp = await fetch(`${baseUrl}/api/submissions/analyze-public`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${STUDENT_TOKEN}`,
      'X-Firebase-AppCheck': VALID_APPCHECK,
    },
    body: JSON.stringify({
      sessionId: sid,
      answers: studentAnswers,
    }),
  });
  assert.equal(frozenAnalyzeResp.status, 403);

  // 10. Teacher deletes submission from Firestore
  const delRes = await deleteSubmissionInFirestore(fetchedList[0].id, teacherSyncCtx);
  assert.equal(delRes.ok, true);
  const afterDelete = await fetchSubmissionsFromFirestore(teacherSyncCtx, [sid]);
  assert.equal(afterDelete.length, 0);

  // Confirm Express legacy JSON stores remained untouched ([]) throughout the entire Phase 2B.2 journey
  assert.equal(JSON.parse(fs.readFileSync(path.join(tempDataDir, 'sessions.json'), 'utf8')).length, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(tempDataDir, 'submissions.json'), 'utf8')).length, 0);
});

test('Phase 2B.2 failure honesty: rejected submission writes stay cloud_pending, survive stale cloud merges, and recover cleanly', async () => {
  await seedTeacher('tch_ok', 'ok2b2@example.ma', false);
  await seedTeacher('tch_disabled', 'disabled2b2@example.ma', true);

  const okCtx = testEnv.authenticatedContext('tch_ok', {
    email: 'ok2b2@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const disabledCtx = testEnv.authenticatedContext('tch_disabled', {
    email: 'disabled2b2@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });

  const okSyncCtx = {
    db: okCtx.firestore(),
    uid: 'tch_ok',
    email: 'ok2b2@example.ma',
    isAdmin: false,
  };
  const disabledSyncCtx = {
    db: disabledCtx.firestore(),
    uid: 'tch_disabled',
    email: 'disabled2b2@example.ma',
    isAdmin: false,
  };

  const sessRes = await createSessionInFirestore(
    {
      institution: 'ثانوية المعرفة',
      province: 'الرباط',
      level: 'جذع مشترك',
      stream: 'العلوم',
      classNumber: '1',
      title: 'جلسة اختبار الفشل',
    },
    okSyncCtx
  );
  assert.equal(sessRes.ok, true);
  const sid = sessRes.session.sessionId;

  const baseSub: any = {
    id: `${sid}_stu_fail_1`,
    studentAuthUid: 'stu_fail_1',
    studentName: 'كريم العلوي',
    sessionId: sid,
    ownerRef: sessRes.session.ownerRef,
    answers: { philosophyMeaning: 'بحث في المعنى' },
    analysis: {
      classification: 'فضول معرفي',
      metrics: { cognitiveFear: 10, cognitiveCuriosity: 75, shallowThinking: 15, criticalThinking: 65 },
      explanation: 'شرح أولي',
      pedagogicalRecommendation: 'توصية',
    },
    teacherNotes: 'ملاحظة أولية',
    reliabilityIndex: 100,
    submittedAt: '2026-11-24T10:00:00.000Z',
  };

  const initialSave = await saveSubmissionToFirestore(baseSub, okSyncCtx);
  assert.equal(initialSave.ok, true);
  assert.equal(initialSave.submission.syncState, 'synced');

  // Attempt update under disabled/unauthorized context -> fails & marks cloud_pending (NEVER synced!)
  const editedSub = {
    ...initialSave.submission,
    teacherNotes: 'تعديل محلي أثناء تعذر السحابة',
    overriddenClassification: 'تفكير نقدي' as const,
    localUpdatedAt: '2026-11-24T10:05:00.000Z',
  };
  const failedSave = await saveSubmissionToFirestore(editedSub, disabledSyncCtx);
  assert.equal(failedSave.ok, false);
  assert.equal(failedSave.submission.syncState, 'cloud_pending');
  assert.ok(failedSave.error);

  await saveLocalSubmission(failedSave.submission);
  await enqueuePendingSubmissionSync({
    submissionId: editedSub.id,
    action: 'upsert',
    teacherEmail: 'ok2b2@example.ma',
    payload: failedSave.submission,
    queuedAt: '2026-11-24T10:05:00.000Z',
    attempts: 1,
    lastError: failedSave.error,
  });

  // Verify stale cloud read does NOT overwrite newer cloud_pending edit
  const staleCloud = await fetchSubmissionsFromFirestore(okSyncCtx, [sid]);
  const pendingQueue = await getPendingSubmissionSyncs();
  const localSubs = await getLocalSubmissions('ok2b2@example.ma', [sid]);
  assert.equal(pendingQueue.length, 1);

  const mergedBeforeRecovery = mergeSubmissionsPreferringPending(staleCloud, localSubs, pendingQueue, {
    pruneMissingSyncedFromCloud: true,
  });
  assert.equal(mergedBeforeRecovery.length, 1);
  assert.equal(mergedBeforeRecovery[0].syncState, 'cloud_pending');
  assert.equal(mergedBeforeRecovery[0].teacherNotes, 'تعديل محلي أثناء تعذر السحابة');
  assert.equal(mergedBeforeRecovery[0].overriddenClassification, 'تفكير نقدي');

  // Pending delete also hides doc during merge until delete completes
  await enqueuePendingSubmissionSync({
    submissionId: editedSub.id,
    action: 'delete',
    teacherEmail: 'ok2b2@example.ma',
    queuedAt: '2026-11-24T10:06:00.000Z',
    attempts: 1,
  });
  const mergedWhileDeletePending = mergeSubmissionsPreferringPending(
    staleCloud,
    localSubs,
    await getPendingSubmissionSyncs(),
    { pruneMissingSyncedFromCloud: true }
  );
  assert.equal(mergedWhileDeletePending.length, 0);

  // Restore upsert and recover cleanly with okSyncCtx -> turns synced & clears queue
  await enqueuePendingSubmissionSync(pendingQueue[0]);
  const recoveredSave = await saveSubmissionToFirestore(pendingQueue[0].payload!, okSyncCtx);
  assert.equal(recoveredSave.ok, true);
  assert.equal(recoveredSave.submission.syncState, 'synced');
  await removePendingSubmissionSync(editedSub.id);
  await saveLocalSubmission(recoveredSave.submission);

  assert.equal((await getPendingSubmissionSyncs()).length, 0);
  const cloudAfterRecovery = await fetchSubmissionsFromFirestore(okSyncCtx, [sid]);
  assert.equal(cloudAfterRecovery[0].teacherNotes, 'تعديل محلي أثناء تعذر السحابة');
  assert.equal(cloudAfterRecovery[0].overriddenClassification, 'تفكير نقدي');
});
