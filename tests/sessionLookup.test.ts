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
  buildSessionCodeCandidates,
  extractSessionIdFromUrl,
  normalizeSessionCodeInput,
} from '../src/lib/sessionCode.ts';

// Isolated temp data dir BEFORE importing server.ts (leave sessions.json absent initially so INITIAL_SEED_SESSIONS loads)
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'philoscan-session-lookup-'));
process.env.PHILOSCAN_DISABLE_AUTO_LISTEN = '1';
process.env.PHILOSCAN_DATA_DIR = tempDataDir;
process.env.ADMIN_SECRET_KEY = 'TestAdminSecretKeyValue_Strict_123456';
process.env.ANALYSIS_HMAC_SECRET = 'TestAnalysisHmacSecret_Strict_123456789';

const { app, setSecurityTestHooks, resetSecurityTestHooks } = await import('../server.ts');
const {
  fetchPublicSessionViaFirestoreRest,
  fetchSessionFromFirestore,
  repairUnpublishedSessionsInFirestore,
  saveSessionToFirestore,
} = await import('../src/lib/firestoreSync');
const {
  getStudentSessionLookupErrorMessage,
  resolveStudentSessionLookup,
} = await import('../src/components/StudentForm');

let server: http.Server;
let baseUrl = '';

const TEACHER_TOKEN = 'header.payload.lookupTeacher';
const OTHER_TEACHER_TOKEN = 'header.payload.otherLookupTeacher';
const VALID_APPCHECK = 'valid.appcheck.jwt';

const CLOUD_SESSIONS: Record<string, Record<string, any>> = {
  'publicSessions/PS-CLOUD1': {
    sessionId: 'PS-CLOUD1',
    ownerRef: 'own_abcdef0123456789abcdef0123456789',
    teacherId: 'secret_teacher_uid_must_not_leak',
    teacherEmail: 'secret@teacher.ma',
    title: 'جلسة سحابية صرفة',
    institution: 'ثانوية الفارابي',
    level: 'الأولى باكالوريا',
    stream: 'العلوم التجريبية',
    classNumber: '2',
    province: 'مراكش',
    isActive: true,
    isFrozen: false,
    supervisedMode: true,
    formId: 'official-perceptions',
    formTitle: 'تشخيص التصورات حول الفلسفة',
    createdAt: '2026-12-01T10:00:00.000Z',
  },
  'publicSessions/PS-FROZEN1': {
    sessionId: 'PS-FROZEN1',
    ownerRef: 'own_fedcba9876543210fedcba9876543210',
    title: 'جلسة مجمدة بدون حقل isFrozen الصريح',
    institution: 'ثانوية المعرفة',
    level: 'جذع مشترك',
    stream: 'الآداب',
    classNumber: '1',
    province: 'الرباط',
    isActive: false,
    supervisedMode: true,
    formId: 'official-perceptions',
    formTitle: 'تشخيص التصورات حول الفلسفة',
    createdAt: '2026-12-01T10:00:00.000Z',
  },
};

test.before(async () => {
  setSecurityTestHooks({
    verifyIdToken: async (token: string) => {
      const nowSec = Math.floor(Date.now() / 1000);
      if (token === TEACHER_TOKEN) {
        return {
          uid: 'lookup_teacher_1',
          email: 'lookup.teacher1@example.ma',
          emailVerified: true,
          signInProvider: 'google.com',
          isAnonymous: false,
          authTime: nowSec - 60,
          issuedAt: nowSec - 60,
          expiresAt: nowSec + 3600,
          rawClaims: {},
        };
      }
      if (token === OTHER_TEACHER_TOKEN) {
        return {
          uid: 'lookup_teacher_2',
          email: 'lookup.teacher2@example.ma',
          emailVerified: true,
          signInProvider: 'google.com',
          isAnonymous: false,
          authTime: nowSec - 60,
          issuedAt: nowSec - 60,
          expiresAt: nowSec + 3600,
          rawClaims: {},
        };
      }
      return null;
    },
    verifyAppCheck: async (token?: string) => {
      if (token === VALID_APPCHECK) return { valid: true };
      return { valid: false, reason: 'Invalid App Check token' };
    },
    checkTeacherActive: async (uid: string) => {
      if (uid === 'lookup_teacher_1' || uid === 'lookup_teacher_2') {
        return { exists: true, isDisabled: false, role: 'teacher' };
      }
      return { exists: false, isDisabled: true };
    },
    checkAdminActive: async () => false,
    fetchFirestoreDoc: async (docPath: string) => {
      if (CLOUD_SESSIONS[docPath]) {
        return { ok: true, status: 200, data: CLOUD_SESSIONS[docPath] };
      }
      return { ok: false, status: 404, data: null };
    },
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as any;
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
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

test('Unit: normalizeSessionCodeInput, buildSessionCodeCandidates, and extractSessionIdFromUrl handle all user formats', () => {
  assert.equal(normalizeSessionCodeInput('ps-de7m00'), 'PS-DE7M00');
  assert.equal(normalizeSessionCodeInput('  ps s8tyv8  '), 'PS-S8TYV8');
  assert.equal(normalizeSessionCodeInput('ps_s8tyv8'), 'PS-S8TYV8');
  assert.equal(normalizeSessionCodeInput('PS–S8TYV8'), 'PS-S8TYV8');
  assert.equal(normalizeSessionCodeInput('pss8tyv8'), 'PS-S8TYV8');
  assert.equal(normalizeSessionCodeInput('\u200fPS-DE٧M٠٠\u200e'), 'PS-DE7M00');
  assert.equal(
    normalizeSessionCodeInput('https://philoscan.app/session/ps-s8tyv8/?fbclid=IwAR0123#top'),
    'PS-S8TYV8'
  );
  assert.equal(normalizeSessionCodeInput('/#/session/PS-DE7M00/'), 'PS-DE7M00');

  assert.deepEqual(buildSessionCodeCandidates('s8tyv8'), ['S8TYV8', 'PS-S8TYV8']);
  assert.deepEqual(buildSessionCodeCandidates('PS-DE7M00'), ['PS-DE7M00']);

  assert.equal(extractSessionIdFromUrl('/session/PS-S8TYV8/?utm_source=wa', ''), 'PS-S8TYV8');
  assert.equal(extractSessionIdFromUrl('/', '#/session/ps-de7m00/'), 'PS-DE7M00');
  assert.equal(extractSessionIdFromUrl('/teacher', ''), '');
});

test('Integration: GET /api/sessions/:id resolves seeded PS-DE7M00 and code variants', async () => {
  const res1 = await fetch(`${baseUrl}/api/sessions/PS-DE7M00`);
  assert.equal(res1.status, 200);
  const json1 = await res1.json();
  assert.equal(json1.session.sessionId, 'PS-DE7M00');
  assert.equal(json1.session.isActive, true);
  assert.equal(json1.session.teacherEmail, undefined);
  assert.equal(json1.session.teacherId, undefined);

  // Variant without PS- prefix & lowercase
  const res2 = await fetch(`${baseUrl}/api/sessions/de7m00`);
  assert.equal(res2.status, 200);
  const json2 = await res2.json();
  assert.equal(json2.session.sessionId, 'PS-DE7M00');
});

test('Integration: GET /api/sessions/:id falls back to Firestore publicSessions when absent locally and strips PII', async () => {
  const res = await fetch(`${baseUrl}/api/sessions/ps_cloud1`);
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.session.sessionId, 'PS-CLOUD1');
  assert.equal(json.session.ownerRef, 'own_abcdef0123456789abcdef0123456789');
  assert.equal(json.session.title, 'جلسة سحابية صرفة');
  assert.equal(json.session.teacherId, undefined);
  assert.equal(json.session.teacherEmail, undefined);
});

test('Integration: POST /api/sessions mirrors explicit sessionId/ownerRef, enforces owner on upsert, and blocks hijack (409)', async () => {
  const mirrorOwnerRef = 'own_11112222333344445555666677778888';
  const createRes = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEACHER_TOKEN}`,
    },
    body: JSON.stringify({
      sessionId: 'PS-MIRR01',
      ownerRef: mirrorOwnerRef,
      institution: 'ثانوية الكندي',
      province: 'فاس',
      level: 'جذع مشترك',
      stream: 'العلوم',
      classNumber: '3',
      title: 'جلسة متزامنة',
    }),
  });
  assert.equal(createRes.status, 200);
  const createdJson = await createRes.json();
  assert.equal(createdJson.session.sessionId, 'PS-MIRR01');
  assert.equal(createdJson.session.ownerRef, mirrorOwnerRef);

  // Same owner can mirror/update safely
  const upsertRes = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEACHER_TOKEN}`,
    },
    body: JSON.stringify({
      sessionId: 'PS-MIRR01',
      ownerRef: mirrorOwnerRef,
      institution: 'ثانوية الكندي',
      province: 'فاس',
      level: 'جذع مشترك',
      stream: 'العلوم',
      classNumber: '3',
      title: 'جلسة متزامنة محدثة',
    }),
  });
  assert.equal(upsertRes.status, 200);
  const upsertJson = await upsertRes.json();
  assert.equal(upsertJson.session.title, 'جلسة متزامنة محدثة');

  // Another teacher attempting to claim PS-MIRR01 gets 409 Conflict
  const hijackRes = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${OTHER_TEACHER_TOKEN}`,
    },
    body: JSON.stringify({
      sessionId: 'PS-MIRR01',
      institution: 'ثانوية أخرى',
      province: 'طنجة',
      level: 'جذع مشترك',
      stream: 'الآداب',
      classNumber: '1',
      title: 'محاولة استحواذ',
    }),
  });
  assert.equal(hijackRes.status, 409);

  // Express-only fallback session keeps empty ownerRef so StudentForm submits via /api/student-submit
  const serverOnlyRes = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEACHER_TOKEN}`,
    },
    body: JSON.stringify({
      sessionId: 'PS-SRV001',
      ownerRef: '',
      institution: 'ثانوية الكندي',
      province: 'فاس',
      level: 'جذع مشترك',
      stream: 'العلوم',
      classNumber: '4',
      title: 'جلسة خادم احتياطية',
    }),
  });
  assert.equal(serverOnlyRes.status, 200);
  const serverOnlyJson = await serverOnlyRes.json();
  assert.equal(serverOnlyJson.session.sessionId, 'PS-SRV001');
  assert.equal(serverOnlyJson.session.ownerRef, '');
});

test('Integration: Student can issue guest token and submit on seeded PS-DE7M00 via analyze-public or student-submit', async () => {
  const tokenRes = await fetch(`${baseUrl}/api/student-session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-firebase-appcheck': VALID_APPCHECK,
    },
    body: JSON.stringify({ sessionId: 'ps de7m00' }),
  });
  assert.equal(tokenRes.status, 200);
  const tokenJson = await tokenRes.json();
  assert.equal(tokenJson.sessionId, 'PS-DE7M00');
  assert.ok(tokenJson.token);

  // analyze-public falls back to localSessions when Firestore returns 404 for PS-DE7M00
  const analyzeRes = await fetch(`${baseUrl}/api/submissions/analyze-public`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tokenJson.token}`,
      'x-firebase-appcheck': VALID_APPCHECK,
    },
    body: JSON.stringify({
      sessionId: 'PS-DE7M00',
      answers: {
        philosophyMeaning: 'الفلسفة تفكير نقدي في القضايا الإنسانية',
        feelingWhenHearing: 'فضول',
      },
    }),
  });
  assert.equal(analyzeRes.status, 200);
  const analyzeJson = await analyzeRes.json();
  assert.equal(analyzeJson.sessionId, 'PS-DE7M00');
  assert.ok(analyzeJson.signedEnvelope);

  // /api/student-submit accepts submission on seeded PS-DE7M00
  const submitRes = await fetch(`${baseUrl}/api/student-submit`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tokenJson.token}`,
      'x-firebase-appcheck': VALID_APPCHECK,
    },
    body: JSON.stringify({
      studentName: 'تلميذ تجريبي',
      sessionId: 'PS-DE7M00',
      answers: {
        philosophyMeaning: 'الفلسفة بحث عن الحقيقة بالعقل',
        feelingWhenHearing: 'فضول',
      },
    }),
  });
  assert.equal(submitRes.status, 200);
  const submitJson = await submitRes.json();
  assert.equal(submitJson.success, true);
  assert.equal(submitJson.submission.sessionId, 'PS-DE7M00');
});

test('Integration: Express GET/POST handles frozen Firestore sessions and mirrors legacy sessions with sparse metadata', async () => {
  const frozenRes = await fetch(`${baseUrl}/api/sessions/PS-FROZEN1`);
  assert.equal(frozenRes.status, 200);
  const frozenJson = await frozenRes.json();
  assert.equal(frozenJson.session.isActive, false);
  assert.equal(frozenJson.session.isFrozen, true);

  const sparseMirrorRes = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEACHER_TOKEN}`,
    },
    body: JSON.stringify({
      sessionId: 'PS-LEGACY9',
      ownerRef: 'own_22223333444455556666777788889999',
      title: 'جلسة قديمة بحقول ناقصة',
      institution: '',
      province: '',
      level: '',
      stream: '',
      classNumber: '',
    }),
  });
  assert.equal(sparseMirrorRes.status, 200);
  const sparseJson = await sparseMirrorRes.json();
  assert.equal(sparseJson.session.sessionId, 'PS-LEGACY9');
  assert.ok(sparseJson.session.institution);
  assert.ok(sparseJson.session.province);

  const lookupMirrored = await fetch(`${baseUrl}/api/sessions/PS-LEGACY9`);
  assert.equal(lookupMirrored.status, 200);
});

test('Unit: saveSessionToFirestore & repairUnpublishedSessionsInFirestore normalize legacy docs and publish PII-free publicSessions', async () => {
  const docStore = new Map<string, Record<string, any>>();
  docStore.set('sessions/PS-OLD001', {
    sessionId: 'PS-OLD001',
    teacherId: 'tch_legacy_uid',
    teacherEmail: 'legacy.teacher@example.ma',
    teacherName: 'deprecated_name',
    syncState: 'synced',
    cloudSyncedAt: '2026-10-01T10:00:00.000Z',
    isFrozen: false,
    title: 'جلسة من الجيل السابق',
    institution: 'ثانوية ابن سيناء',
    province: 'مكناس',
    level: 'الثانية باكالوريا',
    stream: 'العلوم الإنسانية',
    classNumber: '2',
    isActive: true,
    supervisedMode: true,
  });

  const makeRef = (_db: any, col: string, id: string) => ({ path: `${col}/${id}`, col, id });
  const ops: any = {
    doc: makeRef,
    serverTimestamp: () => 'SERVER_TS',
    getDoc: async (ref: any) => {
      const data = docStore.get(ref.path);
      return {
        exists: () => Boolean(data),
        data: () => (data ? { ...data } : undefined),
      };
    },
    writeBatch: () => {
      const pendingOps: Array<() => void> = [];
      return {
        set: (ref: any, data: Record<string, any>) => {
          pendingOps.push(() => {
            docStore.set(ref.path, { ...data });
          });
        },
        update: (ref: any, data: Record<string, any>) => {
          pendingOps.push(() => {
            const cur = docStore.get(ref.path) || {};
            docStore.set(ref.path, { ...cur, ...data });
          });
        },
        commit: async () => {
          for (const fn of pendingOps) fn();
        },
      };
    },
  };

  const ctx: any = {
    db: {},
    studentDb: {},
    uid: 'tch_legacy_uid',
    email: 'legacy.teacher@example.ma',
    ops,
  };

  const repairOut = await repairUnpublishedSessionsInFirestore(
    [
      {
        sessionId: 'PS-OLD001',
        teacherId: 'tch_legacy_uid',
        teacherEmail: 'legacy.teacher@example.ma',
        title: 'جلسة من الجيل السابق',
        institution: 'ثانوية ابن سيناء',
        province: 'مكناس',
        level: 'الثانية باكالوريا',
        stream: 'العلوم الإنسانية',
        classNumber: '2',
        createdAt: '2026-10-01T10:00:00.000Z',
        isActive: true,
        isFrozen: false,
        supervisedMode: true,
      } as any,
    ],
    ctx
  );

  assert.deepEqual(repairOut.repairedIds, ['PS-OLD001']);
  assert.deepEqual(repairOut.failedIds, []);
  assert.equal(repairOut.sessions[0].syncState, 'synced');
  assert.match(String(repairOut.sessions[0].ownerRef), /^own_[a-f0-9]{32}$/);

  const privDoc = docStore.get('sessions/PS-OLD001')!;
  const pubDoc = docStore.get('publicSessions/PS-OLD001')!;
  const linkDoc = docStore.get(`ownerLinks/${privDoc.ownerRef}`)!;

  // Deprecated legacy fields must be stripped from private doc
  assert.equal(privDoc.teacherName, undefined);
  assert.equal(privDoc.syncState, undefined);
  assert.equal(privDoc.cloudSyncedAt, undefined);
  assert.equal(privDoc.isFrozen, undefined);
  assert.equal(privDoc.class, '2');

  // publicSessions must exist with strict zero-PII
  assert.equal(pubDoc.sessionId, 'PS-OLD001');
  assert.equal(pubDoc.ownerRef, privDoc.ownerRef);
  assert.equal(pubDoc.teacherId, undefined);
  assert.equal(pubDoc.teacherEmail, undefined);
  assert.equal(pubDoc.customWeights, undefined);
  assert.equal(linkDoc.sessionId, 'PS-OLD001');

  // Re-running repair when already clean should be a no-op
  const secondPass = await repairUnpublishedSessionsInFirestore(repairOut.sessions, ctx);
  assert.deepEqual(secondPass.repairedIds, []);
});

test('Unit: fetchSessionFromFirestore invokes REST fallback even when SDK getDoc returns negative miss', async () => {
  let restCalledWith = '';
  const ops: any = {
    doc: (_db: any, col: string, id: string) => ({ path: `${col}/${id}` }),
    getDoc: async () => ({
      exists: () => false,
      data: () => undefined,
    }),
  };

  const resolved = await fetchSessionFromFirestore('ps-rest01', {
    db: {},
    studentDb: {},
    uid: null,
    ops,
    fetchPublicRest: async (cleanId: string) => {
      restCalledWith = cleanId;
      return {
        sessionId: cleanId,
        ownerRef: 'own_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        teacherId: '',
        teacherEmail: '',
        title: 'جلسة مسترجعة عبر REST',
        institution: 'ثانوية الفارابي',
        level: 'جذع مشترك',
        stream: 'العلوم',
        classNumber: '1',
        province: 'طنجة',
        createdAt: '2026-12-01T00:00:00.000Z',
        isActive: true,
        isFrozen: false,
        supervisedMode: true,
        syncState: 'synced',
      };
    },
  });

  assert.equal(restCalledWith, 'PS-REST01');
  assert.equal(resolved.ok, true);
  assert.ok(resolved.session);
  assert.equal(resolved.session!.sessionId, 'PS-REST01');
  assert.equal(resolved.session!.syncState, 'synced');
  assert.equal(resolved.session!.isFrozen, false);
});

test('Unit: fetchPublicSessionViaFirestoreRest preserves original Firestore error codes (not-found, permission-denied, unavailable, failed-precondition) and succeeds on valid doc', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const cases: Array<{
      code: string;
      httpStatus: number;
      restStatus: string;
      message: string;
    }> = [
      { code: 'not-found', httpStatus: 404, restStatus: 'NOT_FOUND', message: 'Document not found' },
      {
        code: 'permission-denied',
        httpStatus: 403,
        restStatus: 'PERMISSION_DENIED',
        message: 'Missing or insufficient permissions.',
      },
      {
        code: 'unavailable',
        httpStatus: 503,
        restStatus: 'UNAVAILABLE',
        message: 'Service temporarily unavailable',
      },
      {
        code: 'failed-precondition',
        httpStatus: 400,
        restStatus: 'FAILED_PRECONDITION',
        message: 'Precondition check failed',
      },
    ];

    for (const c of cases) {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            error: { code: c.httpStatus, message: c.message, status: c.restStatus },
          }),
          { status: c.httpStatus, headers: { 'Content-Type': 'application/json' } }
        )) as any;

      const res = await fetchPublicSessionViaFirestoreRest('PS-ERR01');
      assert.equal(res.ok, false);
      assert.equal(res.session, null);
      assert.equal(res.errorCode, c.code);
      assert.equal(res.httpStatus, c.httpStatus);
      assert.equal(res.source, 'firestore-rest');
    }

    // Network failure -> unavailable
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as any;
    const networkErrRes = await fetchPublicSessionViaFirestoreRest('PS-NET01');
    assert.equal(networkErrRes.ok, false);
    assert.equal(networkErrRes.session, null);
    assert.equal(networkErrRes.errorCode, 'unavailable');

    // Valid REST document -> ok: true with sanitized session
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          createTime: '2026-12-01T10:00:00Z',
          updateTime: '2026-12-01T10:00:00Z',
          fields: {
            sessionId: { stringValue: 'PS-OKREST' },
            ownerRef: { stringValue: 'own_11111111111111111111111111111111' },
            title: { stringValue: 'جلسة سليمة' },
            class: { stringValue: '2' },
            classNumber: { stringValue: '2' },
            isActive: { booleanValue: true },
            supervisedMode: { booleanValue: false },
            questions: { arrayValue: { values: [] } },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as any;

    const okRes = await fetchPublicSessionViaFirestoreRest('PS-OKREST');
    assert.equal(okRes.ok, true);
    assert.ok(okRes.session);
    assert.equal(okRes.session!.sessionId, 'PS-OKREST');
    assert.equal(okRes.session!.isFrozen, false);
    assert.equal(okRes.httpStatus, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Unit: fetchSessionFromFirestore returns structured errorCode for not-found, permission-denied, unavailable, and failed-precondition', async () => {
  const mkOps = (errorCode: string | null): any => ({
    doc: (_db: any, col: string, id: string) => ({ path: `${col}/${id}` }),
    getDoc: async () => {
      if (errorCode === null) {
        return { exists: () => false, data: () => undefined };
      }
      const err: any = new Error(`Simulated ${errorCode}`);
      err.code = errorCode;
      throw err;
    },
  });

  // 1) not-found
  const notFoundRes = await fetchSessionFromFirestore('PS-NF0001', {
    db: {},
    studentDb: {},
    uid: null,
    ops: mkOps(null),
  });
  assert.equal(notFoundRes.ok, false);
  assert.equal(notFoundRes.session, null);
  assert.equal(notFoundRes.errorCode, 'not-found');

  // 2) permission-denied
  const deniedRes = await fetchSessionFromFirestore('PS-PD0001', {
    db: {},
    studentDb: {},
    uid: null,
    ops: mkOps('permission-denied'),
  });
  assert.equal(deniedRes.ok, false);
  assert.equal(deniedRes.session, null);
  assert.equal(deniedRes.errorCode, 'permission-denied');

  // 3) unavailable
  const unavailableRes = await fetchSessionFromFirestore('PS-UN0001', {
    db: {},
    studentDb: {},
    uid: null,
    ops: mkOps('unavailable'),
  });
  assert.equal(unavailableRes.ok, false);
  assert.equal(unavailableRes.session, null);
  assert.equal(unavailableRes.errorCode, 'unavailable');

  // 4) failed-precondition
  const precondRes = await fetchSessionFromFirestore('PS-FP0001', {
    db: {},
    studentDb: {},
    uid: null,
    ops: mkOps('failed-precondition'),
  });
  assert.equal(precondRes.ok, false);
  assert.equal(precondRes.session, null);
  assert.equal(precondRes.errorCode, 'failed-precondition');

  // 5) Valid SDK session
  const validRes = await fetchSessionFromFirestore('ps-sdk01', {
    db: {},
    studentDb: {},
    uid: null,
    ops: {
      doc: (_db: any, col: string, id: string) => ({ path: `${col}/${id}` }),
      getDoc: async () => ({
        exists: () => true,
        data: () => ({
          sessionId: 'PS-SDK01',
          ownerRef: 'own_22222222222222222222222222222222',
          classNumber: '1',
          isActive: true,
          supervisedMode: true,
          questions: [],
        }),
      }),
    } as any,
  });
  assert.equal(validRes.ok, true);
  assert.ok(validRes.session);
  assert.equal(validRes.session!.sessionId, 'PS-SDK01');
  assert.equal(validRes.source, 'firestore-sdk');
});

test('Unit: resolveStudentSessionLookup shows distinct student-friendly Arabic messages without technical leaks across all 4 errors and succeeds on valid session', async () => {
  const errorCodes = ['not-found', 'permission-denied', 'unavailable', 'failed-precondition'] as const;
  const messages = new Set<string>();

  for (const code of errorCodes) {
    let serverCalled = false;
    const res = await resolveStudentSessionLookup('PS-TEST01', {
      firestoreLookup: async () => ({
        ok: false,
        session: null,
        errorCode: code,
        errorMessage: `Raw internal Firestore error: ${code}`,
        source: 'firestore-rest',
      }),
      serverApiLookup: async () => {
        serverCalled = true;
        return {
          ok: false,
          session: null,
          errorCode: 'not-found',
          httpStatus: 404,
          source: 'server-api',
        };
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.session, null);
    assert.equal(res.errorCode, code);
    assert.ok(res.userMessage && res.userMessage.length > 10);

    // Permission denied and failed-precondition must not be masked by Express 404 fallback
    if (code === 'permission-denied' || code === 'failed-precondition') {
      assert.equal(serverCalled, false);
    }

    // Never expose raw technical strings or sensitive internals to students
    assert.equal(/firestore|http|403|404|503|400|permission-denied|failed-precondition|unavailable|not-found|raw internal/i.test(res.userMessage!), false);
    assert.equal(res.userMessage, getStudentSessionLookupErrorMessage(code));
    messages.add(res.userMessage!);
  }

  // All 4 error states produce 4 distinct messages
  assert.equal(messages.size, 4);

  // Valid published session loads cleanly
  const okRes = await resolveStudentSessionLookup('ps-valid9', {
    firestoreLookup: async (candidate) => ({
      ok: true,
      session: {
        sessionId: candidate,
        ownerRef: 'own_33333333333333333333333333333333',
        teacherId: '',
        teacherEmail: '',
        title: 'جلسة حية',
        institution: 'ثانوية ابن سينا',
        level: 'جذع مشترك',
        stream: 'العلوم',
        classNumber: '1',
        province: 'الرباط',
        createdAt: '2026-12-01T00:00:00.000Z',
        isActive: true,
        isFrozen: false,
        supervisedMode: false,
        syncState: 'synced',
      },
      source: 'firestore-sdk',
    }),
    serverApiLookup: async () => {
      throw new Error('Server API fallback should not be called when Firestore succeeds');
    },
  });
  assert.equal(okRes.ok, true);
  assert.ok(okRes.session);
  assert.equal(okRes.session!.sessionId, 'PS-VALID9');
});

test('Unit: saveSessionToFirestore & repairUnpublishedSessionsInFirestore skip foreign-owned sessions (e.g. PS-S8TYV8) without Firestore Error and preserve owned session questions', async () => {
  const docStore = new Map<string, Record<string, any>>();
  docStore.set('sessions/PS-S8TYV8', {
    sessionId: 'PS-S8TYV8',
    ownerRef: 'own_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    teacherId: 'other_teacher_uid_999',
    teacherEmail: 'other@example.ma',
    class: '1',
    classNumber: '1',
    isActive: true,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
  });
  docStore.set('publicSessions/PS-S8TYV8', {
    sessionId: 'PS-S8TYV8',
    ownerRef: 'own_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    title: 'جلسة لحساب آخر',
    class: '1',
    classNumber: '1',
    isActive: true,
    updatedAt: '2026-12-01T10:00:00.000Z',
  });
  docStore.set('sessions/PS-MINE01', {
    sessionId: 'PS-MINE01',
    ownerRef: 'own_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    teacherId: 'skzObR99rdP7KRT1BOFbsJLWV2G3',
    teacherEmail: 'elmezraouiimad43@gmail.com',
    class: '2',
    classNumber: '2',
    isActive: true,
    questions: [{ id: 'q1', type: 'long', label: 'ما الفلسفة؟' }],
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
  });
  docStore.set('publicSessions/PS-MINE01', {
    sessionId: 'PS-MINE01',
    ownerRef: 'own_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    title: 'جلستي',
    class: '2',
    classNumber: '2',
    isActive: true,
    updatedAt: '2026-12-01T10:00:00.000Z',
  });

  let writeCommittedCount = 0;
  let sessionGetAttempts = 0;
  const makeRef = (_db: any, col: string, id: string) => ({ path: `${col}/${id}`, col, id });
  const ops: any = {
    doc: makeRef,
    serverTimestamp: () => 'SERVER_TS',
    getDoc: async (ref: any) => {
      const data = docStore.get(ref.path);
      if (ref.col === 'sessions') {
        sessionGetAttempts++;
        if (data && data.teacherId !== 'skzObR99rdP7KRT1BOFbsJLWV2G3') {
          throw Object.assign(new Error('Missing or insufficient permissions.'), {
            code: 'permission-denied',
          });
        }
      }
      return {
        exists: () => Boolean(data),
        data: () => (data ? { ...data } : undefined),
      };
    },
    writeBatch: () => {
      const pendingOps: Array<() => void> = [];
      return {
        set: (ref: any, data: Record<string, any>) => {
          pendingOps.push(() => {
            docStore.set(ref.path, { ...data });
          });
        },
        update: (ref: any, data: Record<string, any>) => {
          pendingOps.push(() => {
            const cur = docStore.get(ref.path) || {};
            docStore.set(ref.path, { ...cur, ...data });
          });
        },
        commit: async () => {
          writeCommittedCount++;
          for (const fn of pendingOps) fn();
        },
      };
    },
  };

  const ctx: any = {
    db: {},
    studentDb: {},
    uid: 'skzObR99rdP7KRT1BOFbsJLWV2G3',
    email: 'elmezraouiimad43@gmail.com',
    ops,
  };

  const loggedErrors: string[] = [];
  const origConsoleError = console.error;
  console.error = (...args: any[]) => {
    loggedErrors.push(args.map((a) => String(a)).join(' '));
  };

  try {
    // 1) Explicit foreign teacherId skips before touching Firestore
    const preSkipRes = await saveSessionToFirestore(
      {
        sessionId: 'PS-S8TYV8',
        teacherId: 'other_teacher_uid_999',
        teacherEmail: 'elmezraouiimad43@gmail.com',
        title: 'جلسة قديمة',
        institution: 'ثانوية',
        level: 'جذع مشترك',
        stream: 'العلوم',
        classNumber: '1',
        province: 'الرباط',
        createdAt: '2026-12-01T10:00:00.000Z',
        isActive: true,
        isFrozen: false,
        supervisedMode: false,
      },
      ctx
    );
    assert.equal(preSkipRes.ok, false);
    assert.equal(preSkipRes.skippedOwnershipMismatch, true);
    assert.equal(sessionGetAttempts, 0);
    assert.equal(writeCommittedCount, 0);

    // 2) Stale/empty local teacherId hits Firestore getDoc(sessions/PS-S8TYV8) permission-denied -> skips quietly
    const cloudSkipRes = await saveSessionToFirestore(
      {
        sessionId: 'PS-S8TYV8',
        teacherId: '',
        teacherEmail: 'elmezraouiimad43@gmail.com',
        title: 'جلسة من خادم أو تخزين محلي',
        institution: 'ثانوية',
        level: 'جذع مشترك',
        stream: 'العلوم',
        classNumber: '1',
        province: 'الرباط',
        createdAt: '2026-12-01T10:00:00.000Z',
        isActive: true,
        isFrozen: false,
        supervisedMode: false,
      },
      ctx
    );
    assert.equal(cloudSkipRes.ok, false);
    assert.equal(cloudSkipRes.skippedOwnershipMismatch, true);
    assert.equal(sessionGetAttempts, 1);
    assert.equal(writeCommittedCount, 0);

    // 3) repairUnpublishedSessionsInFirestore skips PS-S8TYV8 without marking failedIds
    const repairRes = await repairUnpublishedSessionsInFirestore(
      [
        {
          sessionId: 'PS-S8TYV8',
          teacherId: '',
          teacherEmail: 'elmezraouiimad43@gmail.com',
          title: 'جلسة لحساب آخر',
          institution: 'ثانوية',
          level: 'جذع مشترك',
          stream: 'العلوم',
          classNumber: '1',
          province: 'الرباط',
          createdAt: '2026-12-01T10:00:00.000Z',
          isActive: true,
          isFrozen: false,
          supervisedMode: false,
          syncState: 'cloud_pending',
        },
      ],
      ctx
    );
    assert.deepEqual(repairRes.repairedIds, []);
    assert.deepEqual(repairRes.failedIds, []);

    // 4) Owned session updates cleanly and preserves existing questions when omitted
    const ownedSaveRes = await saveSessionToFirestore(
      {
        sessionId: 'PS-MINE01',
        teacherId: 'skzObR99rdP7KRT1BOFbsJLWV2G3',
        teacherEmail: 'elmezraouiimad43@gmail.com',
        title: 'جلستي المحدثة',
        institution: 'ثانوية',
        level: 'جذع مشترك',
        stream: 'العلوم',
        classNumber: '2',
        province: 'الرباط',
        createdAt: '2026-12-01T10:00:00.000Z',
        isActive: true,
        isFrozen: false,
        supervisedMode: false,
      },
      ctx
    );
    assert.equal(ownedSaveRes.ok, true);
    assert.equal(ownedSaveRes.skippedOwnershipMismatch, undefined);
    assert.equal(ownedSaveRes.session.questions?.length, 1);
    assert.equal(writeCommittedCount, 1);

    assert.equal(
      loggedErrors.some((msg) => msg.includes('Firestore Error')),
      false
    );
  } finally {
    console.error = origConsoleError;
  }
});

