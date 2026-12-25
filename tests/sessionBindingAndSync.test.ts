import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SUPERVISED_MODE,
  formatLastUpdatedTimeAr,
  getActiveSessionsForForm,
  normalizeSessionCodeKey,
  OFFICIAL_PERCEPTIONS_FORM_ID,
  resolveLiveConnectionView,
  resolveSessionFormBinding,
} from '../src/lib/sessionBinding.ts';
import { resolveStudentSessionLookup } from '../src/components/StudentForm.tsx';
import type { DiagnosticSession, FormQuestion } from '../src/types.ts';

function makeSession(overrides: Partial<DiagnosticSession> = {}): DiagnosticSession {
  return {
    sessionId: 'PS-TEST01',
    teacherId: 'teacher_1',
    teacherEmail: 'teacher@philoscan.edu',
    institution: 'ثانوية ابن رشد',
    province: 'الرباط',
    level: 'ثانية باك',
    stream: 'الآداب',
    classNumber: '1',
    title: 'جلسة تشخيصية',
    createdAt: '2026-12-25T10:00:00.000Z',
    formId: 'form-custom-1',
    formTitle: 'استمارة مخصصة',
    isActive: true,
    isFrozen: false,
    supervisedMode: true,
    syncState: 'synced',
    ...overrides,
  };
}

test('resolveSessionFormBinding binds custom form snapshot and rejects detached custom form without questions', () => {
  const customQuestions: FormQuestion[] = [
    {
      id: 'q1',
      type: 'long',
      label: 'ما مفهوم الحرية لديك؟',
      dimension: 'التصور الأولي',
      weight: 4,
      required: true,
    },
  ];

  // Custom form WITH questions succeeds and preserves unified DEFAULT_SUPERVISED_MODE
  const boundCustom = resolveSessionFormBinding({
    formId: 'form-custom-1',
    availableForms: [{ formId: 'form-custom-1', title: 'استمارة الحرية', questions: customQuestions }],
  });
  assert.equal(boundCustom.ok, true);
  if (boundCustom.ok) {
    assert.equal(boundCustom.formId, 'form-custom-1');
    assert.equal(boundCustom.formTitle, 'استمارة الحرية');
    assert.equal(boundCustom.boundQuestionCount, 1);
    assert.equal(boundCustom.questions[0].id, 'q1');
    assert.equal(boundCustom.supervisedMode, DEFAULT_SUPERVISED_MODE);
  }

  // Custom form WITHOUT questions fails loudly instead of silently binding empty snapshot
  const detachedCustom = resolveSessionFormBinding({
    formId: 'form-missing',
    availableForms: [{ formId: 'form-missing', title: 'استمارة ناقصة', questions: [] }],
  });
  assert.equal(detachedCustom.ok, false);
  if (!detachedCustom.ok) {
    assert.match(detachedCustom.error, /نسخة الأسئلة المخصصة/);
  }

  // Official default perceptions form works even before form list hydration completes
  const boundOfficial = resolveSessionFormBinding({
    formId: OFFICIAL_PERCEPTIONS_FORM_ID,
    availableForms: [],
    supervisedMode: false,
  });
  assert.equal(boundOfficial.ok, true);
  if (boundOfficial.ok) {
    assert.equal(boundOfficial.formId, OFFICIAL_PERCEPTIONS_FORM_ID);
    assert.equal(boundOfficial.supervisedMode, false);
  }
});

test('getActiveSessionsForForm returns only active non-frozen deduplicated sessions ordered newest first', () => {
  const sessions: DiagnosticSession[] = [
    makeSession({ sessionId: 'ps-old001', formId: 'form-a', createdAt: '2026-12-20T09:00:00.000Z' }),
    makeSession({ sessionId: 'PS-OLD001', formId: 'form-a', createdAt: '2026-12-20T09:00:00.000Z' }),
    makeSession({ sessionId: 'PS-NEW002', formId: 'form-a', createdAt: '2026-12-25T11:00:00.000Z' }),
    makeSession({ sessionId: 'PS-FRZ003', formId: 'form-a', isFrozen: true, createdAt: '2026-12-25T12:00:00.000Z' }),
    makeSession({ sessionId: 'PS-OFF004', formId: 'form-a', isActive: false, createdAt: '2026-12-25T12:30:00.000Z' }),
    makeSession({ sessionId: 'PS-OTH005', formId: 'form-b', createdAt: '2026-12-25T13:00:00.000Z' }),
  ];

  const linked = getActiveSessionsForForm(sessions, 'form-a');
  assert.deepEqual(
    linked.map((s) => normalizeSessionCodeKey(s.sessionId)),
    ['PS-NEW002', 'PS-OLD001']
  );
  assert.equal(getActiveSessionsForForm(sessions, 'form-nonexistent').length, 0);
});

test('resolveLiveConnectionView maps sync/network states to simplified Arabic labels only', () => {
  assert.deepEqual(
    resolveLiveConnectionView({ isOnline: false, realtimeStatus: 'connected', isAuthoritative: true }),
    { state: 'offline', label: 'غير متصل', tone: 'rose' }
  );

  assert.deepEqual(
    resolveLiveConnectionView({ isOnline: true, realtimeStatus: 'connected', isSyncing: true }),
    { state: 'syncing', label: 'جاري التحديث', tone: 'amber' }
  );

  assert.deepEqual(
    resolveLiveConnectionView({
      isOnline: true,
      realtimeStatus: 'connected',
      selectedSession: makeSession({ syncState: 'cloud_pending' }),
    }),
    { state: 'cached', label: 'بيانات مؤقتة', tone: 'amber' }
  );

  assert.deepEqual(
    resolveLiveConnectionView({
      isOnline: true,
      realtimeStatus: 'connected',
      isFromCache: true,
      isAuthoritative: false,
    }),
    { state: 'cached', label: 'بيانات مؤقتة', tone: 'amber' }
  );

  assert.deepEqual(
    resolveLiveConnectionView({
      isOnline: true,
      realtimeStatus: 'connected',
      isFromCache: false,
      isAuthoritative: true,
    }),
    { state: 'live', label: 'متصل فورياً', tone: 'emerald' }
  );

  assert.deepEqual(
    resolveLiveConnectionView({
      isOnline: true,
      realtimeStatus: 'reconnecting',
      isFromCache: false,
      isAuthoritative: false,
    }),
    { state: 'syncing', label: 'جاري التحديث', tone: 'amber' }
  );
});

test('formatLastUpdatedTimeAr formats valid ISO dates as HH:MM and returns null for invalid inputs', () => {
  const formatted = formatLastUpdatedTimeAr('2026-12-25T14:35:10.000Z');
  assert.ok(formatted && /^\d{2}:\d{2}$/.test(formatted));
  assert.equal(formatLastUpdatedTimeAr(null), null);
  assert.equal(formatLastUpdatedTimeAr('not-a-date'), null);
});

test('resolveStudentSessionLookup executes candidate lookups in parallel and prefers exact primary match', async () => {
  const started: string[] = [];
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });

  const primarySession = makeSession({ sessionId: 'ABC123' });
  const aliasSession = makeSession({ sessionId: 'PS-ABC123' });

  const lookupPromise = resolveStudentSessionLookup('ABC123', {
    firestoreLookup: async (candidate) => {
      started.push(candidate);
      if (candidate === 'ABC123') {
        await new Promise((r) => setTimeout(r, 15));
        return { ok: true, session: primarySession, source: 'firestore-sdk' };
      }
      await secondGate;
      return { ok: true, session: aliasSession, source: 'firestore-sdk' };
    },
    serverApiLookup: async () => ({
      ok: false,
      session: null,
      errorCode: 'not-found',
      source: 'server-api',
    }),
  });

  await new Promise((r) => setTimeout(r, 5));
  // Both candidates must have been dispatched concurrently before either completed
  assert.ok(started.length >= 2, `expected parallel candidate lookup, got: ${started.join(', ')}`);
  releaseSecond();

  const resolved = await lookupPromise;
  assert.equal(resolved.ok, true);
  assert.equal(resolved.session?.sessionId, 'ABC123');
});
