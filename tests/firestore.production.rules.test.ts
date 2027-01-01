import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, setDoc, serverTimestamp } from 'firebase/firestore';

const SESSION_ID = 'PROD_RULES_GUEST_RESTRICTIONS';
let testEnv: RulesTestEnvironment;

test.before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: process.env.FIREBASE_PROJECT_ID || 'demo-philoscan-rules',
    firestore: {
      host: '127.0.0.1',
      port: 8080,
      rules: fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8'),
    },
  });

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'publicSessions', SESSION_ID), {
      sessionId: SESSION_ID,
      ownerRef: 'own_0123456789abcdef0123456789abcdef',
      class: '1',
      isActive: true,
      updatedAt: new Date(),
    });
  });
});

test.after(async () => {
  await testEnv?.cleanup();
});

test('Production rules allow valid anonymous student writes', async () => {
  const uid = 'stu_prod_1';
  const anon = testEnv.authenticatedContext(uid, {
    firebase: { sign_in_provider: 'anonymous' },
  });

  await assertSucceeds(
    setDoc(doc(anon.firestore(), 'sessions', SESSION_ID, 'presence', uid), {
      sessionId: SESSION_ID,
      studentAuthUid: uid,
      status: 'active',
      lastHeartbeatAt: serverTimestamp(),
    })
  );

  await assertSucceeds(
    setDoc(doc(anon.firestore(), 'sessions', SESSION_ID, 'violationEvents', `${uid}_1`), {
      eventId: `${uid}_1`,
      seq: 1,
      studentAuthUid: uid,
      sessionId: SESSION_ID,
      type: 'tab_switch',
      occurredAt: serverTimestamp(),
    })
  );
});

test('Production rules reject unauthenticated guest writes', async () => {
  const uid = 'stu_g_0123456789abcdef';
  const guest = testEnv.unauthenticatedContext();

  await assertFails(
    setDoc(doc(guest.firestore(), 'sessions', SESSION_ID, 'presence', uid), {
      sessionId: SESSION_ID,
      studentAuthUid: uid,
      status: 'active',
      lastHeartbeatAt: serverTimestamp(),
    })
  );

  await assertFails(
    setDoc(doc(guest.firestore(), 'sessions', SESSION_ID, 'violationEvents', `${uid}_1`), {
      eventId: `${uid}_1`,
      seq: 1,
      studentAuthUid: uid,
      sessionId: SESSION_ID,
      type: 'tab_switch',
      occurredAt: serverTimestamp(),
    })
  );
});

test('Production rules reject non-anonymous authenticated writes', async () => {
  const uid = 'stu_password_1';
  const user = testEnv.authenticatedContext(uid, {
    firebase: { sign_in_provider: 'password' },
  });

  await assertFails(
    setDoc(doc(user.firestore(), 'sessions', SESSION_ID, 'presence', uid), {
      sessionId: SESSION_ID,
      studentAuthUid: uid,
      status: 'active',
      lastHeartbeatAt: serverTimestamp(),
    })
  );

  await assertFails(
    setDoc(doc(user.firestore(), 'sessions', SESSION_ID, 'violationEvents', `${uid}_1`), {
      eventId: `${uid}_1`,
      seq: 1,
      studentAuthUid: uid,
      sessionId: SESSION_ID,
      type: 'tab_switch',
      occurredAt: serverTimestamp(),
    })
  );
});

test('Production rules reject anonymous student UID spoofing', async () => {
  const anon = testEnv.authenticatedContext('stu_real_1', {
    firebase: { sign_in_provider: 'anonymous' },
  });
  const spoofedUid = 'stu_other_1';

  await assertFails(
    setDoc(doc(anon.firestore(), 'sessions', SESSION_ID, 'presence', spoofedUid), {
      sessionId: SESSION_ID,
      studentAuthUid: spoofedUid,
      status: 'active',
      lastHeartbeatAt: serverTimestamp(),
    })
  );

  await assertFails(
    setDoc(doc(anon.firestore(), 'sessions', SESSION_ID, 'violationEvents', `${spoofedUid}_1`), {
      eventId: `${spoofedUid}_1`,
      seq: 1,
      studentAuthUid: spoofedUid,
      sessionId: SESSION_ID,
      type: 'tab_switch',
      occurredAt: serverTimestamp(),
    })
  );
});