/**
 * Phase C1.3 Unit, Static-Rule & Mock-Route Verification Suite
 *
 * IMPORTANT: These tests are pure Node/mock/static assertions and do NOT run
 * the Firebase Firestore Emulator (this container has NO Java runtime).
 * Firestore Emulator execution of tests/firestore.rules.test.ts MUST be run
 * externally with Java installed before deploying DRAFT_firestore.rules.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  buildViolationQueueKey,
  getPendingViolationEvents,
  enqueuePendingViolationEvent,
  removePendingViolationEvent,
} from '../src/lib/localStore';
import {
  signAnalysisEnvelope,
  verifyAnalysisEnvelope,
  JtiReplayCache,
} from '../src/server/canonicalSigning';

const DRAFT_RULES_PATH = path.join(process.cwd(), 'DRAFT_firestore.rules');
const PUBLISHED_RULES_PATH = path.join(process.cwd(), 'firestore.rules');
const FIREBASE_TS_PATH = path.join(process.cwd(), 'src/lib/firebase.ts');
const FIRESTORE_SYNC_PATH = path.join(process.cwd(), 'src/lib/firestoreSync.ts');
const STUDENT_FORM_PATH = path.join(process.cwd(), 'src/components/StudentForm.tsx');
const SERVER_TS_PATH = path.join(process.cwd(), 'server.ts');

const draftRules = fs.readFileSync(DRAFT_RULES_PATH, 'utf8');
const publishedRules = fs.readFileSync(PUBLISHED_RULES_PATH, 'utf8');
const firebaseTs = fs.readFileSync(FIREBASE_TS_PATH, 'utf8');
const firestoreSyncTs = fs.readFileSync(FIRESTORE_SYNC_PATH, 'utf8');
const studentFormTs = fs.readFileSync(STUDENT_FORM_PATH, 'utf8');
const serverTs = fs.readFileSync(SERVER_TS_PATH, 'utf8');

// Helper: extract a match block's body from rules text (rough static audit helper)
function extractSection(source: string, marker: string, maxLen = 2200): string {
  const idx = source.indexOf(marker);
  assert.ok(idx !== -1, `Expected marker in DRAFT_firestore.rules: ${marker}`);
  return source.slice(idx, idx + maxLen);
}

// Scenario 1: Unauthenticated writes removed from presence, violationEvents, submissions
test('C1.3 [1] DRAFT_firestore.rules removes ALL request.auth == null write branches on student paths', () => {
  const stripComments = (text: string) => text.replace(/\/\/[^\n]*/g, '');
  const presenceBlock = stripComments(extractSection(draftRules, 'match /presence/{studentAuthUid}', 2200));
  const violationBlock = stripComments(extractSection(draftRules, 'match /violationEvents/{eventId}', 3200));
  const submissionsBlock = stripComments(extractSection(draftRules, 'match /submissions/{submissionId}', 6500));

  assert.equal(/request\.auth\s*==\s*null/.test(presenceBlock), false, 'presence must not allow null auth');
  assert.equal(/request\.auth\s*==\s*null/.test(violationBlock), false, 'violationEvents must not allow null auth');
  assert.equal(/request\.auth\s*==\s*null/.test(submissionsBlock), false, 'submissions must not allow null auth');

  assert.match(presenceBlock, /isStudentAnon\(\)/);
  assert.match(violationBlock, /isStudentAnon\(\)/);
  assert.match(submissionsBlock, /isSignedIn\(\)/);
  assert.match(submissionsBlock, /isStudentAnon\(\)/);

  // Published firestore.rules MUST remain untouched (still differs from DRAFT)
  assert.notEqual(draftRules, publishedRules);
});

// Scenario 2: Anonymous Auth isolation between studentApp and default teacher app
test('C1.3 [2] Firebase studentApp/studentAuth/studentDb stay strictly isolated from teacher app/auth/db', () => {
  assert.match(firebaseTs, /initializeApp\(firebaseConfig,\s*'philoscan-student'\)/);
  assert.match(firebaseTs, /export const studentDb = getFirestore\(studentApp,\s*databaseId\)/);
  assert.match(firebaseTs, /export const studentAuth = getAuth\(studentApp\)/);
  assert.match(firebaseTs, /export function isStudentAnonymousAuthUnavailable\(\)/);
  assert.match(firebaseTs, /signInAnonymously\(studentAuth\)/);
  assert.match(firebaseTs, /await signOut\(studentAuth\)/);
});

// Scenario 3: Client NEVER sends guestUid to POST /api/student-session
test('C1.3 [3] firebase.ts does not transmit client-generated guestUid to /api/student-session', () => {
  const start = firebaseTs.indexOf('async function getOrIssueStudentGuestToken');
  const end = firebaseTs.indexOf('export async function getStudentRequestHeaders');
  assert.ok(start !== -1 && end !== -1);
  const fnBody = firebaseTs.slice(start, end);

  assert.equal(/body:\s*JSON\.stringify\(\{[^}]*guestUid/.test(fnBody), false, 'must not send guestUid');
  assert.match(fnBody, /sessionId:\s*cleanSessionId/);
  assert.match(fnBody, /GUEST_STUDENT_UID_RE\.test\(issuedUid\)/);
});

// Scenario 4: Server guest token carries purpose claim and rejects client guestUid spoofing
test('C1.3 [4] server.ts enforces purpose claim, session binding, expiry, and rejects client guestUid', () => {
  assert.match(serverTs, /const STUDENT_GUEST_TOKEN_PURPOSE = 'student_guest_session'/);
  assert.match(serverTs, /decoded\.purpose !== STUDENT_GUEST_TOKEN_PURPOSE/);
  assert.match(serverTs, /req\.body\?\.guestUid !== undefined && String\(req\.body\.guestUid\)\.trim\(\) !== ''/);
  assert.match(serverTs, /const guestUid = `stu_g_\$\{crypto\.randomBytes\(12\)\.toString\('hex'\)\}`/);
});

// Scenario 5: Server blocks production JSON persistence for student guest submissions
test('C1.3 [5] server.ts blocks persisting student submissions to data/submissions.json in production', () => {
  const start = serverTs.indexOf('const handlePostSubmission = async');
  const fnBody = serverTs.slice(start, start + 1000);
  assert.match(fnBody, /if \(isProductionRuntime && req\.studentActor && !req\.authActor\)/);
  assert.match(fnBody, /PRODUCTION_JSON_PERSISTENCE_DISABLED/);
});

// Scenario 6: Heartbeat verifies active publicSessions/{id} and rejects cross-session guest tokens
test('C1.3 [6] server.ts heartbeat validates active publicSessions and blocks cross-session guest reuse', () => {
  const start = serverTs.indexOf("'/api/sessions/:id/monitoring/heartbeat'");
  const body = serverTs.slice(start, start + 2200);
  assert.match(body, /req\.studentActor\?\.isGuestSession && req\.studentActor\.sessionId !== sessionId/);
  assert.match(body, /fetchDoc\(\s*`publicSessions\/\$\{sessionId\}`/);
  assert.match(body, /if \(isProductionRuntime\)/);
});

// Scenario 7: enrich-ai verifies session ownership strictly via Firestore (no local sessions.json proof)
test('C1.3 [7] server.ts enrich-ai verifies ownership via Firestore instead of local sessions.json', () => {
  const start = serverTs.indexOf("'/api/submissions/enrich-ai'");
  const body = serverTs.slice(start, start + 1600);
  assert.equal(/loadSessions\(\)/.test(body), false, 'enrich-ai must not trust local sessions.json for ownership');
  assert.match(body, /fetchDoc\(`sessions\/\$\{targetSessionId\}`, idToken\)/);
  assert.match(body, /isActorOwnerOfRecord\(actor, sessRes\.data\)/);
});

// Scenario 8: Student Firestore sync strictly requires Firebase Anonymous Auth
test('C1.3 [8] firestoreSync.ts refuses unauthenticated writes to presence, violationEvents, and submissions', () => {
  const presenceStart = firestoreSyncTs.indexOf('export async function syncStudentPresenceToFirestore');
  const presenceBody = firestoreSyncTs.slice(presenceStart, presenceStart + 700);
  assert.match(presenceBody, /if \(!identity\.isFirebaseAnon \|\| !identity\.uid\) return false/);

  const violStart = firestoreSyncTs.indexOf('export async function recordStructuredViolationEventInFirestore');
  const violBody = firestoreSyncTs.slice(violStart, violStart + 1200);
  assert.match(violBody, /if \(!identity\.isFirebaseAnon \|\| !identity\.uid\)/);

  const subStart = firestoreSyncTs.indexOf('export async function createStudentSubmissionInFirestore');
  const subBody = firestoreSyncTs.slice(subStart, subStart + 1600);
  assert.match(subBody, /errorCode:\s*'anonymous-auth-unavailable'/);
  assert.equal(/isValidGuestStudentUid\(submission\.studentAuthUid\)/.test(subBody), false);
});

// Scenario 9: Violation queue keys include studentAuthUid and prevent cross-student leakage on shared devices
test('C1.3 [9] localStore violation queue strictly isolates queued events by studentAuthUid', async () => {
  const mem = new Map<string, string>();
  const prevLs = (globalThis as any).localStorage;
  (globalThis as any).localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, String(v)); },
    removeItem: (k: string) => { mem.delete(k); },
    clear: () => { mem.clear(); },
    key: (i: number) => Array.from(mem.keys())[i] ?? null,
    get length() { return mem.size; },
  };
  try {
    const keyA = buildViolationQueueKey('sess_1', 'anon_a', 1);
    const keyB = buildViolationQueueKey('sess_1', 'anon_b', 1);
    assert.equal(keyA, 'SESS_1::anon_a::1');
    assert.equal(keyB, 'SESS_1::anon_b::1');
    assert.notEqual(keyA, keyB);

    const baseEvent = {
      type: 'tab_switch' as const,
      category: 'focus' as const,
      status: 'observed' as const,
      outcome: 'logged' as const,
      summary: 'خروج مؤقت من النافذة',
      clientOccurredAt: new Date().toISOString(),
    };

    await enqueuePendingViolationEvent({
      queueKey: keyA,
      sessionId: 'SESS_1',
      studentAuthUid: 'anon_a',
      seq: 1,
      event: baseEvent,
      queuedAt: baseEvent.clientOccurredAt,
      attempts: 1,
    });
    await enqueuePendingViolationEvent({
      queueKey: keyB,
      sessionId: 'SESS_1',
      studentAuthUid: 'anon_b',
      seq: 1,
      event: baseEvent,
      queuedAt: baseEvent.clientOccurredAt,
      attempts: 1,
    });
    await enqueuePendingViolationEvent({
      queueKey: 'SESS_1::1',
      sessionId: 'SESS_1',
      seq: 1,
      event: baseEvent,
      queuedAt: baseEvent.clientOccurredAt,
      attempts: 1,
    });

    const forA = await getPendingViolationEvents('SESS_1', 'anon_a');
    const forB = await getPendingViolationEvents('SESS_1', 'anon_b');
    const all = await getPendingViolationEvents('SESS_1');

    assert.equal(forA.length, 1);
    assert.equal(forA[0].studentAuthUid, 'anon_a');
    assert.equal(forB.length, 1);
    assert.equal(forB[0].studentAuthUid, 'anon_b');
    assert.equal(all.length, 3);

    await removePendingViolationEvent(keyA);
    await removePendingViolationEvent(keyB);
    await removePendingViolationEvent('SESS_1::1');
  } finally {
    if (prevLs === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = prevLs;
  }
});

// Scenario 10: StudentForm warns on rotation if unsynced violation events remain and uses identity epoch guard
test('C1.3 [10] StudentForm preserves unsynced events across rotation and guards async submission races', () => {
  assert.match(studentFormTs, /buildViolationQueueKey\(sessionId, studentAuthUid \|\| 'unbound', seq\)/);
  assert.match(studentFormTs, /studentIdentityEpochRef\.current \+= 1/);
  assert.match(studentFormTs, /if \(submitEpoch !== studentIdentityEpochRef\.current\)/);
  assert.match(studentFormTs, /if \(activeSession\.ownerRef && isStudentAnonymousAuthUnavailable\(\)\)/);
  assert.match(studentFormTs, /أحداث مراقبة غير مزامَنة محفوظة ومعزولة تحت هوية التلميذ السابق دون حذفها/);
});

// Scenario 11: Cryptographic signedEnvelope verification rejects tampering, wrong UID, wrong session, and replay
test('C1.3 [11] verifyAnalysisEnvelope enforces HMAC-SHA256, hashes, UID/session binding, and jti replay protection', () => {
  const secret = crypto.randomBytes(32).toString('hex');
  const replayCache = new JtiReplayCache();
  const answers = { q1: 'الفلسفة سؤال نقدي مستمر.' };
  const analysis = { classification: 'تفكير نقدي', score: 82 };
  const nowMs = Date.now();

  const env = signAnalysisEnvelope({
    submissionId: 'SESSX_anon_stu_1',
    sessionId: 'SESSX',
    studentAuthUid: 'anon_stu_1',
    answers,
    analysis,
    analysisOrigin: 'heuristic',
    signedAt: new Date(nowMs).toISOString(),
    secret,
  });

  // Valid envelope passes
  const ok = verifyAnalysisEnvelope({
    envelope: env,
    submissionId: 'SESSX_anon_stu_1',
    sessionId: 'SESSX',
    studentAuthUid: 'anon_stu_1',
    answers,
    analysis,
    consumeReplayNonce: true,
    replayCache,
    nowMs,
    secret,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.signatureIntegrity, 'valid');

  // Replayed jti fails
  const replay = verifyAnalysisEnvelope({
    envelope: env,
    submissionId: 'SESSX_anon_stu_1',
    sessionId: 'SESSX',
    studentAuthUid: 'anon_stu_1',
    answers,
    analysis,
    consumeReplayNonce: true,
    replayCache,
    nowMs,
    secret,
  });
  assert.equal(replay.valid, false);
  assert.equal(replay.signatureIntegrity, 'replayed');

  // Tampered analysis hash fails
  const tamperedAnalysis = verifyAnalysisEnvelope({
    envelope: env,
    submissionId: 'SESSX_anon_stu_1',
    sessionId: 'SESSX',
    studentAuthUid: 'anon_stu_1',
    answers,
    analysis: { classification: 'مزور', score: 100 },
    replayCache: new JtiReplayCache(),
    nowMs,
    secret,
  });
  assert.equal(tamperedAnalysis.valid, false);
  assert.equal(tamperedAnalysis.signatureIntegrity, 'tampered');

  // Tampered HMAC matching regex shape (64 hex chars) MUST fail
  const fakeShapeEnv = { ...env, hmac: 'f'.repeat(64) };
  const badHmac = verifyAnalysisEnvelope({
    envelope: fakeShapeEnv,
    submissionId: 'SESSX_anon_stu_1',
    sessionId: 'SESSX',
    studentAuthUid: 'anon_stu_1',
    answers,
    analysis,
    replayCache: new JtiReplayCache(),
    nowMs,
    secret,
  });
  assert.equal(badHmac.valid, false);
  assert.equal(badHmac.signatureIntegrity, 'invalid');

  // Wrong studentAuthUid fails
  const wrongUid = verifyAnalysisEnvelope({
    envelope: env,
    submissionId: 'SESSX_other_uid',
    sessionId: 'SESSX',
    studentAuthUid: 'other_uid',
    answers,
    analysis,
    replayCache: new JtiReplayCache(),
    nowMs,
    secret,
  });
  assert.equal(wrongUid.valid, false);
  assert.equal(wrongUid.signatureIntegrity, 'tampered');
});

// Scenario 12: DRAFT_firestore.rules retains C1.2 protections & blocks client-set trustedAnalysis/analysisStatus
test('C1.3 [12] DRAFT_firestore.rules preserves C1.2 hardening and blocks client-set server-trust fields', () => {
  const statsBlock = extractSection(draftRules, 'match /stats/{statId}', 280);
  const orphansBlock = extractSection(draftRules, 'match /migrationOrphans/{orphanId}', 240);
  assert.match(statsBlock, /allow create, update, delete:\s*if false;/);
  assert.match(orphansBlock, /allow read, write:\s*if false;/);
  assert.match(draftRules, /allow delete:\s*if false;/);
  assert.match(draftRules, /phillofikr@gmail\.com/);
  assert.match(draftRules, /!\('trustedAnalysis' in data\)/);
  assert.match(draftRules, /!\('analysisStatus' in data\)/);
});

// Scenario 13: UI never displays unverified analysis as cryptographically verified
test('C1.3 [13] TeacherDashboard and AnalyticalReport require explicit verify-analysis before showing valid badge', () => {
  const teacherDash = fs.readFileSync(path.join(process.cwd(), 'src/components/TeacherDashboard.tsx'), 'utf8');
  const analyticalReport = fs.readFileSync(path.join(process.cwd(), 'src/components/AnalyticalReport.tsx'), 'utf8');

  assert.match(teacherDash, /verify-analysis/);
  assert.match(teacherDash, /studentVerificationMap\[selectedStudent\.id\]\.valid/);
  assert.match(analyticalReport, /verify-analysis/);
  assert.match(analyticalReport, /resolveSubmissionVerificationStatus\(sub,\s*effectiveVerificationMap\)/);
  assert.match(analyticalReport, /getVerificationStatusLabelAr\(rowStatus\)/);
});

// Phase C1.3.1: Explicit identity-binding & forged authoritative field checks
test('C1.3.1 [14] DRAFT_firestore.rules strictly binds violationEvents eventId/studentAuthUid and blocks forged signatureIntegrity', () => {
  const violationBlock = extractSection(draftRules, 'match /violationEvents/{eventId}', 4200);
  assert.match(violationBlock, /eventId == \(expectedUid \+ '_' \+ string\(data\.seq\)\)/);
  assert.match(violationBlock, /data\.studentAuthUid == expectedUid/);
  assert.match(violationBlock, /data\.sessionId == sessionId/);
  assert.match(violationBlock, /\(!\('eventId' in data\) \|\| data\.eventId == eventId\)/);
  assert.match(violationBlock, /isValidViolationEvent\(incoming\(\), request\.auth\.uid\)/);
  assert.match(violationBlock, /allow update:\s*if false;/);

  const submissionsBlock = extractSection(draftRules, 'match /submissions/{submissionId}', 6500);
  assert.match(submissionsBlock, /submissionId == \(incoming\(\)\.sessionId \+ '_' \+ request\.auth\.uid\)/);
  assert.match(submissionsBlock, /incoming\(\)\.studentAuthUid == request\.auth\.uid/);
  assert.match(submissionsBlock, /!\('trustedAnalysis' in data\)/);
  assert.match(submissionsBlock, /!\('analysisStatus' in data\)/);
  assert.match(submissionsBlock, /!\('signatureIntegrity' in data\)/);
  assert.match(submissionsBlock, /!\('signatureIntegrity' in incoming\(\)\)/);
  assert.match(submissionsBlock, /!\('syncState' in data\)/);
  assert.match(submissionsBlock, /!\('teacherId' in incoming\(\)\)/);
  assert.match(submissionsBlock, /!\('teacherEmail' in incoming\(\)\)/);
});

test('C1.3.1 [15] Spoofed UID, mismatched eventId, and mismatched submission docId are rejected by rule predicates (static logic model)', () => {
  // Pure JS mirror of the DRAFT_firestore.rules identity predicates for Student A -> Student B attacks
  const allowViolationCreate = (authUid: string, isAnon: boolean, sessionId: string, eventId: string, data: any) =>
    Boolean(
      isAnon &&
        authUid &&
        Number.isInteger(data.seq) &&
        data.seq >= 1 &&
        data.seq <= 50 &&
        eventId === `${authUid}_${data.seq}` &&
        (!('eventId' in data) || data.eventId === eventId) &&
        data.studentAuthUid === authUid &&
        data.sessionId === sessionId
    );

  const allowSubmissionCreate = (authUid: string, isAnon: boolean, submissionId: string, data: any) =>
    Boolean(
      isAnon &&
        authUid &&
        submissionId === `${data.sessionId}_${authUid}` &&
        (!('id' in data) || data.id === submissionId) &&
        data.studentAuthUid === authUid &&
        !('signatureIntegrity' in data) &&
        !('trustedAnalysis' in data) &&
        !('analysisStatus' in data) &&
        !('teacherId' in data) &&
        !('teacherEmail' in data)
    );

  // Valid Anonymous Auth UID succeeds
  assert.equal(
    allowViolationCreate('anon_A', true, 'SESS1', 'anon_A_1', { seq: 1, studentAuthUid: 'anon_A', sessionId: 'SESS1' }),
    true
  );
  assert.equal(
    allowSubmissionCreate('anon_A', true, 'SESS1_anon_A', { id: 'SESS1_anon_A', studentAuthUid: 'anon_A', sessionId: 'SESS1' }),
    true
  );

  // Attacks: Student A spoofing Student B UID / forged eventId / mismatched docId / forged signatureIntegrity
  assert.equal(
    allowViolationCreate('anon_A', true, 'SESS1', 'anon_B_1', { seq: 1, studentAuthUid: 'anon_B', sessionId: 'SESS1' }),
    false
  );
  assert.equal(
    allowViolationCreate('anon_A', true, 'SESS1', 'anon_A_1', { seq: 1, studentAuthUid: 'anon_B', sessionId: 'SESS1' }),
    false
  );
  assert.equal(
    allowViolationCreate('anon_A', true, 'SESS1', 'fake_anon_A_1', { seq: 1, studentAuthUid: 'anon_A', sessionId: 'SESS1' }),
    false
  );
  assert.equal(
    allowSubmissionCreate('anon_A', true, 'SESS1_anon_B', { id: 'SESS1_anon_B', studentAuthUid: 'anon_A', sessionId: 'SESS1' }),
    false
  );
  assert.equal(
    allowSubmissionCreate('anon_A', true, 'SESS1_anon_A', { id: 'SESS1_anon_A', studentAuthUid: 'anon_B', sessionId: 'SESS1' }),
    false
  );
  assert.equal(
    allowSubmissionCreate('anon_A', true, 'SESS1_anon_A', {
      id: 'SESS1_anon_A',
      studentAuthUid: 'anon_A',
      sessionId: 'SESS1',
      signatureIntegrity: 'valid',
    }),
    false
  );
});
