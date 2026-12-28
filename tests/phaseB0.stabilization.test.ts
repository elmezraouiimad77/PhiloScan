/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  canMarkSynced,
  classifySyncFailure,
  deriveLegacySessionFlags,
  getThinkingStyleDisplayLabel,
  isValidSyncStateTransition,
  matchesThinkingStyleFilter,
  normalizeSessionLifecycle,
  normalizeSyncState,
  normalizeThinkingStyleKey,
} from '../src/lib/domainContracts';
import {
  aggregateSessionRepresentations,
  isSessionActive,
} from '../src/lib/representationStats';
import {
  mergeSubmissionsPreferringPending,
} from '../src/lib/localStore';
import {
  fetchSessionsFromFirestore,
  fetchSubmissionsFromFirestoreDetailed,
} from '../src/lib/firestoreSync';
import { isAdminActiveViaRest } from '../src/server/firestoreRestClient';
import type { DiagnosticSession, StudentSubmission } from '../src/types';

function makeBaseSubmission(
  id: string,
  sessionId: string,
  overrides?: Partial<StudentSubmission>
): StudentSubmission {
  return {
    id,
    studentName: `تلميذ ${id}`,
    sessionId,
    submittedAt: '2026-12-01T10:00:00.000Z',
    answers: {
      philosophyMeaning: 'بحث عن الحقيقة',
      sourceOfIdea: 'المدرسة',
      feelingWhenHearing: 'خوف',
      feelingJustification: 'تساؤل جديد',
      reactionToFreedomQuestion: 'أعتبره صعباً',
      selectedPhilosophicalQuestions: ['لماذا نعيش؟'],
      valueRating: 3,
      philosophyPrimaryGoal: 'تعلم التفكير',
      debateReaction: 'أستمع فقط',
      expectSuccess: 'نعم',
    },
    analysis: {
      metrics: {
        cognitiveFear: 60,
        cognitiveCuriosity: 40,
        shallowThinking: 35,
        criticalThinking: 45,
      },
      classification: 'خوف معرفي',
      explanation: 'ملخص',
      pedagogicalRecommendation: 'توصية',
    },
    ...overrides,
  };
}

test('Phase B0: Rules files SHA-256 remain strictly untouched from baseline', () => {
  const expectedPublishedSha = '5a57bf22de2fd6c2c175a587f8a12c715b84e82d68c04bb9424275f0fa3b4298';
  const expectedDraftSha = 'b5753336955abdc7bf699d79635df55b51a22126312e5dbd514039b639d0a383';
  const mainHash = crypto
    .createHash('sha256')
    .update(fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules')))
    .digest('hex');
  const draftHash = crypto
    .createHash('sha256')
    .update(fs.readFileSync(path.resolve(process.cwd(), 'DRAFT_firestore.rules')))
    .digest('hex');

  assert.equal(mainHash, expectedPublishedSha, 'firestore.rules MUST remain untouched');
  assert.equal(draftHash, expectedDraftSha, 'DRAFT_firestore.rules MUST match approved Phase A hardened baseline');
});

test('Phase B0: Unified sync state contract separates sync_failed from cloud_pending and guards synced', () => {
  // permission-denied MUST become sync_failed (intervention_required) and stay retained in queue
  const permDenied = classifySyncFailure('permission-denied', 'Missing or insufficient permissions.');
  assert.equal(permDenied.nextSyncState, 'sync_failed');
  assert.equal(permDenied.retryClass, 'intervention_required');
  assert.equal(permDenied.isPermissionDenied, true);
  assert.equal(permDenied.shouldRetainInQueue, true);

  // Transient network failure becomes retryable cloud_pending
  const netErr = classifySyncFailure('unavailable', 'Failed to fetch');
  assert.equal(netErr.nextSyncState, 'cloud_pending');
  assert.equal(netErr.retryClass, 'retryable_network');
  assert.equal(netErr.isPermissionDenied, false);
  assert.equal(netErr.shouldRetainInQueue, true);

  // Closed/missing session is permanent_failure -> sync_failed
  const closedErr = classifySyncFailure('session_closed', 'الجلسة مغلقة');
  assert.equal(closedErr.nextSyncState, 'sync_failed');
  assert.equal(closedErr.retryClass, 'permanent_failure');

  // Cannot transition to synced without confirmed receipt or with permission-denied
  assert.equal(canMarkSynced(false), false);
  assert.equal(canMarkSynced(true), true);
  assert.equal(
    isValidSyncStateTransition('sync_failed', 'synced', { hasConfirmedReceipt: false }),
    false
  );
  assert.equal(
    isValidSyncStateTransition('cloud_pending', 'synced', {
      hasConfirmedReceipt: true,
      isPermissionDenied: true,
    }),
    false
  );
  assert.equal(
    isValidSyncStateTransition('cloud_pending', 'synced', { hasConfirmedReceipt: true }),
    true
  );

  // Normalization never fabricates synced when receipt is missing or permission error occurred
  assert.equal(normalizeSyncState('synced', { hasConfirmedReceipt: false }), 'cloud_pending');
  assert.equal(normalizeSyncState('synced', { hasPermissionError: true }), 'sync_failed');
  assert.equal(normalizeSyncState('verification_required'), 'sync_failed');
  assert.equal(normalizeSyncState('unknown_legacy'), 'local_pending');
});

test('Phase B0: mergeSubmissionsPreferringPending preserves sync_failed items against stale cloud snapshots', () => {
  const localFailed = makeBaseSubmission('sub_1', 'PS-A', {
    syncState: 'sync_failed',
    teacherNotes: 'ملاحظة محلية لم تزامن بسبب رفض الصلاحيات',
    localUpdatedAt: '2026-12-01T10:00:00.000Z',
  });
  const cloudStale = makeBaseSubmission('sub_1', 'PS-A', {
    syncState: 'synced',
    teacherNotes: 'ملاحظة قديمة',
    cloudSyncedAt: '2026-12-02T12:00:00.000Z',
  });

  const merged = mergeSubmissionsPreferringPending([cloudStale], [localFailed], []);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].syncState, 'sync_failed');
  assert.equal(merged[0].teacherNotes, 'ملاحظة محلية لم تزامن بسبب رفض الصلاحيات');
});

test('Phase B0: Session lifecycle strictly distinguishes active, frozen, and closed (legacy compatibility)', () => {
  // Legacy isActive === false WITHOUT isFrozen === true MUST be closed, NOT frozen
  assert.equal(normalizeSessionLifecycle({ isActive: false }), 'closed');
  assert.equal(normalizeSessionLifecycle({ isActive: false, isFrozen: false }), 'closed');
  assert.equal(normalizeSessionLifecycle({ isActive: true, isFrozen: true }), 'frozen');
  assert.equal(normalizeSessionLifecycle({ isActive: false, isFrozen: true }), 'frozen');
  assert.equal(normalizeSessionLifecycle({ isActive: true, isFrozen: false }), 'active');
  assert.equal(
    normalizeSessionLifecycle({ isActive: true, closedAt: '2026-12-10T00:00:00.000Z' }),
    'closed'
  );
  assert.equal(
    normalizeSessionLifecycle({ lifecycleState: 'frozen', isActive: false, isFrozen: false }),
    'frozen'
  );

  assert.deepEqual(deriveLegacySessionFlags('active'), { isActive: true, isFrozen: false });
  assert.deepEqual(deriveLegacySessionFlags('frozen'), { isActive: false, isFrozen: true });
  assert.deepEqual(deriveLegacySessionFlags('closed'), { isActive: false, isFrozen: false });

  assert.equal(isSessionActive({ isActive: true, isFrozen: false }), true);
  assert.equal(isSessionActive({ isActive: false, isFrozen: true }), false);
  assert.equal(isSessionActive({ isActive: false }), false);
});

test('Phase B0: Classification compatibility maps legacy خوف معرفي ↔ تخوف without mutating stored data', () => {
  assert.equal(getThinkingStyleDisplayLabel('خوف معرفي'), 'تخوف');
  assert.equal(getThinkingStyleDisplayLabel('تخوف'), 'تخوف');
  assert.equal(normalizeThinkingStyleKey('تخوف'), 'خوف معرفي');
  assert.equal(normalizeThinkingStyleKey('خوف معرفي'), 'خوف معرفي');
  assert.equal(matchesThinkingStyleFilter('خوف معرفي', 'تخوف'), true);
  assert.equal(matchesThinkingStyleFilter('تخوف', 'خوف معرفي'), true);
  assert.equal(matchesThinkingStyleFilter('تفكير نقدي', 'تخوف'), false);

  const sessions: DiagnosticSession[] = [
    {
      sessionId: 'PS-1',
      teacherId: 't1',
      teacherEmail: 't1@example.ma',
      institution: 'ثانوية الأمل',
      level: 'الثانية باكالوريا',
      stream: 'آداب',
      classNumber: '1',
      title: 'جلسة 1',
      province: 'الرباط',
      createdAt: '2026-12-01T08:00:00.000Z',
      isActive: true,
      isFrozen: false,
    },
    {
      sessionId: 'PS-2',
      teacherId: 't1',
      teacherEmail: 't1@example.ma',
      institution: 'ثانوية الأمل',
      level: 'الثانية باكالوريا',
      stream: 'آداب',
      classNumber: '2',
      title: 'جلسة مجمدة',
      province: 'الرباط',
      createdAt: '2026-12-01T08:00:00.000Z',
      isActive: false,
      isFrozen: true,
    },
    {
      sessionId: 'PS-3',
      teacherId: 't1',
      teacherEmail: 't1@example.ma',
      institution: 'ثانوية الأمل',
      level: 'الثانية باكالوريا',
      stream: 'آداب',
      classNumber: '3',
      title: 'جلسة مغلقة قديمة',
      province: 'الرباط',
      createdAt: '2026-12-01T08:00:00.000Z',
      isActive: false,
    },
  ];

  const legacySub = makeBaseSubmission('old1', 'PS-1', {
    analysis: {
      metrics: { cognitiveFear: 80, cognitiveCuriosity: 20, shallowThinking: 20, criticalThinking: 20 },
      classification: 'خوف معرفي',
      explanation: 'قديم',
      pedagogicalRecommendation: 'توجيه',
    },
  });
  const canonicalSub = makeBaseSubmission('new1', 'PS-1', {
    analysis: {
      metrics: { cognitiveFear: 75, cognitiveCuriosity: 25, shallowThinking: 20, criticalThinking: 25 },
      classification: 'تخوف' as any,
      explanation: 'جديد',
      pedagogicalRecommendation: 'توجيه',
    },
  });

  const stats = aggregateSessionRepresentations(sessions, [legacySub, canonicalSub], 'active', 8, {
    verificationMap: {
      old1: { valid: true, signatureIntegrity: 'valid' },
      new1: { valid: true, signatureIntegrity: 'valid' },
    },
  });
  const fearSlice = stats.classificationSlices.find((s) => s.style === 'خوف معرفي');
  assert.equal(fearSlice?.label, 'تخوف');
  assert.equal(fearSlice?.count, 2);
  assert.equal(fearSlice?.percentage, 100);
  assert.equal(stats.frozenSessionsCount, 1);
  assert.equal(stats.activeSessionsCount, 1);
  assert.equal(stats.closedSessionsCount, 2);
  // Original stored object MUST NOT be mutated
  assert.equal(legacySub.analysis.classification, 'خوف معرفي');
});

test('Phase B0: isAdminActiveViaRest prioritizes /admins/{uid} and fails closed when disabled', async () => {
  // Disabled admin document MUST reject even for the transitional bootstrap email
  const disabledAdminFetch: typeof fetch = async (url) => {
    const u = String(url);
    if (u.includes('/teachers/')) {
      return new Response('{}', { status: 404 });
    }
    if (u.includes('/admins/uid_admin_1')) {
      return new Response(
        JSON.stringify({
          fields: {
            isDisabled: { booleanValue: true },
          },
        }),
        { status: 200 }
      );
    }
    return new Response('{}', { status: 404 });
  };
  assert.equal(
    await isAdminActiveViaRest('uid_admin_1', 'phillofikr@gmail.com', true, 'fake-token', disabledAdminFetch),
    false
  );

  // Active /admins/{uid} grants access for ANY authorized UID (no hardcoded email required)
  const activeAdminFetch: typeof fetch = async (url) => {
    const u = String(url);
    if (u.includes('/teachers/')) return new Response('{}', { status: 404 });
    if (u.includes('/admins/uid_new_admin')) {
      return new Response(
        JSON.stringify({
          fields: {
            isDisabled: { booleanValue: false },
          },
        }),
        { status: 200 }
      );
    }
    return new Response('{}', { status: 404 });
  };
  assert.equal(
    await isAdminActiveViaRest('uid_new_admin', 'delegate@education.ma', true, 'fake-token', activeAdminFetch),
    true
  );

  // Missing /admins/{uid} rejects non-bootstrap accounts cleanly
  const missingAdminFetch: typeof fetch = async () => new Response('{}', { status: 404 });
  assert.equal(
    await isAdminActiveViaRest('uid_random', 'teacher@education.ma', true, 'fake-token', missingAdminFetch),
    false
  );
  // Missing /admins/{uid} without emailVerified rejects even bootstrap email
  assert.equal(
    await isAdminActiveViaRest('uid_boot', 'phillofikr@gmail.com', false, 'fake-token', missingAdminFetch),
    false
  );
});

test('Phase B0: firestoreSync scopes sessions and submissions to uid even when isAdmin is true', async () => {
  const capturedWhere: Array<{ field: string; op: string; value: any }> = [];
  const mockOps: any = {
    collection: (_db: any, name: string) => ({ name }),
    query: (col: any, ...clauses: any[]) => ({ col, clauses }),
    where: (field: string, op: string, value: any) => {
      capturedWhere.push({ field, op, value });
      return { field, op, value };
    },
    getDocs: async (q: any) => {
      if (q?.col?.name === 'sessions' || q?.name === 'sessions') {
        return {
          docs: [
            {
              id: 'PS-LEGACY-CLOSED',
              data: () => ({
                sessionId: 'PS-LEGACY-CLOSED',
                teacherId: 'admin_uid_1',
                class: '1',
                isActive: false,
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
              }),
            },
          ],
        };
      }
      return { docs: [] };
    },
  };

  const sessList = await fetchSessionsFromFirestore({
    db: {} as any,
    uid: 'admin_uid_1',
    email: 'admin@example.ma',
    isAdmin: true,
    ops: mockOps,
  });

  // Must strictly filter by teacherId == admin_uid_1 (no wildcard collection dump)
  assert.ok(
    capturedWhere.some((w) => w.field === 'teacherId' && w.op === '==' && w.value === 'admin_uid_1'),
    'Admin session query must remain scoped to uid'
  );
  // Legacy isActive: false without isFrozen: true MUST normalize to closed (isFrozen: false)
  assert.equal(sessList.length, 1);
  assert.equal(sessList[0].lifecycleState, 'closed');
  assert.equal(sessList[0].isFrozen, false);
  assert.equal(sessList[0].isActive, false);

  capturedWhere.length = 0;
  await fetchSubmissionsFromFirestoreDetailed({
    db: {} as any,
    uid: 'admin_uid_1',
    email: 'admin@example.ma',
    isAdmin: true,
    ops: mockOps,
  });
  assert.ok(
    capturedWhere.some((w) => w.field === 'teacherId' && w.op === '==' && w.value === 'admin_uid_1'),
    'Admin submissions query must remain scoped to uid'
  );
});

test('Phase B0: Static privacy checks confirm admin UI & server no longer expose student archives or wildcard dumps', () => {
  const tdSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/TeacherDashboard.tsx'),
    'utf8'
  );
  const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');

  // Admin stats archive of individual student names must be gone
  assert.equal(tdSrc.includes('الأرشيف العام لملفات تشخيص التلامذة المسجلين'), false);
  assert.equal(tdSrc.includes('السجل الكلي للجلسات المفتوحة عبر التراب الوطني'), false);
  assert.ok(tdSrc.includes('/api/admin/overview'));
  assert.ok(tdSrc.includes('غير متاح'));

  // Server must expose /api/admin/overview and remove admin wildcard branches from /api/sessions & /api/submissions
  assert.ok(serverSrc.includes("app.get('/api/admin/overview', requireAdminAuth"));
  const getSessionsStart = serverSrc.indexOf("app.get('/api/sessions', requireTeacherOrAdminAuth");
  const getSessionsEnd = serverSrc.indexOf("app.get('/api/sessions/:id'", getSessionsStart);
  assert.ok(getSessionsStart !== -1 && getSessionsEnd > getSessionsStart, 'GET /api/sessions block not found');
  const getSessionsBlock = serverSrc.slice(getSessionsStart, getSessionsEnd);
  assert.equal(getSessionsBlock.includes("actor.role !== 'admin'"), false);
  assert.equal(getSessionsBlock.includes("actor.role === 'admin'"), false);
  assert.ok(getSessionsBlock.includes('isActorOwnerOfRecord(actor, s)'));

  const getSubmissionsStart = serverSrc.indexOf("app.get('/api/submissions', requireTeacherOrAdminAuth");
  const getSubmissionsEnd = serverSrc.indexOf('function calculateFiveAxesScoresServer', getSubmissionsStart);
  assert.ok(getSubmissionsStart !== -1 && getSubmissionsEnd > getSubmissionsStart, 'GET /api/submissions block not found');
  const getSubmissionsBlock = serverSrc.slice(getSubmissionsStart, getSubmissionsEnd);
  assert.equal(getSubmissionsBlock.includes("actor.role !== 'admin'"), false);
  assert.equal(getSubmissionsBlock.includes("actor.role === 'admin'"), false);
  assert.ok(getSubmissionsBlock.includes('isActorOwnerOfRecord(actor, s)'));

  assert.ok(serverSrc.includes("statsAvailability: 'unavailable'"));
});
