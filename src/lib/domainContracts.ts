/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Phase B0 Unified Domain Contracts (Pure Read/Display Normalizers — Zero DB Migration).
 *
 * 1. Sync State Machine: local_pending | cloud_pending | synced | sync_failed
 *    (Explicitly separate from StudentForm creation state `submission_failed`.)
 * 2. Session Lifecycle: active | frozen | closed
 *    (Legacy `isActive === false` without explicit `isFrozen === true` normalizes to `closed`, NEVER `frozen`.)
 * 3. Classification Compatibility: storage key `'خوف معرفي'` ↔ approved display label `'تخوف'`.
 */

export type SyncState = 'local_pending' | 'cloud_pending' | 'synced' | 'sync_failed';

export type QueueItemRetryClass =
  | 'retryable_network'
  | 'intervention_required'
  | 'permanent_failure';

export type SessionLifecycleState = 'active' | 'frozen' | 'closed';

export type LegacyThinkingStyleKey =
  | 'خوف معرفي'
  | 'فضول معرفي'
  | 'تفكير سطحي'
  | 'تفكير نقدي';

export type CanonicalThinkingStyleLabel =
  | 'تخوف'
  | 'فضول معرفي'
  | 'تفكير سطحي'
  | 'تفكير نقدي';

// ============================================================
// 1. UNIFIED SYNC STATE CONTRACT
// ============================================================

export interface SyncStateMeta {
  state: SyncState;
  labelAr: string;
  shortLabelAr: string;
  descriptionAr: string;
  badgeClass: string;
}

export const SYNC_STATE_META: Record<SyncState, SyncStateMeta> = {
  local_pending: {
    state: 'local_pending',
    labelAr: 'محفوظة محلياً (بانتظار الإرسال)',
    shortLabelAr: 'محلياً فقط',
    descriptionAr: 'تم حفظ البيانات على الجهاز ولم تبدأ محاولة المزامنة السحابية بعد.',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
  },
  cloud_pending: {
    state: 'cloud_pending',
    labelAr: 'بانتظار المزامنة السحابية',
    shortLabelAr: 'بانتظار المزامنة',
    descriptionAr: 'تعذر الوصول المؤقت إلى السحابة؛ سيعاد الإرسال عند عودة الاتصال.',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
  },
  synced: {
    state: 'synced',
    labelAr: 'متزامنة ومؤكدة سحابياً',
    shortLabelAr: 'متزامنة',
    descriptionAr: 'تم تأكيد الحفظ الفعلي في قاعدة البيانات السحابية بإيصال موثق.',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  },
  sync_failed: {
    state: 'sync_failed',
    labelAr: 'فشلت المزامنة (تحتاج تدخلاً)',
    shortLabelAr: 'فشل المزامنة',
    descriptionAr: 'تم الاحتفاظ بالبيانات محلياً دون حذف؛ يتطلب الخطأ مراجعة الصلاحيات أو التحقق قبل إعادة المحاولة.',
    badgeClass: 'bg-red-50 text-red-700 border-red-200',
  },
};

export interface SyncFailureClassification {
  nextSyncState: 'cloud_pending' | 'sync_failed';
  retryClass: QueueItemRetryClass;
  isPermissionDenied: boolean;
  shouldRetainInQueue: true;
}

/**
 * Classifies a sync/write error into either retryable `cloud_pending` or intervention-requiring `sync_failed`.
 * NEVER recommends dropping the item from the local queue.
 */
export function classifySyncFailure(
  errorCode?: string | null,
  rawError?: string | null
): SyncFailureClassification {
  const code = String(errorCode || '').toLowerCase().trim();
  const msg = String(rawError || '').toLowerCase();

  const isPermissionDenied =
    code === 'permission-denied' ||
    code === 'permission_denied' ||
    code === 'http_403' ||
    code === '403' ||
    msg.includes('permission-denied') ||
    msg.includes('permission_denied') ||
    msg.includes('missing or insufficient permissions') ||
    msg.includes('صلاحيات غير كافية');

  if (isPermissionDenied) {
    return {
      nextSyncState: 'sync_failed',
      retryClass: 'intervention_required',
      isPermissionDenied: true,
      shouldRetainInQueue: true,
    };
  }

  const isPermanentOrVerification =
    code === 'identity-mismatch' ||
    code === 'missing-student-uid' ||
    code === 'unauthenticated' ||
    code === 'invalid-argument' ||
    code === 'failed-precondition' ||
    code === 'verification_required' ||
    code === 'signature_invalid' ||
    code === 'session_frozen' ||
    code === 'session_closed' ||
    code === 'session_not_found' ||
    code === 'http_400' ||
    code === 'http_401' ||
    code === 'http_404' ||
    code === 'http_422' ||
    msg.includes('identity-mismatch') ||
    msg.includes('invalid-argument') ||
    msg.includes('failed-precondition') ||
    msg.includes('التوقيع') ||
    msg.includes('مجمدة') ||
    msg.includes('مغلقة');

  if (isPermanentOrVerification) {
    const isPermanent =
      code === 'session_not_found' ||
      code === 'session_closed' ||
      code === 'http_404' ||
      msg.includes('مغلقة');
    return {
      nextSyncState: 'sync_failed',
      retryClass: isPermanent ? 'permanent_failure' : 'intervention_required',
      isPermissionDenied: false,
      shouldRetainInQueue: true,
    };
  }

  return {
    nextSyncState: 'cloud_pending',
    retryClass: 'retryable_network',
    isPermissionDenied: false,
    shouldRetainInQueue: true,
  };
}

/**
 * Guards transitions to `synced`: requires explicit confirmation that cloud persistence succeeded.
 */
export function canMarkSynced(receiptConfirmed: boolean): boolean {
  return receiptConfirmed === true;
}

/**
 * Validates allowed transitions across the 4 unified sync states.
 */
export function isValidSyncStateTransition(
  from: SyncState,
  to: SyncState,
  ctx?: { hasConfirmedReceipt?: boolean; isPermissionDenied?: boolean }
): boolean {
  if (from === to) return true;
  if (to === 'synced') {
    if (ctx?.isPermissionDenied) return false;
    return canMarkSynced(Boolean(ctx?.hasConfirmedReceipt));
  }
  const allowed: Record<SyncState, SyncState[]> = {
    local_pending: ['cloud_pending', 'sync_failed', 'synced'],
    cloud_pending: ['local_pending', 'sync_failed', 'synced'],
    sync_failed: ['cloud_pending', 'local_pending', 'synced'],
    synced: ['local_pending', 'cloud_pending', 'sync_failed'],
  };
  return allowed[from].includes(to);
}

/**
 * Safely normalizes arbitrary/legacy syncState values without ever fabricating `synced`.
 */
export function normalizeSyncState(
  raw?: string | null,
  opts?: { hasConfirmedReceipt?: boolean; hasPermissionError?: boolean }
): SyncState {
  if (opts?.hasPermissionError) return 'sync_failed';
  const clean = String(raw || '').toLowerCase().trim();
  if (clean === 'synced') {
    if (opts && 'hasConfirmedReceipt' in opts && opts.hasConfirmedReceipt === false) {
      return 'cloud_pending';
    }
    return 'synced';
  }
  if (clean === 'sync_failed' || clean === 'verification_required' || clean === 'failed') {
    return 'sync_failed';
  }
  if (clean === 'cloud_pending') return 'cloud_pending';
  return 'local_pending';
}

// ============================================================
// 2. UNIFIED SESSION LIFECYCLE CONTRACT
// ============================================================

export interface SessionLifecycleMeta {
  state: SessionLifecycleState;
  labelAr: string;
  shortLabelAr: string;
  acceptsSubmissions: boolean;
  badgeClass: string;
}

export const SESSION_LIFECYCLE_META: Record<SessionLifecycleState, SessionLifecycleMeta> = {
  active: {
    state: 'active',
    labelAr: 'نشطة ومفتوحة',
    shortLabelAr: 'نشطة',
    acceptsSubmissions: true,
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  },
  frozen: {
    state: 'frozen',
    labelAr: 'مجمدة مؤقتاً',
    shortLabelAr: 'مجمدة',
    acceptsSubmissions: false,
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
  },
  closed: {
    state: 'closed',
    labelAr: 'مغلقة ومنتهية',
    shortLabelAr: 'مغلقة',
    acceptsSubmissions: false,
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-300',
  },
};

export interface SessionLifecycleInput {
  lifecycleState?: string | null;
  isActive?: boolean | null;
  isFrozen?: boolean | null;
  closedAt?: string | null;
}

/**
 * Pure read normalizer for legacy and current session documents.
 *
 * CRITICAL Phase B0 Rule:
 * - `isActive === false` WITHOUT explicit `isFrozen === true` normalizes to `'closed'`,
 *   NEVER automatically to `'frozen'`.
 */
export function normalizeSessionLifecycle(session?: SessionLifecycleInput | null): SessionLifecycleState {
  if (!session) return 'closed';

  const explicit = String(session.lifecycleState || '').toLowerCase().trim();
  if (explicit === 'active' || explicit === 'frozen' || explicit === 'closed') {
    return explicit;
  }

  if (typeof session.closedAt === 'string' && session.closedAt.trim().length > 0) {
    return 'closed';
  }

  if (session.isFrozen === true) {
    return 'frozen';
  }

  if (session.isActive === false) {
    return 'closed';
  }

  return 'active';
}

/**
 * Derives legacy boolean flags from the unified lifecycle state for backward compatibility
 * without mutating cloud schemas or breaking older Firestore rules.
 */
export function deriveLegacySessionFlags(lifecycle: SessionLifecycleState): {
  isActive: boolean;
  isFrozen: boolean;
} {
  if (lifecycle === 'active') return { isActive: true, isFrozen: false };
  if (lifecycle === 'frozen') return { isActive: false, isFrozen: true };
  return { isActive: false, isFrozen: false };
}

export function isSessionLifecycleOpen(session?: SessionLifecycleInput | null): boolean {
  return normalizeSessionLifecycle(session) === 'active';
}

// ============================================================
// 3. CLASSIFICATION COMPATIBILITY LAYER ('خوف معرفي' ↔ 'تخوف')
// ============================================================

const LEGACY_TO_CANONICAL_LABEL: Record<string, CanonicalThinkingStyleLabel> = {
  'خوف معرفي': 'تخوف',
  'تخوف': 'تخوف',
  'فضول معرفي': 'فضول معرفي',
  'تفكير سطحي': 'تفكير سطحي',
  'تفكير نقدي': 'تفكير نقدي',
};

const ANY_TO_STORAGE_KEY: Record<string, LegacyThinkingStyleKey> = {
  'خوف معرفي': 'خوف معرفي',
  'تخوف': 'خوف معرفي',
  'فضول معرفي': 'فضول معرفي',
  'تفكير سطحي': 'تفكير سطحي',
  'تفكير نقدي': 'تفكير نقدي',
};

/**
 * Resolves either legacy (`خوف معرفي`) or canonical (`تخوف`) labels to the existing storage key
 * so reports, filters, and stored records remain 100% backward-compatible with zero silent mutations.
 */
export function normalizeThinkingStyleKey(raw?: string | null): LegacyThinkingStyleKey | null {
  const clean = String(raw || '').trim();
  return ANY_TO_STORAGE_KEY[clean] || null;
}

/**
 * Returns the approved display label for UI rendering (`خوف معرفي` → `تخوف`).
 * Does NOT mutate stored data.
 */
export function getThinkingStyleDisplayLabel(raw?: string | null): string {
  const clean = String(raw || '').trim();
  if (!clean) return 'غير مصنف';
  return LEGACY_TO_CANONICAL_LABEL[clean] || clean;
}

/**
 * Returns concise display label for charts and compact badges.
 */
export function getThinkingStyleShortLabel(raw?: string | null): string {
  const key = normalizeThinkingStyleKey(raw);
  if (key === 'خوف معرفي') return 'تخوف';
  if (key === 'فضول معرفي') return 'فضول';
  if (key === 'تفكير سطحي') return 'سطحي';
  if (key === 'تفكير نقدي') return 'نقدي';
  return getThinkingStyleDisplayLabel(raw);
}

/**
 * Treats `'خوف معرفي'` and `'تخوف'` as equivalent when filtering submissions/reports.
 */
export function matchesThinkingStyleFilter(
  value: string | null | undefined,
  filter: string
): boolean {
  const cleanFilter = String(filter || '').trim();
  if (!cleanFilter || cleanFilter === 'all') return true;
  const valKey = normalizeThinkingStyleKey(value);
  const filterKey = normalizeThinkingStyleKey(cleanFilter);
  if (valKey && filterKey) return valKey === filterKey;
  return String(value || '').trim() === cleanFilter;
}
