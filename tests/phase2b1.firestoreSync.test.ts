/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import {
  createSessionInFirestore,
  deleteFormInFirestore,
  deleteSessionInFirestore,
  fetchFormsFromFirestore,
  fetchSessionsFromFirestore,
  saveFormToFirestore,
  saveSessionToFirestore,
  toggleSessionFreezeInFirestore,
  toggleSessionSupervisedInFirestore,
  updateSessionWeightsInFirestore,
} from '../src/lib/firestoreSync';
import {
  enqueuePendingFormSync,
  enqueuePendingSessionSync,
  getPendingFormSyncs,
  getPendingSessionSyncs,
  removePendingFormSync,
  removePendingSessionSync,
} from '../src/lib/localStore';
import { loadPublicSessionFromFirestore } from '../src/components/StudentForm';
import type { DiagnosticSession, FormDocument } from '../src/types';

const PROJECT_ID = 'project-ae3ca3a5-d34f-42a5-a4a';
const RULES_PATH = path.resolve(process.cwd(), 'DRAFT_firestore.rules');

let testEnv: RulesTestEnvironment;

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

test.before(async () => {
  installInMemoryLocalStorage();
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec --only firestore "npx tsx --test tests/phase2b1.firestoreSync.test.ts"`.'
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
});

test.after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

test.beforeEach(async () => {
  installInMemoryLocalStorage();
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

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

test('Phase 2B.1 end-to-end: forms CRUD, atomic session launch, StudentForm Firestore load without Express, and atomic cleanup', async () => {
  await seedTeacher('tch_2b1', 'prof2b1@example.ma', false);

  const teacherCtx = testEnv.authenticatedContext('tch_2b1', {
    email: 'prof2b1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const studentCtx = testEnv.authenticatedContext('stu_2b1', {
    firebase: { sign_in_provider: 'anonymous' },
  });

  const teacherSyncCtx = {
    db: teacherCtx.firestore(),
    uid: 'tch_2b1',
    email: 'prof2b1@example.ma',
    isAdmin: false,
  };

  // 1. Save custom form directly to Firestore via firestoreSync.ts
  const formInput: FormDocument = {
    formId: 'form-2b1-custom',
    title: 'استمارة التحقق المعرفي 2B.1',
    description: 'اختبار الترحيل الكامل نحو Firestore',
    teacherId: 'tch_2b1',
    teacherEmail: 'prof2b1@example.ma',
    status: 'published',
    isTemplate: false,
    level: 'ثانية باك',
    stream: 'العلوم',
    classNumber: '2',
    questions: [
      {
        id: 'custom-q1',
        type: 'single',
        label: 'ما مصدر المعرفة الأساسية في نظرك؟',
        options: ['العقل', 'التجربة', 'التكامل بينهما'],
        required: true,
        dimension: 'التصور الأولي',
        weight: 4,
      },
    ],
  };

  const savedFormRes = await saveFormToFirestore(formInput, teacherSyncCtx);
  assert.equal(savedFormRes.ok, true);
  assert.equal(savedFormRes.form.syncState, 'synced');
  assert.ok(savedFormRes.form.cloudSyncedAt);

  // Update the existing form
  const updatedFormRes = await saveFormToFirestore(
    { ...savedFormRes.form, title: 'استمارة التحقق المعرفي المحدثة' },
    teacherSyncCtx
  );
  assert.equal(updatedFormRes.ok, true);
  assert.equal(updatedFormRes.form.syncState, 'synced');

  const fetchedForms = await fetchFormsFromFirestore('prof2b1@example.ma', teacherSyncCtx);
  assert.equal(fetchedForms.length, 1);
  assert.equal(fetchedForms[0].title, 'استمارة التحقق المعرفي المحدثة');

  // 2. Atomically create session across sessions, publicSessions (with questions), and ownerLinks
  const createdSessionRes = await createSessionInFirestore(
    {
      institution: 'ثانوية الفارابي',
      province: 'فاس',
      level: 'ثانية باك',
      stream: 'العلوم',
      classNumber: '2',
      title: 'جلسة فيلوسكان المباشرة',
      formId: updatedFormRes.form.formId,
      formTitle: updatedFormRes.form.title,
      questions: updatedFormRes.form.questions,
      supervisedMode: true,
      customWeights: { tabLeave: 20, multiTab: 35 },
    },
    teacherSyncCtx
  );
  assert.equal(createdSessionRes.ok, true);
  assert.equal(createdSessionRes.session.syncState, 'synced');
  const sid = createdSessionRes.session.sessionId;
  const ownerRef = createdSessionRes.session.ownerRef!;
  assert.match(sid, /^PS-[A-Z0-9]{6}$/);
  assert.match(ownerRef, /^own_[a-f0-9]{32}$/);

  // Verify publicSessions has questions and ZERO PII / customWeights
  const pubSnap = await getDoc(doc(studentCtx.firestore(), 'publicSessions', sid));
  assert.equal(pubSnap.exists(), true);
  const pubData = pubSnap.data() as any;
  assert.equal(pubData.questions?.length, 1);
  assert.equal(pubData.questions[0].label, 'ما مصدر المعرفة الأساسية في نظرك؟');
  assert.equal('teacherId' in pubData, false);
  assert.equal('teacherEmail' in pubData, false);
  assert.equal('customWeights' in pubData, false);

  // Verify teacher lists own sessions from Firestore
  const teacherSessions = await fetchSessionsFromFirestore(teacherSyncCtx);
  assert.equal(teacherSessions.length, 1);
  assert.equal(teacherSessions[0].sessionId, sid);
  assert.equal(teacherSessions[0].questions?.length, 1);

  // 3. StudentForm opens session + custom questions directly from Firestore without Express (/api/*) or local JSON
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any) => {
    throw new Error(`Unexpected Express fetch during StudentForm session load: ${String(url)}`);
  }) as any;

  try {
    const studentLoaded = await loadPublicSessionFromFirestore(sid.toLowerCase(), {
      studentDb: studentCtx.firestore(),
      uid: null,
    });
    assert.ok(studentLoaded);
    assert.equal(studentLoaded.sessionId, sid);
    assert.equal(studentLoaded.isFrozen, false);
    assert.equal(studentLoaded.supervisedMode, true);
    assert.equal(studentLoaded.questions?.length, 1);
    assert.equal(studentLoaded.questions?.[0]?.id, 'custom-q1');
    assert.equal((studentLoaded as any).teacherEmail, undefined);
    assert.equal((studentLoaded as any).customWeights, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 4. Freeze, supervised toggle, and customWeights update
  const freezeRes = await toggleSessionFreezeInFirestore(sid, true, teacherSyncCtx);
  assert.equal(freezeRes.ok, true);
  assert.equal(freezeRes.isFrozen, true);

  const supervisedRes = await toggleSessionSupervisedInFirestore(sid, false, teacherSyncCtx);
  assert.equal(supervisedRes.ok, true);
  assert.equal(supervisedRes.supervisedMode, false);

  const weightsRes = await updateSessionWeightsInFirestore(
    sid,
    { tabLeave: 25, copyPaste: 30 },
    teacherSyncCtx
  );
  assert.equal(weightsRes.ok, true);

  // Verify student sees frozen + non-supervised state via StudentForm loader, still without customWeights
  const studentAfterFreeze = await loadPublicSessionFromFirestore(sid, {
    studentDb: studentCtx.firestore(),
    uid: null,
  });
  assert.equal(studentAfterFreeze?.isFrozen, true);
  assert.equal(studentAfterFreeze?.supervisedMode, false);
  assert.equal((studentAfterFreeze as any)?.customWeights, undefined);

  // 5. Atomic delete removes sessions, publicSessions, and ownerLinks + deleteFormInFirestore removes form
  const delSessRes = await deleteSessionInFirestore(sid, teacherSyncCtx);
  assert.equal(delSessRes.ok, true);
  const delFormRes = await deleteFormInFirestore(updatedFormRes.form.formId, teacherSyncCtx);
  assert.equal(delFormRes.ok, true);

  const afterDelStudent = await loadPublicSessionFromFirestore(sid, {
    studentDb: studentCtx.firestore(),
    uid: null,
  });
  assert.equal(afterDelStudent, null);

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const adminDb = ctx.firestore();
    assert.equal((await getDoc(doc(adminDb, 'sessions', sid))).exists(), false);
    assert.equal((await getDoc(doc(adminDb, 'publicSessions', sid))).exists(), false);
    assert.equal((await getDoc(doc(adminDb, 'ownerLinks', ownerRef))).exists(), false);
    assert.equal((await getDoc(doc(adminDb, 'forms', 'form-2b1-custom'))).exists(), false);
  });
});

test('Phase 2B.1 failure honesty: failed Firestore writes NEVER mark synced and preserve pending IndexedDB/localStore queue', async () => {
  await seedTeacher('tch_disabled', 'disabled@example.ma', true);
  await seedTeacher('tch_enabled', 'enabled@example.ma', false);

  const disabledCtx = testEnv.authenticatedContext('tch_disabled', {
    email: 'disabled@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const enabledCtx = testEnv.authenticatedContext('tch_enabled', {
    email: 'enabled@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });

  // Case A: Unauthenticated / missing Firebase Auth on form save
  const formDraft: FormDocument = {
    formId: 'form-offline-pending',
    title: 'استمارة غير متصلة',
    description: 'اختبار فشل المزامنة',
    teacherId: 'tch_enabled',
    teacherEmail: 'enabled@example.ma',
    status: 'saved',
    isTemplate: false,
    questions: [{ id: 'q1', type: 'long', label: 'سؤال مؤجل' }],
  };

  const unauthFormSave = await saveFormToFirestore(formDraft, {
    db: disabledCtx.firestore(),
    uid: null,
  });
  assert.equal(unauthFormSave.ok, false);
  assert.equal(unauthFormSave.form.syncState, 'cloud_pending');
  assert.notEqual(unauthFormSave.form.syncState, 'synced');
  assert.equal(unauthFormSave.form.cloudSyncedAt, undefined);

  await enqueuePendingFormSync({
    formId: unauthFormSave.form.formId,
    action: 'upsert',
    teacherEmail: 'enabled@example.ma',
    payload: unauthFormSave.form,
    queuedAt: new Date().toISOString(),
    attempts: 1,
    lastError: unauthFormSave.error,
  });

  // Case B: Firestore rules reject disabled teacher creating session -> must return cloud_pending & stay queued
  const deniedSessionRes = await createSessionInFirestore(
    {
      sessionId: 'PS-FAIL01',
      institution: 'ثانوية التجربة',
      level: 'جذع مشترك',
      stream: 'الآداب',
      classNumber: '1',
      title: 'جلسة فاشلة المزامنة',
      teacherEmail: 'disabled@example.ma',
      questions: formDraft.questions,
    },
    {
      db: disabledCtx.firestore(),
      uid: 'tch_disabled',
      email: 'disabled@example.ma',
    }
  );
  assert.equal(deniedSessionRes.ok, false);
  assert.equal(deniedSessionRes.session.syncState, 'cloud_pending');
  assert.equal(deniedSessionRes.session.cloudSyncedAt, undefined);
  assert.ok(deniedSessionRes.error);

  await enqueuePendingSessionSync({
    sessionId: deniedSessionRes.session.sessionId,
    action: 'create',
    teacherEmail: 'disabled@example.ma',
    payload: deniedSessionRes.session,
    queuedAt: new Date().toISOString(),
    attempts: 1,
    lastError: deniedSessionRes.error,
  });

  // Confirm pending items remain in queue until genuinely synced
  let pendingForms = await getPendingFormSyncs();
  let pendingSessions = await getPendingSessionSyncs();
  assert.equal(pendingForms.length, 1);
  assert.equal(pendingForms[0].payload?.syncState, 'cloud_pending');
  assert.equal(pendingSessions.length, 1);
  assert.equal(pendingSessions[0].payload?.syncState, 'cloud_pending');

  // Now simulate recovery with valid active teacher context -> flush succeeds & removes queue items
  const recoveredFormRes = await saveFormToFirestore(pendingForms[0].payload!, {
    db: enabledCtx.firestore(),
    uid: 'tch_enabled',
    email: 'enabled@example.ma',
  });
  assert.equal(recoveredFormRes.ok, true);
  assert.equal(recoveredFormRes.form.syncState, 'synced');
  await removePendingFormSync(recoveredFormRes.form.formId);

  const recoveredSessionPayload: DiagnosticSession = {
    ...pendingSessions[0].payload!,
    teacherId: 'tch_enabled',
    teacherEmail: 'enabled@example.ma',
  };
  const recoveredSessionRes = await saveSessionToFirestore(recoveredSessionPayload, {
    db: enabledCtx.firestore(),
    uid: 'tch_enabled',
    email: 'enabled@example.ma',
  });
  assert.equal(recoveredSessionRes.ok, true);
  assert.equal(recoveredSessionRes.session.syncState, 'synced');
  await removePendingSessionSync(recoveredSessionRes.session.sessionId);

  pendingForms = await getPendingFormSyncs();
  pendingSessions = await getPendingSessionSyncs();
  assert.equal(pendingForms.length, 0);
  assert.equal(pendingSessions.length, 0);
});
