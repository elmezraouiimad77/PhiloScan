/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * End-to-End integration test for the PhiloScan student-to-teacher submission pipeline.
 * Exercises real Express routes (/api/student-session, /api/submissions/analyze-public),
 * real firestoreSync.ts, real localStore.ts, and an in-memory Firestore engine enforcing
 * DRAFT_firestore.rules invariants (deterministic IDs, active session & ownerRef checks,
 * Option A banned fields, guest signedEnvelope validation, cross-teacher isolation,
 * live multi-bucket onSnapshot delivery, updates, deletions, and failure honesty).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'philoscan-sub-e2e-'));
process.env.PHILOSCAN_DISABLE_AUTO_LISTEN = '1';
process.env.PHILOSCAN_DATA_DIR = tempDataDir;
process.env.ADMIN_SECRET_KEY = 'TestSubE2EAdminSecretKey_Strict_123456';
process.env.ANALYSIS_HMAC_SECRET = 'TestSubE2EAnalysisHmacSecret_Strict_123456';

fs.writeFileSync(
  path.join(tempDataDir, 'teachers.json'),
  JSON.stringify(
    [
      {
        id: 'TCH-1',
        uid: 'tch_owner_1',
        fullName: 'الأستاذ طارق',
        email: 'tariq@example.ma',
        school: 'ثانوية ابن رشد',
        regionalAcademy: 'فاس مكناس',
        province: 'فاس',
        createdAt: '2026-11-30T08:00:00.000Z',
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
  fetchNotificationSettingsFromFirestore,
  fetchPedagogicalNotificationsFromFirestore,
  fetchSessionFromFirestore,
  fetchSubmissionsFromFirestoreDetailed,
  flushOfflineQueue,
  saveNotificationSettingsToFirestore,
  saveSubmissionToFirestore,
  subscribeSessionViolationEventsFirestore,
  subscribeTeacherSubmissionsFirestore,
  syncPedagogicalNotificationToFirestore,
  syncStudentOfflineSubmissionQueue,
  toggleSessionFreezeInFirestore,
} = await import('../src/lib/firestoreSync');
const {
  enqueueOfflineSubmission,
  getConfirmedSubmissionReceipt,
  getPendingOfflineSubmissions,
  hasVerifiedConfirmedSubmissionReceipt,
  mergeSubmissionsPreferringPending,
  removePendingOfflineSubmission,
} = await import('../src/lib/localStore');
const { verifyAnalysisEnvelope } = await import('../src/server/canonicalSigning');
const { app, performAIBasedAnalysis, setSecurityTestHooks, resetSecurityTestHooks } = await import('../server.ts');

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

const SERVER_TS_SENTINEL = { __isServerTimestamp: true };

interface MemRoleContext {
  kind: 'teacher' | 'admin' | 'anon_student' | 'guest_student';
  uid: string | null;
  email?: string;
}

class InMemoryRulesFirestore {
  collections = new Map<string, Map<string, Record<string, any>>>();
  listeners = new Set<{
    collectionName: string;
    filters: Array<{ field: string; value: any }>;
    roleCtx: MemRoleContext;
    callback: (snap: { docs: any[]; metadata: { fromCache: boolean } }) => void;
    onError: (err: any) => void;
  }>();
  networkFaultMode: 'none' | 'unavailable' | 'permission_denied' = 'none';

  private colMap(name: string) {
    let m = this.collections.get(name);
    if (!m) {
      m = new Map();
      this.collections.set(name, m);
    }
    return m;
  }

  seed(col: string, id: string, data: Record<string, any>) {
    this.colMap(col).set(id, structuredClone(data));
  }

  deleteSeeded(col: string, id: string, notifyCollection?: string) {
    this.colMap(col).delete(id);
    if (notifyCollection) {
      this.notifyListeners(notifyCollection);
    }
  }

  getRaw(col: string, id: string) {
    return this.colMap(col).get(id);
  }

  private resolveServerTimestamps(val: any, nowDate: Date): any {
    if (val === undefined) {
      throw Object.assign(new Error('Unsupported field value: undefined'), { code: 'invalid-argument' });
    }
    if (val === null || typeof val !== 'object') return val;
    if (val === SERVER_TS_SENTINEL || val?.__isServerTimestamp) {
      return { toDate: () => nowDate, toMillis: () => nowDate.getTime() };
    }
    if (Array.isArray(val)) {
      return val.map((item) => this.resolveServerTimestamps(item, nowDate));
    }
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = this.resolveServerTimestamps(v, nowDate);
    }
    return out;
  }

  private isTeacherActive(uid: string | null) {
    if (!uid) return false;
    const t = this.colMap('teachers').get(uid);
    return Boolean(t && t.isDisabled !== true);
  }

  private makePermError(msg = 'Missing or insufficient permissions.') {
    return Object.assign(new Error(msg), { code: 'permission-denied' });
  }

  private assertWriteAllowed(
    roleCtx: MemRoleContext,
    col: string,
    id: string,
    incoming: Record<string, any>,
    isUpdate: boolean
  ) {
    if (this.networkFaultMode === 'unavailable') {
      throw Object.assign(new Error('The service is currently unavailable.'), { code: 'unavailable' });
    }
    if (this.networkFaultMode === 'permission_denied') {
      throw this.makePermError('Simulated permission denied');
    }

    if (col === 'submissions') {
      const banned = ['trustedAnalysis', 'analysisStatus', 'signatureIntegrity', 'syncState'];
      for (const f of banned) {
        if (f in incoming) throw this.makePermError(`Banned field ${f}`);
      }

      if (!isUpdate) {
        const existing = this.colMap('submissions').get(id);
        if (existing) {
          // Overwrite via setDoc hits update rules (student update forbidden)
          if (roleCtx.kind === 'anon_student' || roleCtx.kind === 'guest_student') {
            throw this.makePermError('Student cannot overwrite existing submission');
          }
        }
        if (roleCtx.kind === 'anon_student') {
          if (id !== `${incoming.sessionId}_${roleCtx.uid}`) throw this.makePermError('Non-deterministic id');
          if ('id' in incoming && incoming.id !== id) throw this.makePermError('Mismatched id field');
          if (incoming.studentAuthUid !== roleCtx.uid) throw this.makePermError('Mismatched studentAuthUid');
          if ('teacherId' in incoming || 'teacherEmail' in incoming) {
            throw this.makePermError('Student cannot write teacher PII');
          }
          const pub = this.colMap('publicSessions').get(incoming.sessionId);
          if (!pub || pub.isActive !== true || pub.ownerRef !== incoming.ownerRef) {
            throw this.makePermError('Session inactive or ownerRef mismatch');
          }
          return;
        }
        if (roleCtx.kind === 'guest_student') {
          if (!/^stu_g_[a-f0-9]{16,40}$/.test(String(incoming.studentAuthUid || ''))) {
            throw this.makePermError('Invalid guest UID');
          }
          if (id !== `${incoming.sessionId}_${incoming.studentAuthUid}`) throw this.makePermError('Non-deterministic id');
          if ('id' in incoming && incoming.id !== id) throw this.makePermError('Mismatched id field');
          if ('teacherId' in incoming || 'teacherEmail' in incoming) {
            throw this.makePermError('Guest cannot write teacher PII');
          }
          const env = incoming.signedEnvelope;
          if (
            !env ||
            env.submissionId !== id ||
            env.sessionId !== incoming.sessionId ||
            env.studentAuthUid !== incoming.studentAuthUid ||
            !/^[a-f0-9]{64}$/.test(String(env.hmac || ''))
          ) {
            throw this.makePermError('Invalid signedEnvelope');
          }
          const pub = this.colMap('publicSessions').get(incoming.sessionId);
          if (!pub || pub.isActive !== true || pub.ownerRef !== incoming.ownerRef) {
            throw this.makePermError('Session inactive or ownerRef mismatch');
          }
          return;
        }
        if (roleCtx.kind === 'teacher' && this.isTeacherActive(roleCtx.uid)) {
          if (incoming.teacherId !== roleCtx.uid) throw this.makePermError('Teacher ID mismatch');
          return;
        }
        if (roleCtx.kind === 'admin') return;
        throw this.makePermError();
      } else {
        const existing = this.colMap('submissions').get(id);
        if (!existing) throw Object.assign(new Error('Not found'), { code: 'not-found' });
        if (roleCtx.kind === 'anon_student' || roleCtx.kind === 'guest_student') {
          throw this.makePermError('Students cannot update submissions');
        }
        if (roleCtx.kind === 'teacher' && this.isTeacherActive(roleCtx.uid)) {
          const sess = this.colMap('sessions').get(existing.sessionId);
          const ownerLink = this.colMap('ownerLinks').get(existing.ownerRef);
          const owns =
            existing.teacherId === roleCtx.uid ||
            sess?.teacherId === roleCtx.uid ||
            ownerLink?.teacherId === roleCtx.uid;
          if (!owns) throw this.makePermError('Non-owner teacher cannot update');
          return;
        }
        if (roleCtx.kind === 'admin') return;
        throw this.makePermError();
      }
    }

    if (col === 'sessions' || col === 'publicSessions' || col === 'ownerLinks') {
      if (roleCtx.kind !== 'teacher' && roleCtx.kind !== 'admin') throw this.makePermError();
      if (roleCtx.kind === 'teacher' && !this.isTeacherActive(roleCtx.uid)) throw this.makePermError();
      if (isUpdate) {
        const existingSess = this.colMap('sessions').get(id);
        if (roleCtx.kind === 'teacher' && existingSess?.teacherId !== roleCtx.uid) {
          throw this.makePermError('Non-owner teacher cannot update session');
        }
      }
    }
  }

  private assertQueryAllowed(
    roleCtx: MemRoleContext,
    col: string,
    filters: Array<{ field: string; value: any }>
  ) {
    if (this.networkFaultMode === 'unavailable') {
      throw Object.assign(new Error('The service is currently unavailable.'), { code: 'unavailable' });
    }
    if (roleCtx.kind === 'admin') return;
    if (roleCtx.kind !== 'teacher' || !this.isTeacherActive(roleCtx.uid)) {
      throw this.makePermError('Students/guests cannot list collections');
    }
    if (col === 'sessions') {
      const hasTeacherFilter = filters.some((f) => f.field === 'teacherId' && f.value === roleCtx.uid);
      if (!hasTeacherFilter) throw this.makePermError('sessions query must scope by teacherId');
      return;
    }
    if (col === 'submissions') {
      const hasTeacherFilter = filters.some((f) => f.field === 'teacherId' && f.value === roleCtx.uid);
      const sessionFilter = filters.find((f) => f.field === 'sessionId');
      if (hasTeacherFilter) return;
      if (sessionFilter) {
        const sess = this.colMap('sessions').get(sessionFilter.value);
        if (sess && sess.teacherId === roleCtx.uid) return;
      }
      throw this.makePermError('submissions list query must scope to owned teacherId or owned sessionId');
    }
    if (col.startsWith('sessions/') && col.endsWith('/violationEvents')) {
      const sid = col.split('/')[1];
      const sess = this.colMap('sessions').get(sid);
      if (!sess || sess.teacherId !== roleCtx.uid) {
        throw this.makePermError('Missing or insufficient permissions for violationEvents.');
      }
      return;
    }
  }

  private runQueryDocs(col: string, filters: Array<{ field: string; value: any }>) {
    const entries = Array.from(this.colMap(col).entries());
    return entries
      .filter(([, data]) => filters.every((f) => data[f.field] === f.value))
      .map(([id, data]) => ({
        id,
        exists: () => true,
        data: () => data,
      }));
  }

  private notifyListeners(col: string) {
    for (const listener of Array.from(this.listeners)) {
      if (listener.collectionName !== col) continue;
      try {
        this.assertQueryAllowed(listener.roleCtx, col, listener.filters);
        const docs = this.runQueryDocs(col, listener.filters);
        listener.callback({ docs, metadata: { fromCache: false } });
      } catch (err) {
        listener.onError(err);
      }
    }
  }

  createContext(roleCtx: MemRoleContext, asyncDelayMs = 0) {
    const store = this;
    const ops: any = {
      serverTimestamp: () => SERVER_TS_SENTINEL,
      collection: (_db: any, name: string) => ({ __type: 'col', name }),
      doc: (_db: any, col: string, id: string) => ({ __type: 'doc', col, id }),
      where: (field: string, _op: string, value: any) => ({ __type: 'where', field, value }),
      orderBy: (field: string, dir?: string) => ({ __type: 'orderBy', field, dir }),
      query: (target: any, ...constraints: any[]) => ({
        __type: 'query',
        name: target.name,
        filters: constraints.filter((c) => c.__type === 'where'),
      }),
      getDoc: async (ref: any) => {
        if (store.networkFaultMode === 'unavailable') {
          throw Object.assign(new Error('The service is currently unavailable.'), { code: 'unavailable' });
        }
        if (ref.col === 'sessions' && roleCtx.kind !== 'teacher' && roleCtx.kind !== 'admin') {
          throw store.makePermError('Student cannot read private sessions');
        }
        if (ref.col === 'sessions' && roleCtx.kind === 'teacher') {
          const existing = store.colMap('sessions').get(ref.id);
          if (existing && existing.teacherId !== roleCtx.uid) {
            throw store.makePermError('Non-owner teacher cannot read private session');
          }
        }
        if (ref.col === 'submissions') {
          if (roleCtx.kind === 'anon_student' || roleCtx.kind === 'guest_student') {
            throw store.makePermError('Student cannot read submissions');
          }
          const existing = store.colMap('submissions').get(ref.id);
          if (existing && roleCtx.kind === 'teacher') {
            const sess = store.colMap('sessions').get(existing.sessionId);
            if (existing.teacherId !== roleCtx.uid && sess?.teacherId !== roleCtx.uid) {
              throw store.makePermError('Non-owner teacher cannot read submission');
            }
          }
        }
        const data = store.colMap(ref.col).get(ref.id);
        return {
          id: ref.id,
          exists: () => Boolean(data),
          data: () => data,
        };
      },
      getDocs: async (qOrCol: any) => {
        const name = qOrCol.name;
        const filters = qOrCol.filters || [];
        store.assertQueryAllowed(roleCtx, name, filters);
        const docs = store.runQueryDocs(name, filters);
        return { docs };
      },
      setDoc: async (ref: any, data: Record<string, any>) => {
        const resolved = store.resolveServerTimestamps(data, new Date());
        store.assertWriteAllowed(roleCtx, ref.col, ref.id, resolved, false);
        store.colMap(ref.col).set(ref.id, resolved);
        store.notifyListeners(ref.col);
      },
      updateDoc: async (ref: any, patch: Record<string, any>) => {
        const existing = store.colMap(ref.col).get(ref.id) || {};
        const resolvedPatch = store.resolveServerTimestamps(patch, new Date());
        const merged = { ...existing, ...resolvedPatch };
        store.assertWriteAllowed(roleCtx, ref.col, ref.id, merged, true);
        store.colMap(ref.col).set(ref.id, merged);
        store.notifyListeners(ref.col);
      },
      deleteDoc: async (ref: any) => {
        if (roleCtx.kind !== 'teacher' && roleCtx.kind !== 'admin') {
          throw store.makePermError();
        }
        if (ref.col === 'submissions') {
          const existing = store.colMap('submissions').get(ref.id);
          if (existing && roleCtx.kind === 'teacher') {
            const sess = store.colMap('sessions').get(existing.sessionId);
            if (existing.teacherId !== roleCtx.uid && sess?.teacherId !== roleCtx.uid) {
              throw store.makePermError('Non-owner teacher cannot delete');
            }
          }
        }
        store.colMap(ref.col).delete(ref.id);
        store.notifyListeners(ref.col);
      },
      writeBatch: () => {
        const opsQueue: Array<() => void> = [];
        return {
          set: (ref: any, data: Record<string, any>) => {
            opsQueue.push(() => {
              const resolved = store.resolveServerTimestamps(data, new Date());
              store.assertWriteAllowed(roleCtx, ref.col, ref.id, resolved, false);
              store.colMap(ref.col).set(ref.id, resolved);
            });
          },
          update: (ref: any, patch: Record<string, any>) => {
            opsQueue.push(() => {
              const existing = store.colMap(ref.col).get(ref.id) || {};
              const resolvedPatch = store.resolveServerTimestamps(patch, new Date());
              const merged = { ...existing, ...resolvedPatch };
              store.assertWriteAllowed(roleCtx, ref.col, ref.id, merged, true);
              store.colMap(ref.col).set(ref.id, merged);
            });
          },
          delete: (ref: any) => {
            opsQueue.push(() => {
              store.colMap(ref.col).delete(ref.id);
            });
          },
          commit: async () => {
            const touchedCols = new Set<string>();
            for (const fn of opsQueue) {
              fn();
            }
            // Notify common collections
            ['sessions', 'publicSessions', 'ownerLinks', 'submissions'].forEach((c) => touchedCols.add(c));
            touchedCols.forEach((c) => store.notifyListeners(c));
          },
        };
      },
      onSnapshot: (qOrCol: any, onNext: any, onErr: any) => {
        const name = qOrCol.name;
        const filters = qOrCol.filters || [];
        const entry = {
          collectionName: name,
          filters,
          roleCtx,
          callback: onNext,
          onError: onErr,
        };
        store.listeners.add(entry);
        const timer = setTimeout(() => {
          if (!store.listeners.has(entry)) return;
          try {
            store.assertQueryAllowed(roleCtx, name, filters);
            const docs = store.runQueryDocs(name, filters);
            onNext({ docs, metadata: { fromCache: false } });
          } catch (err) {
            onErr(err);
          }
        }, asyncDelayMs);
        return () => {
          clearTimeout(timer);
          store.listeners.delete(entry);
        };
      },
    };

    return {
      db: { __inMemory: true },
      studentDb: { __inMemory: true },
      uid: roleCtx.uid,
      email: roleCtx.email ?? null,
      isAdmin: roleCtx.kind === 'admin',
      ops,
    };
  }
}

const TEACHER1_TOKEN = 'hdr.pay.subE2ETeacher1';
const TEACHER2_TOKEN = 'hdr.pay.subE2ETeacher2';
const STUDENT1_TOKEN = 'hdr.pay.subE2EStudent1';
const STUDENT2_TOKEN = 'hdr.pay.subE2EStudent2';
const VALID_APPCHECK = 'valid.sube2e.appcheck.jwt';

let server: http.Server;
let baseUrl = '';
let memFs: InMemoryRulesFirestore;

test.before(async () => {
  installInMemoryLocalStorage();
  memFs = new InMemoryRulesFirestore();

  setSecurityTestHooks({
    verifyIdToken: async (token: string) => {
      if (token === TEACHER1_TOKEN) {
        return {
          uid: 'tch_owner_1',
          email: 'tariq@example.ma',
          emailVerified: true,
          signInProvider: 'google.com',
          isAnonymous: false,
          authTime: Math.floor(Date.now() / 1000) - 60,
          issuedAt: Math.floor(Date.now() / 1000) - 10,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          rawClaims: {},
        };
      }
      if (token === TEACHER2_TOKEN) {
        return {
          uid: 'tch_other_2',
          email: 'other@example.ma',
          emailVerified: true,
          signInProvider: 'google.com',
          isAnonymous: false,
          authTime: Math.floor(Date.now() / 1000) - 60,
          issuedAt: Math.floor(Date.now() / 1000) - 10,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          rawClaims: {},
        };
      }
      if (token === STUDENT1_TOKEN || token === STUDENT2_TOKEN) {
        return {
          uid: token === STUDENT1_TOKEN ? 'stu_anon_01' : 'stu_anon_02',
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
    verifyAppCheck: async (header) =>
      header === VALID_APPCHECK
        ? { valid: true, appId: '1:161687262096:web:c538d2fd221174a4d19915' }
        : { valid: false, reason: 'Invalid App Check token' },
    checkTeacherActive: async (uid) => ({
      exists: uid === 'tch_owner_1' || uid === 'tch_other_2',
      isDisabled: false,
    }),
    checkAdminActive: async () => false,
    fetchFirestoreDoc: async (docPath: string) => {
      const [col, id] = docPath.split('/').filter(Boolean);
      const data = memFs.getRaw(col, id);
      if (!data) return { ok: false, status: 404 };
      return { ok: true, status: 200, data };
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

test.beforeEach(() => {
  installInMemoryLocalStorage();
  memFs = new InMemoryRulesFirestore();
  memFs.seed('teachers', 'tch_owner_1', {
    uid: 'tch_owner_1',
    email: 'tariq@example.ma',
    role: 'teacher',
    isDisabled: false,
  });
  memFs.seed('teachers', 'tch_other_2', {
    uid: 'tch_other_2',
    email: 'other@example.ma',
    role: 'teacher',
    isDisabled: false,
  });
});

test('E2E 12-step student submission -> teacher dashboard retrieval & live updates (anon + guest fallback, zero JSON)', async () => {
  const teacher1Ctx = memFs.createContext({ kind: 'teacher', uid: 'tch_owner_1', email: 'tariq@example.ma' }, 15);
  const teacher2Ctx = memFs.createContext({ kind: 'teacher', uid: 'tch_other_2', email: 'other@example.ma' }, 15);
  const anonStu1Ctx = memFs.createContext({ kind: 'anon_student', uid: 'stu_anon_01' });
  const anonStu2Ctx = memFs.createContext({ kind: 'anon_student', uid: 'stu_anon_02' });
  const guestStuCtx = memFs.createContext({ kind: 'guest_student', uid: null });

  // Step 1: Teacher creates session in Firestore
  const sessRes = await createSessionInFirestore(
    {
      institution: 'ثانوية ابن رشد',
      province: 'فاس',
      level: 'الثانية باكالوريا',
      stream: 'الآداب',
      classNumber: '1',
      title: 'تشخيص مسار الحرية والمسؤولية',
      questions: [{ id: 'custom-q1', type: 'long', label: 'هل الحرية مطلقة أم مشروطة؟' }],
    },
    teacher1Ctx
  );
  assert.equal(sessRes.ok, true);
  const sid = sessRes.session.sessionId;

  // Step 2: Student loads publicSessions/{sid} without Express
  const loadedPublic = await fetchSessionFromFirestore(sid.toLowerCase(), anonStu1Ctx);
  assert.equal(loadedPublic.ok, true);
  assert.ok(loadedPublic.session);
  assert.equal(loadedPublic.session.sessionId, sid);
  assert.equal(loadedPublic.session.questions?.length, 1);
  assert.equal((loadedPublic.session as any).teacherId, undefined);

  // Step 3-6 (Anon student): analyze-public returns signedEnvelope
  const answers = {
    philosophyMeaning: 'الفلسفة تفكير نقدي حر يتساءل عن البداهات.',
    sourceOfIdea: 'القراءة الحرة',
    feelingWhenHearing: 'فضول',
    feelingJustification: 'أحب طرح الأسئلة العميقة',
    reactionToFreedomQuestion: 'أفكر في شروطها الأخلاقية',
    selectedPhilosophicalQuestions: ['هل الإنسان حر؟'],
    valueRating: 5,
    philosophyPrimaryGoal: 'فهم الذات',
    debateReaction: 'أشارك بحجج منطقية',
    expectSuccess: 'نعم بالاجتهاد',
    optionalUndefinedField: undefined as any, // Must be stripped before Firestore setDoc!
  };

  const analyzeRes1 = await fetch(`${baseUrl}/api/submissions/analyze-public`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${STUDENT1_TOKEN}`,
      'X-Firebase-AppCheck': VALID_APPCHECK,
    },
    body: JSON.stringify({
      sessionId: sid,
      answers,
      reliabilityIndex: 94.4,
    }),
  });
  assert.equal(analyzeRes1.status, 200);
  const analyzeJson1 = (await analyzeRes1.json()) as any;
  assert.equal(analyzeJson1.submissionId, `${sid}_stu_anon_01`);

  // Step 7-8 (Anon student): write deterministic doc to Firestore (allowAlreadyExistsFallback: false)
  const write1 = await createStudentSubmissionInFirestore(
    {
      id: analyzeJson1.submissionId,
      studentAuthUid: 'stu_anon_01',
      studentName: 'أميمة الفاسي',
      sessionId: sid,
      ownerRef: analyzeJson1.ownerRef,
      answers,
      analysis: analyzeJson1.analysis,
      signedEnvelope: analyzeJson1.signedEnvelope,
      deliveryReceiptId: analyzeJson1.deliveryReceiptId,
      deliveredAt: analyzeJson1.deliveredAt,
      deliveryChannel: 'realtime_direct',
      reliabilityIndex: 94.4,
      submittedAt: analyzeJson1.deliveredAt,
    },
    anonStu1Ctx,
    { allowAlreadyExistsFallback: false }
  );
  assert.equal(write1.ok, true);
  assert.equal(write1.submission.syncState, 'synced');

  // Verify raw Firestore doc contains zero teacherId/teacherEmail/trustedAnalysis/analysisStatus/syncState
  const rawDoc1 = memFs.getRaw('submissions', `${sid}_stu_anon_01`)!;
  assert.ok(rawDoc1);
  assert.equal('teacherId' in rawDoc1, false);
  assert.equal('trustedAnalysis' in rawDoc1, false);
  assert.equal('analysisStatus' in rawDoc1, false);
  assert.equal('syncState' in rawDoc1, false);

  // Step 3-8 (Phase C1.3: Reject client-supplied guestUid; server issues stu_g_... + purpose claim)
  const spoofAttemptRes = await fetch(`${baseUrl}/api/student-session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Firebase-AppCheck': VALID_APPCHECK,
    },
    body: JSON.stringify({
      sessionId: sid,
      guestUid: `stu_g_${crypto.randomBytes(10).toString('hex')}`,
    }),
  });
  assert.equal(spoofAttemptRes.status, 403);

  const guestSessionRes = await fetch(`${baseUrl}/api/student-session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Firebase-AppCheck': VALID_APPCHECK,
    },
    body: JSON.stringify({ sessionId: sid }),
  });
  assert.equal(guestSessionRes.status, 200);
  const guestSessionJson = (await guestSessionRes.json()) as any;
  const guestUid = String(guestSessionJson.studentAuthUid || '');
  assert.match(guestUid, /^stu_g_[a-f0-9]{24}$/);
  assert.equal(guestSessionJson.purpose, 'student_guest_session');
  assert.ok(guestSessionJson.token);

  const guestAnalyzeRes = await fetch(`${baseUrl}/api/submissions/analyze-public`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Firebase-AppCheck': VALID_APPCHECK,
      'x-student-guest-token': guestSessionJson.token,
    },
    body: JSON.stringify({
      sessionId: sid,
      answers,
      reliabilityIndex: 100,
    }),
  });
  assert.equal(guestAnalyzeRes.status, 200);
  const guestAnalyzeJson = (await guestAnalyzeRes.json()) as any;
  assert.equal(guestAnalyzeJson.submissionId, `${sid}_${guestUid}`);

  const guestAnonCtx = memFs.createContext({ kind: 'anon_student', uid: guestUid });
  const guestWrite = await createStudentSubmissionInFirestore(
    {
      id: guestAnalyzeJson.submissionId,
      studentAuthUid: guestUid,
      studentName: 'سفيان الضيف',
      sessionId: sid,
      ownerRef: guestAnalyzeJson.ownerRef,
      answers,
      analysis: guestAnalyzeJson.analysis,
      signedEnvelope: guestAnalyzeJson.signedEnvelope,
      deliveryReceiptId: guestAnalyzeJson.deliveryReceiptId,
      deliveredAt: guestAnalyzeJson.deliveredAt,
      deliveryChannel: 'realtime_direct',
      reliabilityIndex: 100,
      submittedAt: guestAnalyzeJson.deliveredAt,
    },
    guestAnonCtx,
    { allowAlreadyExistsFallback: false }
  );
  assert.equal(guestWrite.ok, true);
  assert.equal(guestWrite.submission.syncState, 'synced');

  // Step 10: Teacher fetches after page reload (both docs lack teacherId, found via sessionId scope!)
  const fetched = await fetchSubmissionsFromFirestoreDetailed(teacher1Ctx, [sid]);
  assert.equal(fetched.authoritative, true);
  assert.equal(fetched.items.length, 2);
  assert.ok(fetched.items.some((s) => s.studentName === 'أميمة الفاسي'));
  assert.ok(fetched.items.some((s) => s.studentName === 'سفيان الضيف'));

  // Cross-teacher isolation check: teacher2 cannot read teacher1's submissions
  const otherFetched = await fetchSubmissionsFromFirestoreDetailed(teacher2Ctx, [sid]);
  assert.equal(otherFetched.items.length, 0);
  await assert.rejects(
    teacher2Ctx.ops.getDocs(
      teacher2Ctx.ops.query(
        teacher2Ctx.ops.collection(teacher2Ctx.db, 'submissions'),
        teacher2Ctx.ops.where('sessionId', '==', sid)
      )
    )
  );

  // Step 11-12: Live onSnapshot subscription delivers complete snapshots, new arrivals, updates, and deletions!
  const snapshotEvents: Array<{ count: number; items: any[]; isComplete: boolean }> = [];
  const unsub = subscribeTeacherSubmissionsFirestore(
    (items, meta) => {
      snapshotEvents.push({
        count: items.length,
        items,
        isComplete: Boolean(meta?.isCompleteSnapshot),
      });
    },
    { sessionIds: [sid], ctx: teacher1Ctx }
  );

  await new Promise((r) => setTimeout(r, 80));
  // Must NEVER emit a premature partial/empty snapshot; first emission has all 2 complete submissions!
  assert.equal(snapshotEvents.length >= 1, true);
  assert.equal(snapshotEvents[0].isComplete, true);
  assert.equal(snapshotEvents[0].count, 2);

  // New third student submits live while teacher dashboard is open
  const analyzeRes2 = await fetch(`${baseUrl}/api/submissions/analyze-public`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${STUDENT2_TOKEN}`,
      'X-Firebase-AppCheck': VALID_APPCHECK,
    },
    body: JSON.stringify({ sessionId: sid, answers, reliabilityIndex: 100 }),
  });
  const analyzeJson2 = (await analyzeRes2.json()) as any;
  const write3 = await createStudentSubmissionInFirestore(
    {
      id: analyzeJson2.submissionId,
      studentAuthUid: 'stu_anon_02',
      studentName: 'هبة الإدريسي',
      sessionId: sid,
      ownerRef: analyzeJson2.ownerRef,
      answers,
      analysis: analyzeJson2.analysis,
      signedEnvelope: analyzeJson2.signedEnvelope,
      deliveryChannel: 'realtime_direct',
      reliabilityIndex: 100,
      submittedAt: analyzeJson2.deliveredAt,
    },
    anonStu2Ctx,
    { allowAlreadyExistsFallback: false }
  );
  assert.equal(write3.ok, true);

  await new Promise((r) => setTimeout(r, 40));
  const latestAfterAdd = snapshotEvents[snapshotEvents.length - 1];
  assert.equal(latestAfterAdd.count, 3);
  assert.ok(latestAfterAdd.items.some((s) => s.studentName === 'هبة الإدريسي'));

  // Teacher edits an existing submission -> live update reflected in onSnapshot
  const targetEdit = latestAfterAdd.items.find((s) => s.id === `${sid}_stu_anon_01`);
  const updateRes = await saveSubmissionToFirestore(
    {
      ...targetEdit,
      teacherNotes: 'تحليل عميق ومقنع',
      overriddenClassification: 'تفكير نقدي',
    },
    teacher1Ctx
  );
  assert.equal(updateRes.ok, true);

  await new Promise((r) => setTimeout(r, 40));
  const latestAfterEdit = snapshotEvents[snapshotEvents.length - 1];
  const updatedSnapItem = latestAfterEdit.items.find((s) => s.id === `${sid}_stu_anon_01`);
  assert.equal(updatedSnapItem?.teacherNotes, 'تحليل عميق ومقنع');
  assert.equal(updatedSnapItem?.overriddenClassification, 'تفكير نقدي');

  // Teacher deletes all 3 submissions -> empty authoritative snapshot propagates & prunes local synced cache
  for (const item of latestAfterEdit.items) {
    const del = await deleteSubmissionInFirestore(item.id, teacher1Ctx);
    assert.equal(del.ok, true);
  }
  await new Promise((r) => setTimeout(r, 40));
  const latestAfterDelete = snapshotEvents[snapshotEvents.length - 1];
  assert.equal(latestAfterDelete.count, 0);

  const pruned = mergeSubmissionsPreferringPending(latestAfterDelete.items, latestAfterEdit.items, [], {
    pruneMissingSyncedFromCloud: true,
  });
  assert.equal(pruned.length, 0);

  unsub();

  // Express legacy submissions.json must remain completely empty!
  assert.equal(JSON.parse(fs.readFileSync(path.join(tempDataDir, 'submissions.json'), 'utf8')).length, 0);
});

test('Failure honesty: permission-denied vs transient offline outage vs frozen session & retry deduplication', async () => {
  const teacher1Ctx = memFs.createContext({ kind: 'teacher', uid: 'tch_owner_1', email: 'tariq@example.ma' });
  const anonStu1Ctx = memFs.createContext({ kind: 'anon_student', uid: 'stu_anon_01' });

  const sessRes = await createSessionInFirestore(
    {
      institution: 'ثانوية الفارابي',
      level: 'جذع مشترك',
      stream: 'العلوم',
      classNumber: '2',
      title: 'اختبار الصدق عند الفشل',
    },
    teacher1Ctx
  );
  const sid = sessRes.session.sessionId;

  const fullAnswers = {
    philosophyMeaning: 'بحث في المعنى والحقيقة',
    sourceOfIdea: 'القراءة',
    feelingWhenHearing: 'فضول',
    feelingJustification: 'رغبة في الفهم',
    reactionToFreedomQuestion: 'أفكر بعقلانية',
    selectedPhilosophicalQuestions: ['ما الحرية؟'],
    valueRating: 5,
    philosophyPrimaryGoal: 'فهم الذات',
    debateReaction: 'أناقش بالحجة',
    expectSuccess: 'نعم بالاجتهاد',
  };
  const analyzeRes = await fetch(`${baseUrl}/api/submissions/analyze-public`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${STUDENT1_TOKEN}`,
      'X-Firebase-AppCheck': VALID_APPCHECK,
    },
    body: JSON.stringify({
      sessionId: sid,
      answers: fullAnswers,
      reliabilityIndex: 100,
    }),
  });
  const analyzeJson = (await analyzeRes.json()) as any;
  const baseSub = {
    id: analyzeJson.submissionId,
    studentAuthUid: 'stu_anon_01',
    studentName: 'زكرياء',
    sessionId: sid,
    ownerRef: analyzeJson.ownerRef,
    answers: fullAnswers,
    analysis: analyzeJson.analysis,
    signedEnvelope: analyzeJson.signedEnvelope,
    deliveryChannel: 'realtime_direct' as const,
    reliabilityIndex: 100,
    submittedAt: analyzeJson.deliveredAt,
  };

  // 1. Simulated permission-denied on fresh submit (allowAlreadyExistsFallback: false) -> MUST be submission_failed, NEVER alreadyExists!
  memFs.networkFaultMode = 'permission_denied';
  const permFail = await createStudentSubmissionInFirestore(baseSub, anonStu1Ctx, {
    allowAlreadyExistsFallback: false,
  });
  assert.equal(permFail.ok, false);
  assert.equal(permFail.alreadyExists, undefined);
  assert.equal(permFail.failureKind, 'submission_failed');
  assert.equal(permFail.errorCode, 'permission-denied');

  // 2. Simulated network outage -> MUST classify as cloud_pending, enqueue locally, and recover on retry
  memFs.networkFaultMode = 'unavailable';
  const netFail = await createStudentSubmissionInFirestore(baseSub, anonStu1Ctx, {
    allowAlreadyExistsFallback: false,
  });
  assert.equal(netFail.ok, false);
  assert.equal(netFail.failureKind, 'cloud_pending');

  await enqueueOfflineSubmission({
    localQueueId: 'q_net_1',
    sessionId: sid,
    studentName: 'زكرياء',
    payload: { sessionId: sid, signedSubmission: netFail.submission },
    queuedAt: new Date().toISOString(),
    attempts: 1,
  });
  assert.equal((await getPendingOfflineSubmissions()).length, 1);

  // Restore network -> retry succeeds once, and a second retry with allowAlreadyExistsFallback: true deduplicates cleanly
  memFs.networkFaultMode = 'none';
  const recovered = await createStudentSubmissionInFirestore(netFail.submission, anonStu1Ctx, {
    allowAlreadyExistsFallback: true,
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.submission.syncState, 'synced');

  const deduped = await createStudentSubmissionInFirestore(netFail.submission, anonStu1Ctx, {
    allowAlreadyExistsFallback: true,
  });
  assert.equal(deduped.ok, true);
  assert.equal(deduped.alreadyExists, true);
  await removePendingOfflineSubmission('q_net_1');
  assert.equal((await getPendingOfflineSubmissions()).length, 0);

  // 3. Frozen session rejects new submissions as submission_failed (session-frozen)
  await toggleSessionFreezeInFirestore(sid, true, teacher1Ctx);
  const stu2Ctx = memFs.createContext({ kind: 'anon_student', uid: 'stu_anon_02' });
  const frozenWrite = await createStudentSubmissionInFirestore(
    {
      ...baseSub,
      id: `${sid}_stu_anon_02`,
      studentAuthUid: 'stu_anon_02',
    },
    stu2Ctx,
    { allowAlreadyExistsFallback: false }
  );
  assert.equal(frozenWrite.ok, false);
  assert.equal(frozenWrite.failureKind, 'submission_failed');
  assert.equal(frozenWrite.errorCode, 'session-frozen');
});

test('Source contract checks: StudentForm honesty, TeacherDashboard sequencing/snapshot handling, and DRAFT_firestore.rules invariants', () => {
  const studentFormSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/StudentForm.tsx'), 'utf8');
  assert.ok(studentFormSrc.includes('allowAlreadyExistsFallback: false'));
  assert.ok(studentFormSrc.includes("submissionStatus === 'submission_failed'"));
  assert.ok(studentFormSrc.includes("setSubmissionStatus('cloud_pending')"));
  assert.ok(studentFormSrc.includes("setSubmissionStatus('synced')"));

  const dashboardSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/TeacherDashboard.tsx'), 'utf8');
  assert.ok(dashboardSrc.includes('fetchSubmissionsFromFirestoreDetailed'));
  assert.ok(dashboardSrc.includes('if (meta && !meta.isCompleteSnapshot) return;'));
  assert.equal(dashboardSrc.includes('if (cloudItems.length === 0) return;'), false);

  const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'DRAFT_firestore.rules'), 'utf8');
  assert.ok(rulesSrc.includes("(!('id' in incoming()) || incoming().id == submissionId)"));
  assert.equal(rulesSrc.includes("isValidGuestStudentUid(incoming().studentAuthUid)"), false);
  assert.ok(rulesSrc.includes('isStudentAnon()'));
  assert.ok(rulesSrc.includes('incoming().studentAuthUid == request.auth.uid'));

  assert.ok(studentFormSrc.includes('rotateStudentSubmissionIdentityAfterCompletion'));
  assert.ok(studentFormSrc.includes('invalidateStudentGuestToken'));
  assert.ok(studentFormSrc.includes('tryEnterFullscreen'));
  assert.ok(studentFormSrc.includes('getLastStudentSessionError'));
  assert.ok(studentFormSrc.includes('const maxStep = customQuestions.length > 0 ? 6 : 5;'));

  assert.ok(dashboardSrc.includes('isAuthoritativeCloud'));
  assert.ok(dashboardSrc.includes("setSelectedSessionId('all')"));
  assert.ok(dashboardSrc.includes('إجابات الأسئلة المخصصة المضافة'));

  const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
  assert.ok(serverSrc.includes('isAppCheckRequiredOnMissingHeader'));
  assert.equal(serverSrc.includes('يرجى تفعيل جلسة التلميذ المؤمنة (Firebase Anonymous Auth) قبل الإرسال.'), false);
});

test('Errored listener bucket marks snapshot non-authoritative and deleted session clears violationEvents gracefully', async () => {
  const teacher1Ctx = memFs.createContext({ kind: 'teacher', uid: 'tch_owner_1', email: 'tariq@example.ma' });
  const anonStu1Ctx = memFs.createContext({ kind: 'anon_student', uid: 'stu_anon_01' });

  const sessRes = await createSessionInFirestore(
    {
      institution: 'ثانوية الكندي',
      level: 'الثانية باكالوريا',
      stream: 'آداب وعلوم إنسانية',
      classNumber: '1',
      title: 'اختبار الموثوقية والأحداث',
    },
    teacher1Ctx
  );
  assert.equal(sessRes.ok, true);
  const sid = sessRes.session.sessionId;

  const answers = {
    philosophyMeaning: 'الفلسفة سؤال مستمر حول القيم والحرية',
    sourceOfIdea: 'القراءة',
    feelingWhenHearing: 'فضول',
    feelingJustification: 'رغبة في التفكير الحر',
    reactionToFreedomQuestion: 'أناقش الفكرة بعقلانية',
    selectedPhilosophicalQuestions: ['ما الحرية؟'],
    valueRating: 5,
    philosophyPrimaryGoal: 'تطوير الوعي النقدي',
    debateReaction: 'أشارك برأيي',
    expectSuccess: 'نعم بالاجتهاد والمثابرة',
  };
  const analyzeRes = await fetch(`${baseUrl}/api/submissions/analyze-public`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${STUDENT1_TOKEN}`,
      'X-Firebase-AppCheck': VALID_APPCHECK,
    },
    body: JSON.stringify({ sessionId: sid, answers, reliabilityIndex: 100 }),
  });
  const analyzeJson = (await analyzeRes.json()) as any;
  const createdSub = await createStudentSubmissionInFirestore(
    {
      id: analyzeJson.submissionId,
      studentAuthUid: 'stu_anon_01',
      studentName: 'سلمى الناصري',
      sessionId: sid,
      ownerRef: analyzeJson.ownerRef,
      answers,
      analysis: analyzeJson.analysis,
      signedEnvelope: analyzeJson.signedEnvelope,
      deliveryChannel: 'realtime_direct',
      reliabilityIndex: 100,
      submittedAt: analyzeJson.deliveredAt,
    },
    anonStu1Ctx,
    { allowAlreadyExistsFallback: false }
  );
  assert.equal(createdSub.ok, true);

  // Simulate transient network failure on one submission bucket -> authoritative MUST become false!
  const originalOnSnapshot = teacher1Ctx.ops.onSnapshot;
  let injectedError = false;
  const flakyTeacherCtx = {
    ...teacher1Ctx,
    ops: {
      ...teacher1Ctx.ops,
      onSnapshot: (qOrCol: any, onNext: any, onErr: any) => {
        if (!injectedError && qOrCol.name === 'submissions' && qOrCol.filters?.some((f: any) => f.field === 'sessionId')) {
          injectedError = true;
          const timer = setTimeout(() => {
            onErr(Object.assign(new Error('Transient query error'), { code: 'unavailable' }));
          }, 5);
          return () => clearTimeout(timer);
        }
        return originalOnSnapshot(qOrCol, onNext, onErr);
      },
    },
  };

  const metas: Array<{ isCompleteSnapshot: boolean; fromCache: boolean; authoritative: boolean }> = [];
  const unsubSub = subscribeTeacherSubmissionsFirestore(
    (_items, meta) => {
      if (meta) metas.push(meta);
    },
    { sessionIds: [sid], ctx: flakyTeacherCtx }
  );

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(metas.length >= 1, true);
  assert.equal(metas[0].fromCache, true);
  assert.equal(metas[0].authoritative, false);
  unsubSub();

  // Seed violationEvents and test graceful recovery when parent session is deleted
  const subCol = `sessions/${sid}/violationEvents`;
  memFs.seed(subCol, 'evt_1', {
    eventType: 'fullscreen_exit',
    studentName: 'سلمى الناصري',
    occurredAt: new Date().toISOString(),
  });

  const receivedBatches: number[] = [];
  const listenerErrors: string[] = [];
  const unsubViol = subscribeSessionViolationEventsFirestore(
    sid,
    (events) => receivedBatches.push(events.length),
    (errMsg) => listenerErrors.push(errMsg),
    teacher1Ctx
  );

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(receivedBatches[0], 1);

  // Delete parent session -> listener error triggers parent check -> clears gracefully to [] without calling onError!
  memFs.deleteSeeded('sessions', sid, subCol);

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(receivedBatches[receivedBatches.length - 1], 0);
  assert.equal(listenerErrors.length, 0);
  unsubViol();
});

test('Idempotency & queue safety: permission-denied WITHOUT confirmed receipt NEVER returns alreadyExists/synced and preserves queue', async () => {
  const teacher1Ctx = memFs.createContext({ kind: 'teacher', uid: 'tch_owner_1', email: 'tariq@example.ma' });
  const anonStu1Ctx = memFs.createContext({ kind: 'anon_student', uid: 'stu_anon_01' });

  const sessRes = await createSessionInFirestore(
    {
      institution: 'ثانوية مولاي يوسف',
      level: 'الأولى باكالوريا',
      stream: 'العلوم التجريبية',
      classNumber: '3',
      title: 'اختبار عدم التضليل عند permission-denied',
    },
    teacher1Ctx
  );
  assert.equal(sessRes.ok, true);
  const sid = sessRes.session.sessionId;

  const answers = {
    philosophyMeaning: 'تأمل عقلاني في الوجود والمعرفة',
    sourceOfIdea: 'المدرسة',
    feelingWhenHearing: 'فضول',
    feelingJustification: 'طرح أسئلة عميقة',
    reactionToFreedomQuestion: 'أفكر في أمثلة من الواقع',
    selectedPhilosophicalQuestions: ['لماذا نعيش؟'],
    valueRating: 4,
    philosophyPrimaryGoal: 'تعلم التفكير',
    debateReaction: 'أشارك برأيي',
    expectSuccess: 'نعم بالعمل والتركيز',
  };

  const analyzeRes = await fetch(`${baseUrl}/api/submissions/analyze-public`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${STUDENT1_TOKEN}`,
      'X-Firebase-AppCheck': VALID_APPCHECK,
    },
    body: JSON.stringify({ sessionId: sid, answers, reliabilityIndex: 100 }),
  });
  assert.equal(analyzeRes.status, 200);
  const analyzeJson = (await analyzeRes.json()) as any;
  const subPayload = {
    id: analyzeJson.submissionId,
    studentAuthUid: 'stu_anon_01',
    studentName: 'يوسف العلوي',
    sessionId: sid,
    ownerRef: analyzeJson.ownerRef,
    answers,
    analysis: analyzeJson.analysis,
    signedEnvelope: analyzeJson.signedEnvelope,
    deliveryReceiptId: analyzeJson.deliveryReceiptId,
    deliveredAt: analyzeJson.deliveredAt,
    deliveryChannel: 'offline_requeued' as const,
    reliabilityIndex: 100,
    submittedAt: analyzeJson.deliveredAt,
  };

  // Pre-seed a doc on the server WITHOUT recording a confirmed receipt on this client
  // (e.g. pre-existing server doc or prior partial mismatch).
  memFs.seed('submissions', subPayload.id, {
    ...subPayload,
    submittedAt: new Date().toISOString(),
  });

  // Queue the local offline submission just like StudentForm does on network loss
  await enqueueOfflineSubmission({
    localQueueId: 'q_unverified_perm_1',
    sessionId: sid,
    studentName: 'يوسف العلوي',
    status: 'cloud_pending',
    payload: { sessionId: sid, signedSubmission: subPayload },
    queuedAt: new Date().toISOString(),
    attempts: 1,
  });

  // Ensure NO confirmed receipt exists locally before retry
  assert.equal(await getConfirmedSubmissionReceipt(subPayload.id), null);

  // Retry with allowAlreadyExistsFallback: true -> hitting permission-denied MUST NOT infer existence!
  const retryRes = await createStudentSubmissionInFirestore(subPayload, anonStu1Ctx, {
    allowAlreadyExistsFallback: true,
  });
  assert.equal(retryRes.ok, false);
  assert.equal(retryRes.alreadyExists, undefined);
  assert.equal(retryRes.failureKind, 'verification_required');
  assert.equal(retryRes.verificationRequired, true);
  assert.equal(retryRes.errorCode, 'permission-denied');
  assert.equal(retryRes.submission.syncState, 'cloud_pending');

  // Queue item MUST NOT be deleted and must retain verification_required status
  await enqueueOfflineSubmission({
    localQueueId: 'q_unverified_perm_1',
    sessionId: sid,
    studentName: 'يوسف العلوي',
    status: 'verification_required',
    errorCode: retryRes.errorCode,
    payload: { sessionId: sid, signedSubmission: retryRes.submission },
    queuedAt: new Date().toISOString(),
    attempts: 2,
    lastError: retryRes.error,
  });
  const pendingAfter = await getPendingOfflineSubmissions();
  assert.equal(pendingAfter.length, 1);
  assert.equal(pendingAfter[0].status, 'verification_required');

  // Phase C1.3: Unauthenticated guest (uid: null) is refused before Firestore write (cloud_pending / anonymous-auth-unavailable)
  const invalidGuestUid = `stu_g_${crypto.randomBytes(10).toString('hex')}`;
  const guestRejectedCtx = memFs.createContext({ kind: 'guest_student', uid: null });
  const invalidGuestSub = {
    ...subPayload,
    id: `${sid}_${invalidGuestUid}`,
    studentAuthUid: invalidGuestUid,
    signedEnvelope: {
      ...subPayload.signedEnvelope,
      submissionId: `${sid}_${invalidGuestUid}`,
      studentAuthUid: invalidGuestUid,
      hmac: 'invalid_hmac',
    },
  } as any;
  const bannedRetry = await createStudentSubmissionInFirestore(invalidGuestSub, guestRejectedCtx, {
    allowAlreadyExistsFallback: true,
  });
  assert.equal(bannedRetry.ok, false);
  assert.equal(bannedRetry.alreadyExists, undefined);
  assert.equal(bannedRetry.failureKind, 'cloud_pending');
  assert.equal(bannedRetry.errorCode, 'anonymous-auth-unavailable');
  assert.equal(bannedRetry.submission.syncState, 'cloud_pending');

  // Authenticated anon student sending forged signatureIntegrity triggers permission-denied -> verification_required
  const forgedAnonCtx = memFs.createContext({ kind: 'anon_student', uid: 'stu_forged_01' });
  const forgedAnonSub = {
    ...subPayload,
    id: `${sid}_stu_forged_01`,
    studentAuthUid: 'stu_forged_01',
    signatureIntegrity: 'valid',
    signedEnvelope: {
      ...subPayload.signedEnvelope,
      submissionId: `${sid}_stu_forged_01`,
      studentAuthUid: 'stu_forged_01',
    },
  } as any;
  const forgedWrite = await createStudentSubmissionInFirestore(forgedAnonSub, forgedAnonCtx, {
    allowAlreadyExistsFallback: true,
  });
  // createStudentSubmissionInFirestore strips unknown fields; test memFs rule rejection directly too
  assert.equal(forgedWrite.ok, true);
  await assert.rejects(
    forgedAnonCtx.ops.setDoc(
      forgedAnonCtx.ops.doc(forgedAnonCtx.db, 'submissions', `${sid}_stu_forged_02`),
      {
        id: `${sid}_stu_forged_02`,
        studentAuthUid: 'stu_forged_02',
        sessionId: sid,
        ownerRef: subPayload.ownerRef,
        studentName: 'مزور',
        answers: {},
        analysis: {},
        signatureIntegrity: 'valid',
      }
    )
  );
  const stu2Ctx = memFs.createContext({ kind: 'anon_student', uid: 'stu_anon_02' });

  // Genuine success writes confirmed receipt, enabling safe idempotency for matching answersHash ONLY
  const cleanStu2Sub = {
    ...subPayload,
    id: `${sid}_stu_anon_02`,
    studentAuthUid: 'stu_anon_02',
    signedEnvelope: {
      ...subPayload.signedEnvelope,
      submissionId: `${sid}_stu_anon_02`,
      studentAuthUid: 'stu_anon_02',
    },
  };
  const freshWrite = await createStudentSubmissionInFirestore(cleanStu2Sub, stu2Ctx, {
    allowAlreadyExistsFallback: false,
  });
  assert.equal(freshWrite.ok, true);
  const receipt = await getConfirmedSubmissionReceipt(`${sid}_stu_anon_02`);
  assert.ok(receipt);
  assert.equal(receipt.answersHash, cleanStu2Sub.signedEnvelope.answersHash);

  // Tampered/different answersHash does NOT match the confirmed receipt!
  const tamperedMatches = await hasVerifiedConfirmedSubmissionReceipt({
    submissionId: `${sid}_stu_anon_02`,
    sessionId: sid,
    studentAuthUid: 'stu_anon_02',
    answersHash: 'f'.repeat(64),
  });
  assert.equal(tamperedMatches, false);
});

test('10-scenario synthetic cycle: custom questions, Gemini heuristic fallback, HMAC verification & replay, violation linkage, and StudentForm guards', async () => {
  const teacher1Ctx = memFs.createContext({ kind: 'teacher', uid: 'tch_owner_1', email: 'tariq@example.ma' });
  const guestStuCtx = memFs.createContext({ kind: 'guest_student', uid: null });

  // Scenario 1: Open published session with custom questions
  const sessRes = await createSessionInFirestore(
    {
      institution: 'ثانوية ابن سينا',
      province: 'الرباط',
      level: 'الثانية باكالوريا',
      stream: 'الآداب والعلوم الإنسانية',
      classNumber: '4',
      title: 'استمارة شاملة 5 محاور + أسئلة مخصصة',
      questions: [
        { id: 'q_custom_1', type: 'long', label: 'كيف تميز بين الرأي والحقيقة؟', required: true },
        { id: 'q_custom_2', type: 'scale', label: 'درجة اهتمامك بالمناقشة الفلسفية', required: false },
      ],
    },
    teacher1Ctx
  );
  assert.equal(sessRes.ok, true);
  const sid = sessRes.session.sessionId;
  const pubLookup = await fetchSessionFromFirestore(sid, guestStuCtx);
  assert.equal(pubLookup.ok, true);
  assert.equal(pubLookup.session?.questions?.length, 2);

  // Scenario 2 & 9: Fill all 5 axes + custom answers & run /api/submissions/analyze-public with Gemini disabled/failing -> heuristic fallback + valid HMAC
  const origGeminiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    // Phase C1.3: Reject client-supplied guestUid; server issues stu_g_... + purpose claim
    const spoofTokenRes = await fetch(`${baseUrl}/api/student-session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Firebase-AppCheck': VALID_APPCHECK,
      },
      body: JSON.stringify({
        sessionId: sid,
        guestUid: `stu_g_${crypto.randomBytes(10).toString('hex')}`,
      }),
    });
    assert.equal(spoofTokenRes.status, 403);

    const tokenRes = await fetch(`${baseUrl}/api/student-session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Firebase-AppCheck': VALID_APPCHECK,
      },
      body: JSON.stringify({ sessionId: sid }),
    });
    assert.equal(tokenRes.status, 200);
    const tokenJson = (await tokenRes.json()) as any;
    const guestUid = String(tokenJson.studentAuthUid || '');
    assert.match(guestUid, /^stu_g_[a-f0-9]{24}$/);
    assert.equal(tokenJson.purpose, 'student_guest_session');
    assert.ok(String(tokenJson.token).startsWith('ps_stu_'));
    const guestAnonCtx = memFs.createContext({ kind: 'anon_student', uid: guestUid });

    const fullAnswers = {
      philosophyMeaning: 'الفلسفة بحث عقلاني ونقدي عن المعنى والقيم.',
      sourceOfIdea: 'القراءة',
      feelingWhenHearing: 'فضول',
      feelingJustification: 'أحب التساؤل والحجاج العقلاني',
      reactionToFreedomQuestion: 'أفكر في شروطها وحدودها الأخلاقية',
      selectedPhilosophicalQuestions: ['لماذا نعيش؟', 'هل الخير موجود؟'],
      valueRating: 5,
      philosophyPrimaryGoal: 'تعلم التفكير',
      debateReaction: 'أشارك برأيي',
      expectSuccess: 'نعم بالاجتهاد والمنهجية',
      q_custom_1: 'الرأي انطباع شخصي غير مبرهن أما الحقيقة فبناء عقلي قائم على الدليل.',
      q_custom_2: 5,
    };

    const analyzeRes = await fetch(`${baseUrl}/api/submissions/analyze-public`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Firebase-AppCheck': VALID_APPCHECK,
        'x-student-guest-token': tokenJson.token,
      },
      body: JSON.stringify({
        sessionId: sid,
        answers: fullAnswers,
        reliabilityIndex: 92,
      }),
    });
    assert.equal(analyzeRes.status, 200);
    const analyzeJson = (await analyzeRes.json()) as any;
    assert.equal(analyzeJson.signedEnvelope?.analysisOrigin, 'heuristic');
    assert.match(String(analyzeJson.signedEnvelope?.hmac || ''), /^[a-f0-9]{64}$/);

    // Verify server HMAC check passes once and detects tampered answers & replay jti
    const verifyResp = await fetch(`${baseUrl}/api/submissions/${encodeURIComponent(analyzeJson.submissionId)}/verify-analysis`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEACHER1_TOKEN}`,
      },
      body: JSON.stringify({
        envelope: analyzeJson.signedEnvelope,
        submissionId: analyzeJson.submissionId,
        sessionId: sid,
        studentAuthUid: guestUid,
        answers: fullAnswers,
        analysis: analyzeJson.analysis,
      }),
    });
    assert.equal(verifyResp.status, 200);
    const verifyJson = (await verifyResp.json()) as any;
    assert.equal(verifyJson.valid, true);
    assert.equal(verifyJson.signatureIntegrity, 'valid');

    const replayFirst = verifyAnalysisEnvelope({
      envelope: analyzeJson.signedEnvelope,
      submissionId: analyzeJson.submissionId,
      sessionId: sid,
      studentAuthUid: guestUid,
      answers: fullAnswers,
      analysis: analyzeJson.analysis,
      consumeReplayNonce: true,
    });
    assert.equal(replayFirst.valid, true);
    const replaySecond = verifyAnalysisEnvelope({
      envelope: analyzeJson.signedEnvelope,
      submissionId: analyzeJson.submissionId,
      sessionId: sid,
      studentAuthUid: guestUid,
      answers: fullAnswers,
      analysis: analyzeJson.analysis,
      consumeReplayNonce: true,
    });
    assert.equal(replaySecond.valid, false);
    assert.equal(replaySecond.signatureIntegrity, 'replayed');

    // Scenario 3, 4, 5 & 8: Write to Firestore, verify receipt, reload/flush deduplicates, teacher reads full custom answers
    const candidateSub = {
      id: analyzeJson.submissionId,
      studentAuthUid: guestUid,
      studentName: 'نور الهدى بنعلي',
      sessionId: sid,
      ownerRef: analyzeJson.ownerRef,
      answers: fullAnswers,
      analysis: analyzeJson.analysis,
      signedEnvelope: analyzeJson.signedEnvelope,
      deliveryReceiptId: analyzeJson.deliveryReceiptId,
      deliveredAt: analyzeJson.deliveredAt,
      deliveryChannel: 'realtime_direct' as const,
      reliabilityIndex: 92,
      violations: [
        {
          type: 'منع اللصق في حقل الإجابة',
          time: '10:15:00',
          details: 'حقل: philosophyMeaning',
          count: 1,
        },
      ],
      proctoringAdvisory: true,
      submittedAt: analyzeJson.deliveredAt,
    };
    const savedRes = await createStudentSubmissionInFirestore(candidateSub, guestAnonCtx, {
      allowAlreadyExistsFallback: false,
    });
    assert.equal(savedRes.ok, true);
    assert.equal(savedRes.submission.syncState, 'synced');

    // Violation event linked to exact submissionId
    memFs.seed(`sessions/${sid}/violationEvents`, `${guestUid}_1`, {
      eventId: `${guestUid}_1`,
      seq: 1,
      studentAuthUid: guestUid,
      sessionId: sid,
      submissionId: analyzeJson.submissionId,
      type: 'paste_blocked',
      category: 'paste',
      status: 'blocked',
      outcome: 'تم منع اللصق تلقائياً',
      summary: 'محاولة لصق داخل حقل الإجابة',
      advisoryOnly: true,
      clientOccurredAt: new Date().toISOString(),
    });
    const receivedViolEvents: any[] = [];
    const unsubViol = subscribeSessionViolationEventsFirestore(
      sid,
      (events) => receivedViolEvents.push(...events),
      undefined,
      teacher1Ctx
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(receivedViolEvents.length, 1);
    assert.equal(receivedViolEvents[0].submissionId, analyzeJson.submissionId);
    unsubViol();

    // Teacher retrieval includes all 5 axes + custom answers
    const teacherFetched = await fetchSubmissionsFromFirestoreDetailed(teacher1Ctx, [sid]);
    assert.equal(teacherFetched.items.length, 1);
    assert.equal(
      (teacherFetched.items[0].answers as Record<string, any>).q_custom_1,
      'الرأي انطباع شخصي غير مبرهن أما الحقيقة فبناء عقلي قائم على الدليل.'
    );

    // Reload / repeat retry with same confirmed receipt deduplicates cleanly without duplicate doc
    const dupRetry = await createStudentSubmissionInFirestore(candidateSub, guestAnonCtx, {
      allowAlreadyExistsFallback: true,
    });
    assert.equal(dupRetry.ok, true);
    assert.equal(dupRetry.alreadyExists, true);
  } finally {
    if (origGeminiKey !== undefined) {
      process.env.GEMINI_API_KEY = origGeminiKey;
    }
  }

  // Verify StudentForm & firestoreSync contain synchronous mutex guards, queue retention, and ZERO signing secrets
  const studentFormSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/StudentForm.tsx'), 'utf8');
  const firestoreSyncSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/firestoreSync.ts'), 'utf8');
  assert.ok(studentFormSrc.includes('isSubmittingRef'));
  assert.equal(studentFormSrc.includes('isFlushingQueueRef'), false);
  assert.ok(studentFormSrc.includes('syncStudentOfflineSubmissionQueue'));
  assert.ok(studentFormSrc.includes("flushRes.recommendedStatus === 'submission_failed'"));
  assert.ok(studentFormSrc.includes('showFailureAlert'));
  assert.ok(studentFormSrc.includes('handleManualRetry'));
  assert.ok(studentFormSrc.includes('includeVerificationRequired: Boolean(flushOpts?.manual)'));
  assert.ok(studentFormSrc.includes('recordConfirmedSubmissionReceipt'));
  assert.ok(firestoreSyncSrc.includes("cloudRes.failureKind === 'verification_required'"));
  assert.ok(firestoreSyncSrc.includes('export async function syncStudentOfflineSubmissionQueue('));
  assert.ok(firestoreSyncSrc.includes('export async function flushOfflineQueue('));

  const securityAuditPath = path.resolve(process.cwd(), 'security_audit.md');
  assert.equal(fs.existsSync(securityAuditPath), true);
  const securityAuditDoc = fs.readFileSync(securityAuditPath, 'utf8');
  assert.ok(securityAuditDoc.includes('/api/submissions/analyze-public'));
  assert.ok(securityAuditDoc.includes('createStudentSubmissionInFirestore'));
  assert.ok(securityAuditDoc.includes('JtiReplayCache'));
  assert.equal(securityAuditDoc.includes('TestSubE2EAnalysisHmacSecret_Strict_123456'), false);
  assert.equal(securityAuditDoc.includes('TestSubE2EAdminSecretKey_Strict_123456'), false);

  const clientSrcFiles = ['src/lib/firebase.ts', 'src/lib/firestoreSync.ts', 'src/lib/localStore.ts', 'src/components/StudentForm.tsx'];
  for (const rel of clientSrcFiles) {
    const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    assert.equal(content.includes('ANALYSIS_HMAC_SECRET'), false);
    assert.equal(content.includes('AUTH_TOKEN_SECRET'), false);
    assert.equal(content.includes('ADMIN_SECRET_KEY'), false);
  }
});

test('flushOfflineQueue in firestoreSync.ts keeps document in queue on permission-denied and recommends submission_failed UI alert, then flushes cleanly on recovery', async () => {
  const teacher1Ctx = memFs.createContext({ kind: 'teacher', uid: 'tch_owner_1', email: 'tariq@example.ma' });
  const anonStu1Ctx = memFs.createContext({ kind: 'anon_student', uid: 'stu_anon_01' });

  const sessRes = await createSessionInFirestore(
    {
      institution: 'ثانوية الحسن الثاني',
      level: 'الثانية باكالوريا',
      stream: 'العلوم الفيزيائية',
      classNumber: '2',
      title: 'اختبار flushOfflineQueue عند permission-denied',
    },
    teacher1Ctx
  );
  assert.equal(sessRes.ok, true);
  const sid = sessRes.session.sessionId;

  const answers = {
    philosophyMeaning: 'تساؤل منهجي حول المعرفة والعلم',
    sourceOfIdea: 'المدرسة',
    feelingWhenHearing: 'فضول',
    feelingJustification: 'الاهتمام بالتفكير النقدي',
    reactionToFreedomQuestion: 'أفكر في شروطها وحدودها',
    selectedPhilosophicalQuestions: ['لماذا نعيش؟'],
    valueRating: 5,
    philosophyPrimaryGoal: 'تعلم التفكير',
    debateReaction: 'أشارك برأيي',
    expectSuccess: 'نعم بالاجتهاد',
  };

  const analyzeRes = await fetch(`${baseUrl}/api/submissions/analyze-public`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${STUDENT1_TOKEN}`,
      'X-Firebase-AppCheck': VALID_APPCHECK,
    },
    body: JSON.stringify({ sessionId: sid, answers, reliabilityIndex: 100 }),
  });
  assert.equal(analyzeRes.status, 200);
  const analyzeJson = (await analyzeRes.json()) as any;
  const queuedSubmission = {
    id: analyzeJson.submissionId,
    studentAuthUid: 'stu_anon_01',
    studentName: 'خالد المنصوري',
    sessionId: sid,
    ownerRef: analyzeJson.ownerRef,
    answers,
    analysis: analyzeJson.analysis,
    signedEnvelope: analyzeJson.signedEnvelope,
    deliveryReceiptId: analyzeJson.deliveryReceiptId,
    deliveredAt: analyzeJson.deliveredAt,
    deliveryChannel: 'offline_requeued' as const,
    reliabilityIndex: 100,
    submittedAt: analyzeJson.deliveredAt,
  };

  await enqueueOfflineSubmission({
    localQueueId: 'q_flush_perm_1',
    sessionId: sid,
    studentName: 'خالد المنصوري',
    status: 'cloud_pending',
    payload: {
      sessionId: sid,
      studentName: 'خالد المنصوري',
      answers,
      signedSubmission: queuedSubmission,
    },
    queuedAt: new Date().toISOString(),
    attempts: 1,
  });

  // 1. Trigger Firestore permission-denied during flushOfflineQueue (alias for syncStudentOfflineSubmissionQueue)
  memFs.networkFaultMode = 'permission_denied';
  const permDeniedFlush = await flushOfflineQueue({
    ctx: anonStu1Ctx,
    activeSessionId: sid,
    hasActiveResult: false,
    isOnline: true,
    resolveIdentityFn: async () => ({ uid: 'stu_anon_01', isFirebaseAnon: true, firebaseUser: null }),
  });

  assert.equal(permDeniedFlush.ok, false);
  assert.equal(permDeniedFlush.success, false);
  assert.equal(permDeniedFlush.flushedCount, 0);
  assert.equal(permDeniedFlush.hasPermissionDeniedOrVerificationFailure, true);
  assert.equal(permDeniedFlush.recommendedStatus, 'submission_failed');
  assert.ok(permDeniedFlush.failureReasons.includes('permission-denied'));
  assert.equal(permDeniedFlush.itemOutcomes.length, 1);
  assert.equal(permDeniedFlush.itemOutcomes[0].localQueueId, 'q_flush_perm_1');
  assert.equal(permDeniedFlush.itemOutcomes[0].status, 'failed');
  assert.equal(permDeniedFlush.itemOutcomes[0].retainedInQueue, true);
  assert.equal(permDeniedFlush.itemOutcomes[0].failureReason, 'permission-denied');
  assert.equal(permDeniedFlush.syncedActiveSubmission, null);
  assert.equal(permDeniedFlush.remainingItems.length, 1);
  assert.equal(permDeniedFlush.remainingItems[0].localQueueId, 'q_flush_perm_1');
  assert.equal(permDeniedFlush.remainingItems[0].status, 'verification_required');
  assert.equal(permDeniedFlush.remainingItems[0].errorCode, 'permission-denied');
  assert.ok(permDeniedFlush.lastError && permDeniedFlush.lastError.includes('الطابور المحلي'));

  // Confirm item is genuinely still in localStore
  const storedAfterDenied = await getPendingOfflineSubmissions();
  assert.equal(storedAfterDenied.length, 1);
  assert.equal(storedAfterDenied[0].status, 'verification_required');

  // 2. Auto-flush on mount/online (includeVerificationRequired: false) MUST pause retries for failed items while surfacing submission_failed
  memFs.networkFaultMode = 'none';
  const autoFlushPaused = await syncStudentOfflineSubmissionQueue({
    ctx: anonStu1Ctx,
    activeSessionId: sid,
    hasActiveResult: false,
    isOnline: true,
    includeVerificationRequired: false,
    resolveIdentityFn: async () => ({ uid: 'stu_anon_01', isFirebaseAnon: true, firebaseUser: null }),
  });

  assert.equal(autoFlushPaused.ok, false);
  assert.equal(autoFlushPaused.success, false);
  assert.equal(autoFlushPaused.flushedCount, 0);
  assert.equal(autoFlushPaused.hasPermissionDeniedOrVerificationFailure, true);
  assert.equal(autoFlushPaused.recommendedStatus, 'submission_failed');
  assert.ok(autoFlushPaused.failureReasons.includes('permission-denied'));
  assert.equal(autoFlushPaused.remainingItems.length, 1);
  assert.equal(autoFlushPaused.remainingItems[0].status, 'verification_required');
  assert.ok(autoFlushPaused.lastError && autoFlushPaused.lastError.includes('الطابور المحلي'));

  // 3. Manual retry (includeVerificationRequired: true) + concurrent in-flight deduplication succeeds once and removes queue item cleanly
  let resolveCount = 0;
  const slowResolveIdentity = async () => {
    resolveCount += 1;
    await new Promise((r) => setTimeout(r, 25));
    return { uid: 'stu_anon_01', isFirebaseAnon: true, firebaseUser: null };
  };
  const [recoveredFirst, recoveredConcurrent] = await Promise.all([
    syncStudentOfflineSubmissionQueue({
      ctx: anonStu1Ctx,
      activeSessionId: sid,
      hasActiveResult: false,
      isOnline: true,
      includeVerificationRequired: true,
      resolveIdentityFn: slowResolveIdentity,
    }),
    syncStudentOfflineSubmissionQueue({
      ctx: anonStu1Ctx,
      activeSessionId: sid,
      hasActiveResult: false,
      isOnline: true,
      includeVerificationRequired: true,
      resolveIdentityFn: slowResolveIdentity,
    }),
  ]);

  assert.equal(resolveCount, 1);
  assert.equal(recoveredConcurrent.deduplicatedInFlight, true);
  assert.equal(recoveredFirst.ok, true);
  assert.equal(recoveredFirst.success, true);
  assert.equal(recoveredFirst.flushedCount, 1);
  assert.equal(recoveredFirst.failureReasons.length, 0);
  assert.equal(recoveredFirst.itemOutcomes[0].status, 'synced');
  assert.equal(recoveredFirst.itemOutcomes[0].retainedInQueue, false);
  assert.equal(recoveredFirst.hasPermissionDeniedOrVerificationFailure, false);
  assert.equal(recoveredFirst.recommendedStatus, 'synced');
  assert.equal(recoveredFirst.remainingItems.length, 0);
  assert.equal(recoveredFirst.syncedActiveSubmission?.syncState, 'synced');
  assert.equal((await getPendingOfflineSubmissions()).length, 0);
});

test('notification & settings Firestore helpers pre-check teacher readiness and suppress permission rejections quietly', async () => {
  const unauthenticatedCtx = memFs.createContext({ kind: 'guest_student', uid: null });
  assert.equal(await fetchNotificationSettingsFromFirestore(unauthenticatedCtx), null);
  assert.deepEqual(await fetchPedagogicalNotificationsFromFirestore(unauthenticatedCtx), []);

  const teacherCtx = memFs.createContext({ kind: 'teacher', uid: 'tch_owner_1', email: 'tariq@example.ma' });
  memFs.networkFaultMode = 'permission_denied';
  try {
    const fetchedSettings = await fetchNotificationSettingsFromFirestore(teacherCtx);
    const fetchedNotifs = await fetchPedagogicalNotificationsFromFirestore(teacherCtx);
    const savedSettings = await saveNotificationSettingsToFirestore(
      {
        teacherId: 'tch_owner_1',
        teacherEmail: 'tariq@example.ma',
        consentAccepted: true,
        consentTimestamp: new Date().toISOString(),
        disableAllExternal: false,
        channels: { inApp: true, email: false, whatsapp: false },
        emailConfig: { address: 'tariq@example.ma', verified: true },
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
      },
      teacherCtx
    );
    const syncedNotif = await syncPedagogicalNotificationToFirestore(
      {
        id: 'NOTIF-PERM-TEST',
        teacherId: 'tch_owner_1',
        teacherEmail: 'tariq@example.ma',
        title: 'تنبيه اختباري',
        indicatorType: 'cognitive_fear_elevation',
        indicatorLabel: 'خوف معرفي',
        category: 'class_alert',
        sessionId: 'PS-TEST',
        sessionTitle: 'جلسة اختبارية',
        classNameLabel: 'القسم 1',
        gradeLevel: 'الثانية باكالوريا',
        summary: 'ملخص اختباري',
        priority: 'مهم',
        recommendation: 'توصية اختبارية',
        reportPath: '/teacher/reports',
        isRead: false,
        createdAt: new Date().toISOString(),
      },
      teacherCtx
    );

    assert.equal(fetchedSettings, null);
    assert.deepEqual(fetchedNotifs, []);
    assert.equal(savedSettings, false);
    assert.equal(syncedNotif, false);
  } finally {
    memFs.networkFaultMode = 'none';
  }
});

test('performAIBasedAnalysis falls back instantaneously on Gemini 429 RESOURCE_EXHAUSTED without retry/fallback-model stalls', async () => {
  let generateAttempts = 0;
  const mockQuotaClient = {
    models: {
      generateContent: async () => {
        generateAttempts += 1;
        const err: any = new Error(
          JSON.stringify({
            error: {
              code: 429,
              message: 'You exceeded your current quota',
              status: 'RESOURCE_EXHAUSTED',
            },
          })
        );
        err.status = 429;
        throw err;
      },
    },
  } as any;

  const startedAt = Date.now();
  const analysis = await performAIBasedAnalysis(
    {
      philosophyMeaning: 'الفلسفة تفكير نقدي ومساءلة للعقل والقيم.',
      sourceOfIdea: 'القراءة',
      feelingWhenHearing: 'فضول',
      feelingJustification: 'أحب طرح الأسئلة العميقة',
      reactionToFreedomQuestion: 'أحلل شروط الحرية وحدودها',
      selectedPhilosophicalQuestions: ['لماذا نعيش؟'],
      valueRating: 5,
      philosophyPrimaryGoal: 'تعلم التفكير',
      debateReaction: 'أشارك برأيي',
      expectSuccess: 'نعم بالاجتهاد',
    },
    { clientOverride: mockQuotaClient, cooldownKey: 'unit_test_429_fast_key' }
  );
  const elapsedMs = Date.now() - startedAt;

  assert.equal(generateAttempts, 1);
  assert.ok(elapsedMs < 350, `Expected instant fallback under 350ms, got ${elapsedMs}ms`);
  assert.equal(analysis.analysisSource, 'heuristic');
  assert.ok(analysis.classification);

  // Second call within cooldown short-circuits immediately without hitting generateContent again
  const secondAnalysis = await performAIBasedAnalysis(
    { philosophyMeaning: 'سؤال عن المعرفة', valueRating: 4 },
    { clientOverride: mockQuotaClient, cooldownKey: 'unit_test_429_fast_key' }
  );
  assert.equal(generateAttempts, 1);
  assert.equal(secondAnalysis.analysisSource, 'heuristic');
});

