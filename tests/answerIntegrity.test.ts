/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildAnswerFieldIntegrityProps,
  buildIntegrityCsvReport,
  classifyBeforeInputPaste,
  computeIntegrityAnalytics,
  computeStudentIntegritySummary,
  createIntegrityDeduplicator,
  isPasteShortcutKey,
  MAX_VIOLATION_EVENTS_PER_SESSION,
  type BlockedAttemptPayload,
} from '../src/lib/answerIntegrity';
import {
  enqueuePendingViolationEvent,
  getPendingViolationEvents,
  removePendingViolationEvent,
} from '../src/lib/localStore';
import type { StudentSubmission, ViolationEventRecord } from '../src/types';

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem(k: string) {
      return store.has(k) ? store.get(k)! : null;
    },
    setItem(k: string, v: string) {
      store.set(k, String(v));
    },
    removeItem(k: string) {
      store.delete(k);
    },
    clear() {
      store.clear();
    },
  };
}

function setupLocalStorageEnv() {
  const ls = createMemoryStorage();
  (globalThis as any).localStorage = ls;
  delete (globalThis as any).indexedDB;
  return ls;
}

test('1. Paste prevention intercepts paste/drop/beforeinput/shortcuts/contextmenu without reading clipboard and preserves normal typing', () => {
  const attempts: BlockedAttemptPayload[] = [];
  const handlers = buildAnswerFieldIntegrityProps('philosophyMeaning', (a) => attempts.push(a));

  let clipboardAccessed = false;
  const makeClipboardEvent = () => ({
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    get clipboardData() {
      clipboardAccessed = true;
      return { getData: () => 'secret' };
    },
  });

  // 1. Direct paste event
  const pasteEv = makeClipboardEvent();
  handlers.onPaste(pasteEv);
  assert.equal(pasteEv.defaultPrevented, true);

  // 2. Drag & drop + dragover
  let dropPrevented = false;
  handlers.onDrop({
    preventDefault() {
      dropPrevented = true;
    },
  });
  assert.equal(dropPrevented, true);

  let dragOverPrevented = false;
  handlers.onDragOver({
    preventDefault() {
      dragOverPrevented = true;
    },
  });
  assert.equal(dragOverPrevented, true);

  // 3. beforeinput paste & drop vs normal insertText
  let beforePastePrevented = false;
  handlers.onBeforeInput({
    inputType: 'insertFromPaste',
    preventDefault() {
      beforePastePrevented = true;
    },
  });
  assert.equal(beforePastePrevented, true);

  let beforeDropPrevented = false;
  handlers.onBeforeInput({
    nativeEvent: { inputType: 'insertFromDrop' },
    preventDefault() {
      beforeDropPrevented = true;
    },
  });
  assert.equal(beforeDropPrevented, true);

  let normalTypingPrevented = false;
  handlers.onBeforeInput({
    inputType: 'insertText',
    preventDefault() {
      normalTypingPrevented = true;
    },
  });
  assert.equal(normalTypingPrevented, false);
  assert.equal(classifyBeforeInputPaste('insertFromPasteAsQuotation'), 'paste_attempt');
  assert.equal(classifyBeforeInputPaste('deleteContentBackward'), null);

  // 4. Keyboard shortcuts: Ctrl+V, Cmd+V, Shift+Insert blocked; typing/navigation/AltGr untouched
  for (const combo of [
    { key: 'v', ctrlKey: true },
    { key: 'V', metaKey: true },
    { key: 'Insert', shiftKey: true },
  ]) {
    let prevented = false;
    handlers.onKeyDown({
      ...combo,
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
  }

  for (const allowed of [
    { key: 'ف' },
    { key: 'Backspace' },
    { key: 'Delete' },
    { key: 'ArrowLeft' },
    { key: 'Tab' },
    { key: 'v', ctrlKey: true, altKey: true }, // AltGr must not be blocked
  ]) {
    let prevented = false;
    handlers.onKeyDown({
      ...allowed,
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, false);
    assert.equal(isPasteShortcutKey(allowed), false);
  }

  // 5. Context menu blocked
  let contextPrevented = false;
  handlers.onContextMenu({
    preventDefault() {
      contextPrevented = true;
    },
  });
  assert.equal(contextPrevented, true);

  assert.equal(clipboardAccessed, false, 'Must NEVER access clipboard contents');
  assert.deepEqual(
    attempts.map((a) => a.type),
    [
      'paste_attempt',
      'drag_drop_attempt',
      'paste_attempt',
      'drag_drop_attempt',
      'paste_shortcut',
      'paste_shortcut',
      'paste_shortcut',
      'paste_context_menu',
    ]
  );
});

test('2. Deduplicator prevents multi-event explosion per action and enforces 50-event session cap', () => {
  const deduper = createIntegrityDeduplicator();
  const t0 = 1_700_000_000_000;

  // Single Ctrl+V firing keydown -> beforeinput -> paste within 150ms => ONLY 1 event
  assert.equal(deduper.shouldRecord('paste_shortcut', t0), true);
  assert.equal(deduper.shouldRecord('paste_attempt', t0 + 50), false);
  assert.equal(deduper.shouldRecord('drag_drop_attempt', t0 + 150), false);
  assert.equal(deduper.count, 1);

  // Separate paste action after 700ms => recorded as 2nd event
  assert.equal(deduper.shouldRecord('paste_attempt', t0 + 700), true);
  assert.equal(deduper.count, 2);

  // Tab switch firing window_blur + tab_switch + focus_lost within 300ms => ONLY 1 event
  assert.equal(deduper.shouldRecord('window_blur', t0 + 1500), true);
  assert.equal(deduper.shouldRecord('tab_switch', t0 + 1550), false);
  assert.equal(deduper.shouldRecord('focus_lost', t0 + 1700), false);
  assert.equal(deduper.count, 3);

  // Drag hover suppressed cleanly
  assert.equal(deduper.shouldRecord('drag_drop_attempt', t0 + 3000, { isDragHover: true }), false);

  // Session cap strictly enforced at MAX_VIOLATION_EVENTS_PER_SESSION (50)
  let nextTime = t0 + 5000;
  for (let i = 0; i < 65; i++) {
    nextTime += 1000;
    deduper.shouldRecord('paste_attempt', nextTime);
  }
  assert.equal(deduper.count, MAX_VIOLATION_EVENTS_PER_SESSION);
  assert.equal(deduper.shouldRecord('paste_attempt', nextTime + 5000), false);
});

test('3. Analytics strictly separate Unique Students vs Total Events, deduplicate merged sources, and stay non-punitive', () => {
  const submissions: StudentSubmission[] = [
    {
      id: 'SESS1_u1',
      studentName: 'أمينة',
      studentAuthUid: 'u1',
      sessionId: 'SESS1',
      answers: {
        philosophyMeaning: 'التفلسف تساؤل',
        sourceOfIdea: 'المدرسة',
        feelingWhenHearing: 'فضول',
        feelingJustification: 'لأنه ممتع',
        reactionToFreedomQuestion: 'أفكر في أمثلة من الواقع',
        selectedPhilosophicalQuestions: ['لماذا نعيش؟'],
        philosophyPrimaryGoal: 'تعلم التفكير',
        debateReaction: 'أشارك برأيي',
        valueRating: 5,
        expectSuccess: 'نعم',
      },
      analysis: {
        classification: 'تفكير نقدي',
        explanation: 'تحليل جيد',
        pedagogicalRecommendation: 'مواصلة الحوار النقدي',
        metrics: { criticalThinking: 85, cognitiveCuriosity: 80, cognitiveFear: 10, shallowThinking: 15 },
      },
      submittedAt: '2026-11-25T10:00:00.000Z',
      reliabilityIndex: 100,
      integritySummary: {
        totalEvents: 3,
        blockedPasteCount: 3,
        observedFocusCount: 0,
        needsReviewCount: 1,
        reviewStatus: 'needs_review',
        byType: { paste_attempt: 2, paste_shortcut: 1 },
        byCategory: { paste: 3, focus: 0, environment: 0, shortcut: 0 },
        timeline: [
          {
            eventId: 'u1_1',
            seq: 1,
            type: 'paste_attempt',
            category: 'paste',
            status: 'blocked',
            outcome: 'prevented',
            summary: 'لصق 1',
            clientOccurredAt: '2026-11-25T09:50:00.000Z',
            count: 1,
          },
          {
            eventId: 'u1_2',
            seq: 2,
            type: 'paste_attempt',
            category: 'paste',
            status: 'blocked',
            outcome: 'prevented',
            summary: 'لصق 2',
            clientOccurredAt: '2026-11-25T09:51:00.000Z',
            count: 1,
          },
          {
            eventId: 'u1_3',
            seq: 3,
            type: 'paste_shortcut',
            category: 'paste',
            status: 'blocked',
            outcome: 'prevented',
            summary: 'اختصار لصق 3',
            clientOccurredAt: '2026-11-25T09:52:00.000Z',
            count: 1,
          },
        ],
      },
    },
    {
      id: 'SESS1_u2',
      studentName: 'يوسف',
      studentAuthUid: 'u2',
      sessionId: 'SESS1',
      answers: {
        philosophyMeaning: 'بحث عن المعنى',
        sourceOfIdea: 'الإنترنت',
        feelingWhenHearing: 'فضول',
        feelingJustification: 'تساؤل',
        reactionToFreedomQuestion: 'أفكر في أمثلة من الواقع',
        selectedPhilosophicalQuestions: ['ما هي الحرية؟'],
        philosophyPrimaryGoal: 'النقاش',
        debateReaction: 'أشارك برأيي',
        valueRating: 4,
        expectSuccess: 'نعم',
      },
      analysis: {
        classification: 'فضول معرفي',
        explanation: 'جيد',
        pedagogicalRecommendation: 'تعميق الأسئلة',
        metrics: { criticalThinking: 75, cognitiveCuriosity: 82, cognitiveFear: 15, shallowThinking: 20 },
      },
      submittedAt: '2026-11-25T10:05:00.000Z',
      reliabilityIndex: 100,
    },
  ];

  // Duplicate u1_1 from Firestore violationEvents + add 1 tab_switch for u3 (in-progress)
  const violationEvents: ViolationEventRecord[] = [
    {
      eventId: 'u1_1',
      seq: 1,
      studentAuthUid: 'u1',
      sessionId: 'SESS1',
      submissionId: 'SESS1_u1',
      type: 'paste_attempt',
      category: 'paste',
      status: 'blocked',
      outcome: 'prevented',
      summary: 'لصق 1',
      advisoryOnly: true,
      clientOccurredAt: '2026-11-25T09:50:00.000Z',
      occurredAt: '2026-11-25T09:50:01.000Z',
    },
    {
      eventId: 'u3_1',
      seq: 1,
      studentAuthUid: 'u3',
      sessionId: 'SESS1',
      submissionId: 'SESS1_u3',
      type: 'tab_switch',
      category: 'focus',
      status: 'observed',
      outcome: 'logged',
      summary: 'تبديل التبويب',
      advisoryOnly: true,
      clientOccurredAt: '2026-11-25T09:55:00.000Z',
      occurredAt: '2026-11-25T09:55:01.000Z',
    },
  ];

  const report = computeIntegrityAnalytics(submissions, violationEvents, { sessionId: 'SESS1' });

  // Unique Students: 3 (u1 needs_review, u2 clean, u3 observed)
  assert.equal(report.participatingStudentsCount, 3);
  assert.equal(report.submissionsCount, 2);
  assert.equal(report.studentsZeroEventsCount, 1);
  assert.equal(report.studentsWithEventsCount, 2);
  assert.equal(report.needsReviewStudentsCount, 1);

  // Total Events (u1_1 NOT double-counted!): 3 (u1) + 1 (u3) = 4
  assert.equal(report.totalEventsCount, 4);
  assert.equal(report.blockedPasteCount, 3);
  assert.equal(report.focusLeaveCount, 1);
  assert.equal(report.pctPasteOfTotalEvents, 75);

  const summary5 = computeStudentIntegritySummary(
    Array.from({ length: 5 }, (_, i) => ({
      eventId: `e_${i}`,
      type: 'tab_switch' as const,
      category: 'focus' as const,
      status: 'observed' as const,
      outcome: 'logged' as const,
      summary: 'تبديل',
      clientOccurredAt: new Date().toISOString(),
      count: 1,
    }))
  );
  assert.equal(summary5.reviewStatus, 'needs_review');

  const csv = buildIntegrityCsvReport(report);
  assert.ok(csv.includes('أمينة'));
  assert.ok(csv.includes('تحتاج مراجعة'));
});

test('4. Offline pendingViolationEvents queue works without IndexedDB (localStorage fallback)', async () => {
  setupLocalStorageEnv();

  await enqueuePendingViolationEvent({
    queueKey: 'SESS_Q_1',
    sessionId: 'SESS_Q',
    seq: 1,
    event: {
      type: 'paste_attempt',
      category: 'paste',
      status: 'blocked',
      outcome: 'prevented',
      summary: 'محاولة لصق',
      fieldHint: 'philosophyMeaning',
      clientOccurredAt: '2026-11-25T11:00:00.000Z',
    },
    queuedAt: '2026-11-25T11:00:00.000Z',
    attempts: 0,
  });
  await enqueuePendingViolationEvent({
    queueKey: 'SESS_Q_2',
    sessionId: 'SESS_Q',
    seq: 2,
    event: {
      type: 'paste_shortcut',
      category: 'paste',
      status: 'blocked',
      outcome: 'prevented',
      summary: 'اختصار لصق',
      fieldHint: 'expectSuccess',
      clientOccurredAt: '2026-11-25T11:01:00.000Z',
    },
    queuedAt: '2026-11-25T11:01:00.000Z',
    attempts: 0,
  });

  const queued = await getPendingViolationEvents('SESS_Q');
  assert.equal(queued.length, 2);
  assert.equal(queued[0].seq, 1);
  assert.equal(queued[1].seq, 2);

  await removePendingViolationEvent('SESS_Q_1');
  const remaining = await getPendingViolationEvents('SESS_Q');
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].queueKey, 'SESS_Q_2');
});

test('5. Static audit: zero clipboard readText/getData calls anywhere in src/components or answerIntegrity.ts', () => {
  const filesToCheck = [
    path.resolve(process.cwd(), 'src/lib/answerIntegrity.ts'),
    path.resolve(process.cwd(), 'src/components/QuestionRenderer.tsx'),
    path.resolve(process.cwd(), 'src/components/StudentForm.tsx'),
  ];
  for (const filePath of filesToCheck) {
    const src = fs.readFileSync(filePath, 'utf8');
    assert.equal(/clipboard\.readText/i.test(src), false, `Forbidden clipboard.readText in ${filePath}`);
    assert.equal(/clipboardData\.getData/i.test(src), false, `Forbidden clipboardData.getData in ${filePath}`);
    assert.equal(/dataTransfer\.getData/i.test(src), false, `Forbidden dataTransfer.getData in ${filePath}`);
  }
});

// Emulator-backed integration test when run inside `firebase emulators:exec`
if (process.env.FIRESTORE_EMULATOR_HOST) {
  test('6. Emulator integration: flushPendingViolationEventsInFirestore syncs late events after session freeze idempotently', async () => {
    const { initializeTestEnvironment } = await import('@firebase/rules-unit-testing');
    const { doc, serverTimestamp, setDoc, updateDoc } = await import('firebase/firestore');
    const {
      fetchSessionViolationEventsFromFirestore,
      flushPendingViolationEventsInFirestore,
      recordStructuredViolationEventInFirestore,
    } = await import('../src/lib/firestoreSync');

    const RULES_PATH = path.resolve(process.cwd(), 'DRAFT_firestore.rules');
    const [host, portStr] = (process.env.FIRESTORE_EMULATOR_HOST || '').split(':');
    const testEnv = await initializeTestEnvironment({
      projectId: 'project-ae3ca3a5-d34f-42a5-a4a',
      firestore: {
        rules: fs.readFileSync(RULES_PATH, 'utf8'),
        host,
        port: Number(portStr),
      },
    });

    try {
      await testEnv.clearFirestore();
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await setDoc(doc(db, 'teachers', 'tch_int'), {
          uid: 'tch_int',
          email: 'prof_int@example.ma',
          fullName: 'أستاذ النزاهة',
          role: 'teacher',
          isDisabled: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        await setDoc(doc(db, 'sessions', 'SESS_EMU_INT'), {
          sessionId: 'SESS_EMU_INT',
          ownerRef: 'own_0123456789abcdef0123456789abcdef',
          teacherId: 'tch_int',
          teacherEmail: 'prof_int@example.ma',
          class: '1',
          isActive: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        await setDoc(doc(db, 'publicSessions', 'SESS_EMU_INT'), {
          sessionId: 'SESS_EMU_INT',
          ownerRef: 'own_0123456789abcdef0123456789abcdef',
          class: '1',
          isActive: true,
          createdAt: new Date().toISOString(),
          updatedAt: serverTimestamp(),
        });
      });

      const stuCtx = testEnv.authenticatedContext('stu_int_1', {
        firebase: { sign_in_provider: 'anonymous' },
      });
      const tchCtx = testEnv.authenticatedContext('tch_int', {
        email: 'prof_int@example.ma',
        email_verified: true,
        firebase: { sign_in_provider: 'google.com' },
      });

      // Record event #1 while session is active
      const res1 = await recordStructuredViolationEventInFirestore(
        'SESS_EMU_INT',
        1,
        {
          type: 'paste_attempt',
          category: 'paste',
          status: 'blocked',
          outcome: 'prevented',
          summary: 'محاولة لصق نص في حقل الإجابة',
          fieldHint: 'philosophyMeaning',
          clientOccurredAt: new Date().toISOString(),
        },
        { studentDb: stuCtx.firestore() as any, uid: 'stu_int_1' }
      );
      assert.equal(res1.ok, true);

      // Freeze session (isActive = false, updatedAt = serverTimestamp())
      await updateDoc(doc(tchCtx.firestore(), 'publicSessions', 'SESS_EMU_INT'), {
        isActive: false,
        updatedAt: serverTimestamp(),
      });

      // Queue offline event #2 AND duplicate event #1 -> flush after freeze within 24h grace window
      setupLocalStorageEnv();
      await enqueuePendingViolationEvent({
        queueKey: 'SESS_EMU_INT_1',
        sessionId: 'SESS_EMU_INT',
        seq: 1,
        event: {
          type: 'paste_attempt',
          category: 'paste',
          status: 'blocked',
          outcome: 'prevented',
          summary: 'محاولة لصق نص في حقل الإجابة',
          fieldHint: 'philosophyMeaning',
          clientOccurredAt: new Date().toISOString(),
        },
        queuedAt: new Date().toISOString(),
        attempts: 0,
      });
      await enqueuePendingViolationEvent({
        queueKey: 'SESS_EMU_INT_2',
        sessionId: 'SESS_EMU_INT',
        seq: 2,
        event: {
          type: 'paste_shortcut',
          category: 'paste',
          status: 'blocked',
          outcome: 'prevented',
          summary: 'محاولة استخدام اختصار اللصق',
          fieldHint: 'expectSuccess',
          clientOccurredAt: new Date().toISOString(),
        },
        queuedAt: new Date().toISOString(),
        attempts: 0,
      });

      const flushRes = await flushPendingViolationEventsInFirestore('SESS_EMU_INT', {
        studentDb: stuCtx.firestore() as any,
        uid: 'stu_int_1',
      });
      assert.equal(flushRes.flushed, 2);
      assert.equal(flushRes.remaining, 0);

      const remaining = await getPendingViolationEvents('SESS_EMU_INT');
      assert.equal(remaining.length, 0);

      const events = await fetchSessionViolationEventsFromFirestore('SESS_EMU_INT', {
        db: tchCtx.firestore() as any,
        uid: 'tch_int',
        email: 'prof_int@example.ma',
      });
      assert.equal(events.length, 2);
      assert.deepEqual(
        events.map((e) => [e.seq, e.type]),
        [
          [1, 'paste_attempt'],
          [2, 'paste_shortcut'],
        ]
      );
    } finally {
      await testEnv.cleanup();
    }
  });
}
