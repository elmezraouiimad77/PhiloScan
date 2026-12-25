/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Phase C1.1 Behavioral Mock Firestore Tests
 * Note: Uses instrumented Mock Firestore ops via resolveOps(ctx) — NOT a real Firestore Emulator
 * (Java is unavailable in this container: NO_JAVA).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

const {
  subscribeSessionSubmissionsFirestore,
  fetchSessionViolationEventsFromFirestore,
  subscribeSessionViolationEventsFirestore,
  fetchFormsFromFirestore,
} = await import('../src/lib/firestoreSync.ts');

interface RecordedQuery {
  collectionPath: string;
  constraints: Array<{ kind: 'where' | 'orderBy'; field: string; op?: string; value?: any }>;
}

interface MockDoc {
  id: string;
  data: Record<string, any>;
}

function makeDocSnap(id: string, data: Record<string, any> | undefined) {
  return {
    id,
    exists: () => data !== undefined,
    data: () => data,
  };
}

function makePermissionDeniedError(msg = 'Missing or insufficient permissions.') {
  const err: any = new Error(msg);
  err.code = 'permission-denied';
  return err;
}

function createMockFirestoreHarness(store: {
  sessions: Record<string, Record<string, any>>;
  submissions: MockDoc[];
  violationEvents: Record<string, MockDoc[]>;
  forms: MockDoc[];
}) {
  const recordedGetDocs: RecordedQuery[] = [];
  const recordedOnSnapshot: RecordedQuery[] = [];
  const recordedGetDocPaths: string[] = [];
  const activeListeners = new Map<string, { onNext: (snap: any) => void; onError: (err: any) => void; query: RecordedQuery }>();
  const unsubscribedIds: string[] = [];
  let listenerSeq = 0;

  let getDocInterceptor: ((path: string) => Promise<any> | undefined) | null = null;
  let getDocsInterceptor: ((q: RecordedQuery) => Promise<any> | undefined) | null = null;

  const evalQuery = (q: RecordedQuery): MockDoc[] => {
    let rows: MockDoc[] = [];
    if (q.collectionPath === 'sessions') {
      rows = Object.entries(store.sessions).map(([id, data]) => ({ id, data }));
    } else if (q.collectionPath === 'submissions') {
      rows = [...store.submissions];
    } else if (q.collectionPath === 'forms') {
      rows = [...store.forms];
    } else if (q.collectionPath.startsWith('sessions/') && q.collectionPath.endsWith('/violationEvents')) {
      const sid = q.collectionPath.split('/')[1];
      rows = [...(store.violationEvents[sid] || [])];
    }

    for (const c of q.constraints) {
      if (c.kind === 'where' && c.op === '==') {
        rows = rows.filter((r) => r.data[c.field] === c.value);
      }
    }
    return rows;
  };

  const ops: any = {
    collection: (_db: any, ...segs: string[]) => ({ __type: 'col', path: segs.join('/') }),
    doc: (_db: any, ...segs: string[]) => ({ __type: 'doc', path: segs.join('/') }),
    where: (field: string, op: string, value: any) => ({ kind: 'where', field, op, value }),
    orderBy: (field: string, dir = 'asc') => ({ kind: 'orderBy', field, value: dir }),
    query: (colRef: any, ...constraints: any[]) => ({
      collectionPath: colRef.path,
      constraints: constraints.filter(Boolean),
    }),
    getDoc: async (docRef: any) => {
      recordedGetDocPaths.push(docRef.path);
      if (getDocInterceptor) {
        const intercepted = await getDocInterceptor(docRef.path);
        if (intercepted !== undefined) return intercepted;
      }
      const parts = docRef.path.split('/');
      if (parts[0] === 'sessions' && parts.length === 2) {
        return makeDocSnap(parts[1], store.sessions[parts[1]]);
      }
      return makeDocSnap(parts[parts.length - 1], undefined);
    },
    getDocs: async (q: RecordedQuery) => {
      recordedGetDocs.push(q);
      if (getDocsInterceptor) {
        const intercepted = await getDocsInterceptor(q);
        if (intercepted !== undefined) return intercepted;
      }
      const docs = evalQuery(q).map((d) => ({
        id: d.id,
        data: () => d.data,
      }));
      return { docs, metadata: { fromCache: false } };
    },
    onSnapshot: (q: RecordedQuery, onNext: (snap: any) => void, onError: (err: any) => void) => {
      recordedOnSnapshot.push(q);
      const id = `listener_${++listenerSeq}`;
      activeListeners.set(id, { onNext, onError, query: q });

      const docs = evalQuery(q).map((d) => ({
        id: d.id,
        data: () => d.data,
      }));
      queueMicrotask(() => {
        if (activeListeners.has(id)) {
          onNext({ docs, metadata: { fromCache: false } });
        }
      });

      return () => {
        if (activeListeners.delete(id)) {
          unsubscribedIds.push(id);
        }
      };
    },
  };

  return {
    ops,
    recordedGetDocs,
    recordedOnSnapshot,
    recordedGetDocPaths,
    activeListeners,
    unsubscribedIds,
    setGetDocInterceptor: (fn: typeof getDocInterceptor) => {
      getDocInterceptor = fn;
    },
    setGetDocsInterceptor: (fn: typeof getDocsInterceptor) => {
      getDocsInterceptor = fn;
    },
    resetLogs: () => {
      recordedGetDocs.length = 0;
      recordedOnSnapshot.length = 0;
      recordedGetDocPaths.length = 0;
    },
  };
}

function makeBaseStore() {
  return {
    sessions: {
      'SESS-A1': {
        sessionId: 'SESS-A1',
        teacherId: 'uid_teacher_a',
        teacherEmail: 'teacher.a@example.ma',
        title: 'جلسة أ',
        isActive: true,
      },
      'SESS-B1': {
        sessionId: 'SESS-B1',
        teacherId: 'uid_teacher_b',
        teacherEmail: 'teacher.b@example.ma',
        title: 'جلسة ب',
        isActive: true,
      },
      'SESS-ADM': {
        sessionId: 'SESS-ADM',
        teacherId: 'uid_admin',
        teacherEmail: 'admin@example.ma',
        title: 'جلسة المدير الخاصة',
        isActive: true,
      },
      'SESS-CONFLICT': {
        sessionId: 'SESS-CONFLICT',
        teacherId: 'uid_real_other',
        teacherEmail: 'admin@example.ma', // must NOT override UID mismatch
        title: 'جلسة بتعارض UID',
        isActive: true,
      },
      'SESS-LEGACY-A': {
        sessionId: 'SESS-LEGACY-A',
        teacherEmail: '  TEACHER.A@Example.MA  ',
        title: 'جلسة قديمة بدون UID',
        isActive: true,
      },
    },
    submissions: [
      {
        id: 'SUB-A1',
        data: {
          sessionId: 'SESS-A1',
          teacherId: 'uid_teacher_a',
          teacherEmail: 'teacher.a@example.ma',
          studentName: 'تلميذ أ',
          submittedAt: '2026-12-01T10:00:00.000Z',
        },
      },
      {
        id: 'SUB-B1',
        data: {
          sessionId: 'SESS-B1',
          teacherId: 'uid_teacher_b',
          teacherEmail: 'teacher.b@example.ma',
          studentName: 'تلميذ ب',
          submittedAt: '2026-12-01T10:05:00.000Z',
        },
      },
      {
        id: 'SUB-ADM',
        data: {
          sessionId: 'SESS-ADM',
          teacherId: 'uid_admin',
          teacherEmail: 'admin@example.ma',
          studentName: 'تلميذ المدير',
          submittedAt: '2026-12-01T10:10:00.000Z',
        },
      },
    ],
    violationEvents: {
      'SESS-A1': [
        {
          id: 'stu1_1',
          data: {
            seq: 1,
            sessionId: 'SESS-A1',
            studentAuthUid: 'stu1',
            type: 'tab_switch',
            occurredAt: '2026-12-01T10:01:00.000Z',
          },
        },
      ],
      'SESS-ADM': [
        {
          id: 'stuAdm_1',
          data: {
            seq: 1,
            sessionId: 'SESS-ADM',
            studentAuthUid: 'stuAdm',
            type: 'paste_attempt',
            occurredAt: '2026-12-01T10:11:00.000Z',
          },
        },
      ],
      'SESS-LEGACY-A': [
        {
          id: 'stuLeg_1',
          data: {
            seq: 1,
            sessionId: 'SESS-LEGACY-A',
            studentAuthUid: 'stuLeg',
            type: 'window_blur',
            occurredAt: '2026-11-01T10:01:00.000Z',
          },
        },
      ],
    },
    forms: [
      {
        id: 'TPL-1',
        data: {
          formId: 'TPL-1',
          title: 'قالب مركزي 1',
          isTemplate: true,
          teacherId: 'uid_admin',
          questions: [],
        },
      },
      {
        id: 'PRIV-A',
        data: {
          formId: 'PRIV-A',
          title: 'استمارة الأستاذ أ',
          isTemplate: false,
          teacherId: 'uid_teacher_a',
          questions: [],
        },
      },
      {
        id: 'PRIV-B',
        data: {
          formId: 'PRIV-B',
          title: 'استمارة الأستاذ ب',
          isTemplate: false,
          teacherId: 'uid_teacher_b',
          questions: [],
        },
      },
      {
        id: 'PRIV-ADM',
        data: {
          formId: 'PRIV-ADM',
          title: 'استمارة المدير الخاصة',
          isTemplate: false,
          teacherId: 'uid_admin',
          questions: [],
        },
      },
    ],
  };
}

const flush = () => new Promise((r) => setTimeout(r, 25));

test('C1.1-01: teacher subscribes strictly to own submissions (no wildcard query)', async () => {
  const harness = createMockFirestoreHarness(makeBaseStore());
  let emitted: any[] = [];
  const unsub = subscribeSessionSubmissionsFirestore(
    'all',
    (items) => {
      emitted = items;
    },
    undefined,
    { ctx: { db: {} as any, uid: 'uid_teacher_a', email: 'teacher.a@example.ma', isAdmin: false, ops: harness.ops } }
  );
  await flush();
  unsub();

  assert.ok(harness.recordedOnSnapshot.length >= 1);
  assert.ok(
    harness.recordedOnSnapshot.every((q) => q.constraints.length > 0),
    'Must never issue an unfiltered submissions subscription'
  );
  const ids = emitted.map((s) => s.id).sort();
  assert.deepEqual(ids, ['SUB-A1']);
});

test('C1.1-02 & C1.1-03: admin cannot execute wildcard submissions query and only reads own submissions', async () => {
  const harness = createMockFirestoreHarness(makeBaseStore());
  let emitted: any[] = [];
  const unsub = subscribeSessionSubmissionsFirestore(
    'all',
    (items) => {
      emitted = items;
    },
    undefined,
    { ctx: { db: {} as any, uid: 'uid_admin', email: 'admin@example.ma', isAdmin: true, ops: harness.ops } }
  );
  await flush();
  unsub();

  // No unfiltered query on submissions allowed for admin
  assert.ok(
    harness.recordedOnSnapshot.every(
      (q) => q.collectionPath !== 'submissions' || q.constraints.some((c) => c.kind === 'where')
    ),
    'Admin must never execute an unfiltered submissions query'
  );
  const ids = emitted.map((s) => s.id);
  assert.ok(ids.includes('SUB-ADM'));
  assert.ok(!ids.includes('SUB-A1'));
  assert.ok(!ids.includes('SUB-B1'));

  // Admin attempting to subscribe directly to foreign teacher session is rejected before onSnapshot
  harness.resetLogs();
  let foreignErr = '';
  let foreignItems: any[] = [{ id: 'stale' }];
  const unsubForeign = subscribeSessionSubmissionsFirestore(
    'SESS-A1',
    (items) => {
      foreignItems = items;
    },
    (msg) => {
      foreignErr = msg;
    },
    { ctx: { db: {} as any, uid: 'uid_admin', email: 'admin@example.ma', isAdmin: true, ops: harness.ops } }
  );
  await flush();
  unsubForeign();
  assert.equal(harness.recordedOnSnapshot.length, 0, 'Must not subscribe to foreign session submissions');
  assert.deepEqual(foreignItems, []);
  assert.ok(foreignErr.length > 0);
});

test('C1.1-04 & C1.1-05: fetchSessionViolationEventsFromFirestore denies non-owner admin (incl. UID mismatch) and allows owner admin & legacy email', async () => {
  const harness = createMockFirestoreHarness(makeBaseStore());

  // Non-owner admin on SESS-A1
  const foreignEvents = await fetchSessionViolationEventsFromFirestore('SESS-A1', {
    db: {} as any,
    uid: 'uid_admin',
    email: 'admin@example.ma',
    isAdmin: true,
    ops: harness.ops,
  });
  assert.deepEqual(foreignEvents, []);
  assert.equal(harness.recordedGetDocs.length, 0, 'Must NOT query violationEvents for non-owner admin');

  // UID conflict despite matching email must be denied
  const conflictEvents = await fetchSessionViolationEventsFromFirestore('SESS-CONFLICT', {
    db: {} as any,
    uid: 'uid_admin',
    email: 'admin@example.ma',
    isAdmin: true,
    ops: harness.ops,
  });
  assert.deepEqual(conflictEvents, []);
  assert.equal(harness.recordedGetDocs.length, 0, 'Must NOT query violationEvents when teacherId conflicts');

  // Owner admin on SESS-ADM succeeds
  const ownEvents = await fetchSessionViolationEventsFromFirestore('SESS-ADM', {
    db: {} as any,
    uid: 'uid_admin',
    email: 'admin@example.ma',
    isAdmin: true,
    ops: harness.ops,
  });
  assert.equal(ownEvents.length, 1);
  assert.equal(ownEvents[0].sessionId, 'SESS-ADM');

  // Legacy record with no UID matches normalized email
  const legacyEvents = await fetchSessionViolationEventsFromFirestore('SESS-LEGACY-A', {
    db: {} as any,
    uid: 'uid_teacher_a',
    email: 'teacher.a@example.ma',
    isAdmin: false,
    ops: harness.ops,
  });
  assert.equal(legacyEvents.length, 1);
  assert.equal(legacyEvents[0].sessionId, 'SESS-LEGACY-A');
});

test('C1.1-06: subscribeSessionViolationEventsFirestore does not subscribe before parent session ownership is proven', async () => {
  const harness = createMockFirestoreHarness(makeBaseStore());
  let resolveGate!: (val: any) => void;
  harness.setGetDocInterceptor((path) => {
    if (path === 'sessions/SESS-ADM') {
      return new Promise((resolve) => {
        resolveGate = resolve;
      });
    }
    return undefined;
  });

  let events: any[] = [];
  const unsub = subscribeSessionViolationEventsFirestore(
    'SESS-ADM',
    (ev) => {
      events = ev;
    },
    undefined,
    { db: {} as any, uid: 'uid_admin', email: 'admin@example.ma', isAdmin: true, ops: harness.ops }
  );

  await flush();
  assert.equal(harness.recordedOnSnapshot.length, 0, 'Subscription must wait until parent session ownership resolves');

  resolveGate(makeDocSnap('SESS-ADM', makeBaseStore().sessions['SESS-ADM']));
  await flush();
  assert.equal(harness.recordedOnSnapshot.length, 1);
  assert.equal(events.length, 1);
  unsub();
});

test('C1.1-07: cancels prior violationEvents subscription immediately when switching sessions (prevents async race)', async () => {
  const harness = createMockFirestoreHarness(makeBaseStore());
  let resolveSlow: ((val: any) => void) | null = null;
  let getDocStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    getDocStarted = resolve;
  });
  harness.setGetDocInterceptor((path) => {
    if (path === 'sessions/SESS-ADM') {
      getDocStarted();
      return new Promise((resolve) => {
        resolveSlow = resolve;
      });
    }
    return undefined;
  });

  const received: string[] = [];
  // Start subscription to SESS-ADM (slow in-flight getDoc)
  const unsub1 = subscribeSessionViolationEventsFirestore(
    'SESS-ADM',
    (ev) => received.push(`slow:${ev.length}`),
    undefined,
    { db: {} as any, uid: 'uid_admin', email: 'admin@example.ma', isAdmin: true, ops: harness.ops }
  );

  // Wait until getDoc is genuinely in-flight, then switch away before it resolves
  await startedPromise;
  unsub1();
  assert.equal(harness.activeListeners.size, 0);

  // Now the stale getDoc resolves — must NOT attach a lingering listener or emit!
  resolveSlow?.(makeDocSnap('SESS-ADM', makeBaseStore().sessions['SESS-ADM']));
  await flush();
  assert.equal(harness.recordedOnSnapshot.length, 0, 'Cancelled switch must never attach stale onSnapshot listener');
  assert.equal(received.length, 0);

  // Also verify an active listener is unsubscribed cleanly when switching sessions
  harness.setGetDocInterceptor(null);
  const unsub2 = subscribeSessionViolationEventsFirestore(
    'SESS-ADM',
    () => {},
    undefined,
    { db: {} as any, uid: 'uid_admin', email: 'admin@example.ma', isAdmin: true, ops: harness.ops }
  );
  await flush();
  assert.equal(harness.activeListeners.size, 1);
  unsub2();
  assert.equal(harness.activeListeners.size, 0);
  assert.equal(harness.unsubscribedIds.length, 1);
});

test('C1.1-08: clears stale events and surfaces permission-denied (and async fetches rethrow permission-denied)', async () => {
  const harness = createMockFirestoreHarness(makeBaseStore());

  // 1) Subscription permission-denied clears previous visible events & invokes onError
  let latestEvents: any[] = [{ id: 'stale_evt' }];
  let subErr = '';
  const unsub = subscribeSessionViolationEventsFirestore(
    'SESS-ADM',
    (ev) => {
      latestEvents = ev;
    },
    (err) => {
      subErr = err;
    },
    { db: {} as any, uid: 'uid_admin', email: 'admin@example.ma', isAdmin: true, ops: harness.ops }
  );
  await flush();
  assert.equal(latestEvents.length, 1);
  // Trigger runtime permission-denied on active listener
  for (const l of harness.activeListeners.values()) {
    l.onError(makePermissionDeniedError('Denied during live listener'));
  }
  await flush();
  assert.deepEqual(latestEvents, [], 'Must clear stale events when permission-denied arrives');
  assert.ok(subErr.includes('Denied during live listener'));
  unsub();

  // 2) fetchSessionViolationEventsFromFirestore rethrows permission-denied
  harness.setGetDocInterceptor(() => Promise.reject(makePermissionDeniedError('Denied parent session')));
  await assert.rejects(
    () =>
      fetchSessionViolationEventsFromFirestore('SESS-A1', {
        db: {} as any,
        uid: 'uid_teacher_a',
        email: 'teacher.a@example.ma',
        isAdmin: false,
        ops: harness.ops,
      }),
    (err: any) => err?.code === 'permission-denied'
  );
  harness.setGetDocInterceptor(null);

  // 3) fetchFormsFromFirestore rethrows permission-denied
  harness.setGetDocsInterceptor(() => Promise.reject(makePermissionDeniedError('Denied forms list')));
  await assert.rejects(
    () =>
      fetchFormsFromFirestore('teacher.a@example.ma', {
        db: {} as any,
        uid: 'uid_teacher_a',
        email: 'teacher.a@example.ma',
        isAdmin: false,
        ops: harness.ops,
      }),
    (err: any) => err?.code === 'permission-denied'
  );
});

test('C1.1-09, C1.1-10 & C1.1-11: fetchFormsFromFirestore executes ONLY two scoped queries for BOTH admin and teacher (deduped by doc ID)', async () => {
  const harness = createMockFirestoreHarness(makeBaseStore());

  // Admin: gets TPL-1 (deduped once even though matched by both isTemplate==true and teacherId==uid_admin) + PRIV-ADM
  const adminForms = await fetchFormsFromFirestore('admin@example.ma', {
    db: {} as any,
    uid: 'uid_admin',
    email: 'admin@example.ma',
    isAdmin: true,
    ops: harness.ops,
  });
  assert.equal(harness.recordedGetDocs.length, 2, 'Admin must execute exactly two scoped forms queries');
  assert.ok(
    harness.recordedGetDocs.every((q) => q.constraints.length > 0),
    'Admin must NEVER execute an unfiltered getDocs(collection(db, "forms"))'
  );
  const adminIds = adminForms.map((f) => f.formId).sort();
  assert.deepEqual(adminIds, ['PRIV-ADM', 'TPL-1']);

  // Teacher A: gets TPL-1 + PRIV-A (never PRIV-B or PRIV-ADM)
  harness.resetLogs();
  const teacherForms = await fetchFormsFromFirestore('teacher.a@example.ma', {
    db: {} as any,
    uid: 'uid_teacher_a',
    email: 'teacher.a@example.ma',
    isAdmin: false,
    ops: harness.ops,
  });
  assert.equal(harness.recordedGetDocs.length, 2);
  assert.ok(harness.recordedGetDocs.every((q) => q.constraints.length > 0));
  const teacherIds = teacherForms.map((f) => f.formId).sort();
  assert.deepEqual(teacherIds, ['PRIV-A', 'TPL-1']);
});
