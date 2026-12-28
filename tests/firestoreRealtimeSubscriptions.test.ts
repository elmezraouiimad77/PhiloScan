/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  subscribeTeacherNotificationsFirestore,
  subscribeTeacherSessionsFirestore,
  type FirestoreOps,
  type FirestoreSyncContextOverride,
} from '../src/lib/firestoreSync';
import type { DiagnosticSession, PedagogicalNotification } from '../src/types';

function createFakeSnapshotStream() {
  const listeners = new Map<string, Array<(snap: any) => void>>();
  const queries: Array<{ path: string; constraints: any[] }> = [];
  let unsubscribedCount = 0;

  const ops = {
    collection: (_db: any, path: string) => ({ __type: 'col', path }),
    doc: (_db: any, ...segs: string[]) => ({ __type: 'doc', path: segs.join('/'), id: segs[segs.length - 1] }),
    where: (field: string, op: string, value: any) => ({ __type: 'where', field, op, value }),
    orderBy: (field: string, dir: string) => ({ __type: 'orderBy', field, dir }),
    query: (colRef: any, ...constraints: any[]) => ({ __type: 'query', path: colRef.path, constraints }),
    getDoc: async () => ({ exists: () => true, data: () => ({ isDisabled: false }) }),
    getDocs: async () => ({ docs: [] }),
    setDoc: async () => {},
    updateDoc: async () => {},
    deleteDoc: async () => {},
    writeBatch: () => ({ set: () => {}, update: () => {}, delete: () => {}, commit: async () => {} }),
    serverTimestamp: () => new Date().toISOString(),
    onSnapshot: (q: any, onNext: (snap: any) => void) => {
      queries.push({ path: q.path, constraints: q.constraints || [] });
      const arr = listeners.get(q.path) || [];
      arr.push(onNext);
      listeners.set(q.path, arr);
      return () => {
        unsubscribedCount += 1;
        const cur = listeners.get(q.path) || [];
        listeners.set(
          q.path,
          cur.filter((fn) => fn !== onNext)
        );
      };
    },
  } as unknown as FirestoreOps;

  const emit = (path: string, docs: Array<{ id: string; data: Record<string, any> }>, fromCache = false) => {
    const arr = listeners.get(path) || [];
    const snap = {
      docs: docs.map((d) => ({ id: d.id, data: () => d.data })),
      metadata: { fromCache },
    };
    arr.forEach((fn) => fn(snap));
  };

  return { ops, queries, emit, getUnsubscribedCount: () => unsubscribedCount };
}

test('subscribeTeacherSessionsFirestore syncs create/update/delete strictly scoped to teacherId', async () => {
  const fake = createFakeSnapshotStream();
  const ctx: FirestoreSyncContextOverride = {
    db: {} as any,
    uid: 'tch_owner_1',
    email: 'owner@example.ma',
    isAdmin: true, // Even admins must stay strictly scoped to own teacherId!
    ops: fake.ops,
  };

  const received: Array<{ items: DiagnosticSession[]; authoritative: boolean }> = [];
  const unsub = subscribeTeacherSessionsFirestore(
    (items, meta) => {
      received.push({ items, authoritative: meta.authoritative });
    },
    { ctx }
  );

  // Wait for async readiness promise
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(fake.queries.length, 1);
  assert.equal(fake.queries[0].path, 'sessions');
  assert.deepEqual(fake.queries[0].constraints, [
    { __type: 'where', field: 'teacherId', op: '==', value: 'tch_owner_1' },
  ]);

  // Create
  fake.emit('sessions', [
    {
      id: 'PS-100',
      data: {
        sessionId: 'PS-100',
        teacherId: 'tch_owner_1',
        title: 'First',
        isActive: true,
        isFrozen: false,
        createdAt: '2026-12-27T10:00:00.000Z',
        updatedAt: '2026-12-27T10:00:00.000Z',
      },
    },
  ]);
  assert.equal(received.length, 1);
  assert.equal(received[0].items.length, 1);
  assert.equal(received[0].items[0].sessionId, 'PS-100');
  assert.equal(received[0].authoritative, true);

  // Update (freeze)
  fake.emit('sessions', [
    {
      id: 'PS-100',
      data: {
        sessionId: 'PS-100',
        teacherId: 'tch_owner_1',
        title: 'First',
        isActive: true,
        isFrozen: true,
        lifecycleState: 'frozen',
        createdAt: '2026-12-27T10:00:00.000Z',
        updatedAt: '2026-12-27T10:05:00.000Z',
      },
    },
  ]);
  assert.equal(received[1].items[0].lifecycleState, 'frozen');

  // Delete
  fake.emit('sessions', []);
  assert.equal(received[2].items.length, 0);

  unsub();
  assert.equal(fake.getUnsubscribedCount(), 1);
});

test('subscribeTeacherNotificationsFirestore syncs create/read/delete and isolates foreign teacherId', async () => {
  const fake = createFakeSnapshotStream();
  const ctx: FirestoreSyncContextOverride = {
    db: {} as any,
    uid: 'tch_notif_owner',
    email: 'owner@example.ma',
    ops: fake.ops,
  };

  const received: Array<{ items: PedagogicalNotification[]; unreadCount: number }> = [];
  const unsub = subscribeTeacherNotificationsFirestore(
    (items, meta) => {
      received.push({ items, unreadCount: meta.unreadCount });
    },
    { ctx }
  );

  await new Promise((r) => setTimeout(r, 20));

  assert.equal(fake.queries.length, 1);
  assert.equal(fake.queries[0].path, 'users/tch_notif_owner/notifications');

  // Emit one legitimate unread notification + one spoofed foreign teacher notification
  fake.emit('users/tch_notif_owner/notifications', [
    {
      id: 'n1',
      data: {
        teacherId: 'tch_notif_owner',
        title: 'Legit',
        isRead: false,
        createdAt: '2026-12-27T11:00:00.000Z',
      },
    },
    {
      id: 'n_foreign',
      data: {
        teacherId: 'tch_other',
        title: 'Spoofed',
        isRead: false,
        createdAt: '2026-12-27T11:05:00.000Z',
      },
    },
  ]);
  assert.equal(received.length, 1);
  assert.equal(received[0].items.length, 1);
  assert.equal(received[0].items[0].id, 'n1');
  assert.equal(received[0].unreadCount, 1);

  // Mark read
  fake.emit('users/tch_notif_owner/notifications', [
    {
      id: 'n1',
      data: {
        teacherId: 'tch_notif_owner',
        title: 'Legit',
        isRead: true,
        readAt: '2026-12-27T11:10:00.000Z',
        createdAt: '2026-12-27T11:00:00.000Z',
      },
    },
  ]);
  assert.equal(received[1].unreadCount, 0);

  // Delete
  fake.emit('users/tch_notif_owner/notifications', []);
  assert.equal(received[2].items.length, 0);
  assert.equal(received[2].unreadCount, 0);

  unsub();
  assert.equal(fake.getUnsubscribedCount(), 1);
});

test('onSnapshot subscriptions stay silent when unauthenticated (uid null)', async () => {
  const fake = createFakeSnapshotStream();
  const unauthCtx: FirestoreSyncContextOverride = {
    db: {} as any,
    uid: null,
    ops: fake.ops,
  };

  let called = false;
  const unsub1 = subscribeTeacherSessionsFirestore(() => { called = true; }, { ctx: unauthCtx });
  const unsub2 = subscribeTeacherNotificationsFirestore(() => { called = true; }, { ctx: unauthCtx });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fake.queries.length, 0);
  assert.equal(called, false);
  unsub1();
  unsub2();
});
