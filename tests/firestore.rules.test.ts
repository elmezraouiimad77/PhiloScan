/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  DEMO_PROJECT_ID,
  createIsolatedEmulatorEnv,
} from './helpers/emulatorIsolation';

const RULES_PATH = path.resolve(process.cwd(), 'DRAFT_firestore.rules');

let testEnv: RulesTestEnvironment;

test.before(async () => {
  const isolated = await createIsolatedEmulatorEnv({
    projectId: DEMO_PROJECT_ID,
    rulesPath: RULES_PATH,
  });
  testEnv = isolated.testEnv;
});

test.after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

test.beforeEach(async () => {
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

async function seedTeacher(uid: string, email: string, isDisabled = false, role: 'teacher' | 'admin' = 'teacher') {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'teachers', uid), {
      uid,
      email,
      fullName: `Teacher ${uid}`,
      role,
      isDisabled,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  });
}

async function seedSessionBundle(sessionId: string, teacherId: string, ownerRef: string, isActive = true) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'sessions', sessionId), {
      sessionId,
      ownerRef,
      teacherId,
      teacherEmail: `${teacherId}@example.ma`,
      class: '1',
      isActive,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await setDoc(doc(db, 'publicSessions', sessionId), {
      sessionId,
      ownerRef,
      class: '1',
      isActive,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await setDoc(doc(db, 'ownerLinks', ownerRef), {
      ownerRef,
      teacherId,
      sessionId,
      createdAt: new Date().toISOString(),
    });
  });
}

test('1. /admins locks all client writes and isAdmin fails closed if teachers/{uid} is disabled or email unverified', async () => {
  const adminUnverified = testEnv.authenticatedContext('adm_unv', {
    email: 'phillofikr@gmail.com',
    email_verified: false,
    firebase: { sign_in_provider: 'google.com' },
  });
  await assertFails(
    setDoc(doc(adminUnverified.firestore(), 'config', 'landingPage'), { heroTitle: 'Unverified' })
  );

  const adminVerified = testEnv.authenticatedContext('adm_1', {
    email: 'phillofikr@gmail.com',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });

  // Client writes to /admins/* must always fail
  await assertFails(
    setDoc(doc(adminVerified.firestore(), 'admins', 'adm_1'), {
      uid: 'adm_1',
      email: 'phillofikr@gmail.com',
      isDisabled: false,
    })
  );

  // Admin allowed to write config/landingPage when active
  await assertSucceeds(
    setDoc(doc(adminVerified.firestore(), 'config', 'landingPage'), { heroTitle: 'PhiloScan Active' })
  );
  // Guest allowed to get config/landingPage, denied write
  const guest = testEnv.unauthenticatedContext();
  await assertSucceeds(getDoc(doc(guest.firestore(), 'config', 'landingPage')));
  await assertFails(setDoc(doc(guest.firestore(), 'config', 'landingPage'), { heroTitle: 'Hacked' }));

  // Disabled teacher profile fails closed even for bootstrap admin email
  await seedTeacher('adm_1', 'phillofikr@gmail.com', true, 'admin');
  await assertFails(
    setDoc(doc(adminVerified.firestore(), 'config', 'landingPage'), { heroTitle: 'Disabled Admin' })
  );
});

test('2. /teachers enforces strict self-registration, safe self-update only, and rejects disabled/escalation', async () => {
  const teacherCtx = testEnv.authenticatedContext('tch_1', {
    email: 'prof@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  });
  const db = teacherCtx.firestore();

  // Deny admin role escalation on self-registration
  await assertFails(
    setDoc(doc(db, 'teachers', 'tch_1'), {
      uid: 'tch_1',
      email: 'prof@example.ma',
      fullName: 'الأستاذ أحمد',
      role: 'admin',
      isDisabled: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Deny creating profile for another UID
  await assertFails(
    setDoc(doc(db, 'teachers', 'tch_other'), {
      uid: 'tch_other',
      email: 'prof@example.ma',
      fullName: 'الأستاذ أحمد',
      role: 'teacher',
      isDisabled: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Allow valid self-registration
  await assertSucceeds(
    setDoc(doc(db, 'teachers', 'tch_1'), {
      uid: 'tch_1',
      email: 'prof@example.ma',
      fullName: 'الأستاذ أحمد',
      role: 'teacher',
      isDisabled: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Allow reading own profile, deny reading another teacher's profile
  await seedTeacher('tch_2', 'other@example.ma', false);
  await assertSucceeds(getDoc(doc(db, 'teachers', 'tch_1')));
  await assertFails(getDoc(doc(db, 'teachers', 'tch_2')));

  // Allow safe field update, deny self-changing role or isDisabled
  await assertSucceeds(
    updateDoc(doc(db, 'teachers', 'tch_1'), {
      school: 'ثانوية ابن رشد',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(db, 'teachers', 'tch_1'), {
      role: 'admin',
      updatedAt: serverTimestamp(),
    })
  );
});

test('3. Atomic session + publicSessions + ownerLinks protects PII from guests/students/other teachers', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false);
  await seedTeacher('tch_2', 'prof2@example.ma', false);

  const tch1Ctx = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const tch2Ctx = testEnv.authenticatedContext('tch_2', {
    email: 'prof2@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });

  const ownerRef = 'own_0123456789abcdef0123456789abcdef';
  const db1 = tch1Ctx.firestore();
  const batch = writeBatch(db1);
  batch.set(doc(db1, 'sessions', 'SESS1'), {
    sessionId: 'SESS1',
    ownerRef,
    teacherId: 'tch_1',
    teacherEmail: 'prof1@example.ma',
    class: '1',
    isActive: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db1, 'publicSessions', 'SESS1'), {
    sessionId: 'SESS1',
    ownerRef,
    class: '1',
    isActive: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db1, 'ownerLinks', ownerRef), {
    ownerRef,
    teacherId: 'tch_1',
    sessionId: 'SESS1',
    createdAt: serverTimestamp(),
  });
  await assertSucceeds(batch.commit());

  // Deny writing publicSessions with PII field teacherEmail
  await assertFails(
    setDoc(doc(db1, 'publicSessions', 'SESS1'), {
      sessionId: 'SESS1',
      ownerRef,
      teacherEmail: 'leak@example.ma',
      class: '1',
      isActive: true,
      updatedAt: serverTimestamp(),
    })
  );

  const guest = testEnv.unauthenticatedContext();
  const anon = testEnv.authenticatedContext('stu_1', { firebase: { sign_in_provider: 'anonymous' } });

  // Allowed: single-doc get on publicSessions
  await assertSucceeds(getDoc(doc(guest.firestore(), 'publicSessions', 'SESS1')));
  await assertSucceeds(getDoc(doc(anon.firestore(), 'publicSessions', 'SESS1')));

  // Denied: list publicSessions, read private sessions, read ownerLinks, or cross-teacher read
  await assertFails(getDocs(collection(guest.firestore(), 'publicSessions')));
  await assertFails(getDoc(doc(guest.firestore(), 'sessions', 'SESS1')));
  await assertFails(getDoc(doc(anon.firestore(), 'sessions', 'SESS1')));
  await assertFails(getDoc(doc(tch2Ctx.firestore(), 'sessions', 'SESS1')));
  await assertFails(getDoc(doc(guest.firestore(), 'ownerLinks', ownerRef)));
});

test('4. /presence and /violationEvents enforce bounded seq 1..50, immutability, and active session gate', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false);
  const ownerRef = 'own_0123456789abcdef0123456789abcdef';
  await seedSessionBundle('SESS1', 'tch_1', ownerRef, true);

  const stu1 = testEnv.authenticatedContext('stu_1', { firebase: { sign_in_provider: 'anonymous' } });
  const stu2 = testEnv.authenticatedContext('stu_2', { firebase: { sign_in_provider: 'anonymous' } });
  const tch1 = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });

  // Allowed presence create/update for own UID
  await assertSucceeds(
    setDoc(doc(stu1.firestore(), 'sessions', 'SESS1', 'presence', 'stu_1'), {
      sessionId: 'SESS1',
      studentAuthUid: 'stu_1',
      studentLabel: 'تلميذ 1',
      status: 'active',
      violationCount: 1,
      lastHeartbeatAt: serverTimestamp(),
    })
  );
  // Denied spoofing another student's presence
  await assertFails(
    setDoc(doc(stu2.firestore(), 'sessions', 'SESS1', 'presence', 'stu_1'), {
      sessionId: 'SESS1',
      studentAuthUid: 'stu_2',
      status: 'active',
      lastHeartbeatAt: serverTimestamp(),
    })
  );

  // Allowed immutable violation event seq=1
  await assertSucceeds(
    setDoc(doc(stu1.firestore(), 'sessions', 'SESS1', 'violationEvents', 'stu_1_1'), {
      seq: 1,
      studentAuthUid: 'stu_1',
      sessionId: 'SESS1',
      type: 'tab_switch',
      advisoryOnly: true,
      occurredAt: serverTimestamp(),
    })
  );
  // Denied out-of-bounds seq=51 and updates on violationEvents
  await assertFails(
    setDoc(doc(stu1.firestore(), 'sessions', 'SESS1', 'violationEvents', 'stu_1_51'), {
      seq: 51,
      studentAuthUid: 'stu_1',
      sessionId: 'SESS1',
      type: 'tab_switch',
      advisoryOnly: true,
      occurredAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(stu1.firestore(), 'sessions', 'SESS1', 'violationEvents', 'stu_1_1'), {
      details: 'edited',
    })
  );

  // Owner teacher allowed to list violationEvents
  await assertSucceeds(getDocs(collection(tch1.firestore(), 'sessions', 'SESS1', 'violationEvents')));
});

test('5. /submissions enforces Option A ban on trustedAnalysis/analysisStatus, deterministic ID, and RBAC', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false);
  await seedTeacher('tch_2', 'prof2@example.ma', false);
  const ownerRef = 'own_0123456789abcdef0123456789abcdef';
  await seedSessionBundle('SESS1', 'tch_1', ownerRef, true);

  const stu1 = testEnv.authenticatedContext('stu_1', { firebase: { sign_in_provider: 'anonymous' } });
  const stu2 = testEnv.authenticatedContext('stu_2', { firebase: { sign_in_provider: 'anonymous' } });
  const tch1 = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const tch2 = testEnv.authenticatedContext('tch_2', {
    email: 'prof2@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });

  // Denied: browser student writing trustedAnalysis or analysisStatus (Option A invariant)
  await assertFails(
    setDoc(doc(stu1.firestore(), 'submissions', 'SESS1_stu_1'), {
      studentName: 'سلمى',
      studentAuthUid: 'stu_1',
      sessionId: 'SESS1',
      ownerRef,
      answers: { q1: 'نعم' },
      analysis: { classification: 'تفكير نقدي' },
      trustedAnalysis: { classification: 'forged' },
      submittedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(stu1.firestore(), 'submissions', 'SESS1_stu_1'), {
      studentName: 'سلمى',
      studentAuthUid: 'stu_1',
      sessionId: 'SESS1',
      ownerRef,
      answers: { q1: 'نعم' },
      analysis: { classification: 'تفكير نقدي' },
      analysisStatus: 'verified',
      submittedAt: serverTimestamp(),
    })
  );

  // Denied: non-deterministic ID or student spoofing teacherId
  await assertFails(
    setDoc(doc(stu1.firestore(), 'submissions', 'RANDOM_ID'), {
      studentName: 'سلمى',
      studentAuthUid: 'stu_1',
      sessionId: 'SESS1',
      ownerRef,
      answers: { q1: 'نعم' },
      analysis: { classification: 'تفكير نقدي' },
      submittedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(stu1.firestore(), 'submissions', 'SESS1_stu_1'), {
      studentName: 'سلمى',
      studentAuthUid: 'stu_1',
      sessionId: 'SESS1',
      ownerRef,
      teacherId: 'tch_1',
      answers: { q1: 'نعم' },
      analysis: { classification: 'تفكير نقدي' },
      submittedAt: serverTimestamp(),
    })
  );

  // Allowed: valid Option A deterministic student submission
  await assertSucceeds(
    setDoc(doc(stu1.firestore(), 'submissions', 'SESS1_stu_1'), {
      studentName: 'سلمى',
      studentAuthUid: 'stu_1',
      sessionId: 'SESS1',
      ownerRef,
      answers: { q1: 'التفلسف مساءلة نقدية للبداهات' },
      analysis: { classification: 'تفكير نقدي' },
      submittedAt: serverTimestamp(),
    })
  );

  // Denied: student cannot get, list, update, or delete even their own submission
  await assertFails(getDoc(doc(stu1.firestore(), 'submissions', 'SESS1_stu_1')));
  await assertFails(getDocs(collection(stu1.firestore(), 'submissions')));
  await assertFails(
    getDocs(query(collection(stu1.firestore(), 'submissions'), where('studentAuthUid', '==', 'stu_1')))
  );
  await assertFails(
    updateDoc(doc(stu1.firestore(), 'submissions', 'SESS1_stu_1'), {
      studentName: 'سلمى المعدلة',
    })
  );
  await assertFails(deleteDoc(doc(stu1.firestore(), 'submissions', 'SESS1_stu_1')));

  // Denied: other students and non-owner teachers cannot read, list, update, or delete
  await assertFails(getDoc(doc(stu2.firestore(), 'submissions', 'SESS1_stu_1')));
  await assertFails(getDoc(doc(tch2.firestore(), 'submissions', 'SESS1_stu_1')));
  await assertFails(
    getDocs(query(collection(tch2.firestore(), 'submissions'), where('sessionId', '==', 'SESS1')))
  );
  await assertFails(
    updateDoc(doc(tch2.firestore(), 'submissions', 'SESS1_stu_1'), {
      teacherNotes: 'محاولة تعديل غير مصرح بها',
      cloudSyncedAt: serverTimestamp(),
    })
  );
  await assertFails(deleteDoc(doc(tch2.firestore(), 'submissions', 'SESS1_stu_1')));

  // Denied: owner teacher trying to inject trustedAnalysis during update
  await assertFails(
    updateDoc(doc(tch1.firestore(), 'submissions', 'SESS1_stu_1'), {
      trustedAnalysis: { classification: 'forged' },
      cloudSyncedAt: serverTimestamp(),
    })
  );

  // Allowed: owner teacher reads, queries scoped session, and updates pedagogical notes
  await assertSucceeds(getDoc(doc(tch1.firestore(), 'submissions', 'SESS1_stu_1')));
  await assertSucceeds(
    getDocs(query(collection(tch1.firestore(), 'submissions'), where('sessionId', '==', 'SESS1')))
  );
  await assertSucceeds(
    updateDoc(doc(tch1.firestore(), 'submissions', 'SESS1_stu_1'), {
      teacherNotes: 'ملاحظة بيداغوجية موثقة',
      overriddenClassification: 'فضول معرفي',
      cloudSyncedAt: serverTimestamp(),
    })
  );
});

test('6. /forms, /reports, and /users/{uid}/notifications enforce ownership, template reads, and strict imageUrl', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false);
  await seedTeacher('tch_2', 'prof2@example.ma', false);

  const tch1 = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const tch2 = testEnv.authenticatedContext('tch_2', {
    email: 'prof2@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const guest = testEnv.unauthenticatedContext();

  // Forms: owner teacher creates private form; guest cannot read private form; teacher cannot create template
  await assertSucceeds(
    setDoc(doc(tch1.firestore(), 'forms', 'FRM_1'), {
      formId: 'FRM_1',
      title: 'استمارة الحرية',
      teacherId: 'tch_1',
      status: 'published',
      isTemplate: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(getDoc(doc(guest.firestore(), 'forms', 'FRM_1')));
  await assertFails(
    setDoc(doc(tch1.firestore(), 'forms', 'FRM_TPL'), {
      formId: 'FRM_TPL',
      title: 'نموذج رسمي مزيف',
      teacherId: 'tch_1',
      status: 'published',
      isTemplate: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Reports: unauthenticated denied; valid teacher report with https:// allowed; javascript: imageUrl denied
  await assertFails(
    setDoc(doc(guest.firestore(), 'reports', 'REP_0'), {
      id: 'REP_0',
      reporterUid: 'guest',
      description: 'بلاغ غير مصرح',
      status: 'pending',
      createdAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(tch1.firestore(), 'reports', 'REP_BAD'), {
      id: 'REP_BAD',
      reporterUid: 'tch_1',
      description: 'بلاغ بصورة خبيثة',
      imageUrl: 'javascript:alert(1)',
      status: 'pending',
      createdAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    setDoc(doc(tch1.firestore(), 'reports', 'REP_1'), {
      id: 'REP_1',
      reporterUid: 'tch_1',
      description: 'ملاحظة تقنية حول العرض',
      imageUrl: 'https://example.ma/screen.png',
      status: 'pending',
      createdAt: serverTimestamp(),
    })
  );
  await assertFails(
    getDocs(query(collection(tch2.firestore(), 'reports'), where('reporterUid', '==', 'tch_2')))
      .then(() => getDoc(doc(tch2.firestore(), 'reports', 'REP_1')))
  );
  await assertFails(deleteDoc(doc(tch1.firestore(), 'reports', 'REP_1')));

  // Notifications: scoped strictly to owner teacher
  await assertSucceeds(
    setDoc(doc(tch1.firestore(), 'users', 'tch_1', 'notifications', 'N1'), {
      id: 'N1',
      teacherId: 'tch_1',
      teacherEmail: 'prof1@example.ma',
      title: 'تنبيه بيداغوجي',
      indicatorType: 'critical_thinking_difficulty',
      indicatorLabel: 'صعوبة التفكير النقدي',
      category: 'class_alert',
      sessionId: 'SESS1',
      sessionTitle: 'جلسة 1',
      classNameLabel: 'القسم 1',
      gradeLevel: 'جذع مشترك',
      summary: 'ملخص',
      priority: 'مهم',
      recommendation: 'توصية',
      reportPath: '/report',
      isRead: false,
      createdAt: new Date().toISOString(),
    })
  );
  await assertFails(getDoc(doc(tch2.firestore(), 'users', 'tch_1', 'notifications', 'N1')));
});

test('7. Phase 2B.1 /forms enforces owner create, student/other-teacher read/list/write denial, hasOnly, and 100-question cap', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false);
  await seedTeacher('tch_2', 'prof2@example.ma', false);

  const tch1 = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const tch2 = testEnv.authenticatedContext('tch_2', {
    email: 'prof2@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const stu1 = testEnv.authenticatedContext('stu_1', {
    firebase: { sign_in_provider: 'anonymous' },
  });

  // 1. Owner teacher creates valid form with sanitized questions -> succeeds
  await assertSucceeds(
    setDoc(doc(tch1.firestore(), 'forms', 'FRM_2B1'), {
      formId: 'FRM_2B1',
      title: 'استمارة تشخيص الشك المنهجي',
      description: 'وصف موجز',
      teacherId: 'tch_1',
      teacherEmail: 'prof1@example.ma',
      status: 'published',
      isTemplate: false,
      questions: [
        {
          id: 'q1',
          type: 'long',
          label: 'كيف تميز بين الشك المنهجي والشك المذهبي؟',
          required: true,
          dimension: 'التفكير النقدي',
          weight: 4,
          isCustom: true,
        },
      ],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 2. Shadow/unexpected field rejected on create
  await assertFails(
    setDoc(doc(tch1.firestore(), 'forms', 'FRM_SHADOW'), {
      formId: 'FRM_SHADOW',
      title: 'استمارة بحقل دخيل',
      teacherId: 'tch_1',
      status: 'saved',
      isTemplate: false,
      shadowField: 'forged',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 3. Oversized questions array (> 100) rejected
  const oversizedQuestions = Array.from({ length: 101 }, (_, i) => ({
    id: `q_${i}`,
    type: 'short',
    label: `سؤال ${i}`,
  }));
  await assertFails(
    setDoc(doc(tch1.firestore(), 'forms', 'FRM_BIG'), {
      formId: 'FRM_BIG',
      title: 'استمارة متضخمة',
      teacherId: 'tch_1',
      status: 'saved',
      isTemplate: false,
      questions: oversizedQuestions,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 4. Student cannot create, read private form, or list /forms (even templates)
  await assertFails(
    setDoc(doc(stu1.firestore(), 'forms', 'FRM_STU'), {
      formId: 'FRM_STU',
      title: 'محاولة تلميذ',
      teacherId: 'stu_1',
      status: 'saved',
      isTemplate: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(getDoc(doc(stu1.firestore(), 'forms', 'FRM_2B1')));
  await assertFails(getDocs(query(collection(stu1.firestore(), 'forms'), where('isTemplate', '==', true))));

  // 5. Other teacher cannot read, list, update, or delete owner's private form
  await assertFails(getDoc(doc(tch2.firestore(), 'forms', 'FRM_2B1')));
  await assertFails(getDocs(query(collection(tch2.firestore(), 'forms'), where('teacherId', '==', 'tch_1'))));
  await assertFails(
    updateDoc(doc(tch2.firestore(), 'forms', 'FRM_2B1'), {
      title: 'عنوان مسروق',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(deleteDoc(doc(tch2.firestore(), 'forms', 'FRM_2B1')));

  // 6. Owner teacher can update & delete own form
  await assertSucceeds(
    updateDoc(doc(tch1.firestore(), 'forms', 'FRM_2B1'), {
      title: 'استمارة الشك المنهجي المحدثة',
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(deleteDoc(doc(tch1.firestore(), 'forms', 'FRM_2B1')));
});

test('8. Phase 2B.1 publicSessions embeds questions cleanly, rejects PII/customWeights, and enforces non-owner write denial', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false);
  await seedTeacher('tch_2', 'prof2@example.ma', false);

  const tch1 = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const tch2 = testEnv.authenticatedContext('tch_2', {
    email: 'prof2@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const stu1 = testEnv.authenticatedContext('stu_1', {
    firebase: { sign_in_provider: 'anonymous' },
  });

  const ownerRef = 'own_abcdef0123456789abcdef0123456789';
  const db1 = tch1.firestore();
  const sampleQuestions = [
    {
      id: 'custom-1',
      type: 'single',
      label: 'هل تعتبر الدهشة بداية التفلسف؟',
      options: ['نعم', 'لا'],
      required: true,
      dimension: 'التصور الأولي',
      weight: 4,
      isCustom: true,
    },
  ];

  // 1. Atomic writeBatch creates sessions, publicSessions (with questions), and ownerLinks
  const createBatch = writeBatch(db1);
  createBatch.set(doc(db1, 'sessions', 'PS-2B1ABC'), {
    sessionId: 'PS-2B1ABC',
    ownerRef,
    teacherId: 'tch_1',
    teacherEmail: 'prof1@example.ma',
    institution: 'ثانوية الخوارزمي',
    level: 'جذع مشترك',
    stream: 'العلوم',
    class: '1',
    classNumber: '1',
    title: 'جلسة المرحلة 2B.1',
    isActive: true,
    supervisedMode: true,
    formId: 'FRM_2B1',
    formTitle: 'استمارة الشك',
    questions: sampleQuestions,
    customWeights: { tabLeave: 20, multiTab: 40 },
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  createBatch.set(doc(db1, 'publicSessions', 'PS-2B1ABC'), {
    sessionId: 'PS-2B1ABC',
    ownerRef,
    title: 'جلسة المرحلة 2B.1',
    institution: 'ثانوية الخوارزمي',
    level: 'جذع مشترك',
    stream: 'العلوم',
    class: '1',
    classNumber: '1',
    isActive: true,
    supervisedMode: true,
    formId: 'FRM_2B1',
    formTitle: 'استمارة الشك',
    questions: sampleQuestions,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  createBatch.set(doc(db1, 'ownerLinks', ownerRef), {
    ownerRef,
    teacherId: 'tch_1',
    sessionId: 'PS-2B1ABC',
    createdAt: serverTimestamp(),
  });
  await assertSucceeds(createBatch.commit());

  // 2. Reject teacherId, teacherEmail, or customWeights inside publicSessions
  await assertFails(
    updateDoc(doc(db1, 'publicSessions', 'PS-2B1ABC'), {
      teacherId: 'tch_1',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(db1, 'publicSessions', 'PS-2B1ABC'), {
      teacherEmail: 'prof1@example.ma',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(db1, 'publicSessions', 'PS-2B1ABC'), {
      customWeights: { tabLeave: 20 },
      updatedAt: serverTimestamp(),
    })
  );

  // 3. Student reads publicSessions/{id} including questions -> succeeds; private sessions & ownerLinks -> denied
  const pubSnap = await assertSucceeds(getDoc(doc(stu1.firestore(), 'publicSessions', 'PS-2B1ABC')));
  assert.equal(pubSnap.data()?.questions?.length, 1);
  assert.equal(pubSnap.data()?.teacherId, undefined);
  assert.equal(pubSnap.data()?.teacherEmail, undefined);
  assert.equal(pubSnap.data()?.customWeights, undefined);
  await assertFails(getDoc(doc(stu1.firestore(), 'sessions', 'PS-2B1ABC')));
  await assertFails(getDoc(doc(stu1.firestore(), 'ownerLinks', ownerRef)));

  // 4. Non-owner update/delete on sessions, publicSessions, ownerLinks -> denied
  await assertFails(
    updateDoc(doc(tch2.firestore(), 'sessions', 'PS-2B1ABC'), {
      isActive: false,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(tch2.firestore(), 'publicSessions', 'PS-2B1ABC'), {
      isActive: false,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(deleteDoc(doc(tch2.firestore(), 'sessions', 'PS-2B1ABC')));
  await assertFails(deleteDoc(doc(tch2.firestore(), 'publicSessions', 'PS-2B1ABC')));
  await assertFails(deleteDoc(doc(tch2.firestore(), 'ownerLinks', ownerRef)));

  // 5. Owner atomic delete across sessions, publicSessions, and ownerLinks -> succeeds
  const delBatch = writeBatch(db1);
  delBatch.delete(doc(db1, 'sessions', 'PS-2B1ABC'));
  delBatch.delete(doc(db1, 'publicSessions', 'PS-2B1ABC'));
  delBatch.delete(doc(db1, 'ownerLinks', ownerRef));
  await assertSucceeds(delBatch.commit());
});

test('9. Phase 2B.2 /submissions allows owner teacher analysis+signedEnvelope update and one-time teacherId backfill while preserving immutability & zero syncState', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false);
  await seedTeacher('tch_2', 'prof2@example.ma', false);
  const ownerRef = 'own_0123456789abcdef0123456789abcdef';
  await seedSessionBundle('SESS_2B2', 'tch_1', ownerRef, true);

  const stu1 = testEnv.authenticatedContext('stu_1', { firebase: { sign_in_provider: 'anonymous' } });
  const tch1 = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const tch2 = testEnv.authenticatedContext('tch_2', {
    email: 'prof2@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });

  // 1. Float reliabilityIndex rejected; syncState rejected on student create
  await assertFails(
    setDoc(doc(stu1.firestore(), 'submissions', 'SESS_2B2_stu_1'), {
      id: 'SESS_2B2_stu_1',
      studentName: 'ياسمين',
      studentAuthUid: 'stu_1',
      sessionId: 'SESS_2B2',
      ownerRef,
      answers: { philosophyMeaning: 'بحث نقدي' },
      analysis: { classification: 'تفكير نقدي' },
      reliabilityIndex: 87.5,
      submittedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(stu1.firestore(), 'submissions', 'SESS_2B2_stu_1'), {
      id: 'SESS_2B2_stu_1',
      studentName: 'ياسمين',
      studentAuthUid: 'stu_1',
      sessionId: 'SESS_2B2',
      ownerRef,
      answers: { philosophyMeaning: 'بحث نقدي' },
      analysis: { classification: 'تفكير نقدي' },
      reliabilityIndex: 90,
      syncState: 'synced',
      submittedAt: serverTimestamp(),
    })
  );

  // 2. Valid student create with integer reliabilityIndex & signedEnvelope (zero teacherId)
  await assertSucceeds(
    setDoc(doc(stu1.firestore(), 'submissions', 'SESS_2B2_stu_1'), {
      id: 'SESS_2B2_stu_1',
      studentName: 'ياسمين',
      studentAuthUid: 'stu_1',
      sessionId: 'SESS_2B2',
      ownerRef,
      answers: { philosophyMeaning: 'التفلسف تساؤل مستمر' },
      analysis: { classification: 'فضول معرفي' },
      signedEnvelope: {
        version: 'v1',
        submissionId: 'SESS_2B2_stu_1',
        sessionId: 'SESS_2B2',
        studentAuthUid: 'stu_1',
        answersHash: 'a'.repeat(64),
        analysisHash: 'b'.repeat(64),
        analysisOrigin: 'heuristic',
        signedAt: new Date().toISOString(),
        jti: 'jti_initial_1',
        hmac: 'c'.repeat(64),
      },
      deliveryChannel: 'realtime_direct',
      reliabilityIndex: 95,
      submittedAt: serverTimestamp(),
    })
  );

  // Student still denied get/list/update/delete
  await assertFails(getDoc(doc(stu1.firestore(), 'submissions', 'SESS_2B2_stu_1')));
  await assertFails(getDocs(collection(stu1.firestore(), 'submissions')));
  await assertFails(
    updateDoc(doc(stu1.firestore(), 'submissions', 'SESS_2B2_stu_1'), {
      studentName: 'تعديل مرفوض',
    })
  );
  await assertFails(deleteDoc(doc(stu1.firestore(), 'submissions', 'SESS_2B2_stu_1')));

  // 3. Owner teacher queries by sessionId, updates analysis + signedEnvelope + backfills teacherId & teacherEmail
  await assertSucceeds(
    getDocs(query(collection(tch1.firestore(), 'submissions'), where('sessionId', '==', 'SESS_2B2')))
  );
  await assertSucceeds(
    updateDoc(doc(tch1.firestore(), 'submissions', 'SESS_2B2_stu_1'), {
      analysis: { classification: 'تفكير نقدي', analysisSource: 'gemini' },
      signedEnvelope: {
        version: 'v1',
        submissionId: 'SESS_2B2_stu_1',
        sessionId: 'SESS_2B2',
        studentAuthUid: 'stu_1',
        answersHash: 'a'.repeat(64),
        analysisHash: 'd'.repeat(64),
        analysisOrigin: 'gemini',
        signedAt: new Date().toISOString(),
        jti: 'jti_gemini_2',
        hmac: 'e'.repeat(64),
      },
      teacherNotes: 'تحليل Gemini موثق',
      overriddenClassification: 'تفكير نقدي',
      teacherId: 'tch_1',
      teacherEmail: 'prof1@example.ma',
      localUpdatedAt: new Date().toISOString(),
      cloudSyncedAt: serverTimestamp(),
    })
  );

  // 4. Immutable teacherId cannot be overwritten after backfill, syncState rejected on update, non-owner denied
  await assertFails(
    updateDoc(doc(tch1.firestore(), 'submissions', 'SESS_2B2_stu_1'), {
      teacherId: 'tch_2',
      cloudSyncedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(tch1.firestore(), 'submissions', 'SESS_2B2_stu_1'), {
      syncState: 'synced',
      cloudSyncedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(tch2.firestore(), 'submissions', 'SESS_2B2_stu_1'), {
      analysis: { classification: 'خوف معرفي' },
      cloudSyncedAt: serverTimestamp(),
    })
  );
  await assertFails(deleteDoc(doc(tch2.firestore(), 'submissions', 'SESS_2B2_stu_1')));

  // 5. Owner teacher can delete submission
  await assertSucceeds(deleteDoc(doc(tch1.firestore(), 'submissions', 'SESS_2B2_stu_1')));
});

test('9. Answer integrity: structured violationEvents, late offline sync grace window, integritySummary & negative RBAC', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false);
  await seedTeacher('tch_2', 'prof2@example.ma', false);
  const ownerRef = 'own_0123456789abcdef0123456789abcdef';
  await seedSessionBundle('SESS_INT', 'tch_1', ownerRef, true);

  const stu1 = testEnv.authenticatedContext('stu_1', { firebase: { sign_in_provider: 'anonymous' } });
  const stu2 = testEnv.authenticatedContext('stu_2', { firebase: { sign_in_provider: 'anonymous' } });
  const tch1 = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const tch2 = testEnv.authenticatedContext('tch_2', {
    email: 'prof2@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });

  // 1. Student writes structured paste_attempt event with bound submissionId & category/status/outcome
  await assertSucceeds(
    setDoc(doc(stu1.firestore(), 'sessions', 'SESS_INT', 'violationEvents', 'stu_1_1'), {
      eventId: 'stu_1_1',
      seq: 1,
      studentAuthUid: 'stu_1',
      sessionId: 'SESS_INT',
      submissionId: 'SESS_INT_stu_1',
      type: 'paste_attempt',
      category: 'paste',
      status: 'blocked',
      outcome: 'prevented',
      summary: 'محاولة لصق نص في حقل الإجابة (ممنوع)',
      fieldHint: 'philosophyMeaning',
      advisoryOnly: true,
      clientOccurredAt: new Date().toISOString(),
      occurredAt: serverTimestamp(),
    })
  );

  // 2. Negative checks: spoofing submissionId or another student's UID, student reading/updating/deleting, cross-teacher reading
  await assertFails(
    setDoc(doc(stu1.firestore(), 'sessions', 'SESS_INT', 'violationEvents', 'stu_1_2'), {
      eventId: 'stu_1_2',
      seq: 2,
      studentAuthUid: 'stu_1',
      sessionId: 'SESS_INT',
      submissionId: 'SESS_INT_stu_2',
      type: 'paste_shortcut',
      category: 'paste',
      status: 'blocked',
      outcome: 'prevented',
      occurredAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(stu2.firestore(), 'sessions', 'SESS_INT', 'violationEvents', 'stu_1_3'), {
      eventId: 'stu_1_3',
      seq: 3,
      studentAuthUid: 'stu_1',
      sessionId: 'SESS_INT',
      type: 'paste_attempt',
      occurredAt: serverTimestamp(),
    })
  );
  await assertFails(getDoc(doc(stu1.firestore(), 'sessions', 'SESS_INT', 'violationEvents', 'stu_1_1')));
  await assertFails(getDocs(collection(stu1.firestore(), 'sessions', 'SESS_INT', 'violationEvents')));
  await assertFails(deleteDoc(doc(stu1.firestore(), 'sessions', 'SESS_INT', 'violationEvents', 'stu_1_1')));
  await assertFails(getDocs(collection(tch2.firestore(), 'sessions', 'SESS_INT', 'violationEvents')));

  // Owner teacher CAN read violationEvents
  await assertSucceeds(getDocs(collection(tch1.firestore(), 'sessions', 'SESS_INT', 'violationEvents')));

  // 3. Submission with structured integritySummary succeeds while Option A banned fields stay rejected
  await assertSucceeds(
    setDoc(doc(stu1.firestore(), 'submissions', 'SESS_INT_stu_1'), {
      id: 'SESS_INT_stu_1',
      studentName: 'سارة',
      studentAuthUid: 'stu_1',
      sessionId: 'SESS_INT',
      ownerRef,
      answers: { philosophyMeaning: 'التفلسف بحث حر' },
      analysis: { classification: 'تفكير نقدي' },
      integritySummary: {
        totalEvents: 1,
        blockedPasteCount: 1,
        observedFocusCount: 0,
        needsReviewCount: 0,
        reviewStatus: 'observed',
        byType: { paste_attempt: 1 },
        byCategory: { paste: 1, focus: 0, environment: 0, shortcut: 0 },
        timeline: [
          {
            eventId: 'stu_1_1',
            seq: 1,
            type: 'paste_attempt',
            category: 'paste',
            status: 'blocked',
            outcome: 'prevented',
            summary: 'محاولة لصق نص في حقل الإجابة',
            fieldHint: 'philosophyMeaning',
            clientOccurredAt: new Date().toISOString(),
            count: 1,
          },
        ],
      },
      deliveryChannel: 'realtime_direct',
      reliabilityIndex: 100,
      submittedAt: serverTimestamp(),
    })
  );

  // 4. Freeze session (isActive: false with recent updatedAt timestamp) -> late offline violationEvents sync MUST succeed within 24h grace window
  await assertSucceeds(
    updateDoc(doc(tch1.firestore(), 'publicSessions', 'SESS_INT'), {
      isActive: false,
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    setDoc(doc(stu2.firestore(), 'sessions', 'SESS_INT', 'violationEvents', 'stu_2_1'), {
      eventId: 'stu_2_1',
      seq: 1,
      studentAuthUid: 'stu_2',
      sessionId: 'SESS_INT',
      submissionId: 'SESS_INT_stu_2',
      type: 'drag_drop_attempt',
      category: 'paste',
      status: 'blocked',
      outcome: 'prevented',
      advisoryOnly: true,
      occurredAt: serverTimestamp(),
    })
  );
  // Existing submission for stu_1 also permits late sync
  await assertSucceeds(
    setDoc(doc(stu1.firestore(), 'sessions', 'SESS_INT', 'violationEvents', 'stu_1_2'), {
      eventId: 'stu_1_2',
      seq: 2,
      studentAuthUid: 'stu_1',
      sessionId: 'SESS_INT',
      submissionId: 'SESS_INT_stu_1',
      type: 'paste_context_menu',
      category: 'paste',
      status: 'blocked',
      outcome: 'prevented',
      advisoryOnly: true,
      occurredAt: serverTimestamp(),
    })
  );
});

async function seedAdmin(uid: string, email: string, isDisabled = false) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'admins', uid), {
      uid,
      email,
      isDisabled,
      createdAt: new Date().toISOString(),
    });
  });
}

test('10. Phase C1.2 owner-only sessions, presence, violationEvents, and submissions reject non-owner admin while preserving owner admin', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false, 'teacher');
  await seedTeacher('tch_2', 'prof2@example.ma', false, 'teacher');
  await seedTeacher('adm_1', 'admin@example.ma', false, 'admin');
  await seedAdmin('adm_1', 'admin@example.ma', false);

  const ownerRef1 = 'own_11111111111111111111111111111111';
  const ownerRefAdm = 'own_22222222222222222222222222222222';
  await seedSessionBundle('SESS_T1', 'tch_1', ownerRef1, true);
  await seedSessionBundle('SESS_ADM', 'adm_1', ownerRefAdm, true);

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'sessions', 'SESS_T1', 'presence', 'stu_1'), {
      sessionId: 'SESS_T1',
      studentAuthUid: 'stu_1',
      studentLabel: 'تلميذ 1',
      status: 'active',
      lastHeartbeatAt: new Date(),
    });
    await setDoc(doc(db, 'sessions', 'SESS_T1', 'violationEvents', 'stu_1_1'), {
      seq: 1,
      studentAuthUid: 'stu_1',
      sessionId: 'SESS_T1',
      type: 'tab_switch',
      advisoryOnly: true,
      occurredAt: new Date(),
    });
    await setDoc(doc(db, 'submissions', 'SESS_T1_stu_1'), {
      id: 'SESS_T1_stu_1',
      studentName: 'أمينة',
      studentAuthUid: 'stu_1',
      sessionId: 'SESS_T1',
      ownerRef: ownerRef1,
      teacherId: 'tch_1',
      answers: { q1: 'إجابة' },
      analysis: { classification: 'تفكير نقدي' },
      submittedAt: new Date(),
    });
    await setDoc(doc(db, 'submissions', 'SESS_ADM_stu_2'), {
      id: 'SESS_ADM_stu_2',
      studentName: 'يوسف',
      studentAuthUid: 'stu_2',
      sessionId: 'SESS_ADM',
      ownerRef: ownerRefAdm,
      teacherId: 'adm_1',
      answers: { q1: 'إجابة' },
      analysis: { classification: 'فضول معرفي' },
      submittedAt: new Date(),
    });
  });

  const admCtx = testEnv.authenticatedContext('adm_1', {
    email: 'admin@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const tch1Ctx = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });

  // Case 1 & 2: Admin non-owner cannot get, list, update, or delete another teacher's session
  await assertFails(getDoc(doc(admCtx.firestore(), 'sessions', 'SESS_T1')));
  await assertFails(getDocs(collection(admCtx.firestore(), 'sessions')));
  await assertFails(getDocs(query(collection(admCtx.firestore(), 'sessions'), where('teacherId', '==', 'tch_1'))));
  await assertFails(
    updateDoc(doc(admCtx.firestore(), 'sessions', 'SESS_T1'), {
      isActive: false,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(deleteDoc(doc(admCtx.firestore(), 'sessions', 'SESS_T1')));

  // Case 3: Admin non-owner cannot read presence of another teacher's session
  await assertFails(getDoc(doc(admCtx.firestore(), 'sessions', 'SESS_T1', 'presence', 'stu_1')));
  await assertFails(getDocs(collection(admCtx.firestore(), 'sessions', 'SESS_T1', 'presence')));

  // Case 4: Admin non-owner cannot read or delete violationEvents of another teacher's session
  await assertFails(getDoc(doc(admCtx.firestore(), 'sessions', 'SESS_T1', 'violationEvents', 'stu_1_1')));
  await assertFails(getDocs(collection(admCtx.firestore(), 'sessions', 'SESS_T1', 'violationEvents')));
  await assertFails(deleteDoc(doc(admCtx.firestore(), 'sessions', 'SESS_T1', 'violationEvents', 'stu_1_1')));

  // Case 5: Admin non-owner cannot read, list, update, or delete another teacher's submissions
  await assertFails(getDoc(doc(admCtx.firestore(), 'submissions', 'SESS_T1_stu_1')));
  await assertFails(getDocs(collection(admCtx.firestore(), 'submissions')));
  await assertFails(getDocs(query(collection(admCtx.firestore(), 'submissions'), where('sessionId', '==', 'SESS_T1'))));
  await assertFails(
    updateDoc(doc(admCtx.firestore(), 'submissions', 'SESS_T1_stu_1'), {
      teacherNotes: 'محاولة غير مصرح بها',
      cloudSyncedAt: serverTimestamp(),
    })
  );
  await assertFails(deleteDoc(doc(admCtx.firestore(), 'submissions', 'SESS_T1_stu_1')));

  // Case 6: Teacher reads own submissions only
  await assertSucceeds(getDocs(query(collection(tch1Ctx.firestore(), 'submissions'), where('teacherId', '==', 'tch_1'))));
  await assertFails(getDoc(doc(tch1Ctx.firestore(), 'submissions', 'SESS_ADM_stu_2')));

  // Case 7: Admin reads and manages own session & submissions as owner
  await assertSucceeds(getDoc(doc(admCtx.firestore(), 'sessions', 'SESS_ADM')));
  await assertSucceeds(getDocs(query(collection(admCtx.firestore(), 'sessions'), where('teacherId', '==', 'adm_1'))));
  await assertSucceeds(getDoc(doc(admCtx.firestore(), 'submissions', 'SESS_ADM_stu_2')));
  await assertSucceeds(getDocs(query(collection(admCtx.firestore(), 'submissions'), where('teacherId', '==', 'adm_1'))));
  await assertSucceeds(
    updateDoc(doc(admCtx.firestore(), 'submissions', 'SESS_ADM_stu_2'), {
      teacherNotes: 'ملاحظة المدير بصفته مالكاً',
      cloudSyncedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(deleteDoc(doc(admCtx.firestore(), 'submissions', 'SESS_ADM_stu_2')));
});

test('11. Phase C1.2 /forms enforces authenticated template reads, strict private isolation, and blocks template promotion', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false, 'teacher');
  await seedTeacher('adm_1', 'admin@example.ma', false, 'admin');
  await seedAdmin('adm_1', 'admin@example.ma', false);

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'forms', 'FRM_PRIV_T1'), {
      formId: 'FRM_PRIV_T1',
      title: 'استمارة خاصة للأستاذ',
      teacherId: 'tch_1',
      status: 'published',
      isTemplate: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });

  const admCtx = testEnv.authenticatedContext('adm_1', {
    email: 'admin@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const tch1Ctx = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const guestCtx = testEnv.unauthenticatedContext();

  // Case 11: Admin creates central template -> succeeds
  await assertSucceeds(
    setDoc(doc(admCtx.firestore(), 'forms', 'FRM_CENTRAL'), {
      formId: 'FRM_CENTRAL',
      title: 'قالب مركزي رسمي',
      teacherId: 'adm_1',
      status: 'published',
      isTemplate: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Case 15: Unauthenticated user cannot read central templates
  await assertFails(getDoc(doc(guestCtx.firestore(), 'forms', 'FRM_CENTRAL')));
  await assertFails(getDocs(query(collection(guestCtx.firestore(), 'forms'), where('isTemplate', '==', true))));

  // Case 9: Teacher reads published central templates
  await assertSucceeds(getDoc(doc(tch1Ctx.firestore(), 'forms', 'FRM_CENTRAL')));
  await assertSucceeds(getDocs(query(collection(tch1Ctx.firestore(), 'forms'), where('isTemplate', '==', true))));

  // Case 10: Teacher cannot create template or promote own private form to template
  await assertFails(
    setDoc(doc(tch1Ctx.firestore(), 'forms', 'FRM_T_FAKE'), {
      formId: 'FRM_T_FAKE',
      title: 'قالب غير مصرح',
      teacherId: 'tch_1',
      status: 'published',
      isTemplate: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(tch1Ctx.firestore(), 'forms', 'FRM_PRIV_T1'), {
      isTemplate: true,
      updatedAt: serverTimestamp(),
    })
  );

  // Case 8: Admin cannot access another teacher's private form (get/list/update/delete) or promote it
  await assertFails(getDoc(doc(admCtx.firestore(), 'forms', 'FRM_PRIV_T1')));
  await assertFails(getDocs(collection(admCtx.firestore(), 'forms')));
  await assertFails(getDocs(query(collection(admCtx.firestore(), 'forms'), where('teacherId', '==', 'tch_1'))));
  await assertFails(
    updateDoc(doc(admCtx.firestore(), 'forms', 'FRM_PRIV_T1'), {
      title: 'تعديل مرفوض',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(admCtx.firestore(), 'forms', 'FRM_PRIV_T1'), {
      isTemplate: true,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(deleteDoc(doc(admCtx.firestore(), 'forms', 'FRM_PRIV_T1')));

  // Admin cannot promote even their own private form to a central template
  await assertSucceeds(
    setDoc(doc(admCtx.firestore(), 'forms', 'FRM_ADM_PRIV'), {
      formId: 'FRM_ADM_PRIV',
      title: 'استمارة المدير الخاصة',
      teacherId: 'adm_1',
      status: 'saved',
      isTemplate: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(admCtx.firestore(), 'forms', 'FRM_ADM_PRIV'), {
      isTemplate: true,
      updatedAt: serverTimestamp(),
    })
  );

  // Case 11 (cont.): Admin updates and deletes central template -> succeeds
  await assertSucceeds(
    updateDoc(doc(admCtx.firestore(), 'forms', 'FRM_CENTRAL'), {
      title: 'قالب مركزي محدث',
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(deleteDoc(doc(admCtx.firestore(), 'forms', 'FRM_CENTRAL')));
});

test('12. Phase C1.2 /teachers restricts admin updates strictly to isDisabled and updatedAt (no role change)', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false, 'teacher');
  await seedTeacher('adm_1', 'admin@example.ma', false, 'admin');
  await seedAdmin('adm_1', 'admin@example.ma', false);

  const admCtx = testEnv.authenticatedContext('adm_1', {
    email: 'admin@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });

  // Case 12: Admin cannot change role in teachers
  await assertFails(
    updateDoc(doc(admCtx.firestore(), 'teachers', 'tch_1'), {
      role: 'admin',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(admCtx.firestore(), 'teachers', 'tch_1'), {
      fullName: 'اسم معدل غير مسموح',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(admCtx.firestore(), 'teachers', 'tch_1'), {
      isDisabled: true,
      fullName: 'خلط حقول مرفوض',
      updatedAt: serverTimestamp(),
    })
  );

  // Case 13: Admin can update ONLY isDisabled + updatedAt
  await assertSucceeds(
    updateDoc(doc(admCtx.firestore(), 'teachers', 'tch_1'), {
      isDisabled: true,
      updatedAt: serverTimestamp(),
    })
  );
});

test('13. Phase C1.2 locks notificationSettings, notifications, reports, stats, migrationOrphans, and publicSessions list from admin', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false, 'teacher');
  await seedTeacher('adm_1', 'admin@example.ma', false, 'admin');
  await seedAdmin('adm_1', 'admin@example.ma', false);
  const ownerRef = 'own_33333333333333333333333333333333';
  await seedSessionBundle('SESS_PUB1', 'tch_1', ownerRef, true);

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'users', 'tch_1', 'notificationSettings', 'default'), {
      teacherId: 'tch_1',
      teacherEmail: 'prof1@example.ma',
      consentAccepted: true,
      disableAllExternal: false,
      channels: { inApp: true, email: false, whatsapp: false },
      emailConfig: { address: 'prof1@example.ma', verified: false },
      whatsappConfig: {
        countryCode: '+212',
        phoneNumber: '600000000',
        e164Phone: '+212600000000',
        consentAccepted: false,
        verified: false,
      },
      messageTypes: {
        classAlerts: true,
        studentAlerts: true,
        aiRecommendations: true,
        sessionSummaries: true,
      },
      updatedAt: new Date().toISOString(),
    });
    await setDoc(doc(db, 'users', 'tch_1', 'notifications', 'NOTIF_1'), {
      id: 'NOTIF_1',
      teacherId: 'tch_1',
      teacherEmail: 'prof1@example.ma',
      title: 'تنبيه',
      indicatorType: 'critical_thinking_difficulty',
      indicatorLabel: 'صعوبة',
      category: 'class_alert',
      sessionId: 'SESS_PUB1',
      sessionTitle: 'جلسة',
      classNameLabel: '1',
      gradeLevel: 'جذع مشترك',
      summary: 'ملخص',
      priority: 'عادي',
      recommendation: 'توصية',
      reportPath: '/report',
      isRead: false,
      createdAt: new Date().toISOString(),
    });
    await setDoc(doc(db, 'reports', 'REP_T1'), {
      id: 'REP_T1',
      reporterUid: 'tch_1',
      description: 'بلاغ خاص بالأستاذ',
      status: 'pending',
      createdAt: new Date(),
    });
    await setDoc(doc(db, 'migrationOrphans', 'ORPH_1'), {
      kind: 'submission',
      rawId: 'sub_orphan_1',
    });
  });

  const admCtx = testEnv.authenticatedContext('adm_1', {
    email: 'admin@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const tch1Ctx = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });

  // Case 14: User (incl. admin) cannot read/write another user's notificationSettings or notifications
  await assertFails(getDoc(doc(admCtx.firestore(), 'users', 'tch_1', 'notificationSettings', 'default')));
  await assertFails(
    updateDoc(doc(admCtx.firestore(), 'users', 'tch_1', 'notificationSettings', 'default'), {
      disableAllExternal: true,
      updatedAt: new Date().toISOString(),
    })
  );
  await assertFails(getDoc(doc(admCtx.firestore(), 'users', 'tch_1', 'notifications', 'NOTIF_1')));
  await assertFails(getDocs(collection(admCtx.firestore(), 'users', 'tch_1', 'notifications')));
  await assertFails(deleteDoc(doc(admCtx.firestore(), 'users', 'tch_1', 'notifications', 'NOTIF_1')));

  // Reports owner-only (admin completely denied foreign report)
  await assertSucceeds(getDoc(doc(tch1Ctx.firestore(), 'reports', 'REP_T1')));
  await assertFails(getDoc(doc(admCtx.firestore(), 'reports', 'REP_T1')));
  await assertFails(getDocs(collection(admCtx.firestore(), 'reports')));

  // Case 16: Client (incl. admin) cannot write to stats/public
  await assertFails(
    setDoc(doc(admCtx.firestore(), 'stats', 'public'), {
      totalSessions: 999,
    })
  );
  await assertFails(
    setDoc(doc(tch1Ctx.firestore(), 'stats', 'public'), {
      totalSessions: 1,
    })
  );

  // Case 17: Client (incl. admin) cannot read or write migrationOrphans
  await assertFails(getDoc(doc(admCtx.firestore(), 'migrationOrphans', 'ORPH_1')));
  await assertFails(getDocs(collection(admCtx.firestore(), 'migrationOrphans')));
  await assertFails(setDoc(doc(admCtx.firestore(), 'migrationOrphans', 'ORPH_2'), { kind: 'x' }));
  await assertFails(deleteDoc(doc(admCtx.firestore(), 'migrationOrphans', 'ORPH_1')));

  // Case 18: publicSessions list denied even to admin; get allowed; non-owner admin cannot mutate publicSessions or ownerLinks
  await assertFails(getDocs(collection(admCtx.firestore(), 'publicSessions')));
  await assertSucceeds(getDoc(doc(admCtx.firestore(), 'publicSessions', 'SESS_PUB1')));
  await assertFails(
    updateDoc(doc(admCtx.firestore(), 'publicSessions', 'SESS_PUB1'), {
      isActive: false,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(deleteDoc(doc(admCtx.firestore(), 'publicSessions', 'SESS_PUB1')));
  await assertFails(getDoc(doc(admCtx.firestore(), 'ownerLinks', ownerRef)));
  await assertFails(deleteDoc(doc(admCtx.firestore(), 'ownerLinks', ownerRef)));
});

test('14. Phase C1.3 blocks unauthenticated guest writes, enforces Firebase Anonymous Auth, and rejects invalid schemas/types/IDs', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false, 'teacher');
  const ownerRef = 'own_44444444444444444444444444444444';
  const frozenOwnerRef = 'own_44444444444444444444444444444445';
  await seedSessionBundle('SESS_VAL', 'tch_1', ownerRef, true);
  await seedSessionBundle('SESS_FROZ', 'tch_1', frozenOwnerRef, false);

  const tch1Ctx = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const guestCtx = testEnv.unauthenticatedContext();
  const anonCtx = testEnv.authenticatedContext('anon_stu_1', {
    firebase: { sign_in_provider: 'anonymous' },
  });
  const guestUid = 'stu_g_0123456789abcdef0123';
  const anonUid = 'anon_stu_1';

  // Case 19a: Unauthenticated guest writes MUST fail (closed in Phase C1.3)
  await assertFails(
    setDoc(doc(guestCtx.firestore(), 'sessions', 'SESS_VAL', 'presence', guestUid), {
      sessionId: 'SESS_VAL',
      studentAuthUid: guestUid,
      status: 'active',
      lastHeartbeatAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(guestCtx.firestore(), 'sessions', 'SESS_VAL', 'violationEvents', `${guestUid}_1`), {
      seq: 1,
      studentAuthUid: guestUid,
      sessionId: 'SESS_VAL',
      type: 'tab_switch',
      advisoryOnly: true,
      occurredAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(guestCtx.firestore(), 'submissions', `SESS_VAL_${guestUid}`), {
      id: `SESS_VAL_${guestUid}`,
      studentName: 'ضيف',
      studentAuthUid: guestUid,
      sessionId: 'SESS_VAL',
      ownerRef,
      answers: { q1: 'إجابة تجريبية' },
      analysis: { classification: 'تفكير نقدي' },
      signedEnvelope: {
        version: 'v1',
        submissionId: `SESS_VAL_${guestUid}`,
        sessionId: 'SESS_VAL',
        studentAuthUid: guestUid,
        answersHash: 'a'.repeat(64),
        analysisHash: 'b'.repeat(64),
        analysisOrigin: 'heuristic',
        signedAt: new Date().toISOString(),
        jti: 'jti_guest_1',
        hmac: 'c'.repeat(64),
      },
      submittedAt: serverTimestamp(),
    })
  );

  // Case 19b: Firebase Anonymous Auth student writes MUST succeed on active session with matching UID
  await assertSucceeds(
    setDoc(doc(anonCtx.firestore(), 'sessions', 'SESS_VAL', 'presence', anonUid), {
      sessionId: 'SESS_VAL',
      studentAuthUid: anonUid,
      status: 'active',
      lastHeartbeatAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    setDoc(doc(anonCtx.firestore(), 'sessions', 'SESS_VAL', 'violationEvents', `${anonUid}_1`), {
      seq: 1,
      studentAuthUid: anonUid,
      sessionId: 'SESS_VAL',
      type: 'tab_switch',
      advisoryOnly: true,
      occurredAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    setDoc(doc(anonCtx.firestore(), 'submissions', `SESS_VAL_${anonUid}`), {
      id: `SESS_VAL_${anonUid}`,
      studentName: 'تلميذ مجهول المصادقة',
      studentAuthUid: anonUid,
      sessionId: 'SESS_VAL',
      ownerRef,
      answers: { q1: 'إجابة تجريبية' },
      analysis: { classification: 'تفكير نقدي' },
      submittedAt: serverTimestamp(),
    })
  );

  // Case 19c: Mismatched UID, frozen session, and client-set trustedAnalysis MUST fail for Anonymous Auth
  await assertFails(
    setDoc(doc(anonCtx.firestore(), 'sessions', 'SESS_VAL', 'presence', 'other_anon_uid'), {
      sessionId: 'SESS_VAL',
      studentAuthUid: 'other_anon_uid',
      status: 'active',
      lastHeartbeatAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(anonCtx.firestore(), 'sessions', 'SESS_FROZ', 'presence', anonUid), {
      sessionId: 'SESS_FROZ',
      studentAuthUid: anonUid,
      status: 'active',
      lastHeartbeatAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(anonCtx.firestore(), 'submissions', `SESS_VAL_${anonUid}_fake`), {
      id: `SESS_VAL_${anonUid}_fake`,
      studentName: 'مزور',
      studentAuthUid: anonUid,
      sessionId: 'SESS_VAL',
      ownerRef,
      answers: { q1: 'x' },
      analysis: { classification: 'y' },
      trustedAnalysis: true,
      submittedAt: serverTimestamp(),
    })
  );

  // Case 19d (Phase C1.3.1): Explicit Student A -> Student B spoofing & forged eventId/signatureIntegrity MUST fail
  const otherAnonUid = 'anon_stu_b';
  // Attack 1: Student A tries to create a violationEvent with Student B's eventId prefix
  await assertFails(
    setDoc(doc(anonCtx.firestore(), 'sessions', 'SESS_VAL', 'violationEvents', `${otherAnonUid}_1`), {
      seq: 1,
      studentAuthUid: otherAnonUid,
      sessionId: 'SESS_VAL',
      type: 'tab_switch',
      advisoryOnly: true,
      occurredAt: serverTimestamp(),
    })
  );
  // Attack 2: Student A uses own eventId prefix but puts Student B's UID in payload
  await assertFails(
    setDoc(doc(anonCtx.firestore(), 'sessions', 'SESS_VAL', 'violationEvents', `${anonUid}_2`), {
      seq: 2,
      studentAuthUid: otherAnonUid,
      sessionId: 'SESS_VAL',
      type: 'tab_switch',
      advisoryOnly: true,
      occurredAt: serverTimestamp(),
    })
  );
  // Attack 3: Student A tries to create a violationEvent with mismatched eventId suffix/format
  await assertFails(
    setDoc(doc(anonCtx.firestore(), 'sessions', 'SESS_VAL', 'violationEvents', `forged_${anonUid}_3`), {
      seq: 3,
      studentAuthUid: anonUid,
      sessionId: 'SESS_VAL',
      type: 'tab_switch',
      advisoryOnly: true,
      occurredAt: serverTimestamp(),
    })
  );
  // Attack 4: Student A tries to create a submission document belonging to Student B
  await assertFails(
    setDoc(doc(anonCtx.firestore(), 'submissions', `SESS_VAL_${otherAnonUid}`), {
      id: `SESS_VAL_${otherAnonUid}`,
      studentName: 'انتحال وثيقة',
      studentAuthUid: anonUid,
      sessionId: 'SESS_VAL',
      ownerRef,
      answers: { q1: 'spoof' },
      analysis: { classification: 'spoof' },
      submittedAt: serverTimestamp(),
    })
  );
  // Attack 5: Student A sends Student B's studentAuthUid inside submission payload
  await assertFails(
    setDoc(doc(anonCtx.firestore(), 'submissions', `SESS_VAL_${anonUid}`), {
      id: `SESS_VAL_${anonUid}`,
      studentName: 'انتحال حمولة',
      studentAuthUid: otherAnonUid,
      sessionId: 'SESS_VAL',
      ownerRef,
      answers: { q1: 'spoof' },
      analysis: { classification: 'spoof' },
      submittedAt: serverTimestamp(),
    })
  );
  // Attack 6: Student A tries to set authoritative signatureIntegrity: 'valid'
  await assertFails(
    setDoc(doc(anonCtx.firestore(), 'submissions', `SESS_VAL_${anonUid}`), {
      id: `SESS_VAL_${anonUid}`,
      studentName: 'تزوير توقيع',
      studentAuthUid: anonUid,
      sessionId: 'SESS_VAL',
      ownerRef,
      answers: { q1: 'spoof' },
      analysis: { classification: 'spoof' },
      signatureIntegrity: 'valid',
      submittedAt: serverTimestamp(),
    })
  );

  // Case 20: Schema / required keys / disallowed keys / invalid IDs & types rejected
  const db1 = tch1Ctx.firestore();
  // Missing required field `class`
  await assertFails(
    setDoc(doc(db1, 'sessions', 'SESS_MISS'), {
      sessionId: 'SESS_MISS',
      ownerRef,
      teacherId: 'tch_1',
      isActive: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  // Extra disallowed key `extraField`
  await assertFails(
    setDoc(doc(db1, 'sessions', 'SESS_EXTRA'), {
      sessionId: 'SESS_EXTRA',
      ownerRef,
      teacherId: 'tch_1',
      class: '1',
      isActive: true,
      extraField: 'unexpected',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  // Invalid type for `isActive`
  await assertFails(
    setDoc(doc(db1, 'sessions', 'SESS_TYPE'), {
      sessionId: 'SESS_TYPE',
      ownerRef,
      teacherId: 'tch_1',
      class: '1',
      isActive: 'yes',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  // Invalid document ID containing disallowed characters
  await assertFails(
    setDoc(doc(db1, 'forms', 'BAD$ID!'), {
      formId: 'BAD$ID!',
      title: 'معرف غير صالح',
      teacherId: 'tch_1',
      status: 'saved',
      isTemplate: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
});

test('15. Bootstrap admin (phillofikr@gmail.com) is isolated from other teachers data while retaining own-record & template access', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false, 'teacher');
  const ownerRef1 = 'own_55555555555555555555555555555555';
  await seedSessionBundle('SESS_BOOT_T1', 'tch_1', ownerRef1, true);

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'sessions', 'SESS_BOOT_T1', 'presence', 'stu_1'), {
      sessionId: 'SESS_BOOT_T1',
      studentAuthUid: 'stu_1',
      status: 'active',
      lastHeartbeatAt: new Date(),
    });
    await setDoc(doc(db, 'sessions', 'SESS_BOOT_T1', 'violationEvents', 'stu_1_1'), {
      seq: 1,
      studentAuthUid: 'stu_1',
      sessionId: 'SESS_BOOT_T1',
      type: 'tab_switch',
      advisoryOnly: true,
      occurredAt: new Date(),
    });
    await setDoc(doc(db, 'submissions', 'SESS_BOOT_T1_stu_1'), {
      id: 'SESS_BOOT_T1_stu_1',
      studentName: 'هاجر',
      studentAuthUid: 'stu_1',
      sessionId: 'SESS_BOOT_T1',
      ownerRef: ownerRef1,
      teacherId: 'tch_1',
      answers: { q1: 'إجابة' },
      analysis: { classification: 'تفكير نقدي' },
      submittedAt: new Date(),
    });
    await setDoc(doc(db, 'forms', 'FRM_BOOT_PRIV'), {
      formId: 'FRM_BOOT_PRIV',
      title: 'استمارة خاصة',
      teacherId: 'tch_1',
      status: 'published',
      isTemplate: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await setDoc(doc(db, 'reports', 'REP_BOOT_T1'), {
      id: 'REP_BOOT_T1',
      reporterUid: 'tch_1',
      description: 'بلاغ خاص',
      status: 'pending',
      createdAt: new Date(),
    });
    await setDoc(doc(db, 'users', 'tch_1', 'notificationSettings', 'default'), {
      teacherId: 'tch_1',
      teacherEmail: 'prof1@example.ma',
      consentAccepted: true,
      disableAllExternal: false,
      channels: { inApp: true, email: false, whatsapp: false },
      emailConfig: { address: 'prof1@example.ma', verified: false },
      whatsappConfig: {
        countryCode: '+212',
        phoneNumber: '600000000',
        e164Phone: '+212600000000',
        consentAccepted: false,
        verified: false,
      },
      messageTypes: {
        classAlerts: true,
        studentAlerts: true,
        aiRecommendations: true,
        sessionSummaries: true,
      },
      updatedAt: new Date().toISOString(),
    });
    await setDoc(doc(db, 'users', 'tch_1', 'notifications', 'N_BOOT_T1'), {
      id: 'N_BOOT_T1',
      teacherId: 'tch_1',
      teacherEmail: 'prof1@example.ma',
      title: 'تنبيه خاص',
      indicatorType: 'critical_thinking_difficulty',
      indicatorLabel: 'صعوبة',
      category: 'class_alert',
      sessionId: 'SESS_BOOT_T1',
      sessionTitle: 'جلسة',
      classNameLabel: '1',
      gradeLevel: 'جذع مشترك',
      summary: 'ملخص',
      priority: 'عادي',
      recommendation: 'توصية',
      reportPath: '/report',
      isRead: false,
      createdAt: new Date().toISOString(),
    });
  });

  const bootAdmin = testEnv.authenticatedContext('adm_boot', {
    email: 'phillofikr@gmail.com',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const db = bootAdmin.firestore();

  // Denied on another teacher's private records across all collections
  await assertFails(getDoc(doc(db, 'sessions', 'SESS_BOOT_T1')));
  await assertFails(getDocs(collection(db, 'sessions')));
  await assertFails(updateDoc(doc(db, 'sessions', 'SESS_BOOT_T1'), { isActive: false, updatedAt: serverTimestamp() }));
  await assertFails(deleteDoc(doc(db, 'sessions', 'SESS_BOOT_T1')));
  await assertFails(getDoc(doc(db, 'sessions', 'SESS_BOOT_T1', 'presence', 'stu_1')));
  await assertFails(getDocs(collection(db, 'sessions', 'SESS_BOOT_T1', 'presence')));
  await assertFails(deleteDoc(doc(db, 'sessions', 'SESS_BOOT_T1', 'presence', 'stu_1')));
  await assertFails(getDoc(doc(db, 'sessions', 'SESS_BOOT_T1', 'violationEvents', 'stu_1_1')));
  await assertFails(getDocs(collection(db, 'sessions', 'SESS_BOOT_T1', 'violationEvents')));
  await assertFails(deleteDoc(doc(db, 'sessions', 'SESS_BOOT_T1', 'violationEvents', 'stu_1_1')));
  await assertFails(getDoc(doc(db, 'submissions', 'SESS_BOOT_T1_stu_1')));
  await assertFails(getDocs(collection(db, 'submissions')));
  await assertFails(updateDoc(doc(db, 'submissions', 'SESS_BOOT_T1_stu_1'), { teacherNotes: 'مرفوض', cloudSyncedAt: serverTimestamp() }));
  await assertFails(deleteDoc(doc(db, 'submissions', 'SESS_BOOT_T1_stu_1')));
  await assertFails(getDocs(collection(db, 'publicSessions')));
  await assertFails(getDoc(doc(db, 'forms', 'FRM_BOOT_PRIV')));
  await assertFails(getDocs(query(collection(db, 'forms'), where('teacherId', '==', 'tch_1'))));
  await assertFails(updateDoc(doc(db, 'forms', 'FRM_BOOT_PRIV'), { title: 'مرفوض', updatedAt: serverTimestamp() }));
  await assertFails(deleteDoc(doc(db, 'forms', 'FRM_BOOT_PRIV')));
  await assertFails(getDoc(doc(db, 'reports', 'REP_BOOT_T1')));
  await assertFails(getDocs(collection(db, 'reports')));
  await assertFails(getDoc(doc(db, 'users', 'tch_1', 'notificationSettings', 'default')));
  await assertFails(updateDoc(doc(db, 'users', 'tch_1', 'notificationSettings', 'default'), { disableAllExternal: true, updatedAt: new Date().toISOString() }));
  await assertFails(deleteDoc(doc(db, 'users', 'tch_1', 'notificationSettings', 'default')));
  await assertFails(getDoc(doc(db, 'users', 'tch_1', 'notifications', 'N_BOOT_T1')));
  await assertFails(getDocs(collection(db, 'users', 'tch_1', 'notifications')));
  await assertFails(deleteDoc(doc(db, 'users', 'tch_1', 'notifications', 'N_BOOT_T1')));

  // Allowed: managing central templates
  await assertSucceeds(
    setDoc(doc(db, 'forms', 'FRM_BOOT_TPL'), {
      formId: 'FRM_BOOT_TPL',
      title: 'قالب مركزي',
      teacherId: 'adm_boot',
      status: 'published',
      isTemplate: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(updateDoc(doc(db, 'forms', 'FRM_BOOT_TPL'), { title: 'قالب محدث', updatedAt: serverTimestamp() }));
  await assertSucceeds(deleteDoc(doc(db, 'forms', 'FRM_BOOT_TPL')));

  // Allowed: bootstrap admin acting as owner on own session, notificationSettings, notifications, and reports
  const ownRef = 'own_56565656565656565656565656565656';
  await assertSucceeds(
    setDoc(doc(db, 'sessions', 'SESS_BOOT_OWN'), {
      sessionId: 'SESS_BOOT_OWN',
      ownerRef: ownRef,
      teacherId: 'adm_boot',
      teacherEmail: 'phillofikr@gmail.com',
      class: '1',
      isActive: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    setDoc(doc(db, 'users', 'adm_boot', 'notificationSettings', 'default'), {
      teacherId: 'adm_boot',
      teacherEmail: 'phillofikr@gmail.com',
      consentAccepted: true,
      disableAllExternal: false,
      channels: { inApp: true, email: false, whatsapp: false },
      emailConfig: { address: 'phillofikr@gmail.com', verified: false },
      whatsappConfig: {
        countryCode: '+212',
        phoneNumber: '',
        e164Phone: '',
        consentAccepted: false,
        verified: false,
      },
      messageTypes: {
        classAlerts: true,
        studentAlerts: true,
        aiRecommendations: true,
        sessionSummaries: true,
      },
      updatedAt: new Date().toISOString(),
    })
  );
  await assertSucceeds(getDoc(doc(db, 'users', 'adm_boot', 'notificationSettings', 'default')));
  await assertSucceeds(
    updateDoc(doc(db, 'users', 'adm_boot', 'notificationSettings', 'default'), {
      disableAllExternal: true,
      updatedAt: new Date().toISOString(),
    })
  );
  await assertSucceeds(deleteDoc(doc(db, 'users', 'adm_boot', 'notificationSettings', 'default')));

  await assertSucceeds(
    setDoc(doc(db, 'users', 'adm_boot', 'notifications', 'N_BOOT_OWN'), {
      id: 'N_BOOT_OWN',
      teacherId: 'adm_boot',
      teacherEmail: 'phillofikr@gmail.com',
      title: 'تنبيهي',
      indicatorType: 'individual_follow_up',
      indicatorLabel: 'متابعة',
      category: 'student_alert',
      sessionId: 'SESS_BOOT_OWN',
      sessionTitle: 'جلستي',
      classNameLabel: '1',
      gradeLevel: 'جذع مشترك',
      summary: 'ملخص',
      priority: 'مهم',
      recommendation: 'توصية',
      reportPath: '/report',
      isRead: false,
      createdAt: new Date().toISOString(),
    })
  );
  await assertSucceeds(getDoc(doc(db, 'users', 'adm_boot', 'notifications', 'N_BOOT_OWN')));
  await assertSucceeds(
    updateDoc(doc(db, 'users', 'adm_boot', 'notifications', 'N_BOOT_OWN'), {
      isRead: true,
      readAt: new Date().toISOString(),
    })
  );
  await assertSucceeds(deleteDoc(doc(db, 'users', 'adm_boot', 'notifications', 'N_BOOT_OWN')));

  await assertSucceeds(
    setDoc(doc(db, 'reports', 'REP_BOOT_OWN'), {
      id: 'REP_BOOT_OWN',
      reporterUid: 'adm_boot',
      sessionId: 'SESS_BOOT_OWN',
      description: 'بلاغ يخص جلستي',
      status: 'pending',
      createdAt: serverTimestamp(),
    })
  );
  await assertSucceeds(getDoc(doc(db, 'reports', 'REP_BOOT_OWN')));
});

test('16. Blocks teacherEmail fallback spoofing on sessions and foreign sessionId/ownerRef on teacher submissions and reports', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false, 'teacher');
  await seedTeacher('tch_2', 'prof2@example.ma', false, 'teacher');
  await seedTeacher('adm_1', 'admin@example.ma', false, 'admin');
  await seedAdmin('adm_1', 'admin@example.ma', false);

  const ownerRef1 = 'own_66666666666666666666666666666666';
  const ownerRefLegacy = 'own_77777777777777777777777777777777';
  const wrongOwnerRef = 'own_99999999999999999999999999999999';
  await seedSessionBundle('SESS_T1_REAL', 'tch_1', ownerRef1, true);

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'sessions', 'SESS_UID_MISMATCH'), {
      sessionId: 'SESS_UID_MISMATCH',
      ownerRef: ownerRef1,
      teacherId: 'tch_1',
      teacherEmail: 'prof2@example.ma',
      class: '1',
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await setDoc(doc(db, 'sessions', 'SESS_OWNERREF_ONLY'), {
      sessionId: 'SESS_OWNERREF_ONLY',
      ownerRef: ownerRef1,
      teacherEmail: 'prof2@example.ma',
      class: '1',
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await setDoc(doc(db, 'sessions', 'SESS_LEGACY_EMAIL'), {
      sessionId: 'SESS_LEGACY_EMAIL',
      teacherEmail: 'prof2@example.ma',
      class: '1',
      isActive: true,
    });
  });

  const tch1Ctx = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const tch2Ctx = testEnv.authenticatedContext('tch_2', {
    email: 'prof2@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const admCtx = testEnv.authenticatedContext('adm_1', {
    email: 'admin@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });

  // 1. teacherEmail match CANNOT override mismatched teacherId or existing ownerRef
  await assertFails(
    updateDoc(doc(tch2Ctx.firestore(), 'sessions', 'SESS_UID_MISMATCH'), {
      isActive: false,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(tch2Ctx.firestore(), 'sessions', 'SESS_OWNERREF_ONLY'), {
      teacherId: 'tch_2',
      isActive: false,
      updatedAt: serverTimestamp(),
    })
  );

  // 2. True legacy session (no teacherId, no ownerRef) permits one-time backfill by matching verified teacherEmail
  await assertSucceeds(
    updateDoc(doc(tch2Ctx.firestore(), 'sessions', 'SESS_LEGACY_EMAIL'), {
      ownerRef: ownerRefLegacy,
      teacherId: 'tch_2',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 3. Direct teacher/admin submission create requires owned sessionId and matching ownerRef
  await assertFails(
    setDoc(doc(tch2Ctx.firestore(), 'submissions', 'SESS_T1_REAL_forged2'), {
      id: 'SESS_T1_REAL_forged2',
      studentName: 'محاولة منتحلة',
      studentAuthUid: 'stu_forged2',
      sessionId: 'SESS_T1_REAL',
      ownerRef: ownerRef1,
      teacherId: 'tch_2',
      answers: { q1: 'إجابة' },
      analysis: { classification: 'تفكير نقدي' },
      cloudSyncedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(admCtx.firestore(), 'submissions', 'SESS_T1_REAL_forgedadm'), {
      id: 'SESS_T1_REAL_forgedadm',
      studentName: 'محاولة مدير',
      studentAuthUid: 'stu_forgedadm',
      sessionId: 'SESS_T1_REAL',
      ownerRef: ownerRef1,
      teacherId: 'adm_1',
      answers: { q1: 'إجابة' },
      analysis: { classification: 'تفكير نقدي' },
      cloudSyncedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(tch1Ctx.firestore(), 'submissions', 'SESS_T1_REAL_badref'), {
      id: 'SESS_T1_REAL_badref',
      studentName: 'مرجع غير مطابق',
      studentAuthUid: 'stu_badref',
      sessionId: 'SESS_T1_REAL',
      ownerRef: wrongOwnerRef,
      teacherId: 'tch_1',
      answers: { q1: 'إجابة' },
      analysis: { classification: 'تفكير نقدي' },
      cloudSyncedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    setDoc(doc(tch1Ctx.firestore(), 'submissions', 'SESS_T1_REAL_own'), {
      id: 'SESS_T1_REAL_own',
      studentName: 'مشاركة صحيحة',
      studentAuthUid: 'stu_own1',
      sessionId: 'SESS_T1_REAL',
      ownerRef: ownerRef1,
      teacherId: 'tch_1',
      answers: { q1: 'إجابة موثقة' },
      analysis: { classification: 'فضول معرفي' },
      cloudSyncedAt: serverTimestamp(),
    })
  );

  // 4. Reports create rejects foreign sessionId for teacher & admin, allows owned sessionId or omitted sessionId
  await assertFails(
    setDoc(doc(tch2Ctx.firestore(), 'reports', 'REP_FOREIGN_T2'), {
      id: 'REP_FOREIGN_T2',
      reporterUid: 'tch_2',
      sessionId: 'SESS_T1_REAL',
      description: 'بلاغ على جلسة غير مملوكة',
      status: 'pending',
      createdAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(admCtx.firestore(), 'reports', 'REP_FOREIGN_ADM'), {
      id: 'REP_FOREIGN_ADM',
      reporterUid: 'adm_1',
      sessionId: 'SESS_T1_REAL',
      description: 'بلاغ مدير على جلسة غير مملوكة',
      status: 'pending',
      createdAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    setDoc(doc(tch1Ctx.firestore(), 'reports', 'REP_OWN_T1'), {
      id: 'REP_OWN_T1',
      reporterUid: 'tch_1',
      sessionId: 'SESS_T1_REAL',
      description: 'بلاغ على جلستي',
      status: 'pending',
      createdAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    setDoc(doc(tch2Ctx.firestore(), 'reports', 'REP_NO_SESS_T2'), {
      id: 'REP_NO_SESS_T2',
      reporterUid: 'tch_2',
      description: 'بلاغ عام دون جلسة',
      status: 'pending',
      createdAt: serverTimestamp(),
    })
  );
});

test('17. /pedagogicalResources enforces admin-only management, published-only teacher reads, safe https URLs, and immutability', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false, 'teacher');
  await seedTeacher('adm_1', 'admin@example.ma', false, 'admin');
  await seedAdmin('adm_1', 'admin@example.ma', false);

  const admCtx = testEnv.authenticatedContext('adm_1', {
    email: 'admin@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const tch1Ctx = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const guestCtx = testEnv.unauthenticatedContext();
  const stuCtx = testEnv.authenticatedContext('stu_1', {
    firebase: { sign_in_provider: 'anonymous' },
  });

  const nowIso = new Date().toISOString();

  // Admin creates published & archived resources -> succeeds; unsafe URLs -> rejected
  await assertSucceeds(
    setDoc(doc(admCtx.firestore(), 'pedagogicalResources', 'RES_PUB'), {
      id: 'RES_PUB',
      kind: 'resource',
      title: 'دليل تدريس الإشكالية',
      subtitle: 'مذكرة منهجية',
      targetLevel: 'جذع مشترك',
      summary: 'ملخص تطبيقي لتدبير لحظة البناء الإشكالي داخل الفصل.',
      resourceUrl: 'https://example.ma/guide.pdf',
      status: 'published',
      createdByUid: 'adm_1',
      createdAt: nowIso,
      updatedAt: nowIso,
    })
  );
  await assertSucceeds(
    setDoc(doc(admCtx.firestore(), 'pedagogicalResources', 'RES_ARCH'), {
      id: 'RES_ARCH',
      kind: 'article',
      title: 'مسودة مقال مؤرشف',
      subtitle: 'غير منشور',
      targetLevel: 'ثانية باكالوريا',
      summary: 'محتوى مؤرشف للمراجعة الداخلية من طرف الإدارة فقط.',
      status: 'archived',
      createdByUid: 'adm_1',
      createdAt: nowIso,
      updatedAt: nowIso,
    })
  );
  await assertFails(
    setDoc(doc(admCtx.firestore(), 'pedagogicalResources', 'RES_BAD_JS'), {
      id: 'RES_BAD_JS',
      kind: 'resource',
      title: 'رابط خبيث',
      subtitle: 'مرفوض',
      targetLevel: 'جذع مشترك',
      summary: 'محاولة حقن رابط javascript.',
      resourceUrl: 'javascript:alert(1)',
      status: 'published',
      createdByUid: 'adm_1',
      createdAt: nowIso,
      updatedAt: nowIso,
    })
  );
  await assertFails(
    setDoc(doc(admCtx.firestore(), 'pedagogicalResources', 'RES_BAD_HTTP'), {
      id: 'RES_BAD_HTTP',
      kind: 'resource',
      title: 'رابط غير مشفر',
      subtitle: 'مرفوض',
      targetLevel: 'جذع مشترك',
      summary: 'محاولة استخدام http غير آمن.',
      resourceUrl: 'http://example.ma/insecure.pdf',
      status: 'published',
      createdByUid: 'adm_1',
      createdAt: nowIso,
      updatedAt: nowIso,
    })
  );

  // Admin reads/lists both statuses and updates safe fields; cannot mutate id or createdAt
  await assertSucceeds(getDoc(doc(admCtx.firestore(), 'pedagogicalResources', 'RES_PUB')));
  await assertSucceeds(getDoc(doc(admCtx.firestore(), 'pedagogicalResources', 'RES_ARCH')));
  await assertSucceeds(getDocs(collection(admCtx.firestore(), 'pedagogicalResources')));
  await assertSucceeds(
    updateDoc(doc(admCtx.firestore(), 'pedagogicalResources', 'RES_PUB'), {
      title: 'دليل تدريس الإشكالية المحدث',
      updatedAt: new Date().toISOString(),
    })
  );
  await assertFails(
    updateDoc(doc(admCtx.firestore(), 'pedagogicalResources', 'RES_PUB'), {
      id: 'RES_OTHER',
      updatedAt: new Date().toISOString(),
    })
  );
  await assertFails(
    updateDoc(doc(admCtx.firestore(), 'pedagogicalResources', 'RES_PUB'), {
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: new Date().toISOString(),
    })
  );

  // Active teacher reads published resource and published-only query; denied archived, unfiltered list, and writes
  await assertSucceeds(getDoc(doc(tch1Ctx.firestore(), 'pedagogicalResources', 'RES_PUB')));
  await assertSucceeds(
    getDocs(query(collection(tch1Ctx.firestore(), 'pedagogicalResources'), where('status', '==', 'published')))
  );
  await assertFails(getDoc(doc(tch1Ctx.firestore(), 'pedagogicalResources', 'RES_ARCH')));
  await assertFails(getDocs(collection(tch1Ctx.firestore(), 'pedagogicalResources')));
  await assertFails(
    setDoc(doc(tch1Ctx.firestore(), 'pedagogicalResources', 'RES_TCH'), {
      id: 'RES_TCH',
      kind: 'article',
      title: 'مقال غير مصرح',
      subtitle: 'مرفوض',
      targetLevel: 'جذع مشترك',
      summary: 'لا يحق للأستاذ إنشاء مورد مركزي.',
      status: 'published',
      createdByUid: 'tch_1',
      createdAt: nowIso,
      updatedAt: nowIso,
    })
  );
  await assertFails(
    updateDoc(doc(tch1Ctx.firestore(), 'pedagogicalResources', 'RES_PUB'), {
      title: 'تعديل مرفوض',
      updatedAt: new Date().toISOString(),
    })
  );
  await assertFails(deleteDoc(doc(tch1Ctx.firestore(), 'pedagogicalResources', 'RES_PUB')));

  // Unauthenticated guest and anonymous student denied get & list
  await assertFails(getDoc(doc(guestCtx.firestore(), 'pedagogicalResources', 'RES_PUB')));
  await assertFails(
    getDocs(query(collection(guestCtx.firestore(), 'pedagogicalResources'), where('status', '==', 'published')))
  );
  await assertFails(getDoc(doc(stuCtx.firestore(), 'pedagogicalResources', 'RES_PUB')));
  await assertFails(
    getDocs(query(collection(stuCtx.firestore(), 'pedagogicalResources'), where('status', '==', 'published')))
  );

  // Admin deletes both resources -> succeeds
  await assertSucceeds(deleteDoc(doc(admCtx.firestore(), 'pedagogicalResources', 'RES_ARCH')));
  await assertSucceeds(deleteDoc(doc(admCtx.firestore(), 'pedagogicalResources', 'RES_PUB')));
});

test('18. C1.4.1 Blocks anonymous student from modifying teacher, admin, or platform data across all collections', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false, 'teacher');
  const ownerRef = 'own_88888888888888888888888888888881';
  await seedSessionBundle('SESS_ISO18', 'tch_1', ownerRef, true);

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'forms', 'FRM_ISO18'), {
      formId: 'FRM_ISO18',
      title: 'استمارة خاصة',
      teacherId: 'tch_1',
      status: 'published',
      isTemplate: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await setDoc(doc(db, 'config', 'landingPage'), { heroTitle: 'PhiloScan' });
    await setDoc(doc(db, 'users', 'tch_1', 'notifications', 'N_ISO18'), {
      id: 'N_ISO18',
      teacherId: 'tch_1',
      teacherEmail: 'prof1@example.ma',
      title: 'تنبيه',
      indicatorType: 'critical_thinking_difficulty',
      indicatorLabel: 'صعوبة',
      category: 'class_alert',
      sessionId: 'SESS_ISO18',
      sessionTitle: 'جلسة',
      classNameLabel: '1',
      gradeLevel: 'جذع مشترك',
      summary: 'ملخص',
      priority: 'عادي',
      recommendation: 'توصية',
      reportPath: '/report',
      isRead: false,
      createdAt: new Date().toISOString(),
    });
    await setDoc(doc(db, 'users', 'tch_1', 'notificationSettings', 'default'), {
      teacherId: 'tch_1',
      teacherEmail: 'prof1@example.ma',
      consentAccepted: true,
      disableAllExternal: false,
      channels: { inApp: true, email: false, whatsapp: false },
      emailConfig: { address: 'prof1@example.ma', verified: false },
      whatsappConfig: {
        countryCode: '+212',
        phoneNumber: '',
        e164Phone: '',
        consentAccepted: false,
        verified: false,
      },
      messageTypes: {
        classAlerts: true,
        studentAlerts: true,
        aiRecommendations: true,
        sessionSummaries: true,
      },
      updatedAt: new Date().toISOString(),
    });
  });

  const stuCtx = testEnv.authenticatedContext('anon_iso_18', {
    firebase: { sign_in_provider: 'anonymous' },
  });
  const sdb = stuCtx.firestore();

  await assertFails(updateDoc(doc(sdb, 'teachers', 'tch_1'), { fullName: 'تعديل طالب', updatedAt: serverTimestamp() }));
  await assertFails(updateDoc(doc(sdb, 'sessions', 'SESS_ISO18'), { isActive: false, updatedAt: serverTimestamp() }));
  await assertFails(deleteDoc(doc(sdb, 'sessions', 'SESS_ISO18')));
  await assertFails(updateDoc(doc(sdb, 'publicSessions', 'SESS_ISO18'), { isActive: false, updatedAt: serverTimestamp() }));
  await assertFails(deleteDoc(doc(sdb, 'publicSessions', 'SESS_ISO18')));
  await assertFails(deleteDoc(doc(sdb, 'ownerLinks', ownerRef)));
  await assertFails(updateDoc(doc(sdb, 'forms', 'FRM_ISO18'), { title: 'معدل', updatedAt: serverTimestamp() }));
  await assertFails(deleteDoc(doc(sdb, 'forms', 'FRM_ISO18')));
  await assertFails(setDoc(doc(sdb, 'config', 'landingPage'), { heroTitle: 'Hacked' }));
  await assertFails(setDoc(doc(sdb, 'stats', 'public'), { totalSessions: 999 }));
  await assertFails(
    updateDoc(doc(sdb, 'users', 'tch_1', 'notifications', 'N_ISO18'), {
      isRead: true,
      readAt: new Date().toISOString(),
    })
  );
  await assertFails(
    updateDoc(doc(sdb, 'users', 'tch_1', 'notificationSettings', 'default'), {
      disableAllExternal: true,
      updatedAt: new Date().toISOString(),
    })
  );
});

test('19. C1.4.1 Enforces strict studentAuthUid, sessionId, seq bounds (1..50 int), and blocks tampering with trusted analysis/verification fields', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false, 'teacher');
  const ownerRef = 'own_88888888888888888888888888888882';
  await seedSessionBundle('SESS_ISO19', 'tch_1', ownerRef, true);

  const stuCtx = testEnv.authenticatedContext('anon_iso_19', {
    firebase: { sign_in_provider: 'anonymous' },
  });
  const tchCtx = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const sdb = stuCtx.firestore();

  // violationEvents: seq=0, seq=-1, seq=51, seq=1.5, eventId/seq mismatch, sessionId mismatch, non-existent session
  for (const [id, seq, sess] of [
    ['anon_iso_19_0', 0, 'SESS_ISO19'],
    ['anon_iso_19_-1', -1, 'SESS_ISO19'],
    ['anon_iso_19_51', 51, 'SESS_ISO19'],
    ['anon_iso_19_2', 1.5, 'SESS_ISO19'],
    ['anon_iso_19_2', 1, 'SESS_ISO19'],
    ['anon_iso_19_1', 1, 'SESS_OTHER'],
  ] as const) {
    await assertFails(
      setDoc(doc(sdb, 'sessions', 'SESS_ISO19', 'violationEvents', id), {
        seq,
        studentAuthUid: 'anon_iso_19',
        sessionId: sess,
        type: 'tab_switch',
        advisoryOnly: true,
        occurredAt: serverTimestamp(),
      })
    );
  }
  await assertFails(
    setDoc(doc(sdb, 'sessions', 'SESS_NO_EXIST', 'violationEvents', 'anon_iso_19_1'), {
      seq: 1,
      studentAuthUid: 'anon_iso_19',
      sessionId: 'SESS_NO_EXIST',
      type: 'tab_switch',
      advisoryOnly: true,
      occurredAt: serverTimestamp(),
    })
  );

  // presence: sessionId mismatch & non-existent session
  await assertFails(
    setDoc(doc(sdb, 'sessions', 'SESS_ISO19', 'presence', 'anon_iso_19'), {
      sessionId: 'SESS_OTHER',
      studentAuthUid: 'anon_iso_19',
      status: 'active',
      lastHeartbeatAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(sdb, 'sessions', 'SESS_NO_EXIST', 'presence', 'anon_iso_19'), {
      sessionId: 'SESS_NO_EXIST',
      studentAuthUid: 'anon_iso_19',
      status: 'active',
      lastHeartbeatAt: serverTimestamp(),
    })
  );

  // submissions: valid base create, then verify owner teacher cannot tamper with answers/studentAuthUid or inject verification fields
  await assertFails(
    setDoc(doc(sdb, 'submissions', 'SESS_NO_EXIST_anon_iso_19'), {
      id: 'SESS_NO_EXIST_anon_iso_19',
      studentName: 'سلمى',
      studentAuthUid: 'anon_iso_19',
      sessionId: 'SESS_NO_EXIST',
      ownerRef,
      answers: { q1: 'إجابة' },
      analysis: { classification: 'تفكير نقدي' },
      submittedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    setDoc(doc(sdb, 'submissions', 'SESS_ISO19_anon_iso_19'), {
      id: 'SESS_ISO19_anon_iso_19',
      studentName: 'سلمى',
      studentAuthUid: 'anon_iso_19',
      sessionId: 'SESS_ISO19',
      ownerRef,
      answers: { q1: 'إجابة أصلية' },
      analysis: { classification: 'فضول معرفي' },
      submittedAt: serverTimestamp(),
    })
  );
  const tdb = tchCtx.firestore();
  await assertFails(
    updateDoc(doc(tdb, 'submissions', 'SESS_ISO19_anon_iso_19'), {
      answers: { q1: 'تم تغيير الإجابة' },
      cloudSyncedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(tdb, 'submissions', 'SESS_ISO19_anon_iso_19'), {
      studentAuthUid: 'other_uid',
      cloudSyncedAt: serverTimestamp(),
    })
  );
  for (const fieldPayload of [
    { trustedAnalysis: { classification: 'forged' } },
    { analysisStatus: 'verified' },
    { signatureIntegrity: 'valid' },
    { syncState: 'synced' },
  ]) {
    await assertFails(
      updateDoc(doc(tdb, 'submissions', 'SESS_ISO19_anon_iso_19'), {
        ...fieldPayload,
        cloudSyncedAt: serverTimestamp(),
      })
    );
  }
});

test('20. C1.4.1 Rejects orphan or mismatched publicSessions and ownerLinks creates outside atomic sessions writeBatch (getAfter)', async () => {
  await seedTeacher('tch_1', 'prof1@example.ma', false, 'teacher');
  const tchCtx = testEnv.authenticatedContext('tch_1', {
    email: 'prof1@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  });
  const db = tchCtx.firestore();
  const ownerRef = 'own_88888888888888888888888888888883';
  const wrongOwnerRef = 'own_88888888888888888888888888888884';

  // 1. Orphan publicSessions create without matching sessions doc -> rejected
  await assertFails(
    setDoc(doc(db, 'publicSessions', 'SESS_ORPH_PUB'), {
      sessionId: 'SESS_ORPH_PUB',
      ownerRef,
      class: '1',
      isActive: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 2. Orphan ownerLinks create without matching sessions doc -> rejected
  await assertFails(
    setDoc(doc(db, 'ownerLinks', ownerRef), {
      ownerRef,
      teacherId: 'tch_1',
      sessionId: 'SESS_ORPH_LINK',
      createdAt: serverTimestamp(),
    })
  );

  // 3. Batch where publicSessions.ownerRef != sessions.ownerRef -> rejected
  const badPubBatch = writeBatch(db);
  badPubBatch.set(doc(db, 'sessions', 'SESS_BAD_PUB'), {
    sessionId: 'SESS_BAD_PUB',
    ownerRef,
    teacherId: 'tch_1',
    class: '1',
    isActive: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  badPubBatch.set(doc(db, 'publicSessions', 'SESS_BAD_PUB'), {
    sessionId: 'SESS_BAD_PUB',
    ownerRef: wrongOwnerRef,
    class: '1',
    isActive: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  await assertFails(badPubBatch.commit());

  // 4. Batch where ownerLinks.ownerRef != sessions.ownerRef -> rejected
  const badLinkBatch = writeBatch(db);
  badLinkBatch.set(doc(db, 'sessions', 'SESS_BAD_LINK'), {
    sessionId: 'SESS_BAD_LINK',
    ownerRef,
    teacherId: 'tch_1',
    class: '1',
    isActive: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  badLinkBatch.set(doc(db, 'ownerLinks', wrongOwnerRef), {
    ownerRef: wrongOwnerRef,
    teacherId: 'tch_1',
    sessionId: 'SESS_BAD_LINK',
    createdAt: serverTimestamp(),
  });
  await assertFails(badLinkBatch.commit());
});

test('21. /submissions short-circuit hardening blocks student teacher-field injection, malformed updates, and foreign teacher writes', async () => {
  const sessionId = 'SESS_HARDEN_21';
  const ownerRef = 'own_77777777777777777777777777777721';
  const studentUid = 'stu_harden_21';
  const subId = `${sessionId}_${studentUid}`;

  await seedTeacher('tch_owner_21', 'owner21@example.ma');
  await seedTeacher('tch_foreign_21', 'foreign21@example.ma');
  await seedSessionBundle(sessionId, 'tch_owner_21', ownerRef, true);

  const studentDb = testEnv.authenticatedContext(studentUid, {
    firebase: { sign_in_provider: 'anonymous' },
  }).firestore();
  const ownerDb = testEnv.authenticatedContext('tch_owner_21', {
    email: 'owner21@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  }).firestore();
  const foreignDb = testEnv.authenticatedContext('tch_foreign_21', {
    email: 'foreign21@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  }).firestore();

  const validHash = 'a'.repeat(64);
  const validHmac = 'b'.repeat(64);
  const basePayload = {
    id: subId,
    studentAuthUid: studentUid,
    studentName: 'Student 21',
    sessionId,
    ownerRef,
    answers: { q1: 'Philosophical answer' },
    analysis: { summary: 'Initial summary' },
    teacherNotes: '',
    deliveryReceiptId: 'rcpt_21_valid',
    deliveredAt: new Date().toISOString(),
    deliveryChannel: 'realtime_direct',
    reliabilityIndex: 92,
    signedEnvelope: {
      schemaVersion: 1,
      submissionId: subId,
      sessionId,
      studentAuthUid: studentUid,
      answersHash: validHash,
      analysisHash: validHash,
      analysisOrigin: 'heuristic',
      signedAt: new Date().toISOString(),
      jti: 'jti_test_21_valid',
      hmac: validHmac,
    },
    submittedAt: serverTimestamp(),
  };

  // 1. Student injecting non-empty teacherNotes -> denied
  await assertFails(
    setDoc(doc(studentDb, 'submissions', subId), {
      ...basePayload,
      teacherNotes: 'Injected teacher approval',
    })
  );

  // 2. Student injecting non-null overriddenClassification -> denied
  await assertFails(
    setDoc(doc(studentDb, 'submissions', subId), {
      ...basePayload,
      overriddenClassification: 'excellent',
    })
  );

  // 3. Valid full-payload student submission (with empty teacherNotes) -> allowed
  await assertSucceeds(setDoc(doc(studentDb, 'submissions', subId), basePayload));

  // 4. Forged duplicate retry with same deterministic ID -> denied
  await assertFails(
    setDoc(doc(studentDb, 'submissions', subId), {
      ...basePayload,
      answers: { q1: 'Tampered retry answer' },
    })
  );

  // 5. Foreign teacher update -> denied
  await assertFails(
    updateDoc(doc(foreignDb, 'submissions', subId), {
      teacherNotes: 'Foreign teacher note',
      cloudSyncedAt: serverTimestamp(),
    })
  );

  // 6. Malformed update with wrong type for immutable fields -> denied cleanly
  await assertFails(
    updateDoc(doc(ownerDb, 'submissions', subId), {
      sessionId: 12345,
      cloudSyncedAt: serverTimestamp(),
    })
  );

  // 7. Student attempting update -> denied
  await assertFails(
    updateDoc(doc(studentDb, 'submissions', subId), {
      studentName: 'Renamed by student',
    })
  );

  // 8. Owner teacher valid update -> allowed
  await assertSucceeds(
    updateDoc(doc(ownerDb, 'submissions', subId), {
      teacherNotes: 'Verified pedagogical note',
      overriddenClassification: 'developing',
      cloudSyncedAt: serverTimestamp(),
    })
  );
});

test('22. /users/{uid}/notifications enforces teacher CRUD, immutable fields, and strict cross-teacher isolation', async () => {
  await seedTeacher('tch_notif_a', 'notifa@example.ma');
  await seedTeacher('tch_notif_b', 'notifb@example.ma');

  const ownerDb = testEnv.authenticatedContext('tch_notif_a', {
    email: 'notifa@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  }).firestore();
  const foreignDb = testEnv.authenticatedContext('tch_notif_b', {
    email: 'notifb@example.ma',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  }).firestore();
  const anonDb = testEnv.authenticatedContext('stu_anon_22', {
    firebase: { sign_in_provider: 'anonymous' },
  }).firestore();

  const notifId = 'notif_22_001';
  const notifRefPath = `users/tch_notif_a/notifications/${notifId}`;
  const validNotif = {
    id: notifId,
    teacherId: 'tch_notif_a',
    teacherEmail: 'notifa@example.ma',
    title: 'تنبيه بيداغوجي حول التفكير النقدي',
    indicatorType: 'critical_thinking_difficulty',
    indicatorLabel: 'صعوبة التفكير النقدي',
    category: 'class_alert',
    sessionId: 'SESS_NOTIF_22',
    sessionTitle: 'جلسة تجريبية',
    classNameLabel: '1 علوم تجريبية',
    gradeLevel: 'الأولى باكالوريا',
    summary: 'مؤشر أولي يحتاج إلى مواكبة تربوية.',
    priority: 'مهم',
    recommendation: 'إدراج وضعية إشكالية تفاعلية.',
    reportPath: '/report/SESS_NOTIF_22',
    isRead: false,
    createdAt: new Date().toISOString(),
  };

  // 1. Anonymous user cannot create or read
  await assertFails(setDoc(doc(anonDb, notifRefPath), validNotif));
  await assertFails(getDoc(doc(anonDb, notifRefPath)));

  // 2. Owner teacher cannot spoof another teacherId on create
  await assertFails(
    setDoc(doc(ownerDb, notifRefPath), { ...validNotif, teacherId: 'tch_notif_b' })
  );

  // 3. Owner teacher valid create -> allowed
  await assertSucceeds(setDoc(doc(ownerDb, notifRefPath), validNotif));

  // 4. Owner teacher get & list -> allowed
  await assertSucceeds(getDoc(doc(ownerDb, notifRefPath)));
  await assertSucceeds(getDocs(collection(ownerDb, 'users/tch_notif_a/notifications')));

  // 5. Foreign teacher get, list, update, delete -> denied
  await assertFails(getDoc(doc(foreignDb, notifRefPath)));
  await assertFails(getDocs(collection(foreignDb, 'users/tch_notif_a/notifications')));
  await assertFails(
    updateDoc(doc(foreignDb, notifRefPath), { isRead: true, readAt: new Date().toISOString() })
  );
  await assertFails(deleteDoc(doc(foreignDb, notifRefPath)));

  // 6. Owner cannot mutate immutable title or teacherId on update
  await assertFails(
    updateDoc(doc(ownerDb, notifRefPath), { title: 'Tampered title' })
  );

  // 7. Owner mark-read update -> allowed
  await assertSucceeds(
    updateDoc(doc(ownerDb, notifRefPath), { isRead: true, readAt: new Date().toISOString() })
  );

  // 8. Owner delete -> allowed
  await assertSucceeds(deleteDoc(doc(ownerDb, notifRefPath)));
});


