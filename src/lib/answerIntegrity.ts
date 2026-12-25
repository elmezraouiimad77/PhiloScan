/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  IntegritySummary,
  IntegrityTimelineEntry,
  StudentSubmission,
  ViolationCategory,
  ViolationEventRecord,
  ViolationEventType,
  ViolationOutcome,
  ViolationRecord,
  ViolationStatus,
} from '../types';

export const MAX_VIOLATION_EVENTS_PER_SESSION = 50;
export const PASTE_DEDUPE_WINDOW_MS = 600;
export const FOCUS_DEDUPE_WINDOW_MS = 800;
export const DEFAULT_TYPE_COOLDOWN_MS = 900;

export const PASTE_REVIEW_THRESHOLD = 3;
export const TOTAL_EVENTS_REVIEW_THRESHOLD = 5;

export const NON_PUNITIVE_POLICY_NOTICE_AR =
  'سجل النزاهة ومؤشر الانتباه استرشاديان للمواكبة البيداغوجية فقط، ولا يُعدّان إثباتاً تقنياً قاطعاً ولا يؤديان إلى خصم تلقائي أو عقوبة آلية للتلميذ.';

export const BROWSER_LIMITATIONS_DISCLOSURE_AR =
  'تنبيه تقني: تعطيل اللصق في واجهة المتصفح يمنع النسخ واللصق الاعتيادي والاختصارات والقائمة السياقية والسحب والإفلات، لكنه لا يضمن منعاً مطلقاً في المتصفح (مثل أدوات المطور، إضافات المتصفح، إدخال نظام التشغيل/الإملاء، أو إعادة الكتابة اليدوية).';

export const STUDENT_PASTE_GUARD_GENTLE_NOTICE_AR =
  'الكتابة اليدوية مطلوبة في حقول الإجابة لضمان أصالة تعبيرك الفلسفي. لم يتم قبول الإدراج عبر اللصق أو السحب.';

export interface NormalizedViolationMeta {
  type: ViolationEventType;
  category: ViolationCategory;
  status: ViolationStatus;
  outcome: ViolationOutcome;
  summary: string;
}

const PASTE_BEFORE_INPUT_TYPES = new Set([
  'insertFromPaste',
  'insertFromPasteAsQuotation',
  'insertFromYank',
]);

const DROP_BEFORE_INPUT_TYPES = new Set(['insertFromDrop']);

/**
 * Classifies `beforeinput.inputType` strictly without accessing clipboard data.
 */
export function classifyBeforeInputPaste(
  inputType: string | undefined | null
): ViolationEventType | null {
  if (!inputType) return null;
  if (PASTE_BEFORE_INPUT_TYPES.has(inputType)) return 'paste_attempt';
  if (DROP_BEFORE_INPUT_TYPES.has(inputType)) return 'drag_drop_attempt';
  return null;
}

/**
 * Detects Ctrl+V / Cmd+V / Shift+Insert paste shortcuts while keeping
 * normal typing, arrows, Backspace, Delete, Tab, and screen-reader keys untouched.
 */
export function isPasteShortcutKey(e: {
  key?: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}): boolean {
  const key = String(e.key || '');
  const lower = key.toLowerCase();
  const code = String(e.code || '');

  // Ctrl+V or Cmd+V (exclude AltGr combos where ctrl+alt may map characters)
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (lower === 'v' || code === 'KeyV')) {
    return true;
  }

  // Shift+Insert (classic Windows/Linux paste shortcut)
  if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && (key === 'Insert' || code === 'Insert')) {
    return true;
  }

  return false;
}

export function getViolationEventMeta(
  type: ViolationEventType,
  rawLabel?: string
): NormalizedViolationMeta {
  switch (type) {
    case 'paste_attempt':
      return {
        type,
        category: 'paste',
        status: 'blocked',
        outcome: 'prevented',
        summary: 'محاولة لصق نص في حقل الإجابة (ممنوع)',
      };
    case 'paste_shortcut':
      return {
        type,
        category: 'paste',
        status: 'blocked',
        outcome: 'prevented',
        summary: 'محاولة استخدام اختصار اللصق (Ctrl+V / Cmd+V / Shift+Insert)',
      };
    case 'paste_context_menu':
      return {
        type,
        category: 'paste',
        status: 'blocked',
        outcome: 'prevented',
        summary: 'محاولة فتح قائمة السياق للّصق داخل حقل الإجابة',
      };
    case 'drag_drop_attempt':
      return {
        type,
        category: 'paste',
        status: 'blocked',
        outcome: 'prevented',
        summary: 'محاولة سحب وإفلات نص داخل حقل الإجابة (ممنوع)',
      };
    case 'copy_paste':
      return {
        type,
        category: 'paste',
        status: 'blocked',
        outcome: 'prevented',
        summary: rawLabel ? rawLabel.slice(0, 140) : 'محاولة نسخ أو لصق (ممنوع)',
      };
    case 'copy_attempt':
      return {
        type,
        category: 'shortcut',
        status: 'blocked',
        outcome: 'prevented',
        summary: 'محاولة نسخ محتوى الأسئلة',
      };
    case 'tab_switch':
      return {
        type,
        category: 'focus',
        status: 'observed',
        outcome: 'logged',
        summary: 'تبديل التبويب أو إخفاء نافذة المتصفح',
      };
    case 'window_blur':
      return {
        type,
        category: 'focus',
        status: 'observed',
        outcome: 'logged',
        summary: rawLabel ? rawLabel.slice(0, 140) : 'فقدان تركيز نافذة الإجابة',
      };
    case 'focus_lost':
      return {
        type,
        category: 'focus',
        status: 'observed',
        outcome: 'logged',
        summary: rawLabel ? rawLabel.slice(0, 140) : 'خروج المؤشر أو فقدان التركيز المؤقت',
      };
    case 'fullscreen_exit':
      return {
        type,
        category: 'environment',
        status: 'observed',
        outcome: 'logged',
        summary: 'الخروج من وضع ملء الشاشة',
      };
    case 'devtools_suspect':
      return {
        type,
        category: 'shortcut',
        status: 'blocked',
        outcome: 'prevented',
        summary: 'محاولة فتح أدوات المطور أو اختصارات الفحص',
      };
    case 'idle_timeout':
      return {
        type,
        category: 'environment',
        status: 'observed',
        outcome: 'logged',
        summary: 'توقف عن التفاعل لمدة تتجاوز 45 ثانية',
      };
    case 'multi_tab':
      return {
        type,
        category: 'environment',
        status: 'needs_review',
        outcome: 'flagged_for_review',
        summary: 'رصد فتح الجلسة في أكثر من تبويب متزامن',
      };
    case 'page_reload':
      return {
        type,
        category: 'environment',
        status: 'observed',
        outcome: 'logged',
        summary: 'إعادة تحميل صفحة التشخيص أثناء الجلسة',
      };
    default:
      return {
        type: 'other',
        category: 'environment',
        status: 'observed',
        outcome: 'logged',
        summary: rawLabel ? rawLabel.slice(0, 140) : 'حدث سلوكي تقني مسجل للمتابعة',
      };
  }
}

export function isPasteViolationType(type: ViolationEventType | string | undefined): boolean {
  return (
    type === 'paste_attempt' ||
    type === 'paste_shortcut' ||
    type === 'paste_context_menu' ||
    type === 'drag_drop_attempt' ||
    type === 'copy_paste'
  );
}

export function isFocusViolationType(type: ViolationEventType | string | undefined): boolean {
  return type === 'tab_switch' || type === 'window_blur' || type === 'focus_lost';
}

export function mapRawArabicViolationToType(rawType: string): ViolationEventType {
  const s = String(rawType || '');
  if (s.includes('اختصار اللصق') || s.includes('Ctrl+V') || s.includes('Cmd+V')) return 'paste_shortcut';
  if (s.includes('سحب') || s.includes('إفلات')) return 'drag_drop_attempt';
  if (s.includes('القائمة السياقية') || (s.includes('نقر') && s.includes('لصق'))) return 'paste_context_menu';
  if (s.includes('لصق')) return 'paste_attempt';
  if (s.includes('نسخ')) return 'copy_attempt';
  if (s.includes('اختصارات')) return 'paste_shortcut';
  if (s.includes('تعدد علامات')) return 'multi_tab';
  if (s.includes('إعادة تحميل')) return 'page_reload';
  if (s.includes('تبويب')) return 'tab_switch';
  if (s.includes('ملء الشاشة')) return 'fullscreen_exit';
  if (s.includes('المطور') || s.includes('Inspect')) return 'devtools_suspect';
  if (s.includes('توقف') || s.includes('خمول')) return 'idle_timeout';
  if (s.includes('مغادرة') || s.includes('تصغير') || s.includes('حدود')) return 'window_blur';
  return 'other';
}

/**
 * Deduplicator & rate-limiter ensuring a single physical action (e.g. Ctrl+V triggering
 * keydown -> beforeinput -> paste, or tab switch triggering blur -> visibilitychange)
 * emits ONE clean structured event and stays strictly <= 50 events/session.
 */
export class IntegrityEventDeduplicator {
  private lastPasteAttemptAt = 0;
  private lastFocusEventAt = 0;
  private lastByType = new Map<ViolationEventType, number>();
  private acceptedCount = 0;

  constructor(initialAcceptedCount = 0) {
    this.acceptedCount = Math.max(0, Math.min(MAX_VIOLATION_EVENTS_PER_SESSION, initialAcceptedCount));
  }

  public get count(): number {
    return this.acceptedCount;
  }

  public reset(initialCount = 0): void {
    this.lastPasteAttemptAt = 0;
    this.lastFocusEventAt = 0;
    this.lastByType.clear();
    this.acceptedCount = Math.max(0, Math.min(MAX_VIOLATION_EVENTS_PER_SESSION, initialCount));
  }

  public shouldRecord(
    type: ViolationEventType,
    nowMs = Date.now(),
    options?: { isDragHover?: boolean }
  ): boolean {
    if (options?.isDragHover) return false;
    if (this.acceptedCount >= MAX_VIOLATION_EVENTS_PER_SESSION) {
      return false;
    }

    // Group all paste-family triggers fired from a single action within 600ms
    if (
      type === 'paste_attempt' ||
      type === 'paste_shortcut' ||
      type === 'drag_drop_attempt'
    ) {
      if (nowMs - this.lastPasteAttemptAt < PASTE_DEDUPE_WINDOW_MS) {
        return false;
      }
      this.lastPasteAttemptAt = nowMs;
      this.lastByType.set(type, nowMs);
      this.acceptedCount += 1;
      return true;
    }

    // Group blur + visibilitychange + mouseleave focus bursts within 800ms
    if (type === 'tab_switch' || type === 'window_blur' || type === 'focus_lost') {
      if (nowMs - this.lastFocusEventAt < FOCUS_DEDUPE_WINDOW_MS) {
        return false;
      }
      this.lastFocusEventAt = nowMs;
      this.lastByType.set(type, nowMs);
      this.acceptedCount += 1;
      return true;
    }

    const lastForType = this.lastByType.get(type) || 0;
    const cooldown = type === 'paste_context_menu' ? 700 : DEFAULT_TYPE_COOLDOWN_MS;
    if (nowMs - lastForType < cooldown) {
      return false;
    }

    this.lastByType.set(type, nowMs);
    this.acceptedCount += 1;
    return true;
  }
}

export function createIntegrityDeduplicator(initialCount = 0): IntegrityEventDeduplicator {
  return new IntegrityEventDeduplicator(initialCount);
}

export interface BlockedAttemptPayload {
  type: ViolationEventType;
  fieldHint: string;
}

export interface AnswerFieldIntegrityHandlers {
  onPaste: (e: { preventDefault: () => void }) => void;
  onDrop: (e: { preventDefault: () => void }) => void;
  onDragOver: (e: { preventDefault: () => void }) => void;
  onBeforeInput: (e: {
    preventDefault: () => void;
    nativeEvent?: { inputType?: string };
    inputType?: string;
  }) => void;
  onKeyDown: (e: {
    key?: string;
    code?: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    preventDefault: () => void;
  }) => void;
  onContextMenu: (e: { preventDefault: () => void }) => void;
}

/**
 * Builds answer-field paste/drop/contextmenu/shortcut handlers.
 * Strictly NEVER reads `clipboardData`, `dataTransfer`, or `navigator.clipboard`.
 */
export function buildAnswerFieldIntegrityProps(
  fieldId: string,
  onBlockedAttempt?: (attempt: BlockedAttemptPayload) => void
): AnswerFieldIntegrityHandlers {
  const safeFieldHint = String(fieldId || 'answer_field').slice(0, 64);

  return {
    onPaste: (e) => {
      e.preventDefault();
      onBlockedAttempt?.({ type: 'paste_attempt', fieldHint: safeFieldHint });
    },
    onDrop: (e) => {
      e.preventDefault();
      onBlockedAttempt?.({ type: 'drag_drop_attempt', fieldHint: safeFieldHint });
    },
    onDragOver: (e) => {
      // Allow drop cancellation cleanly without triggering violation spam during drag hover
      e.preventDefault();
    },
    onBeforeInput: (e) => {
      const inputType = e?.nativeEvent?.inputType ?? e?.inputType;
      const detected = classifyBeforeInputPaste(inputType);
      if (detected) {
        e.preventDefault();
        onBlockedAttempt?.({ type: detected, fieldHint: safeFieldHint });
      }
    },
    onKeyDown: (e) => {
      if (isPasteShortcutKey(e)) {
        e.preventDefault();
        onBlockedAttempt?.({ type: 'paste_shortcut', fieldHint: safeFieldHint });
      }
    },
    onContextMenu: (e) => {
      e.preventDefault();
      onBlockedAttempt?.({ type: 'paste_context_menu', fieldHint: safeFieldHint });
    },
  };
}

/**
 * Computes clean summary + non-punitive review classification for a single student.
 */
export function computeStudentIntegritySummary(
  timeline: IntegrityTimelineEntry[]
): IntegritySummary {
  const bounded = timeline.slice(0, MAX_VIOLATION_EVENTS_PER_SESSION);
  const byType: Record<string, number> = {};
  const byCategory: Record<ViolationCategory, number> = {
    paste: 0,
    focus: 0,
    environment: 0,
    shortcut: 0,
  };

  let blockedPasteCount = 0;
  let observedFocusCount = 0;
  let needsReviewCount = 0;

  for (const item of bounded) {
    const count = Math.max(1, Math.round(item.count || 1));
    byType[item.type] = (byType[item.type] || 0) + count;
    const cat = item.category || getViolationEventMeta(item.type).category;
    byCategory[cat] = (byCategory[cat] || 0) + count;

    if (isPasteViolationType(item.type)) {
      blockedPasteCount += count;
    } else if (isFocusViolationType(item.type)) {
      observedFocusCount += count;
    }
    if (item.status === 'needs_review') {
      needsReviewCount += count;
    }
  }

  const totalEvents = bounded.reduce((sum, item) => sum + Math.max(1, Math.round(item.count || 1)), 0);
  const shouldFlagForReview =
    blockedPasteCount >= PASTE_REVIEW_THRESHOLD ||
    totalEvents >= TOTAL_EVENTS_REVIEW_THRESHOLD ||
    needsReviewCount > 0;

  const reviewStatus: IntegritySummary['reviewStatus'] = shouldFlagForReview
    ? 'needs_review'
    : totalEvents > 0
    ? 'observed'
    : 'clean';

  return {
    totalEvents,
    blockedPasteCount,
    observedFocusCount,
    needsReviewCount: shouldFlagForReview ? Math.max(1, needsReviewCount) : 0,
    reviewStatus,
    byType,
    byCategory,
    timeline: bounded,
  };
}

/**
 * Converts a legacy ViolationRecord[] array (from older submissions) into normalized timeline entries.
 */
export function expandLegacyViolationsToTimeline(
  studentKey: string,
  violations: ViolationRecord[] = []
): IntegrityTimelineEntry[] {
  const result: IntegrityTimelineEntry[] = [];
  violations.forEach((v, idx) => {
    const type = v.eventType || mapRawArabicViolationToType(v.type);
    const meta = getViolationEventMeta(type, v.type);
    const count = Math.max(1, Math.round(v.count || 1));
    result.push({
      eventId: v.eventId || `legacy_${studentKey}_${idx + 1}`,
      type,
      category: v.category || meta.category,
      status: v.status || meta.status,
      outcome: v.outcome || meta.outcome,
      summary: v.type || meta.summary,
      ...(v.fieldHint ? { fieldHint: v.fieldHint } : {}),
      clientOccurredAt: v.time || new Date(0).toISOString(),
      count,
    });
  });
  return result;
}

export interface StudentIntegrityProfile {
  studentKey: string;
  studentAuthUid?: string;
  studentName: string;
  sessionId: string;
  submissionId?: string;
  submittedAt?: string;
  reliabilityIndex: number;
  reviewStatus: 'clean' | 'observed' | 'needs_review';
  totalEvents: number;
  blockedPasteCount: number;
  focusLeaveCount: number;
  byCategory: Record<ViolationCategory, number>;
  byType: Record<string, number>;
  timeline: IntegrityTimelineEntry[];
}

export interface IntegrityAnalyticsReport {
  participatingStudentsCount: number;
  submissionsCount: number;
  studentsWithEventsCount: number;
  studentsZeroEventsCount: number;
  needsReviewStudentsCount: number;
  pctStudentsWithEvents: number;
  pctStudentsZeroEvents: number;
  totalEventsCount: number;
  blockedPasteCount: number;
  focusLeaveCount: number;
  pctPasteOfTotalEvents: number;
  avgEventsPerStudent: number;
  breakdownByCategory: Record<ViolationCategory, number>;
  breakdownByType: Record<string, number>;
  students: StudentIntegrityProfile[];
  allEvents: Array<IntegrityTimelineEntry & { studentName: string; studentKey: string; sessionId: string }>;
}

/**
 * Deduplicates and merges Firestore `violationEvents` + `submissions` (integritySummary / violations)
 * separating Unique Students counts from Total Event counts accurately.
 */
export function computeIntegrityAnalytics(
  submissions: StudentSubmission[],
  violationEvents: ViolationEventRecord[] = [],
  options?: {
    sessionId?: string;
    participatingCountOverride?: number;
  }
): IntegrityAnalyticsReport {
  const targetSession = options?.sessionId && options.sessionId !== 'all'
    ? String(options.sessionId).toUpperCase().trim()
    : null;

  const filteredSubs = targetSession
    ? submissions.filter((s) => String(s.sessionId || s.session_id || '').toUpperCase().trim() === targetSession)
    : submissions;

  const filteredEvents = targetSession
    ? violationEvents.filter((e) => String(e.sessionId || '').toUpperCase().trim() === targetSession)
    : violationEvents;

  // Index submissions by studentAuthUid + sessionId
  const studentMap = new Map<
    string,
    {
      studentKey: string;
      studentAuthUid?: string;
      studentName: string;
      sessionId: string;
      submissionId?: string;
      submittedAt?: string;
      reliabilityIndex: number;
      dedupedEvents: Map<string, IntegrityTimelineEntry>;
    }
  >();

  const ensureStudentBucket = (
    key: string,
    seed: {
      studentAuthUid?: string;
      studentName: string;
      sessionId: string;
      submissionId?: string;
      submittedAt?: string;
      reliabilityIndex?: number;
    }
  ) => {
    let bucket = studentMap.get(key);
    if (!bucket) {
      bucket = {
        studentKey: key,
        studentAuthUid: seed.studentAuthUid,
        studentName: seed.studentName,
        sessionId: seed.sessionId,
        submissionId: seed.submissionId,
        submittedAt: seed.submittedAt,
        reliabilityIndex: seed.reliabilityIndex ?? 100,
        dedupedEvents: new Map(),
      };
      studentMap.set(key, bucket);
    } else {
      if (seed.studentName && bucket.studentName.startsWith('تلميذ (')) {
        bucket.studentName = seed.studentName;
      }
      if (seed.submissionId && !bucket.submissionId) {
        bucket.submissionId = seed.submissionId;
      }
      if (seed.submittedAt && !bucket.submittedAt) {
        bucket.submittedAt = seed.submittedAt;
      }
      if (typeof seed.reliabilityIndex === 'number') {
        bucket.reliabilityIndex = seed.reliabilityIndex;
      }
    }
    return bucket;
  };

  for (const sub of filteredSubs) {
    const sid = String(sub.sessionId || sub.session_id || '').toUpperCase().trim() || 'GENERAL';
    const uid = sub.studentAuthUid;
    const key = uid ? `${sid}::${uid}` : `${sid}::sub::${sub.id}`;
    const bucket = ensureStudentBucket(key, {
      studentAuthUid: uid,
      studentName: sub.studentName || sub.student_name || 'تلميذ',
      sessionId: sid,
      submissionId: sub.id,
      submittedAt: sub.submittedAt,
      reliabilityIndex: typeof sub.reliabilityIndex === 'number' ? sub.reliabilityIndex : 100,
    });

    if (sub.integritySummary?.timeline && sub.integritySummary.timeline.length > 0) {
      sub.integritySummary.timeline.forEach((entry, idx) => {
        const dedupeKey = entry.seq && uid
          ? `${sid}::${uid}_${entry.seq}`
          : entry.eventId || `${sid}::${key}::tl_${idx}`;
        if (!bucket.dedupedEvents.has(dedupeKey)) {
          bucket.dedupedEvents.set(dedupeKey, { ...entry, count: entry.count || 1 });
        }
      });
    } else if (Array.isArray(sub.violations) && sub.violations.length > 0) {
      const expanded = expandLegacyViolationsToTimeline(key, sub.violations);
      expanded.forEach((entry) => {
        const dedupeKey = entry.eventId;
        if (!bucket.dedupedEvents.has(dedupeKey)) {
          bucket.dedupedEvents.set(dedupeKey, entry);
        }
      });
    }
  }

  for (const ev of filteredEvents) {
    const sid = String(ev.sessionId || '').toUpperCase().trim() || 'GENERAL';
    const uid = ev.studentAuthUid;
    const key = `${sid}::${uid}`;
    const bucket = ensureStudentBucket(key, {
      studentAuthUid: uid,
      studentName: `تلميذ (${uid.slice(0, 6)})`,
      sessionId: sid,
      submissionId: ev.submissionId || `${sid}_${uid}`,
    });

    const deterministicEventId = ev.eventId || `${uid}_${ev.seq}`;
    const dedupeKey = `${sid}::${deterministicEventId}`;
    const meta = getViolationEventMeta(ev.type, ev.details || ev.summary);
    const occurredIso = ev.clientOccurredAt || ev.occurredAt || new Date().toISOString();

    // Authoritative event from violationEvents replaces or merges cleanly with submission summary entry
    bucket.dedupedEvents.set(dedupeKey, {
      eventId: deterministicEventId,
      seq: ev.seq,
      type: ev.type,
      category: ev.category || meta.category,
      status: ev.status || meta.status,
      outcome: ev.outcome || meta.outcome,
      summary: ev.summary || ev.details || meta.summary,
      ...(ev.fieldHint ? { fieldHint: ev.fieldHint } : {}),
      clientOccurredAt: occurredIso,
      count: 1,
    });
  }

  const students: StudentIntegrityProfile[] = [];
  const allEvents: IntegrityAnalyticsReport['allEvents'] = [];
  const breakdownByCategory: Record<ViolationCategory, number> = {
    paste: 0,
    focus: 0,
    environment: 0,
    shortcut: 0,
  };
  const breakdownByType: Record<string, number> = {};

  let totalEventsCount = 0;
  let blockedPasteCount = 0;
  let focusLeaveCount = 0;
  let studentsWithEventsCount = 0;
  let needsReviewStudentsCount = 0;

  for (const bucket of studentMap.values()) {
    const sortedTimeline = Array.from(bucket.dedupedEvents.values()).sort((a, b) => {
      if (typeof a.seq === 'number' && typeof b.seq === 'number' && a.seq !== b.seq) {
        return a.seq - b.seq;
      }
      return String(a.clientOccurredAt || '').localeCompare(String(b.clientOccurredAt || ''));
    });

    const summary = computeStudentIntegritySummary(sortedTimeline);

    if (summary.totalEvents > 0) studentsWithEventsCount += 1;
    if (summary.reviewStatus === 'needs_review') needsReviewStudentsCount += 1;

    totalEventsCount += summary.totalEvents;
    blockedPasteCount += summary.blockedPasteCount;
    focusLeaveCount += summary.observedFocusCount;

    (Object.keys(summary.byCategory) as ViolationCategory[]).forEach((cat) => {
      breakdownByCategory[cat] += summary.byCategory[cat] || 0;
    });
    Object.entries(summary.byType).forEach(([t, c]) => {
      breakdownByType[t] = (breakdownByType[t] || 0) + c;
    });

    sortedTimeline.forEach((ev) => {
      allEvents.push({
        ...ev,
        studentName: bucket.studentName,
        studentKey: bucket.studentKey,
        sessionId: bucket.sessionId,
      });
    });

    students.push({
      studentKey: bucket.studentKey,
      studentAuthUid: bucket.studentAuthUid,
      studentName: bucket.studentName,
      sessionId: bucket.sessionId,
      submissionId: bucket.submissionId,
      submittedAt: bucket.submittedAt,
      reliabilityIndex: bucket.reliabilityIndex,
      reviewStatus: summary.reviewStatus,
      totalEvents: summary.totalEvents,
      blockedPasteCount: summary.blockedPasteCount,
      focusLeaveCount: summary.observedFocusCount,
      byCategory: summary.byCategory,
      byType: summary.byType,
      timeline: sortedTimeline,
    });
  }

  students.sort((a, b) => {
    const rank = { needs_review: 0, observed: 1, clean: 2 };
    if (rank[a.reviewStatus] !== rank[b.reviewStatus]) {
      return rank[a.reviewStatus] - rank[b.reviewStatus];
    }
    return b.totalEvents - a.totalEvents;
  });

  allEvents.sort((a, b) =>
    String(b.clientOccurredAt || '').localeCompare(String(a.clientOccurredAt || ''))
  );

  const submissionsCount = filteredSubs.length;
  const participatingStudentsCount = Math.max(
    studentMap.size,
    submissionsCount,
    options?.participatingCountOverride || 0
  );
  const studentsZeroEventsCount = Math.max(0, participatingStudentsCount - studentsWithEventsCount);

  const pctStudentsWithEvents =
    participatingStudentsCount > 0
      ? Math.round((studentsWithEventsCount / participatingStudentsCount) * 100)
      : 0;
  const pctStudentsZeroEvents =
    participatingStudentsCount > 0
      ? Math.round((studentsZeroEventsCount / participatingStudentsCount) * 100)
      : 0;
  const pctPasteOfTotalEvents =
    totalEventsCount > 0 ? Math.round((blockedPasteCount / totalEventsCount) * 100) : 0;
  const avgEventsPerStudent =
    participatingStudentsCount > 0
      ? Number((totalEventsCount / participatingStudentsCount).toFixed(2))
      : 0;

  return {
    participatingStudentsCount,
    submissionsCount,
    studentsWithEventsCount,
    studentsZeroEventsCount,
    needsReviewStudentsCount,
    pctStudentsWithEvents,
    pctStudentsZeroEvents,
    totalEventsCount,
    blockedPasteCount,
    focusLeaveCount,
    pctPasteOfTotalEvents,
    avgEventsPerStudent,
    breakdownByCategory,
    breakdownByType,
    students,
    allEvents,
  };
}

export function getReviewStatusLabelAr(status: 'clean' | 'observed' | 'needs_review'): string {
  switch (status) {
    case 'needs_review':
      return 'تحتاج مراجعة';
    case 'observed':
      return 'مرصود للمتابعة';
    case 'clean':
    default:
      return 'سجل نظيف';
  }
}

export function getViolationStatusLabelAr(status: ViolationStatus): string {
  switch (status) {
    case 'blocked':
      return 'ممنوع';
    case 'needs_review':
      return 'تحتاج مراجعة';
    case 'observed':
    default:
      return 'مرصود';
  }
}

export function getViolationCategoryLabelAr(cat: ViolationCategory): string {
  switch (cat) {
    case 'paste':
      return 'منع اللصق والإفلات';
    case 'focus':
      return 'التركيز ومغادرة التبويب';
    case 'shortcut':
      return 'اختصارات محظورة';
    case 'environment':
    default:
      return 'سياق الجلسة والبيئة';
  }
}

export function getViolationTypeLabelAr(type: ViolationEventType | string): string {
  switch (type) {
    case 'paste_attempt':
      return 'محاولة لصق مباشر';
    case 'paste_shortcut':
      return 'اختصار لصق (Ctrl/Cmd+V أو Shift+Insert)';
    case 'paste_context_menu':
      return 'القائمة السياقية في حقل الإجابة';
    case 'drag_drop_attempt':
      return 'سحب وإفلات نص';
    case 'copy_paste':
      return 'نسخ/لصق';
    case 'copy_attempt':
      return 'محاولة نسخ النص';
    case 'tab_switch':
      return 'تغيير التبويب';
    case 'window_blur':
      return 'فقدان تركيز النافذة';
    case 'focus_lost':
      return 'تشتت التركيز';
    case 'fullscreen_exit':
      return 'الخروج من ملء الشاشة';
    case 'devtools_suspect':
      return 'أدوات المطور (F12)';
    case 'idle_timeout':
      return 'فترة خمول';
    case 'multi_tab':
      return 'تبويبات متعددة';
    case 'page_reload':
      return 'إعادة تحميل الصفحة';
    default:
      return 'حدث سلوكي آخر';
  }
}

export function buildIntegrityCsvReport(report: IntegrityAnalyticsReport): string {
  const header = [
    'التلميذ(ة)',
    'رمز الجلسة',
    'التصنيف الاسترشادي',
    'إجمالي الأحداث',
    'محاولات اللصق الممنوعة',
    'أحداث التركيز والتبويب',
    'مؤشر الانتباه (%)',
  ];

  const escape = (val: unknown) => `"${String(val ?? '').replace(/"/g, '""')}"`;
  const rows = report.students.map((st) =>
    [
      escape(st.studentName),
      escape(st.sessionId),
      escape(getReviewStatusLabelAr(st.reviewStatus)),
      st.totalEvents,
      st.blockedPasteCount,
      st.focusLeaveCount,
      st.reliabilityIndex,
    ].join(',')
  );

  return '\uFEFF' + [header.map(escape).join(','), ...rows].join('\n');
}
