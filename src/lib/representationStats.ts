/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DiagnosticSession, StudentSubmission, ThinkingStyle } from '../types';
import {
  isSessionLifecycleOpen,
  normalizeSessionLifecycle,
  normalizeThinkingStyleKey,
} from './domainContracts';
import {
  selectSubmissionsForAggregation,
  type VerifiedAnalyticsOptions,
} from './verifiedAnalytics';

export type RepresentationScopeMode = 'active' | 'all';

export interface PhilosophicalStyleMeta {
  style: ThinkingStyle;
  label: string;
  shortLabel: string;
  color: string;
  textClass: string;
  indicatorClass: string;
}

export const PHILOSOPHICAL_STYLES_ORDER: ThinkingStyle[] = [
  'تفكير نقدي',
  'فضول معرفي',
  'تفكير سطحي',
  'خوف معرفي',
];

export const PHILOSOPHICAL_STYLE_META: Record<ThinkingStyle, PhilosophicalStyleMeta> = {
  'تفكير نقدي': {
    style: 'تفكير نقدي',
    label: 'تفكير نقدي',
    shortLabel: 'نقدي',
    color: '#10B981',
    textClass: 'text-emerald-700',
    indicatorClass: 'bg-emerald-500',
  },
  'فضول معرفي': {
    style: 'فضول معرفي',
    label: 'فضول معرفي',
    shortLabel: 'فضول',
    color: '#3B82F6',
    textClass: 'text-blue-700',
    indicatorClass: 'bg-blue-500',
  },
  'تفكير سطحي': {
    style: 'تفكير سطحي',
    label: 'تفكير سطحي',
    shortLabel: 'سطحي',
    color: '#F59E0B',
    textClass: 'text-amber-700',
    indicatorClass: 'bg-amber-500',
  },
  'خوف معرفي': {
    style: 'خوف معرفي',
    label: 'تخوف',
    shortLabel: 'تخوف',
    color: '#EF4444',
    textClass: 'text-red-700',
    indicatorClass: 'bg-red-500',
  },
};

export interface ClassificationSlice {
  style: ThinkingStyle;
  label: string;
  shortLabel: string;
  count: number;
  percentage: number;
  color: string;
}

export interface SessionComparisonPoint {
  sessionId: string;
  title: string;
  shortLabel: string;
  classLabel: string;
  isActive: boolean;
  total: number;
  'تفكير نقدي': number;
  'فضول معرفي': number;
  'تفكير سطحي': number;
  'خوف معرفي': number;
}

export interface AggregatedRepresentationStats {
  scope: RepresentationScopeMode;
  totalSessionsCount: number;
  activeSessionsCount: number;
  frozenSessionsCount?: number;
  closedSessionsCount: number;
  includedSessionsCount: number;
  totalSubmissionsCount: number;
  receivedSubmissionsCount: number;
  verifiedSubmissionsCount: number;
  unverifiedSubmissionsCount: number;
  allScopeTotalSubmissionsCount: number;
  allScopeReceivedSubmissionsCount: number;
  classificationSlices: ClassificationSlice[];
  nonZeroSlices: ClassificationSlice[];
  dominantStyle: ThinkingStyle | null;
  dominantPercentage: number | null;
  sessionBreakdown: SessionComparisonPoint[];
  hiddenSessionsCount: number;
}

export function isSessionActive(
  session: Pick<DiagnosticSession, 'isActive' | 'isFrozen' | 'lifecycleState' | 'closedAt'>
): boolean {
  return isSessionLifecycleOpen(session);
}

function normalizeSid(raw?: string | null): string {
  return String(raw || '').trim().toUpperCase();
}

function resolveSubmissionStyle(sub: StudentSubmission): ThinkingStyle | null {
  const raw = sub.overriddenClassification || sub.analysis?.classification;
  return normalizeThinkingStyleKey(raw);
}

function buildShortSessionLabel(sess: DiagnosticSession): string {
  const title = String(sess.title || '').trim();
  const classNum = String(sess.classNumber || '').trim();
  if (title) {
    const clean = title.length > 18 ? `${title.slice(0, 17)}…` : title;
    return classNum ? `${clean} (${classNum})` : clean;
  }
  return sess.sessionId;
}

/**
 * Pure aggregator over Firestore-synced sessions and submissions for the
 * Teacher Monitoring Dashboard Recharts widget.
 */
export function aggregateSessionRepresentations(
  sessions: DiagnosticSession[],
  submissions: StudentSubmission[],
  scope: RepresentationScopeMode = 'active',
  maxSessionBars = 8,
  verificationOptions?: VerifiedAnalyticsOptions
): AggregatedRepresentationStats {
  const safeSessions = Array.isArray(sessions) ? sessions : [];
  const rawSubmissions = Array.isArray(submissions) ? submissions : [];
  const { eligible: safeSubmissions, partition } = selectSubmissionsForAggregation(
    rawSubmissions,
    verificationOptions
  );

  const activeSessions = safeSessions.filter(isSessionActive);
  const frozenSessionsCount = safeSessions.filter(
    (s) => normalizeSessionLifecycle(s) === 'frozen'
  ).length;
  const closedSessionsCount = Math.max(0, safeSessions.length - activeSessions.length);
  const targetSessions = scope === 'active' ? activeSessions : safeSessions;

  const targetSessionMap = new Map<string, DiagnosticSession>();
  for (const sess of targetSessions) {
    const sid = normalizeSid(sess.sessionId);
    if (sid) targetSessionMap.set(sid, sess);
  }

  const countsByStyle: Record<ThinkingStyle, number> = {
    'تفكير نقدي': 0,
    'فضول معرفي': 0,
    'تفكير سطحي': 0,
    'خوف معرفي': 0,
  };

  const perSessionBuckets = new Map<string, SessionComparisonPoint>();
  for (const sess of targetSessions) {
    const sid = normalizeSid(sess.sessionId);
    if (!sid) continue;
    perSessionBuckets.set(sid, {
      sessionId: sid,
      title: String(sess.title || sid),
      shortLabel: buildShortSessionLabel(sess),
      classLabel: [sess.level, sess.classNumber ? `فوج ${sess.classNumber}` : '']
        .filter(Boolean)
        .join(' · '),
      isActive: isSessionActive(sess),
      total: 0,
      'تفكير نقدي': 0,
      'فضول معرفي': 0,
      'تفكير سطحي': 0,
      'خوف معرفي': 0,
    });
  }

  let totalSubmissionsCount = 0;
  let allScopeTotalSubmissionsCount = 0;
  let allScopeReceivedSubmissionsCount = 0;
  let receivedSubmissionsCount = 0;

  for (const sub of rawSubmissions) {
    const style = resolveSubmissionStyle(sub);
    if (!style) continue;
    allScopeReceivedSubmissionsCount += 1;
    const subSid = normalizeSid(sub.sessionId || sub.session_id);
    const inTargetScope = scope === 'active' ? targetSessionMap.has(subSid) : true;
    if (inTargetScope) {
      receivedSubmissionsCount += 1;
    }
  }

  for (const sub of safeSubmissions) {
    const style = resolveSubmissionStyle(sub);
    if (!style) continue;

    allScopeTotalSubmissionsCount += 1;

    const subSid = normalizeSid(sub.sessionId || sub.session_id);
    const inTargetScope = scope === 'active' ? targetSessionMap.has(subSid) : true;
    if (!inTargetScope) continue;

    countsByStyle[style] += 1;
    totalSubmissionsCount += 1;

    const bucketKey = subSid || 'UNASSIGNED';
    let bucket = perSessionBuckets.get(bucketKey);
    if (!bucket && scope === 'all') {
      bucket = {
        sessionId: bucketKey,
        title: sub.sessionTitle || (subSid ? `جلسة ${subSid}` : 'جلسة غير مصنفة'),
        shortLabel: subSid || 'أخرى',
        classLabel: [sub.level, sub.classNumber ? `فوج ${sub.classNumber}` : '']
          .filter(Boolean)
          .join(' · '),
        isActive: false,
        total: 0,
        'تفكير نقدي': 0,
        'فضول معرفي': 0,
        'تفكير سطحي': 0,
        'خوف معرفي': 0,
      };
      perSessionBuckets.set(bucketKey, bucket);
    }

    if (bucket) {
      bucket[style] += 1;
      bucket.total += 1;
    }
  }

  const classificationSlices: ClassificationSlice[] = PHILOSOPHICAL_STYLES_ORDER.map((style) => {
    const meta = PHILOSOPHICAL_STYLE_META[style];
    const count = countsByStyle[style];
    const percentage =
      totalSubmissionsCount > 0 ? Math.round((count / totalSubmissionsCount) * 100) : 0;
    return {
      style,
      label: meta.label,
      shortLabel: meta.shortLabel,
      count,
      percentage,
      color: meta.color,
    };
  });

  const nonZeroSlices = classificationSlices.filter((s) => s.count > 0);

  let dominantStyle: ThinkingStyle | null = null;
  let dominantPercentage: number | null = null;
  if (totalSubmissionsCount > 0) {
    const sorted = [...classificationSlices].sort((a, b) => b.count - a.count);
    dominantStyle = sorted[0].style;
    dominantPercentage = sorted[0].percentage;
  }

  const sortedSessionBars = Array.from(perSessionBuckets.values()).sort((a, b) => {
    if (b.total !== a.total) return b.total - a.total;
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    return a.title.localeCompare(b.title, 'ar');
  });

  const visibleLimit = Math.max(1, maxSessionBars);
  const sessionBreakdown = sortedSessionBars.slice(0, visibleLimit);
  const hiddenSessionsCount = Math.max(0, sortedSessionBars.length - sessionBreakdown.length);

  return {
    scope,
    totalSessionsCount: safeSessions.length,
    activeSessionsCount: activeSessions.length,
    frozenSessionsCount,
    closedSessionsCount,
    includedSessionsCount: targetSessions.length,
    totalSubmissionsCount,
    receivedSubmissionsCount,
    verifiedSubmissionsCount: totalSubmissionsCount,
    unverifiedSubmissionsCount: Math.max(0, receivedSubmissionsCount - totalSubmissionsCount),
    allScopeTotalSubmissionsCount,
    allScopeReceivedSubmissionsCount: Math.max(allScopeReceivedSubmissionsCount, partition.counts.received),
    classificationSlices,
    nonZeroSlices,
    dominantStyle,
    dominantPercentage,
    sessionBreakdown,
    hiddenSessionsCount,
  };
}
