/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DiagnosticSession, StudentSubmission, ThinkingStyle } from '../types';
import { OFFICIAL_PERCEPTIONS_FORM_ID } from './sessionBinding';
import {
  UNAVAILABLE_METRIC_LABEL_AR,
  selectSubmissionsForAggregation,
  type VerifiedAnalyticsOptions,
} from './verifiedAnalytics';

export interface RepresentationGroup {
  style: ThinkingStyle;
  label: string;
  count: number;
  percentage: number;
  accentText: string;
  accentBg: string;
  accentBorder: string;
  barColor: string;
  openingPrompt: string;
  suggestedActivity: string;
  members: Array<{ id: string; name: string; critical: number; curiosity: number }>;
}

export interface ScrubbedProjectorGroup {
  style: ThinkingStyle;
  label: string;
  count: number;
  percentage: number;
  barColor: string;
  openingPrompt: string;
}

export interface ScrubbedProjectorSummary {
  sessionTitle: string;
  sessionMetaLabel: string;
  totalCount: number;
  receivedCount: number;
  verifiedCount: number;
  unverifiedCount: number;
  hasVerifiedData: boolean;
  avgCritical: number | null;
  avgCuriosity: number | null;
  avgFear: number | null;
  avgShallow: number | null;
  dominantStyle: ThinkingStyle | null;
  groups: ScrubbedProjectorGroup[];
  topObstacles: Array<{ title: string; count: number; intervention: string }>;
}

export interface ClassComparisonMetricRow {
  sessionId: string;
  formId: string;
  formTitle: string;
  title: string;
  classNumber: string;
  levelStream: string;
  count: number;
  receivedCount: number;
  verifiedCount: number;
  unverifiedCount: number;
  hasVerifiedData: boolean;
  critical: number | null;
  curiosity: number | null;
  fear: number | null;
  shallow: number | null;
  credibility: number | null;
  contradictionsCount: number;
  topObstacle: string;
}

export interface SameFormClassPairComparison {
  formId: string;
  formTitle: string;
  classA: ClassComparisonMetricRow;
  classB: ClassComparisonMetricRow;
  deltas: {
    critical: number | null;
    curiosity: number | null;
    fear: number | null;
    shallow: number | null;
    credibility: number | null;
    count: number;
    contradictionsCount: number;
  };
}

export const PROFILE_GROUP_ORDER: ThinkingStyle[] = [
  'تفكير نقدي',
  'فضول معرفي',
  'تفكير سطحي',
  'خوف معرفي',
];

const PROFILE_GROUP_CONFIG: Record<
  ThinkingStyle,
  {
    label: string;
    accentText: string;
    accentBg: string;
    accentBorder: string;
    barColor: string;
    openingPrompt: string;
    suggestedActivity: string;
  }
> = {
  'تفكير نقدي': {
    label: 'مجموعة التساؤل والنقد',
    accentText: 'text-emerald-800',
    accentBg: 'bg-emerald-50/70',
    accentBorder: 'border-emerald-200',
    barColor: '#10b981',
    openingPrompt: 'كيف نميّز بين الرأي المتداول والحجة العقلية المتماسكة في موضوع اليوم؟',
    suggestedActivity: 'تكليفهم بصياغة سؤال إشكالي مضاد يفتح باب النقاش الحجاجي لباقي الفوج.',
  },
  'فضول معرفي': {
    label: 'مجموعة الاستكشاف والفضول',
    accentText: 'text-blue-800',
    accentBg: 'bg-blue-50/70',
    accentBorder: 'border-blue-200',
    barColor: '#3b82f6',
    openingPrompt: 'ما الموقف الواقعي الذي يجعلك تعيد النظر في فكرة كنت تعدّها بديهية؟',
    suggestedActivity: 'مناقشة ثنائية حول مثال من الحياة اليومية لربط المفهوم الفلسفي بتجربتهم.',
  },
  'تفكير سطحي': {
    label: 'مجموعة التفكيك وبناء المعنى',
    accentText: 'text-amber-800',
    accentBg: 'bg-amber-50/70',
    accentBorder: 'border-amber-200',
    barColor: '#f59e0b',
    openingPrompt: 'هل تكفي فكرة سريعة أو قول مأثور للإجابة عن سؤال إنساني مركب؟ ولماذا؟',
    suggestedActivity: 'تفكيك تعريف شائع بسيط وتحويله تدريجياً إلى فرضية مبرّرة بمثال واحد.',
  },
  'خوف معرفي': {
    label: 'مجموعة الثقة والمرافقة التدرّجية',
    accentText: 'text-rose-800',
    accentBg: 'bg-rose-50/70',
    accentBorder: 'border-rose-200',
    barColor: '#f43f5e',
    openingPrompt: 'ما السؤال البسيط الذي ترغب في طرحه اليوم دون قلق من وجود إجابة واحدة صحيحة؟',
    suggestedActivity: 'بدء الحصة بمشاركة كتابية قصيرة وآمنة ثم الانتقال التدريجي إلى الحوار الجماعي.',
  },
};

function normalizeThinkingStyle(raw: unknown): ThinkingStyle {
  if (raw === 'تفكير نقدي' || raw === 'فضول معرفي' || raw === 'تفكير سطحي' || raw === 'خوف معرفي') {
    return raw;
  }
  const text = String(raw || '');
  if (text.includes('نقد')) return 'تفكير نقدي';
  if (text.includes('فضول')) return 'فضول معرفي';
  if (text.includes('خوف')) return 'خوف معرفي';
  return 'تفكير سطحي';
}

export function buildRepresentationGroups(
  submissions: StudentSubmission[],
  verificationOptions?: VerifiedAnalyticsOptions
): RepresentationGroup[] {
  const { eligible: safeSubs } = selectSubmissionsForAggregation(submissions, verificationOptions);
  const total = safeSubs.length;

  const buckets = new Map<ThinkingStyle, RepresentationGroup>();
  PROFILE_GROUP_ORDER.forEach((style) => {
    const cfg = PROFILE_GROUP_CONFIG[style];
    buckets.set(style, {
      style,
      label: cfg.label,
      count: 0,
      percentage: 0,
      accentText: cfg.accentText,
      accentBg: cfg.accentBg,
      accentBorder: cfg.accentBorder,
      barColor: cfg.barColor,
      openingPrompt: cfg.openingPrompt,
      suggestedActivity: cfg.suggestedActivity,
      members: [],
    });
  });

  safeSubs.forEach((sub, idx) => {
    const style = normalizeThinkingStyle(sub?.analysis?.classification);
    const group = buckets.get(style)!;
    group.count += 1;
    group.members.push({
      id: String(sub?.id || `member-${idx}`),
      name: String(sub?.studentName || sub?.student_name || 'تلميذ').trim() || 'تلميذ',
      critical: Math.round(Number(sub?.analysis?.metrics?.criticalThinking || 0)),
      curiosity: Math.round(Number(sub?.analysis?.metrics?.cognitiveCuriosity || 0)),
    });
  });

  return PROFILE_GROUP_ORDER.map((style) => {
    const g = buckets.get(style)!;
    return {
      ...g,
      percentage: total > 0 ? Math.round((g.count / total) * 100) : 0,
    };
  });
}

function collectTopObstacles(
  submissions: StudentSubmission[],
  limit = 4
): Array<{ title: string; count: number; intervention: string }> {
  const counts = new Map<string, { title: string; count: number; intervention: string }>();
  (Array.isArray(submissions) ? submissions : []).forEach((sub) => {
    (sub?.analysis?.cognitiveObstacles || []).forEach((obs) => {
      const title = String(obs?.title || '').trim();
      if (!title) return;
      const existing = counts.get(title);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(title, {
          title,
          count: 1,
          intervention: String(obs?.intervention || '').trim(),
        });
      }
    });
  });
  return Array.from(counts.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

/**
 * Produces a strictly zero-PII aggregate summary safe for live classroom projection.
 * NEVER includes student names, emails, submission IDs, or individual raw answers.
 */
export function scrubProjectorSummary(
  submissions: StudentSubmission[],
  activeSession?: DiagnosticSession | null,
  verificationOptions?: VerifiedAnalyticsOptions
): ScrubbedProjectorSummary {
  const { eligible: safeSubs, partition } = selectSubmissionsForAggregation(
    submissions,
    verificationOptions
  );
  const totalCount = safeSubs.length;
  const hasVerifiedData = totalCount > 0;
  const avg = (picker: (s: StudentSubmission) => number): number | null =>
    hasVerifiedData ? Math.round(safeSubs.reduce((sum, s) => sum + picker(s), 0) / totalCount) : null;

  const fullGroups = buildRepresentationGroups(safeSubs, { isSimulationData: true });
  const dominant =
    hasVerifiedData
      ? [...fullGroups].sort((a, b) => b.count - a.count)[0]?.style || null
      : null;

  return {
    sessionTitle: activeSession?.title || 'التمثلات الفلسفية الجماعية',
    sessionMetaLabel: activeSession
      ? `${activeSession.level} · فوج ${activeSession.classNumber}`
      : 'جميع الجلسات النشطة',
    totalCount,
    receivedCount: partition.counts.received,
    verifiedCount: partition.counts.verified,
    unverifiedCount: partition.counts.unverified,
    hasVerifiedData,
    avgCritical: avg((s) => Number(s?.analysis?.metrics?.criticalThinking || 0)),
    avgCuriosity: avg((s) => Number(s?.analysis?.metrics?.cognitiveCuriosity || 0)),
    avgFear: avg((s) => Number(s?.analysis?.metrics?.cognitiveFear || 0)),
    avgShallow: avg((s) => Number(s?.analysis?.metrics?.shallowThinking || 0)),
    dominantStyle: dominant,
    groups: fullGroups.map((g) => ({
      style: g.style,
      label: g.label,
      count: g.count,
      percentage: g.percentage,
      barColor: g.barColor,
      openingPrompt: g.openingPrompt,
    })),
    topObstacles: collectTopObstacles(safeSubs, 3),
  };
}

export function buildClassComparisonRows(
  sessions: DiagnosticSession[],
  submissions: StudentSubmission[],
  verificationOptions?: VerifiedAnalyticsOptions
): ClassComparisonMetricRow[] {
  const groups = new Map<
    string,
    {
      sessionId: string;
      formId: string;
      formTitle: string;
      title: string;
      classNumber: string;
      levelStream: string;
      subs: StudentSubmission[];
      receivedCount: number;
    }
  >();

  const { eligible: verifiedSubmissions } = selectSubmissionsForAggregation(
    submissions,
    verificationOptions
  );
  const verifiedIdSet = new Set(verifiedSubmissions.map((s) => s.id));

  (Array.isArray(sessions) ? sessions : []).forEach((sess) => {
    const sid = String(sess.sessionId || '').toUpperCase().trim();
    if (!sid) return;
    groups.set(sid, {
      sessionId: sid,
      formId: String(sess.formId || OFFICIAL_PERCEPTIONS_FORM_ID).trim() || OFFICIAL_PERCEPTIONS_FORM_ID,
      formTitle: String(sess.formTitle || 'تشخيص التصورات حول الفلسفة').trim(),
      title: sess.title || `جلسة ${sid}`,
      classNumber: String(sess.classNumber || '1'),
      levelStream: `${sess.level || '—'} · ${sess.stream || '—'}`,
      subs: [],
      receivedCount: 0,
    });
  });

  (Array.isArray(submissions) ? submissions : []).forEach((sub) => {
    const sid = String(sub.sessionId || sub.session_id || 'DEFAULT').toUpperCase().trim();
    if (!groups.has(sid)) {
      groups.set(sid, {
        sessionId: sid,
        formId: OFFICIAL_PERCEPTIONS_FORM_ID,
        formTitle: 'تشخيص التصورات حول الفلسفة',
        title: sub.sessionTitle || `جلسة ${sid}`,
        classNumber: String(sub.classNumber || sub.class || '—'),
        levelStream: `${sub.level || '—'} · ${sub.stream || '—'}`,
        subs: [],
        receivedCount: 0,
      });
    }
    const bucket = groups.get(sid)!;
    bucket.receivedCount += 1;
    if (verificationOptions?.isSimulationData || (sub.id && verifiedIdSet.has(sub.id))) {
      bucket.subs.push(sub);
    }
  });

  return Array.from(groups.values()).map((g) => {
    const n = g.subs.length;
    const hasVerifiedData = n > 0;
    const avg = (fn: (s: StudentSubmission) => number): number | null =>
      hasVerifiedData ? Math.round(g.subs.reduce((acc, s) => acc + fn(s), 0) / n) : null;

    const topObstacle = hasVerifiedData
      ? collectTopObstacles(g.subs, 1)[0]?.title || 'لا عوائق سائدة'
      : UNAVAILABLE_METRIC_LABEL_AR;
    return {
      sessionId: g.sessionId,
      formId: g.formId,
      formTitle: g.formTitle,
      title: g.title,
      classNumber: g.classNumber,
      levelStream: g.levelStream,
      count: n,
      receivedCount: g.receivedCount,
      verifiedCount: n,
      unverifiedCount: Math.max(0, g.receivedCount - n),
      hasVerifiedData,
      critical: avg((s) => Number(s.analysis?.metrics?.criticalThinking || 0)),
      curiosity: avg((s) => Number(s.analysis?.metrics?.cognitiveCuriosity || 0)),
      fear: avg((s) => Number(s.analysis?.metrics?.cognitiveFear || 0)),
      shallow: avg((s) => Number(s.analysis?.metrics?.shallowThinking || 0)),
      credibility: avg((s) =>
        Number(s.analysis?.credibilityAssessment?.overallScore ?? s.reliabilityIndex ?? 100)
      ),
      contradictionsCount: g.subs.reduce(
        (acc, s) => acc + (s.analysis?.contradictions?.length || 0),
        0
      ),
      topObstacle,
    };
  });
}

export function compareClassesOnSameForm(
  rows: ClassComparisonMetricRow[],
  sessionAId: string,
  sessionBId: string
): SameFormClassPairComparison | null {
  const normA = String(sessionAId || '').toUpperCase().trim();
  const normB = String(sessionBId || '').toUpperCase().trim();
  if (!normA || !normB || normA === normB) return null;

  const classA = rows.find((r) => r.sessionId === normA);
  const classB = rows.find((r) => r.sessionId === normB);
  if (!classA || !classB) return null;
  if (classA.formId !== classB.formId) return null;

  const delta = (a: number | null, b: number | null): number | null =>
    a !== null && b !== null ? a - b : null;

  return {
    formId: classA.formId,
    formTitle: classA.formTitle,
    classA,
    classB,
    deltas: {
      critical: delta(classA.critical, classB.critical),
      curiosity: delta(classA.curiosity, classB.curiosity),
      fear: delta(classA.fear, classB.fear),
      shallow: delta(classA.shallow, classB.shallow),
      credibility: delta(classA.credibility, classB.credibility),
      count: classA.count - classB.count,
      contradictionsCount: classA.contradictionsCount - classB.contradictionsCount,
    },
  };
}

/**
 * Generates a concise executive Arabic session summary suitable for department meetings.
 * Intentionally excludes individual student names to stay privacy-safe when shared.
 */
export function buildDepartmentSummaryTextAr(
  session: DiagnosticSession | null,
  submissions: StudentSubmission[],
  teacherName?: string,
  verificationOptions?: VerifiedAnalyticsOptions
): string {
  const scrubbed = scrubProjectorSummary(submissions, session, verificationOptions);
  const fmt = (v: number | null) => (v === null ? UNAVAILABLE_METRIC_LABEL_AR : `${v}%`);
  const dateStr = new Date().toLocaleDateString('ar-MA', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  const lines: string[] = [
    `ملخص تنفيذي لاجتماع الشعبة — منصة فِيلوسكان (PhiloScan)`,
    `تاريخ الإصدار: ${dateStr}`,
    `الأستاذ(ة): ${teacherName || '—'}`,
    `الجلسة: ${scrubbed.sessionTitle}${session?.sessionId ? ` (${session.sessionId})` : ''}`,
    `المستوى والفوج: ${scrubbed.sessionMetaLabel}`,
    `المشاركات المستلمة: ${scrubbed.receivedCount}`,
    `المشاركات المُتحقَّق منها (الداخلة في المؤشرات): ${scrubbed.verifiedCount}`,
    `المشاركات غير المُتحقَّق منها (المستبعدة من المتوسطات): ${scrubbed.unverifiedCount}`,
    ``,
    `1. المؤشرات الجماعية (على أساس المشاركات المُتحقَّق منها فقط):`,
    `- التفكير النقدي: ${fmt(scrubbed.avgCritical)}`,
    `- الفضول المعرفي: ${fmt(scrubbed.avgCuriosity)}`,
    `- التفكير السطحي: ${fmt(scrubbed.avgShallow)}`,
    `- الخوف المعرفي: ${fmt(scrubbed.avgFear)}`,
    `- النمط المهيمن: ${scrubbed.dominantStyle || UNAVAILABLE_METRIC_LABEL_AR}`,
    ``,
    `2. توزيع مجموعات التمثلات الفلسفية:`,
    ...(scrubbed.hasVerifiedData
      ? scrubbed.groups.map((g) => `- ${g.label} (${g.style}): ${g.count} تلميذ (${g.percentage}%)`)
      : [`- ${UNAVAILABLE_METRIC_LABEL_AR} (لا توجد مشاركات مُتحقَّق منها بعد)`]),
  ];

  if (scrubbed.topObstacles.length > 0) {
    lines.push(``, `3. أبرز العوائق المعرفية المرصودة:`);
    scrubbed.topObstacles.forEach((o) => {
      lines.push(`- ${o.title} (${o.count} حالة) — التدخل المقترح: ${o.intervention || 'مناقشة تدرّجية'}`);
    });
  }

  const dominantGroup = scrubbed.groups.find((g) => g.style === scrubbed.dominantStyle);
  if (dominantGroup && scrubbed.hasVerifiedData) {
    lines.push(``, `4. سؤال الانطلاق المقترح للحصة القادمة:`, `- ${dominantGroup.openingPrompt}`);
  }

  return lines.join('\n');
}
