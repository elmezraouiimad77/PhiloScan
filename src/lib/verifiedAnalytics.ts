/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AnalysisVerificationResponse, StudentSubmission } from '../types';

export type VerificationStatusKind =
  | 'verified'
  | 'pending'
  | 'invalid'
  | 'tampered'
  | 'replayed'
  | 'expired'
  | 'unsigned'
  | 'unavailable';

export interface SubmissionVerificationEntry {
  valid?: boolean;
  signatureIntegrity?:
    | AnalysisVerificationResponse['signatureIntegrity']
    | 'pending'
    | 'unavailable';
  analysisOrigin?: AnalysisVerificationResponse['analysisOrigin'];
  reason?: string;
  contentTruthNote?: string;
  checkedAt?: string;
}

export type SubmissionVerificationMap = Record<
  string,
  SubmissionVerificationEntry | undefined
>;

export interface VerificationCountsBreakdown {
  received: number;
  verified: number;
  unverified: number;
  pending: number;
  invalid: number;
  tampered: number;
  replayed: number;
  expired: number;
  unsigned: number;
  unavailable: number;
}

export interface PartitionedSubmissions {
  received: StudentSubmission[];
  verified: StudentSubmission[];
  unverified: StudentSubmission[];
  counts: VerificationCountsBreakdown;
}

export interface VerifiedAnalyticsOptions {
  /**
   * Server-returned verification map keyed by submission.id.
   * Omitting this map or leaving an entry missing is strictly Fail-Closed (unverified).
   */
  verificationMap?: SubmissionVerificationMap;
  /**
   * Explicitly marks caller-supplied data as synthetic simulation data (never real student submissions).
   */
  isSimulationData?: boolean;
}

export const UNAVAILABLE_METRIC_LABEL_AR = 'غير متاح';

const STATUS_LABELS_AR: Record<VerificationStatusKind, string> = {
  verified: 'مُتحقَّق منه',
  pending: 'بانتظار التحقق',
  invalid: 'غير صالح',
  tampered: 'تم التلاعب',
  replayed: 'معاد التشغيل',
  expired: 'منتهي الصلاحية',
  unsigned: 'غير موقّع',
  unavailable: 'التحقق غير متاح',
};

const STATUS_BADGE_CLASSES: Record<VerificationStatusKind, string> = {
  verified: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  pending: 'bg-slate-50 border-slate-200 text-slate-700',
  invalid: 'bg-rose-50 border-rose-200 text-rose-800',
  tampered: 'bg-rose-50 border-rose-300 text-rose-900',
  replayed: 'bg-orange-50 border-orange-200 text-orange-800',
  expired: 'bg-amber-50 border-amber-200 text-amber-800',
  unsigned: 'bg-amber-50 border-amber-200 text-amber-900',
  unavailable: 'bg-slate-100 border-slate-300 text-slate-700',
};

/**
 * Resolves the verification status of a submission strictly from the server verification map.
 *
 * FAIL-CLOSED GUARANTEE:
 * - Never reads client-writable submission fields (signedEnvelope, signatureIntegrity,
 *   trustedAnalysis, analysisStatus) to grant trust.
 * - Missing map, missing submission ID, missing map entry, or network failure
 *   ALWAYS resolves to an unverified status ('pending' or 'unavailable').
 */
export function resolveSubmissionVerificationStatus(
  sub: Pick<StudentSubmission, 'id'> | null | undefined,
  verificationMap?: SubmissionVerificationMap | null
): VerificationStatusKind {
  if (!verificationMap || typeof verificationMap !== 'object') {
    return 'pending';
  }
  const id = String(sub?.id || '').trim();
  if (!id || !Object.prototype.hasOwnProperty.call(verificationMap, id)) {
    return 'pending';
  }
  const entry = verificationMap[id];
  if (!entry || typeof entry !== 'object') {
    return 'pending';
  }

  if (entry.valid === true && entry.signatureIntegrity === 'valid') {
    return 'verified';
  }

  switch (entry.signatureIntegrity) {
    case 'unsigned':
      return 'unsigned';
    case 'tampered':
      return 'tampered';
    case 'replayed':
      return 'replayed';
    case 'expired':
      return 'expired';
    case 'unavailable':
      return 'unavailable';
    case 'pending':
      return 'pending';
    case 'invalid':
    default:
      return 'invalid';
  }
}

export function isSubmissionVerified(
  sub: Pick<StudentSubmission, 'id'> | null | undefined,
  verificationMap?: SubmissionVerificationMap | null
): boolean {
  return resolveSubmissionVerificationStatus(sub, verificationMap) === 'verified';
}

export function getVerificationStatusLabelAr(status: VerificationStatusKind): string {
  return STATUS_LABELS_AR[status] || STATUS_LABELS_AR.invalid;
}

export function getVerificationBadgeClass(status: VerificationStatusKind): string {
  return STATUS_BADGE_CLASSES[status] || STATUS_BADGE_CLASSES.invalid;
}

/**
 * Partitions submissions into received (all visible to teacher), verified (eligible for
 * aggregate metrics), and unverified (kept visible with status, excluded from aggregates).
 */
export function partitionSubmissionsByVerification(
  submissions: StudentSubmission[],
  verificationMap?: SubmissionVerificationMap | null
): PartitionedSubmissions {
  const received = Array.isArray(submissions) ? submissions : [];
  const verified: StudentSubmission[] = [];
  const unverified: StudentSubmission[] = [];

  const counts: VerificationCountsBreakdown = {
    received: received.length,
    verified: 0,
    unverified: 0,
    pending: 0,
    invalid: 0,
    tampered: 0,
    replayed: 0,
    expired: 0,
    unsigned: 0,
    unavailable: 0,
  };

  for (const sub of received) {
    const status = resolveSubmissionVerificationStatus(sub, verificationMap);
    if (status === 'verified') {
      verified.push(sub);
      counts.verified += 1;
    } else {
      unverified.push(sub);
      counts.unverified += 1;
      counts[status] += 1;
    }
  }

  return { received, verified, unverified, counts };
}

/**
 * Selects submissions eligible for aggregate analytics.
 * Strict Fail-Closed unless caller explicitly declares synthetic simulation data.
 */
export function selectSubmissionsForAggregation(
  submissions: StudentSubmission[],
  options?: VerifiedAnalyticsOptions
): {
  eligible: StudentSubmission[];
  partition: PartitionedSubmissions;
  isSimulationData: boolean;
} {
  const safeSubs = Array.isArray(submissions) ? submissions : [];
  const isSimulationData = options?.isSimulationData === true;
  if (isSimulationData) {
    return {
      eligible: safeSubs,
      partition: {
        received: safeSubs,
        verified: safeSubs,
        unverified: [],
        counts: {
          received: safeSubs.length,
          verified: safeSubs.length,
          unverified: 0,
          pending: 0,
          invalid: 0,
          tampered: 0,
          replayed: 0,
          expired: 0,
          unsigned: 0,
          unavailable: 0,
        },
      },
      isSimulationData: true,
    };
  }
  const partition = partitionSubmissionsByVerification(safeSubs, options?.verificationMap);
  return {
    eligible: partition.verified,
    partition,
    isSimulationData: false,
  };
}

/**
 * Formats an aggregate metric value. Returns 'غير متاح' when there are zero verified submissions
 * so dashboards never show misleading 0% or 0 values as if they reflected verified evidence.
 */
export function formatVerifiedMetric(
  value: number | null | undefined,
  verifiedCount: number,
  suffix = '%'
): string {
  if (verifiedCount <= 0 || value === null || value === undefined || Number.isNaN(value)) {
    return UNAVAILABLE_METRIC_LABEL_AR;
  }
  return `${Math.round(value)}${suffix}`;
}

/**
 * Builds an explicit Arabic denominator note distinguishing received vs verified submissions.
 */
export function buildVerificationDenominatorLabelAr(
  verifiedCount: number,
  receivedCount: number,
  isSimulationData = false
): string {
  if (isSimulationData) {
    return `بيانات محاكاة نموذجية (${receivedCount} مشاركة)`;
  }
  if (receivedCount === 0) {
    return 'لا توجد مشاركات مستلمة';
  }
  if (verifiedCount === 0) {
    return `تم استلام ${receivedCount} مشاركة · المُتحقَّق منها: 0 (التحليلات غير متاحة)`;
  }
  return `محتسب من ${verifiedCount} مشاركة مُتحقَّق منها (من أصل ${receivedCount} مستلمة)`;
}
