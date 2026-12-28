/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import { resolveApiUrl } from '../lib/apiClient';
import { motion, AnimatePresence } from 'motion/react';
import { 
  User, 
  BookOpen, 
  Heart, 
  Brain, 
  Award, 
  MessageSquare, 
  Sparkles, 
  ChevronLeft, 
  ChevronRight, 
  CheckCircle2, 
  RotateCcw,
  Volume2,
  Info,
  AlertCircle,
  Home,
  ShieldAlert,
  Lock,
  Copy,
  Check,
  WifiOff,
  RefreshCw,
  Eye,
  Maximize2,
  Loader2
} from 'lucide-react';
import {
  StudentAnswers,
  StudentSubmission,
  DiagnosticSession,
  ViolationRecord,
  FormQuestion,
  ViolationEventType,
  IntegrityTimelineEntry,
} from '../types';
import QuestionRenderer, { isQuestionAnswered } from './QuestionRenderer';
import StudentSimulator from './StudentSimulator';
import {
  getLastStudentSessionError,
  getStudentRequestHeaders,
  invalidateStudentGuestToken,
  isStudentAnonymousAuthUnavailable,
  resolveActiveStudentIdentity,
  rotateStudentSubmissionIdentityAfterCompletion,
} from '../lib/firebase';
import {
  createStudentSubmissionInFirestore,
  fetchSessionFromFirestore,
  flushPendingViolationEventsInFirestore,
  formatStudentSubmissionFailureAr,
  type FirestoreSyncContextOverride,
  type PublicSessionLookupResult,
  recordStructuredViolationEventInFirestore,
  syncStudentOfflineSubmissionQueue,
  syncStudentPresenceToFirestore,
} from '../lib/firestoreSync';
import {
  deriveLegacySessionFlags,
  normalizeSessionLifecycle,
  SESSION_LIFECYCLE_META,
} from '../lib/domainContracts';
import {
  buildViolationQueueKey,
  enqueueOfflineSubmission,
  enqueuePendingViolationEvent,
  getPendingOfflineSubmissions,
  getPendingViolationEvents,
  recordConfirmedSubmissionReceipt,
  PendingOfflineSubmission,
} from '../lib/localStore';
import {
  type BlockedAttemptPayload,
  buildAnswerFieldIntegrityProps,
  computeStudentIntegritySummary,
  createIntegrityDeduplicator,
  isPasteShortcutKey,
  getViolationEventMeta,
  mapRawArabicViolationToType,
  MAX_VIOLATION_EVENTS_PER_SESSION,
  STUDENT_PASTE_GUARD_GENTLE_NOTICE_AR,
} from '../lib/answerIntegrity';
import {
  buildSessionCodeCandidates,
  normalizeSessionCodeInput,
} from '../lib/sessionCode';

export async function loadPublicSessionFromFirestoreDetailed(
  code: string,
  ctx?: FirestoreSyncContextOverride
): Promise<PublicSessionLookupResult> {
  const trimmed = normalizeSessionCodeInput(code);
  if (!trimmed) {
    return {
      ok: false,
      session: null,
      errorCode: 'invalid-code',
      errorMessage: 'Session code is empty or invalid',
      source: 'none',
    };
  }
  return fetchSessionFromFirestore(trimmed, ctx);
}

export async function loadPublicSessionFromFirestore(
  code: string,
  ctx?: FirestoreSyncContextOverride
): Promise<DiagnosticSession | null> {
  const res = await loadPublicSessionFromFirestoreDetailed(code, ctx);
  if (res.ok && res.session) {
    return res.session;
  }
  if (!res.errorCode || res.errorCode === 'not-found' || res.errorCode === 'invalid-code') {
    return null;
  }
  const err: any = new Error(res.errorMessage || res.errorCode);
  err.code = res.errorCode;
  throw err;
}

async function fetchPublicSessionFromServerApi(code: string): Promise<PublicSessionLookupResult> {
  if (typeof fetch !== 'function') {
    return {
      ok: false,
      session: null,
      errorCode: 'failed-precondition',
      errorMessage: 'Fetch API unavailable',
      source: 'server-api',
    };
  }
  const cleanCode = normalizeSessionCodeInput(code);
  if (!cleanCode) {
    return {
      ok: false,
      session: null,
      errorCode: 'invalid-code',
      errorMessage: 'Invalid session code',
      source: 'server-api',
    };
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
  try {
    const resp = await fetch(resolveApiUrl(`/api/sessions/${encodeURIComponent(cleanCode)}`), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      ...(controller ? { signal: controller.signal } : {}),
    });
    const json = await resp.json().catch(() => null);
    if (!resp.ok) {
      let errorCode = 'unknown';
      if (resp.status === 404) errorCode = 'not-found';
      else if (resp.status === 403) errorCode = 'permission-denied';
      else if (resp.status === 401) errorCode = 'unauthenticated';
      else if (resp.status === 400) errorCode = 'invalid-code';
      else if (resp.status >= 500) errorCode = 'unavailable';

      return {
        ok: false,
        session: null,
        errorCode,
        errorMessage: String(json?.error || `Server API HTTP ${resp.status}`),
        httpStatus: resp.status,
        source: 'server-api',
      };
    }
    const sess = json?.session;
    if (!sess || !sess.sessionId) {
      return {
        ok: false,
        session: null,
        errorCode: 'not-found',
        errorMessage: 'Session missing from server API response',
        httpStatus: resp.status,
        source: 'server-api',
      };
    }
    const normalizedLifecycle = normalizeSessionLifecycle({
      lifecycleState: sess.lifecycleState,
      isActive: sess.isActive,
      isFrozen: sess.isFrozen,
      closedAt: sess.closedAt,
    });
    const legacyFlags = deriveLegacySessionFlags(normalizedLifecycle);
    return {
      ok: true,
      session: {
        ...sess,
        sessionId: String(sess.sessionId).toUpperCase().trim(),
        classNumber: sess.classNumber || sess.class || '1',
        questions: Array.isArray(sess.questions) ? sess.questions : [],
        isActive: legacyFlags.isActive,
        isFrozen: legacyFlags.isFrozen,
        lifecycleState: normalizedLifecycle,
      } as DiagnosticSession,
      httpStatus: resp.status,
      source: 'server-api',
    };
  } catch (err: any) {
    return {
      ok: false,
      session: null,
      errorCode: 'unavailable',
      errorMessage: String(err?.message || err || 'Server API network failure'),
      source: 'server-api',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function getStudentSessionLookupErrorMessage(errorCode?: string): string {
  switch (errorCode) {
    case 'not-found':
    case 'invalid-code':
      return 'لم يتم العثور على هذه الجلسة أو قد يكون الرمز قديماً أو غير صحيح. يرجى التأكد من الرمز أو طلب رابط جلسة محدّث من الأستاذ.';
    case 'permission-denied':
    case 'unauthenticated':
      return 'يتعذر الوصول إلى هذه الجلسة حالياً لعدم توفر صلاحية القراءة اللازمة. يرجى مراجعة أستاذ المادة للتحقق من تفعيل الجلسة.';
    case 'unavailable':
    case 'deadline-exceeded':
      return 'تعذر الاتصال بخدمة الجلسات مؤقتاً بسبب ضعف الشبكة أو ضغط الخادم. يرجى التحقق من اتصال الإنترنت ثم إعادة المحاولة.';
    case 'failed-precondition':
      return 'تعذر تهيئة هذه الجلسة للعرض في الوقت الحالي. يرجى تحديث الصفحة والمحاولة مجدداً، أو مراجعة الأستاذ.';
    default:
      return 'تعذر التحقق من رمز الجلسة حالياً. يرجى التأكد من الرمز وإعادة المحاولة.';
  }
}

export interface StudentSessionResolutionResult {
  ok: boolean;
  session: DiagnosticSession | null;
  errorCode?: string;
  userMessage?: string;
}

export async function resolveStudentSessionLookup(
  code: string,
  deps?: {
    firestoreLookup?: (candidate: string) => Promise<PublicSessionLookupResult>;
    serverApiLookup?: (candidate: string) => Promise<PublicSessionLookupResult>;
  }
): Promise<StudentSessionResolutionResult> {
  const candidates = buildSessionCodeCandidates(code);
  if (candidates.length === 0) {
    return {
      ok: false,
      session: null,
      errorCode: 'invalid-code',
      userMessage: 'يرجى إدخال رمز الجلسة لحضور التشخيص.',
    };
  }

  const runFirestoreLookup = deps?.firestoreLookup || loadPublicSessionFromFirestoreDetailed;
  const runServerApiLookup = deps?.serverApiLookup || fetchPublicSessionFromServerApi;

  // Query candidates in parallel to avoid serial lookup latency while prioritizing exact match (index 0)
  const firestoreResults = await Promise.all(
    candidates.map((candidate) =>
      runFirestoreLookup(candidate).catch(
        (err: any): PublicSessionLookupResult => ({
          ok: false,
          session: null,
          errorCode: err?.code || 'network-error',
          errorMessage: err?.message,
          source: 'firestore-sdk',
        })
      )
    )
  );

  for (const firestoreRes of firestoreResults) {
    if (firestoreRes.ok && firestoreRes.session) {
      return { ok: true, session: firestoreRes.session };
    }
  }

  let bestFirestoreFailure: PublicSessionLookupResult | null = null;
  for (const firestoreRes of firestoreResults) {
    if (
      !bestFirestoreFailure ||
      (bestFirestoreFailure.errorCode === 'not-found' &&
        firestoreRes.errorCode &&
        firestoreRes.errorCode !== 'not-found')
    ) {
      bestFirestoreFailure = firestoreRes;
    }
  }

  const firestoreCode = bestFirestoreFailure?.errorCode;
  if (
    firestoreCode === 'permission-denied' ||
    firestoreCode === 'unauthenticated' ||
    firestoreCode === 'failed-precondition'
  ) {
    console.warn('[PhiloScan:StudentForm:SessionLookupFailed]', {
      sessionCode: candidates[0],
      candidatesCount: candidates.length,
      firestoreErrorCode: firestoreCode,
      firestoreSource: bestFirestoreFailure?.source || 'none',
      firestoreHttpStatus: bestFirestoreFailure?.httpStatus ?? null,
    });
    return {
      ok: false,
      session: null,
      errorCode: firestoreCode,
      userMessage: getStudentSessionLookupErrorMessage(firestoreCode),
    };
  }

  const serverResults = await Promise.all(
    candidates.map((candidate) =>
      runServerApiLookup(candidate).catch(
        (err: any): PublicSessionLookupResult => ({
          ok: false,
          session: null,
          errorCode: err?.code || 'network-error',
          errorMessage: err?.message,
          source: 'server-api',
        })
      )
    )
  );

  for (const apiRes of serverResults) {
    if (apiRes.ok && apiRes.session) {
      return { ok: true, session: apiRes.session };
    }
  }

  const bestServerFailure: PublicSessionLookupResult | null =
    serverResults.find((r) => r.errorCode && r.errorCode !== 'not-found') ||
    serverResults[serverResults.length - 1] ||
    null;

  const finalErrorCode =
    firestoreCode && firestoreCode !== 'not-found'
      ? firestoreCode
      : bestServerFailure?.errorCode === 'permission-denied' ||
        bestServerFailure?.errorCode === 'unauthenticated' ||
        bestServerFailure?.errorCode === 'failed-precondition'
      ? bestServerFailure.errorCode
      : firestoreCode || bestServerFailure?.errorCode || 'not-found';

  console.warn('[PhiloScan:StudentForm:SessionLookupFailed]', {
    sessionCode: candidates[0],
    candidatesCount: candidates.length,
    firestoreErrorCode: firestoreCode || 'none',
    firestoreSource: bestFirestoreFailure?.source || 'none',
    firestoreHttpStatus: bestFirestoreFailure?.httpStatus ?? null,
    serverApiErrorCode: bestServerFailure?.errorCode || 'none',
    serverApiHttpStatus: bestServerFailure?.httpStatus ?? null,
    resolvedErrorCode: finalErrorCode,
  });

  return {
    ok: false,
    session: null,
    errorCode: finalErrorCode,
    userMessage: getStudentSessionLookupErrorMessage(finalErrorCode),
  };
}

interface StudentFormProps {
  currentSessionId?: string;
  onBackToHome: () => void;
  onLockStateChange?: (locked: boolean) => void;
}

const AXIS_TITLES = [
  'البيانات الأساسية',
  'التصور الأولي للفلسفة',
  'البعد الوجداني',
  'نمط التفكير',
  'القيمة المعرفية',
  'الاستعداد الحجاجي',
  'أسئلة إضافية مخصصة'
];

export default function StudentForm({ currentSessionId, onBackToHome, onLockStateChange }: StudentFormProps) {
  const [step, setStep] = useState(0);
  const [studentName, setStudentName] = useState('');
  const [customAnswers, setCustomAnswers] = useState<Record<string, any>>({});
  
  // Session States
  const [sessionIdInput, setSessionIdInput] = useState(currentSessionId || '');
  const [activeSession, setActiveSession] = useState<DiagnosticSession | null>(null);
  const [sessionLoading, setSessionLoading] = useState(!!currentSessionId);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [urlSessionInvalid, setUrlSessionInvalid] = useState(false);

  const [answers, setAnswers] = useState<StudentAnswers>({
    philosophyMeaning: '',
    sourceOfIdea: '',
    feelingWhenHearing: '',
    feelingJustification: '',
    reactionToFreedomQuestion: '',
    selectedPhilosophicalQuestions: [],
    valueRating: 3,
    philosophyPrimaryGoal: '',
    debateReaction: '',
    expectSuccess: ''
  });

  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<StudentSubmission | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submissionStatus, setSubmissionStatus] = useState<
    'idle' | 'submitting' | 'synced' | 'cloud_pending' | 'submission_failed'
  >('idle');
  const [submissionFailureReason, setSubmissionFailureReason] = useState<string | null>(null);
  const [showSuccessAlert, setShowSuccessAlert] = useState(false);
  const [showFailureAlert, setShowFailureAlert] = useState(false);
  const [receiptCopied, setReceiptCopied] = useState(false);
  const [pendingOfflineQueue, setPendingOfflineQueue] = useState<PendingOfflineSubmission[]>([]);
  const [retryingQueue, setRetryingQueue] = useState(false);
  const [offlineSavedBanner, setOfflineSavedBanner] = useState(false);

  // Auto-save & progress restoration states
  const [isRestoredProgress, setIsRestoredProgress] = useState(false);
  const [autoSaveStatus, setAutoSaveStatus] = useState<'saved' | 'saving' | null>(null);
  const [isSimulatorOpen, setIsSimulatorOpen] = useState(false);
  const [fullscreenUnsupportedNote, setFullscreenUnsupportedNote] = useState(false);
  const formCardRef = React.useRef<HTMLDivElement>(null);
  const isSubmittingRef = React.useRef(false);
  const activeSessionIdRef = React.useRef<string | undefined>(activeSession?.sessionId);
  const hasActiveResultRef = React.useRef<boolean>(Boolean(result));

  useEffect(() => {
    activeSessionIdRef.current = activeSession?.sessionId;
  }, [activeSession?.sessionId]);

  useEffect(() => {
    hasActiveResultRef.current = Boolean(result);
  }, [result]);

  useEffect(() => {
    if (submissionStatus === 'submission_failed') {
      setShowSuccessAlert(false);
      setShowFailureAlert(true);
    } else if (submissionStatus === 'synced') {
      setShowFailureAlert(false);
    }
  }, [submissionStatus]);

  const formatStudentFailureMessageAr = (rawError?: string, errorCode?: string): string =>
    formatStudentSubmissionFailureAr(rawError, errorCode);

  const flushOfflineQueue = async (flushOpts?: { manual?: boolean }) => {
    setRetryingQueue(true);
    try {
      const flushRes = await syncStudentOfflineSubmissionQueue({
        activeSessionId: activeSessionIdRef.current,
        hasActiveResult: hasActiveResultRef.current,
        includeVerificationRequired: Boolean(flushOpts?.manual),
        formatFailureMessageFn: formatStudentFailureMessageAr,
      });

      setPendingOfflineQueue(flushRes.remainingItems);

      if (flushRes.syncedActiveSubmission) {
        setResult(flushRes.syncedActiveSubmission);
        setSubmissionStatus('synced');
        setSubmissionFailureReason(null);
        setOfflineSavedBanner(false);
        setError(null);
        setShowFailureAlert(false);
        setShowSuccessAlert(true);
      } else if (flushRes.recommendedStatus === 'submission_failed') {
        const failureMsg =
          flushRes.lastError ||
          formatStudentFailureMessageAr(
            undefined,
            flushRes.failureReasons[0] || 'permission-denied'
          );
        setSubmissionStatus('submission_failed');
        setSubmissionFailureReason(failureMsg);
        setOfflineSavedBanner(false);
        setShowSuccessAlert(false);
        setShowFailureAlert(true);
        setError(failureMsg);
      } else if (flushRes.recommendedStatus === 'cloud_pending') {
        setSubmissionStatus('cloud_pending');
        setSubmissionFailureReason(null);
        setShowFailureAlert(false);
        setOfflineSavedBanner(true);
      } else if (flushRes.flushedCount > 0 && flushRes.remainingItems.length === 0) {
        setOfflineSavedBanner(false);
        setShowFailureAlert(false);
        setSubmissionFailureReason(null);
        setError(null);
        setSubmissionStatus((prev) =>
          prev === 'cloud_pending' || prev === 'submission_failed' ? 'idle' : prev
        );
      }
    } finally {
      setRetryingQueue(false);
    }
  };

  const handleManualRetry = async () => {
    if (retryingQueue || loading) return;
    const latestQueue = await getPendingOfflineSubmissions();
    setPendingOfflineQueue(latestQueue);
    if (latestQueue.length > 0) {
      await flushOfflineQueue({ manual: true });
      return;
    }
    if (activeSession) {
      await handleSubmit();
    }
  };

  useEffect(() => {
    getPendingOfflineSubmissions().then((items) => {
      setPendingOfflineQueue(items);
      const verificationItem = items.find((q) => q.status === 'verification_required');
      if (verificationItem) {
        const msg =
          verificationItem.lastError ||
          formatStudentFailureMessageAr(undefined, verificationItem.errorCode || 'permission-denied');
        setSubmissionStatus('submission_failed');
        setSubmissionFailureReason(msg);
        setOfflineSavedBanner(false);
        setShowSuccessAlert(false);
        setShowFailureAlert(true);
        setError(msg);
      }
      if (
        items.some((q) => q.status === 'cloud_pending') &&
        (typeof navigator === 'undefined' || navigator.onLine !== false)
      ) {
        flushOfflineQueue({ manual: false });
      }
    });
    flushPendingViolationEventsInFirestore().catch(() => {});
    const onOnline = () => {
      flushOfflineQueue({ manual: false });
      flushPendingViolationEventsInFirestore().catch(() => {});
    };
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('online', onOnline);
      if (pasteNoticeTimerRef.current) {
        clearTimeout(pasteNoticeTimerRef.current);
        pasteNoticeTimerRef.current = null;
      }
    };
  }, []);

  // --- START PROCTORING AND TRACKING STATES & LISTENERS ---
  const [violations, setViolations] = useState<ViolationRecord[]>([]);
  const [reliabilityIndex, setReliabilityIndex] = useState(100);
  const reliabilityRef = React.useRef(100);
  const [monitoringActive, setMonitoringActive] = useState(false);
  const [showAgreementModal, setShowAgreementModal] = useState(false);
  const [isFullscreenActive, setIsFullscreenActive] = useState(false);
  const [isAlertVisible, setIsAlertVisible] = useState(false);
  const [alertMessage, setAlertMessage] = useState('');
  const [isMultiTabDetected, setIsMultiTabDetected] = useState(false);
  const [tabId] = useState(() => Math.random().toString(36).substring(2, 10));

  useEffect(() => {
    reliabilityRef.current = reliabilityIndex;
  }, [reliabilityIndex]);

  const computeTrustScore = (viols: ViolationRecord[]): number => {
    let score = 100;
    const weights = activeSession?.customWeights || {};
    
    viols.forEach(v => {
      const count = v.count || 1;
      const type = v.type;
      let penalty = 15; // default fallback

      if (type.includes('مغادرة') || type.includes('تبويب') || type.includes('تغيير التبويب')) {
        penalty = weights.tabLeave !== undefined ? weights.tabLeave : 15;
      } else if (type.includes('ملء الشاشة')) {
        penalty = weights.fullscreen !== undefined ? weights.fullscreen : 10;
      } else if (type.includes('نسخ') || type.includes('لصق')) {
        penalty = weights.copyPaste !== undefined ? weights.copyPaste : 15;
      } else if (type.includes('المطور')) {
        penalty = weights.devTools !== undefined ? weights.devTools : 25;
      } else if (type.includes('توقف') || type.includes('خمول')) {
        penalty = weights.inactivity !== undefined ? weights.inactivity : 10;
      } else if (type.includes('تحميل')) {
        penalty = weights.tabLeave !== undefined ? weights.tabLeave : 15;
      } else if (type.includes('تصغير')) {
        penalty = weights.browserResize !== undefined ? weights.browserResize : 10;
      } else if (type.includes('الفأرة') || type.includes('حدود')) {
        penalty = weights.mouseLeave !== undefined ? weights.mouseLeave : 8;
      } else if (type.includes('اختصارات') || type.includes('المحظورة')) {
        penalty = weights.prohibitedKeys !== undefined ? weights.prohibitedKeys : 12;
      } else if (type.includes('تعدد علامات')) {
        penalty = weights.multiTab !== undefined ? weights.multiTab : 35;
      }

      score -= (penalty * count);
    });
    return Math.max(0, score);
  };

  const [pasteGuardNotice, setPasteGuardNotice] = useState<string | null>(null);
  const pasteNoticeTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const violationSeqRef = React.useRef(0);
  const studentIdentityEpochRef = React.useRef(0);
  const integrityDeduplicatorRef = React.useRef(createIntegrityDeduplicator());
  const integrityTimelineRef = React.useRef<IntegrityTimelineEntry[]>([]);

  const showGentlePasteNotice = React.useCallback((message = STUDENT_PASTE_GUARD_GENTLE_NOTICE_AR) => {
    setPasteGuardNotice(message);
    if (pasteNoticeTimerRef.current) clearTimeout(pasteNoticeTimerRef.current);
    pasteNoticeTimerRef.current = setTimeout(() => {
      setPasteGuardNotice(null);
    }, 5500);
  }, []);

  const persistStructuredEvent = React.useCallback(
    async (
      sessionId: string,
      seq: number,
      eventType: ViolationEventType,
      fieldHint?: string,
      rawDetails?: string
    ) => {
      const meta = getViolationEventMeta(eventType, rawDetails);
      const clientOccurredAt = new Date().toISOString();
      const eventPayload = {
        type: eventType,
        category: meta.category,
        status: meta.status,
        outcome: meta.outcome,
        summary: meta.summary,
        ...(fieldHint ? { fieldHint } : {}),
        ...(rawDetails ? { details: rawDetails } : {}),
        clientOccurredAt,
      };

      const identity = await resolveActiveStudentIdentity().catch(() => null);
      const studentAuthUid = identity?.isFirebaseAnon && identity.uid ? identity.uid : undefined;
      const queueKey = buildViolationQueueKey(sessionId, studentAuthUid || 'unbound', seq);
      const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
      if (isOffline || !studentAuthUid) {
        await enqueuePendingViolationEvent({
          queueKey,
          sessionId,
          studentAuthUid,
          seq,
          event: eventPayload,
          queuedAt: clientOccurredAt,
          attempts: 1,
          lastError: isOffline ? 'offline' : 'anonymous_auth_unavailable',
        });
        return;
      }

      const res = await recordStructuredViolationEventInFirestore(sessionId, seq, eventPayload);
      if (!res.ok && res.retryable !== false) {
        await enqueuePendingViolationEvent({
          queueKey,
          sessionId,
          studentAuthUid,
          seq,
          event: eventPayload,
          queuedAt: clientOccurredAt,
          attempts: 1,
          lastError: res.error || 'write_failed',
        });
      }
    },
    []
  );

  const syncMonitoringStatus = async (status: string, currentViolations = violations, currentReliability = reliabilityRef.current) => {
    if (!activeSession || !activeSession.supervisedMode || !studentName.trim()) return;
    const totalViolCount = currentViolations.reduce((sum, v) => sum + (v.count || 1), 0);
    const presenceStatus: 'active' | 'submitted' | 'away' | 'flagged' =
      status.includes('أنهى')
        ? 'submitted'
        : status.includes('غادر') || status.includes('متوقف')
        ? 'away'
        : currentReliability < 60
        ? 'flagged'
        : 'active';

    syncStudentPresenceToFirestore(activeSession.sessionId, {
      studentLabel: studentName.trim(),
      status: presenceStatus,
      violationCount: totalViolCount,
      currentQuestionIndex: step,
    }).catch(() => {});

    try {
      const headers = await getStudentRequestHeaders(
        { 'Content-Type': 'application/json' },
        activeSession.sessionId
      );
      await fetch(resolveApiUrl(`/api/sessions/${activeSession.sessionId}/monitoring/heartbeat`), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          studentName: studentName.trim(),
          status,
          violations: currentViolations,
          reliabilityIndex: currentReliability
        })
      });
    } catch (err) {
      console.warn('Silent issue sending monitoring heartbeat:', err);
    }
  };

  // Restore session-saved violations upon reload (if active)
  useEffect(() => {
    if (activeSession && activeSession.supervisedMode) {
      const savedViolations = sessionStorage.getItem(`violations_${activeSession.sessionId}`);
      const savedReliability = sessionStorage.getItem(`reliability_${activeSession.sessionId}`);
      const savedName = sessionStorage.getItem(`studentName_${activeSession.sessionId}`);
      
      let parsedViolations: ViolationRecord[] = [];
      if (savedViolations) {
        try {
          parsedViolations = JSON.parse(savedViolations);
          setViolations(parsedViolations);
        } catch (e) {
          console.warn('Error parsing saved violations:', e);
        }
      }
      if (savedReliability) {
        setReliabilityIndex(parseInt(savedReliability, 10));
      }
      if (savedName) {
        setStudentName(savedName);
      }
      
      // Check reload
      const hasReloaded = sessionStorage.getItem(`reloaded_${activeSession.sessionId}`);
      if (hasReloaded === null && savedName) {
        // Increment reload counter
        sessionStorage.setItem(`reloaded_${activeSession.sessionId}`, 'true');
        const updatedViolations = [...parsedViolations];
        const reloadIndex = updatedViolations.findIndex(v => v.type === 'إعادة تحميل الصفحة');
        if (reloadIndex > -1) {
          updatedViolations[reloadIndex].count += 1;
          updatedViolations[reloadIndex].time = new Date().toISOString();
        } else {
          updatedViolations.push({
            type: 'إعادة تحميل الصفحة',
            time: new Date().toISOString(),
            count: 1
          });
        }
        setViolations(updatedViolations);
        const newScore = computeTrustScore(updatedViolations);
        setReliabilityIndex(newScore);
        sessionStorage.setItem(`violations_${activeSession.sessionId}`, JSON.stringify(updatedViolations));
        sessionStorage.setItem(`reliability_${activeSession.sessionId}`, newScore.toString());
        
        // Push notification immediately
        syncMonitoringStatus('يجيب حالياً', updatedViolations, newScore);
      } else if (!savedName) {
        sessionStorage.setItem(`reloaded_${activeSession.sessionId}`, 'false');
      }
    }
  }, [activeSession]);

  // Event-first presence sync (step changes + low-frequency 45s fallback heartbeat to conserve Firestore quota)
  useEffect(() => {
    if (!monitoringActive || !activeSession || !activeSession.supervisedMode) return;
    syncMonitoringStatus('يجيب حالياً');

    const HEARTBEAT_FALLBACK_MS = 45000;
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') {
        syncMonitoringStatus('يجيب حالياً');
      }
    }, HEARTBEAT_FALLBACK_MS);

    return () => clearInterval(interval);
  }, [monitoringActive, activeSession, studentName, step]);

  const supportsFullscreen = typeof document !== 'undefined' && !!(
    document.documentElement.requestFullscreen ||
    (document.documentElement as any).webkitRequestFullscreen ||
    (document.documentElement as any).msRequestFullscreen ||
    (document.documentElement as any).mozRequestFullScreen
  );

  const isMobileDevice = typeof window !== 'undefined' && (
    /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ||
    ('ontouchstart' in window) ||
    (navigator.maxTouchPoints > 0)
  );

  const isFullscreenEnforced = supportsFullscreen && !isMobileDevice;
  const isFormLocked = Boolean(activeSession && !activeSession.isFrozen && !urlSessionInvalid && !result);

  const [formLockNotice, setFormLockNotice] = useState<string | null>(null);
  const formLockNoticeTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const showFormLockNotice = React.useCallback((message = 'وضع الاستمارة مقيد حالياً، لا يمكن الرجوع أو المغادرة إلا بعد إكمال الإجابات وإرسالها.') => {
    setFormLockNotice(message);
    if (formLockNoticeTimerRef.current) clearTimeout(formLockNoticeTimerRef.current);
    formLockNoticeTimerRef.current = setTimeout(() => {
      setFormLockNotice(null);
    }, 5500);
  }, []);

  const getFullscreenElement = () =>
    typeof document !== 'undefined'
      ? document.fullscreenElement ||
        (document as any).webkitFullscreenElement ||
        (document as any).mozFullScreenElement ||
        (document as any).msFullscreenElement ||
        null
      : null;

  const tryEnterFullscreen = React.useCallback(async () => {
    if (!isFullscreenEnforced || typeof document === 'undefined') return false;
    if (getFullscreenElement()) {
      setIsFullscreenActive(true);
      setFullscreenUnsupportedNote(false);
      return true;
    }
    try {
      const el = document.documentElement as any;
      if (el.requestFullscreen) {
        await el.requestFullscreen();
      } else if (el.webkitRequestFullscreen) {
        await el.webkitRequestFullscreen();
      } else if (el.mozRequestFullScreen) {
        await el.mozRequestFullScreen();
      } else if (el.msRequestFullscreen) {
        await el.msRequestFullscreen();
      } else {
        setFullscreenUnsupportedNote(true);
        return false;
      }
      setIsFullscreenActive(true);
      setFullscreenUnsupportedNote(false);
      return true;
    } catch {
      setFullscreenUnsupportedNote(true);
      return false;
    }
  }, [isFullscreenEnforced]);

  const tryExitFullscreen = React.useCallback(async () => {
    if (typeof document === 'undefined' || !getFullscreenElement()) {
      setIsFullscreenActive(false);
      return;
    }
    try {
      const doc = document as any;
      if (doc.exitFullscreen) {
        await doc.exitFullscreen();
      } else if (doc.webkitExitFullscreen) {
        await doc.webkitExitFullscreen();
      } else if (doc.mozCancelFullScreen) {
        await doc.mozCancelFullScreen();
      } else if (doc.msExitFullscreen) {
        await doc.msExitFullscreen();
      }
    } catch {
      // ignore exit errors
    } finally {
      setIsFullscreenActive(false);
    }
  }, []);

  // Notify root app shell whenever expanded locked form mode starts or finishes
  useEffect(() => {
    onLockStateChange?.(isFormLocked);
  }, [isFormLocked, onLockStateChange]);

  useEffect(() => {
    return () => {
      onLockStateChange?.(false);
    };
  }, [onLockStateChange]);

  // Keep fullscreen state synchronized during any locked session (even non-supervised)
  useEffect(() => {
    if (!isFormLocked || !isFullscreenEnforced) return;
    const syncFullscreenState = () => {
      setIsFullscreenActive(Boolean(getFullscreenElement()));
    };
    syncFullscreenState();
    document.addEventListener('fullscreenchange', syncFullscreenState);
    document.addEventListener('webkitfullscreenchange', syncFullscreenState);
    document.addEventListener('mozfullscreenchange', syncFullscreenState);
    document.addEventListener('MSFullscreenChange', syncFullscreenState);
    return () => {
      document.removeEventListener('fullscreenchange', syncFullscreenState);
      document.removeEventListener('webkitfullscreenchange', syncFullscreenState);
      document.removeEventListener('mozfullscreenchange', syncFullscreenState);
      document.removeEventListener('MSFullscreenChange', syncFullscreenState);
    };
  }, [isFormLocked, isFullscreenEnforced]);

  // Attempt automatic fullscreen entry immediately when a locked form becomes active
  useEffect(() => {
    if (isFormLocked && isFullscreenEnforced && !isFullscreenActive && !showAgreementModal) {
      tryEnterFullscreen();
    }
  }, [isFormLocked, isFullscreenEnforced, isFullscreenActive, showAgreementModal, tryEnterFullscreen]);

  // Exit fullscreen automatically once submission completes (direct or offline queue flush)
  useEffect(() => {
    if (result) {
      setFormLockNotice(null);
      tryExitFullscreen();
    }
  }, [result, tryExitFullscreen]);

  // Lock browser back/forward navigation & tab close while the form is active and unsubmitted
  useEffect(() => {
    if (!isFormLocked || !activeSession) return;

    const lockedUrl = window.location.href;
    try {
      window.history.pushState(
        { philoscanFormLocked: true, sessionId: activeSession.sessionId },
        '',
        lockedUrl
      );
    } catch {
      // ignore history errors
    }

    const handleLockedPopState = () => {
      try {
        window.history.pushState(
          { philoscanFormLocked: true, sessionId: activeSession.sessionId },
          '',
          lockedUrl
        );
      } catch {
        // ignore
      }
      showFormLockNotice();
    };

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };

    window.addEventListener('popstate', handleLockedPopState);
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      window.removeEventListener('popstate', handleLockedPopState);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [isFormLocked, activeSession?.sessionId, showFormLockNotice]);

  // Restore session-saved violations & persistent monotonic seq upon reload
  useEffect(() => {
    if (!activeSession) return;
    const sid = activeSession.sessionId;
    const savedSeq = Number(localStorage.getItem(`philoscan_vseq_${sid}`) || '0');
    if (Number.isFinite(savedSeq) && savedSeq > 0) {
      violationSeqRef.current = Math.min(MAX_VIOLATION_EVENTS_PER_SESSION, Math.round(savedSeq));
      integrityDeduplicatorRef.current.reset(violationSeqRef.current);
    } else {
      violationSeqRef.current = 0;
      integrityDeduplicatorRef.current.reset(0);
    }

    const savedTimelineStr = localStorage.getItem(`philoscan_timeline_${sid}`);
    if (savedTimelineStr) {
      try {
        const parsedTl = JSON.parse(savedTimelineStr);
        if (Array.isArray(parsedTl)) {
          integrityTimelineRef.current = parsedTl.slice(0, MAX_VIOLATION_EVENTS_PER_SESSION);
        }
      } catch {
        integrityTimelineRef.current = [];
      }
    } else {
      integrityTimelineRef.current = [];
    }

    const savedViolations = sessionStorage.getItem(`violations_${sid}`);
    if (savedViolations) {
      try {
        setViolations(JSON.parse(savedViolations));
      } catch {
        // ignore
      }
    }
  }, [activeSession?.sessionId]);

  const recordIntegrityAttempt = React.useCallback(
    (
      rawLabel: string,
      options?: {
        eventType?: ViolationEventType;
        fieldHint?: string;
        penaltyDuration?: number;
        allowOutsideSupervised?: boolean;
      }
    ) => {
      if (!activeSession) return;
      const isSupervised = Boolean(activeSession.supervisedMode && monitoringActive && studentName.trim());
      if (!options?.allowOutsideSupervised && !isSupervised) return;

      const resolvedType = options?.eventType || mapRawArabicViolationToType(rawLabel);
      if (!integrityDeduplicatorRef.current.shouldRecord(resolvedType)) {
        return;
      }

      const meta = getViolationEventMeta(resolvedType, rawLabel);
      const nowIso = new Date().toISOString();
      const sid = activeSession.sessionId;

      let assignedSeq: number | null = null;
      if (violationSeqRef.current < MAX_VIOLATION_EVENTS_PER_SESSION) {
        violationSeqRef.current += 1;
        assignedSeq = violationSeqRef.current;
        try {
          localStorage.setItem(`philoscan_vseq_${sid}`, String(assignedSeq));
        } catch {
          // ignore
        }
      }

      const timelineEntry: IntegrityTimelineEntry = {
        eventId: assignedSeq ? `local_${sid}_${assignedSeq}` : `local_${sid}_${Date.now()}`,
        ...(assignedSeq ? { seq: assignedSeq } : {}),
        type: resolvedType,
        category: meta.category,
        status: meta.status,
        outcome: meta.outcome,
        summary: meta.summary,
        ...(options?.fieldHint ? { fieldHint: options.fieldHint } : {}),
        clientOccurredAt: nowIso,
        count: 1,
      };
      integrityTimelineRef.current = [
        ...integrityTimelineRef.current,
        timelineEntry,
      ].slice(0, MAX_VIOLATION_EVENTS_PER_SESSION);
      try {
        localStorage.setItem(`philoscan_timeline_${sid}`, JSON.stringify(integrityTimelineRef.current));
      } catch {
        // ignore
      }

      setViolations((prev) => {
        const updated = [...prev];
        const idx = updated.findIndex((v) => v.type === rawLabel);
        if (idx > -1) {
          updated[idx] = {
            ...updated[idx],
            count: updated[idx].count + 1,
            time: nowIso,
            eventType: resolvedType,
            category: meta.category,
            status: meta.status,
            outcome: meta.outcome,
            ...(options?.penaltyDuration !== undefined
              ? { duration: (updated[idx].duration || 0) + options.penaltyDuration }
              : {}),
          };
        } else {
          updated.push({
            type: rawLabel,
            eventType: resolvedType,
            category: meta.category,
            status: meta.status,
            outcome: meta.outcome,
            ...(options?.fieldHint ? { fieldHint: options.fieldHint } : {}),
            time: nowIso,
            count: 1,
            duration: options?.penaltyDuration !== undefined ? options.penaltyDuration : 0,
          });
        }

        const newScore = isSupervised ? computeTrustScore(updated) : reliabilityRef.current;
        if (isSupervised) {
          reliabilityRef.current = newScore;
          setReliabilityIndex(newScore);
          sessionStorage.setItem(`reliability_${sid}`, newScore.toString());
          syncMonitoringStatus('يجيب حالياً', updated, newScore);
        }
        sessionStorage.setItem(`violations_${sid}`, JSON.stringify(updated));
        return updated;
      });

      if (assignedSeq) {
        persistStructuredEvent(sid, assignedSeq, resolvedType, options?.fieldHint, rawLabel).catch(() => {});
      }

      if (meta.category === 'paste') {
        showGentlePasteNotice();
      }

      if (isSupervised) {
        const arabicRules: Record<string, string> = {
          'مغادرة الصفحة أو تغيير التبويب': 'تسجيل مغادرة الصفحة أو الانتقال بين التبويبات',
          'الخروج من وضع ملء الشاشة': 'الخروج من وضع ملء الشاشة الكاملة للمتصفح',
          'محاولة نسخ النصوص': 'محاولة نسخ النصوص والأسئلة لغرض الاستعانة الخارجية',
          'محاولة لصق النصوص': 'تم منع محاولة لصق نص داخل حقل الإجابة',
          'محاولة فتح أدوات المطور (F12)': 'محاولة استغلال أدوات المطور والبرمجة بالمتصفح',
          'محاولة اختراق أدوات المطور (shortcuts)': 'محاولة استخدام اختصارات لوحة المفاتيح لفتح كود البرمجة',
          'محاولة نقر الفأرة الأيمن (Inspect Element)': 'محاولة النقر الأيمن بالفأرة',
          'تصغير نافذة المتصفح بشكل مفرط': 'وضع تصغير المتصفح لمستوى غير طبيعي',
          'فترات توقف طويلة بشكل غير طبيعي': 'فترة خمول وتوقف عن العمل دامت طويلاً',
          'خروج مؤشر الفأرة من حدود نافذة الاختبار': 'خروج مؤشر الفأرة من حدود نافذة الاختبار',
          'محاولة استخدام اختصارات لوحة المفاتيح المحظورة': 'محاولة استخدام اختصارات محظورة',
        };
        const prettyType = arabicRules[rawLabel] || meta.summary;
        setAlertMessage(`ملاحظة استرشادية: تم رصد [${prettyType}]. يرجى الحفاظ على التركيز وتقديم تعبيرك الفلسفي الشخصي.`);
        setIsAlertVisible(true);
      }
    },
    [activeSession, monitoringActive, studentName, persistStructuredEvent, showGentlePasteNotice]
  );

  const addViolation = React.useCallback(
    (type: string, penaltyDuration?: number) => {
      recordIntegrityAttempt(type, { penaltyDuration, allowOutsideSupervised: false });
    },
    [recordIntegrityAttempt]
  );

  const handleAnswerPasteBlocked = React.useCallback(
    (attempt: BlockedAttemptPayload) => {
      const labelMap: Record<string, string> = {
        paste_attempt: 'محاولة لصق النصوص',
        paste_shortcut: 'محاولة استخدام اختصار اللصق (Ctrl+V / Cmd+V / Shift+Insert)',
        paste_context_menu: 'محاولة فتح القائمة السياقية داخل حقل الإجابة',
        drag_drop_attempt: 'محاولة سحب وإفلات نص داخل حقل الإجابة',
      };
      recordIntegrityAttempt(labelMap[attempt.type] || 'محاولة لصق النصوص', {
        eventType: attempt.type,
        fieldHint: attempt.fieldHint,
        allowOutsideSupervised: true,
      });
    },
    [recordIntegrityAttempt]
  );

  // Main Event Listeners Hook
  useEffect(() => {
    if (!monitoringActive || !activeSession || !activeSession.supervisedMode || !studentName) return;

    let blurStart = Date.now();
    let isCurrentlyBlurObj = false;

    // 1. Tab Focus & Blur
    const handleBlur = () => {
      if (!isCurrentlyBlurObj) {
        isCurrentlyBlurObj = true;
        blurStart = Date.now();
        addViolation('مغادرة الصفحة أو تغيير التبويب');
        syncMonitoringStatus('غادر الصفحة');
      }
    };

    const handleFocus = () => {
      if (isCurrentlyBlurObj) {
        isCurrentlyBlurObj = false;
        const dur = Math.round((Date.now() - blurStart) / 1000);
        setViolations(prev => {
          const updated = [...prev];
          const idx = updated.findIndex(v => v.type === 'مغادرة الصفحة أو تغيير التبويب');
          if (idx > -1) {
            updated[idx].duration = (updated[idx].duration || 0) + dur;
          }
          sessionStorage.setItem(`violations_${activeSession.sessionId}`, JSON.stringify(updated));
          syncMonitoringStatus('يجيب حالياً', updated, reliabilityRef.current);
          return updated;
        });
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handleBlur();
      } else {
        handleFocus();
      }
    };

    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    // 1.1 Mouse pointer Leaving Window boundaries
    const handleMouseLeave = () => {
      if (!isMobileDevice) {
        addViolation('خروج مؤشر الفأرة من حدود نافذة الاختبار');
      }
    };
    document.addEventListener('mouseleave', handleMouseLeave);

    // 2. Fullscreen Exit
    const handleFullscreenChange = () => {
      if (!isFullscreenEnforced) return;
      const isFull = !!(
        document.fullscreenElement ||
        (document as any).webkitFullscreenElement ||
        (document as any).mozFullScreenElement ||
        (document as any).msFullscreenElement
      );
      if (!isFull) {
        addViolation('الخروج من وضع ملء الشاشة');
        setIsFullscreenActive(false);
      } else {
        setIsFullscreenActive(true);
      }
    };
    if (isFullscreenEnforced) {
      document.addEventListener('fullscreenchange', handleFullscreenChange);
      document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
      document.addEventListener('mozfullscreenchange', handleFullscreenChange);
      document.addEventListener('MSFullscreenChange', handleFullscreenChange);
    }

    // 3. Copy & Paste Protection
    const handleCopy = (e: ClipboardEvent) => {
      e.preventDefault();
      addViolation('محاولة نسخ النصوص');
    };

    const handlePaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
      addViolation('محاولة لصق النصوص');
    };

    document.addEventListener('copy', handleCopy);
    document.addEventListener('paste', handlePaste);

    // 4. Keyboard DevTools blocker & Prohibited shortcuts
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.keyCode === 123 || e.key === 'F12') {
        e.preventDefault();
        addViolation('محاولة فتح أدوات المطور (F12)');
        return;
      }
      if (e.ctrlKey && e.shiftKey && ['I', 'J', 'C', 'K'].includes(e.key.toUpperCase())) {
        e.preventDefault();
        addViolation('محاولة اختراق أدوات المطور (shortcuts)');
        return;
      }
      if (e.metaKey && e.altKey && e.key.toUpperCase() === 'I') {
        e.preventDefault();
        addViolation('محاولة اختراق أدوات المطور (shortcuts)');
        return;
      }

      if (e.defaultPrevented) return;

      if (isPasteShortcutKey(e)) {
        e.preventDefault();
        addViolation('محاولة استخدام اختصار اللصق (Ctrl+V / Cmd+V / Shift+Insert)');
        return;
      }

      // Prohibited Keyboard operations (Copy, cut, select all, print, save, search)
      const isCmdOrCtrl = e.ctrlKey || e.metaKey;
      if (isCmdOrCtrl && ['C', 'X', 'A', 'P', 'S', 'F'].includes(e.key.toUpperCase())) {
        e.preventDefault();
        addViolation('محاولة استخدام اختصارات لوحة المفاتيح المحظورة');
      }
    };
    document.addEventListener('keydown', handleKeyDown);

    // 5. Right Click Menu block
    const handleContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
      addViolation('محاولة نقر الفأرة الأيمن (Inspect Element)');
    };
    document.addEventListener('contextmenu', handleContextMenu);

    // 6. Resize window check
    let rsizeTimeout: any = null;
    const handleResize = () => {
      if (isMobileDevice) return; // Completely ignore resize on mobile
      if (rsizeTimeout) clearTimeout(rsizeTimeout);
      rsizeTimeout = setTimeout(() => {
        if (window.outerWidth < 768 || window.outerHeight < 560) {
          addViolation('تصغير نافذة المتصفح بشكل مفرط');
        }
      }, 600);
    };
    window.addEventListener('resize', handleResize);

    // 7. Inactivity Detection (45 seconds)
    let lastInteract = Date.now();
    let isInactiveActive = false;

    const resetInteract = () => {
      lastInteract = Date.now();
      if (isInactiveActive) {
        isInactiveActive = false;
        syncMonitoringStatus('يجيب حالياً');
      }
    };

    document.addEventListener('mousemove', resetInteract);
    document.addEventListener('keydown', resetInteract);
    document.addEventListener('click', resetInteract);
    document.addEventListener('scroll', resetInteract);

    const checkInactivity = setInterval(() => {
      const offlineSince = Date.now() - lastInteract;
      if (offlineSince > 45050 && !isInactiveActive) {
        isInactiveActive = true;
        addViolation('فترات توقف طويلة بشكل غير طبيعي');
        syncMonitoringStatus('متوقف مؤقتاً');
      }
    }, 2500);

    return () => {
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      document.removeEventListener('mouseleave', handleMouseLeave);
      if (isFullscreenEnforced) {
        document.removeEventListener('fullscreenchange', handleFullscreenChange);
        document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
        document.removeEventListener('mozfullscreenchange', handleFullscreenChange);
        document.removeEventListener('MSFullscreenChange', handleFullscreenChange);
      }
      document.removeEventListener('copy', handleCopy);
      document.removeEventListener('paste', handlePaste);
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('contextmenu', handleContextMenu);
      window.removeEventListener('resize', handleResize);
      document.removeEventListener('mousemove', resetInteract);
      document.removeEventListener('keydown', resetInteract);
      document.removeEventListener('click', resetInteract);
      document.removeEventListener('scroll', resetInteract);
      clearInterval(checkInactivity);
      if (rsizeTimeout) clearTimeout(rsizeTimeout);
    };
  }, [monitoringActive, activeSession, studentName, reliabilityIndex, addViolation]);
  // --- END PROCTORING AND TRACKING STATES & LISTENERS ---

  // Restore student progress (name, answers, customAnswers, step) upon session change/refresh
  useEffect(() => {
    if (activeSession) {
      const sessionId = activeSession.sessionId;
      const savedName = localStorage.getItem(`philoscan_name_${sessionId}`);
      const savedAnswersStr = localStorage.getItem(`philoscan_answers_${sessionId}`);
      const savedCustomAnswersStr = localStorage.getItem(`philoscan_custom_answers_${sessionId}`);
      const savedStepStr = localStorage.getItem(`philoscan_step_${sessionId}`);

      if (savedName) {
        setStudentName(savedName);
      }
      if (savedAnswersStr) {
        try {
          const parsed = JSON.parse(savedAnswersStr);
          setAnswers(prev => ({ ...prev, ...parsed }));
        } catch (e) {
          console.warn('Error parsing saved answers:', e);
        }
      }
      if (savedCustomAnswersStr) {
        try {
          const parsed = JSON.parse(savedCustomAnswersStr);
          setCustomAnswers(parsed);
        } catch (e) {
          console.warn('Error parsing saved custom answers:', e);
        }
      }
      if (savedStepStr) {
        const parsedStep = parseInt(savedStepStr, 10);
        if (!isNaN(parsedStep) && parsedStep >= 0 && parsedStep <= 6) {
          setStep(parsedStep);
        }
      }
      setIsRestoredProgress(true);
      if (savedAnswersStr || savedName || savedCustomAnswersStr) {
        setAutoSaveStatus('saved');
      }
    } else {
      setIsRestoredProgress(false);
      setAutoSaveStatus(null);
    }
  }, [activeSession]);

  // Auto-save progress on changes
  useEffect(() => {
    if (!activeSession || !isRestoredProgress) return;

    // Check if name and answers are completely empty to avoid saving blank slates on reset / initialization
    const isAnswersEmpty = Object.values(answers).every(v => v === '' || (Array.isArray(v) && v.length === 0) || v === 3);
    const isCustomAnswersEmpty = Object.keys(customAnswers).length === 0;
    if (!studentName.trim() && isAnswersEmpty && isCustomAnswersEmpty && step === 0) {
      setAutoSaveStatus(null);
      return;
    }

    setAutoSaveStatus('saving');
    const sessionId = activeSession.sessionId;

    const delayTimer = setTimeout(() => {
      localStorage.setItem(`philoscan_name_${sessionId}`, studentName.trim());
      localStorage.setItem(`philoscan_answers_${sessionId}`, JSON.stringify(answers));
      localStorage.setItem(`philoscan_custom_answers_${sessionId}`, JSON.stringify(customAnswers));
      localStorage.setItem(`philoscan_step_${sessionId}`, step.toString());
      setAutoSaveStatus('saved');
    }, 600); // 600ms debounce to avoid excessive local storage writes

    return () => clearTimeout(delayTimer);
  }, [activeSession, isRestoredProgress, studentName, answers, customAnswers, step]);

  // DUPLICATE MULTI-TAB PREVENTION FOR SUPERVISED MODE
  useEffect(() => {
    if (!activeSession || !studentName.trim() || !activeSession.supervisedMode) return;
    const sessionId = activeSession.sessionId;
    const cleanName = studentName.trim();
    
    try {
      const channel = new BroadcastChannel(`philoscan_tab_lock_${sessionId}_${cleanName}`);
      
      // Ping others to see if this student already was active in another tab
      channel.postMessage({ type: 'PING_STUDENT', tabId, sender: cleanName });
      
      channel.onmessage = (event) => {
        if (event.data && event.data.tabId !== tabId) {
          if (event.data.type === 'PING_STUDENT') {
            // Reply back to let them know we are alive and they are duplicates
            channel.postMessage({ type: 'PONG_STUDENT', tabId, sender: cleanName });
          } else if (event.data.type === 'PONG_STUDENT') {
            // Found sibling active tab under the exact same name for this class!
            setIsMultiTabDetected(true);
            setViolations(prev => {
              const updated = [...prev];
              const type = 'الاشتباه في تشغيل علامات تبويب متعددة لنفس الجلسة';
              const idx = updated.findIndex(v => v.type === type);
              if (idx > -1) {
                updated[idx].count += 1;
              } else {
                updated.push({
                  type,
                  time: new Date().toISOString(),
                  count: 1
                });
              }
              const newScore = computeTrustScore(updated);
              setReliabilityIndex(newScore);
              sessionStorage.setItem(`violations_${sessionId}`, JSON.stringify(updated));
              sessionStorage.setItem(`reliability_${sessionId}`, newScore.toString());
              syncMonitoringStatus('يجيب حالياً (علامات تبويب متعددة)', updated, newScore);
              return updated;
            });
          }
        }
      };
      
      return () => {
        channel.close();
      };
    } catch (err) {
      console.warn('BroadcastChannel not supported in this browser environment', err);
    }
  }, [activeSession, studentName, tabId]);

  // Load session info on initialization and keep state synced with URL/route prop changes
  useEffect(() => {
    if (currentSessionId) {
      const normalized = normalizeSessionCodeInput(currentSessionId);
      setSessionIdInput(normalized || currentSessionId);
      loadSessionDetails(normalized || currentSessionId, true);
    } else {
      setUrlSessionInvalid(false);
      setSessionError(null);
      setSessionLoading(false);
      setActiveSession(null);
      setSessionIdInput('');
    }
  }, [currentSessionId]);

  const loadSessionDetails = async (code: string, isFromUrl: boolean = false) => {
    setSessionLoading(true);
    setSessionError(null);
    try {
      const candidates = buildSessionCodeCandidates(code);
      if (candidates.length === 0) {
        throw new Error('يرجى إدخال رمز الجلسة لحضور التشخيص.');
      }
      resolveActiveStudentIdentity().catch(() => null);

      const lookupResult = await resolveStudentSessionLookup(code);
      if (lookupResult.ok && lookupResult.session) {
        if (lookupResult.session.isFrozen) {
          tryExitFullscreen();
        }
        setSessionIdInput(lookupResult.session.sessionId);
        setActiveSession(lookupResult.session);
        setUrlSessionInvalid(false);
        return;
      }

      throw new Error(
        lookupResult.userMessage || getStudentSessionLookupErrorMessage(lookupResult.errorCode)
      );
    } catch (err: any) {
      tryExitFullscreen();
      setSessionError(err.message || getStudentSessionLookupErrorMessage());
      setActiveSession(null);
      if (isFromUrl) {
        setUrlSessionInvalid(true);
      }
    } finally {
      setSessionLoading(false);
    }
  };

  const handleTextChange = (field: keyof StudentAnswers, value: string) => {
    setAnswers(prev => ({ ...prev, [field]: value }));
  };

  const handleNumberChange = (field: keyof StudentAnswers, value: number) => {
    setAnswers(prev => ({ ...prev, [field]: value }));
  };

  const handleSelectChange = (field: keyof StudentAnswers, value: string) => {
    setAnswers(prev => ({ ...prev, [field]: value }));
  };

  const handleToggleQuestion = (question: string) => {
    setAnswers(prev => {
      const selected = prev.selectedPhilosophicalQuestions.includes(question)
        ? prev.selectedPhilosophicalQuestions.filter(q => q !== question)
        : [...prev.selectedPhilosophicalQuestions, question];
      return { ...prev, selectedPhilosophicalQuestions: selected };
    });
  };

  const customQuestions = activeSession?.questions?.filter((q: any) =>
    q && (q.isCustom || !String(q.id || '').match(/^(p|ct|arg|val|read|rel|kt|dc)-\d+$/))
  ) || [];
  const maxStep = customQuestions.length > 0 ? 6 : 5;

  const simulatorQuestions: FormQuestion[] = useMemo(() => {
    const standardQuestions: FormQuestion[] = [
      {
        id: 'philosophyMeaning',
        type: 'long',
        label: 'ما معنى الفلسفة بالنسبة لك؟ (عبّر بحُرية تامة)',
        dimension: 'التصور الأولي',
        weight: 4,
        required: true,
      },
      {
        id: 'sourceOfIdea',
        type: 'single',
        label: 'كيف تشكلت لديك هذه الفكرة المسبقة؟',
        options: ['المدرسة', 'الإنترنت', 'المحيط الاجتماعي', 'لا فكرة مسبقة'],
        dimension: 'التصور الأولي',
        weight: 3,
        required: true,
      },
      {
        id: 'feelingWhenHearing',
        type: 'single',
        label: 'عند سماع كلمة "الفلسفة"، بماذا تشعر في الغالب؟',
        options: ['فضول', 'خوف', 'صعوبة', 'حياد', 'إعجاب'],
        dimension: 'البعد الوجداني',
        weight: 4,
        required: true,
      },
      {
        id: 'feelingJustification',
        type: 'long',
        label: 'علّل برأيك الشخصي سبب اختيارك لهذا الشعور:',
        dimension: 'البعد الوجداني',
        weight: 4,
        required: true,
      },
      {
        id: 'reactionToFreedomQuestion',
        type: 'single',
        label: 'عند مواجهة سؤال كبير مثل: "ما معنى الحرية؟"، كيف يتفاعل ذهنك؟',
        options: ['أفكر في أمثلة من الواقع', 'أبحث عن جواب جاهز', 'أعتبره صعباً', 'أطلب المساعدة'],
        dimension: 'التفكير النقدي',
        weight: 4,
        required: true,
      },
      {
        id: 'selectedPhilosophicalQuestions',
        type: 'multi',
        label: 'برأيك، أي الأسئلة التالية تعتبر سؤالاً فلسفياً؟ (يمكنك اختيار أكثر من سؤال)',
        options: ['لماذا نعيش؟', 'كيف تعمل السيارة؟', 'هل الخير موجود؟', 'ما أكبر عدد؟'],
        dimension: 'التفكير النقدي',
        weight: 4,
        required: true,
      },
      {
        id: 'valueRating',
        type: 'scale',
        label: 'ما مدى موافقتك على القول: "الفلسفة تساعد على فهم الذات والعالم"؟',
        dimension: 'تقييم عام',
        weight: 3,
        required: true,
      },
      {
        id: 'philosophyPrimaryGoal',
        type: 'single',
        label: 'برأيك الخاص، ما هو الهدف الأسمى والأساسي للفلسفة؟',
        options: ['النجاح الدراسي', 'تعلم التفكير', 'حفظ المعلومات', 'النقاش'],
        dimension: 'تقييم عام',
        weight: 4,
        required: true,
      },
      {
        id: 'debateReaction',
        type: 'single',
        label: 'خلال مناقشة حول موضوع شائك ليس له جواب نهائي واحد ووحيد:',
        options: ['أشارك برأيي', 'أستمع فقط', 'أتوتر', 'أرفض المشاركة'],
        dimension: 'الاستعداد للمناقشة',
        weight: 4,
        required: true,
      },
      {
        id: 'expectSuccess',
        type: 'long',
        label: 'هل تتوقع النجاح الحقيقي في دراسة الفلسفة هذا العام؟ ولماذا؟',
        dimension: 'الاستعداد للمناقشة',
        weight: 4,
        required: true,
      },
    ];

    if (customQuestions.length === 0) {
      return standardQuestions;
    }

    const existingIds = new Set(standardQuestions.map((q) => q.id));
    const uniqueCustom = customQuestions.filter((q: FormQuestion) => !existingIds.has(q.id));
    return [...standardQuestions, ...uniqueCustom];
  }, [customQuestions]);

  const simulatorInitialAnswers = useMemo(() => {
    return {
      ...answers,
      ...customAnswers,
    };
  }, [answers, customAnswers]);

  const nextStep = () => {
    if (step === 0 && !studentName.trim()) {
      setError('يرجى كتابة اسمك الثلاثي للمتابعة.');
      return;
    }

    if (step === 0 && activeSession?.supervisedMode && !monitoringActive) {
      setShowAgreementModal(true);
      return;
    }

    if (step === 1) {
      if (!answers.philosophyMeaning.trim() || !answers.sourceOfIdea) {
        setError('يرجى ملء جميع تساؤلات هذا المحور.');
        return;
      }
    }
    if (step === 2) {
      if (!answers.feelingWhenHearing || !answers.feelingJustification.trim()) {
        setError('يرجى اختيار شعورك مع تدوين التعليل المناسب.');
        return;
      }
    }
    if (step === 3) {
      if (!answers.reactionToFreedomQuestion || answers.selectedPhilosophicalQuestions.length === 0) {
        setError('يرجى اختيار طريقة تفكيرك على الأقل وسؤال واحد تفضله.');
        return;
      }
    }
    if (step === 4) {
      if (!answers.philosophyPrimaryGoal) {
        setError('يرجى تحديد غايتك المفضلة من الفلسفة.');
        return;
      }
    }
    if (step === 5) {
      if (!answers.debateReaction || !answers.expectSuccess.trim()) {
        setError('يرجى اختيار رد فعلك في النقاش وموقفك من توقع النجاح لمتابعة التحليل.');
        return;
      }
    }
    if (step === 6) {
      const unanswered = customQuestions.find((q: FormQuestion) => {
        if (q.required === false) return false;
        if (q.type === 'scale' || q.type === 'order') return false;
        return !isQuestionAnswered(q, customAnswers[q.id]);
      });
      if (unanswered) {
        setError(`يرجى الإجابة عن السؤال الإلزامي: "${unanswered.label}"`);
        return;
      }
    }

    setError(null);
    if (isFormLocked && !isFullscreenActive && !monitoringActive) {
      tryEnterFullscreen();
    }
    if (step < maxStep) {
      setStep(prev => prev + 1);
      requestAnimationFrame(() => {
        formCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    } else {
      if (isSubmittingRef.current || loading) return;
      handleSubmit();
    }
  };

  const prevStep = () => {
    setError(null);
    if (step > 0) {
      setStep(prev => prev - 1);
      requestAnimationFrame(() => {
        formCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
  };

  const handleAcceptAgreement = async () => {
    setShowAgreementModal(false);
    setError(null);
    
    // Attempt fullscreen
    await tryEnterFullscreen();
    
    sessionStorage.setItem(`studentName_${activeSession?.sessionId}`, studentName.trim());
    sessionStorage.setItem(`reloaded_${activeSession?.sessionId}`, 'false');
    setMonitoringActive(true);
    
    // Send immediate heartbeat marking 'joined' without blocking progression
    try {
      const hbHeaders = await getStudentRequestHeaders(
        { 'Content-Type': 'application/json' },
        activeSession?.sessionId
      );
      await fetch(resolveApiUrl(`/api/sessions/${activeSession?.sessionId}/monitoring/heartbeat`), {
        method: 'POST',
        headers: hbHeaders,
        body: JSON.stringify({
          studentName: studentName.trim(),
          status: 'يجيب حالياً',
          violations: violations,
          reliabilityIndex: reliabilityRef.current
        })
      });
    } catch (hbErr) {
      console.warn('Initial heartbeat failed:', hbErr);
    }

    setStep(1);
  };

  const handleSubmit = async () => {
    if (isSubmittingRef.current) {
      return;
    }
    console.log('[StudentForm:handleSubmit] Starting submission logic...');
    if (!activeSession) {
      console.error('[StudentForm:handleSubmit] Submission aborted: No active session loaded.');
      setError('عذراً، لا يمكن إرسال الاستمارة دون جلسة نشيطة.');
      return;
    }
    isSubmittingRef.current = true;

    // Stop active monitoring triggers and notify server of completion
    if (activeSession.supervisedMode) {
      setMonitoringActive(false);
      // Fire-and-forget final heartbeat so network latency never delays saving student responses
      void (async () => {
        try {
          const finalHbHeaders = await getStudentRequestHeaders(
            { 'Content-Type': 'application/json' },
            activeSession.sessionId
          );
          await fetch(resolveApiUrl(`/api/sessions/${activeSession.sessionId}/monitoring/heartbeat`), {
            method: 'POST',
            headers: finalHbHeaders,
            body: JSON.stringify({
              studentName: studentName.trim(),
              status: 'أنهى الاستمارة',
              violations,
              reliabilityIndex
            })
          });
        } catch (err) {
          console.warn('Silent issue reporting final heartbeat completing session:', err);
        }
      })();
    }

    setLoading(true);
    setError(null);
    setSubmissionStatus('submitting');
    setSubmissionFailureReason(null);

    const normalizedCustomAnswers = { ...customAnswers };
    customQuestions.forEach((q: FormQuestion) => {
      if (q.type === 'scale' && (normalizedCustomAnswers[q.id] === undefined || normalizedCustomAnswers[q.id] === '')) {
        normalizedCustomAnswers[q.id] = 3;
      } else if (q.type === 'order' && !Array.isArray(normalizedCustomAnswers[q.id]) && q.options?.length) {
        normalizedCustomAnswers[q.id] = [...q.options];
      }
    });

    const computedIntegritySummary = computeStudentIntegritySummary(integrityTimelineRef.current);
    const hasIntegrityEvents =
      violations.length > 0 || computedIntegritySummary.totalEvents > 0;

    const clientSubmissionId = 'sub_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    const payload = { 
      studentName: studentName.trim(), 
      answers: {
        ...answers,
        ...normalizedCustomAnswers
      }, 
      sessionId: activeSession.sessionId.trim(),
      clientSubmissionId,
      violations,
      integritySummary: computedIntegritySummary,
      proctoringAdvisory: hasIntegrityEvents,
      reliabilityIndex: activeSession.supervisedMode ? reliabilityRef.current : 100,
      questionLabels: activeSession.questions?.reduce((acc: any, q: any) => {
        if (!q?.id) return acc;
        acc[q.id] = q.label;
        return acc;
      }, {}) || {},
      questionMeta: activeSession.questions?.reduce((acc: any, q: FormQuestion) => {
        if (!q?.id) return acc;
        acc[q.id] = {
          label: q.label,
          dimension: q.dimension,
          weight: q.weight,
          type: q.type,
        };
        return acc;
      }, {}) || {}
    };

    let signedSubmissionForQueue: StudentSubmission | null = null;
    let forceQueueFallback = false;
    const submitEpoch = studentIdentityEpochRef.current;

    try {
      const targetSid = activeSession.sessionId.trim();
      let reqHeaders = await getStudentRequestHeaders(
        {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        targetSid
      );

      // Phase C1.3: For Firestore-backed sessions, require Firebase Anonymous Auth before attempting cloud write.
      if (activeSession.ownerRef && isStudentAnonymousAuthUnavailable()) {
        forceQueueFallback = true;
        throw new Error(
          'المصادقة المجهولة للتلميذ (Firebase Anonymous Auth) غير مفعلة حالياً؛ تم حفظ إجاباتك محلياً كحالة معلقة (cloud_pending) ولم يتم تأكيد الإرسال السحابي.'
        );
      }

      if (!reqHeaders['Authorization']) {
        const sessionIssueErr = getLastStudentSessionError();
        if (sessionIssueErr && (sessionIssueErr.status === 0 || sessionIssueErr.status >= 500)) {
          forceQueueFallback = true;
          throw new Error(sessionIssueErr.message);
        }
        if (sessionIssueErr && sessionIssueErr.status >= 400 && sessionIssueErr.status < 500) {
          const authPrepErr: any = new Error(sessionIssueErr.message);
          authPrepErr.httpStatus = sessionIssueErr.status;
          throw authPrepErr;
        }
        if (activeSession.ownerRef) {
          forceQueueFallback = true;
          throw new Error(
            'تعذر تفعيل جلسة التلميذ المؤمنة لإرسال الاستمارة إلى السحابة؛ تم الاحتفاظ بإجاباتك محلياً لإعادة المحاولة.'
          );
        }
      }

      const requestBody = JSON.stringify({
        ...payload,
        institution: activeSession.institution,
        level: activeSession.level,
        stream: activeSession.stream,
        classNumber: activeSession.classNumber,
        scoringMode: 'instant',
      });

      // Server-hosted/seeded sessions (without Firestore ownerRef) submit directly through /api/student-submit
      if (!activeSession.ownerRef) {
        let serverResp = await fetch(resolveApiUrl('/api/student-submit'), {
          method: 'POST',
          headers: reqHeaders,
          body: requestBody,
        });
        if (serverResp.status === 401) {
          invalidateStudentGuestToken(targetSid);
          reqHeaders = await getStudentRequestHeaders(
            {
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            targetSid,
            { forceRefresh: true }
          );
          serverResp = await fetch(resolveApiUrl('/api/student-submit'), {
            method: 'POST',
            headers: reqHeaders,
            body: requestBody,
          });
        }
        const serverJson = await serverResp.json().catch(() => ({}));
        if (!serverResp.ok || !serverJson?.submission) {
          const apiErr: any = new Error(
            serverJson?.error || 'تعذر تسليم الاستمارة للجلسة الحالية. يرجى إعادة المحاولة.'
          );
          apiErr.httpStatus = serverResp.status;
          throw apiErr;
        }
        recordConfirmedSubmissionReceipt({
          submissionId: String(
            serverJson.submission.id ||
              `${targetSid.toUpperCase()}_${serverJson.submission.studentAuthUid || 'server'}`
          ),
          sessionId: targetSid.toUpperCase(),
          studentAuthUid: String(serverJson.submission.studentAuthUid || 'server'),
          deliveryReceiptId: serverJson.submission.deliveryReceiptId,
          confirmedAt: serverJson.submission.deliveredAt || new Date().toISOString(),
        }).catch(() => {});
        setOfflineSavedBanner(false);
        setSubmissionStatus('synced');
        setSubmissionFailureReason(null);
        setFormLockNotice(null);
        setResult(serverJson.submission);
        setShowSuccessAlert(true);
        void tryExitFullscreen();
        return;
      }

      let response = await fetch(resolveApiUrl('/api/submissions/analyze-public'), {
        method: 'POST',
        headers: reqHeaders,
        body: requestBody,
      });

      if (response.status === 401) {
        invalidateStudentGuestToken(targetSid);
        reqHeaders = await getStudentRequestHeaders(
          {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          targetSid,
          { forceRefresh: true }
        );
        response = await fetch(resolveApiUrl('/api/submissions/analyze-public'), {
          method: 'POST',
          headers: reqHeaders,
          body: requestBody,
        });
      }

      let analyzeJson: any = {};
      try {
        analyzeJson = await response.json();
      } catch (jsonErr: any) {
        if (!response.ok) {
          const parseErr: any = new Error(`فشل في قراءة استجابة الخادم (HTTP ${response.status}). التفاصيل: ${jsonErr.message}`);
          parseErr.httpStatus = response.status;
          throw parseErr;
        }
      }

      if (!response.ok) {
        const sessionIssueErr = getLastStudentSessionError();
        const errorMsg =
          analyzeJson?.error ||
          sessionIssueErr?.message ||
          'فشلت عملية التحليل الموقّع على الخادم.';
        const apiErr: any = new Error(errorMsg);
        apiErr.httpStatus = response.status;
        throw apiErr;
      }

      const roundedReliability =
        typeof payload.reliabilityIndex === 'number' && Number.isFinite(payload.reliabilityIndex)
          ? Math.max(0, Math.min(100, Math.round(payload.reliabilityIndex)))
          : 100;

      const baseFromApi: StudentSubmission = analyzeJson.submission || {
        id: analyzeJson.signedEnvelope?.submissionId || clientSubmissionId,
        studentAuthUid: analyzeJson.studentAuthUid,
        studentName: studentName.trim(),
        sessionId: activeSession.sessionId.trim().toUpperCase(),
        ownerRef: analyzeJson.ownerRef || activeSession.ownerRef,
        answers: payload.answers,
        analysis: analyzeJson.analysis,
        signedEnvelope: analyzeJson.signedEnvelope,
        reliabilityIndex: roundedReliability,
        violations: payload.violations,
        integritySummary: computedIntegritySummary,
        proctoringAdvisory: hasIntegrityEvents,
        deliveryChannel: 'realtime_direct',
        institution: activeSession.institution,
        level: activeSession.level,
        stream: activeSession.stream,
        classNumber: activeSession.classNumber,
        deliveryReceiptId: analyzeJson.deliveryReceiptId,
        deliveredAt: analyzeJson.deliveredAt,
        submittedAt: analyzeJson.deliveredAt || new Date().toISOString(),
      };
      const candidateSubmission: StudentSubmission = {
        ...baseFromApi,
        studentAuthUid: baseFromApi.studentAuthUid || analyzeJson.studentAuthUid,
        violations: payload.violations,
        integritySummary: computedIntegritySummary,
        proctoringAdvisory: hasIntegrityEvents,
        reliabilityIndex: roundedReliability,
      };

      const cloudRes = await createStudentSubmissionInFirestore(candidateSubmission, undefined, {
        allowAlreadyExistsFallback: false,
      });

      if (!cloudRes.ok) {
        if (cloudRes.failureKind === 'cloud_pending') {
          signedSubmissionForQueue = cloudRes.submission;
          forceQueueFallback = true;
          throw new Error(cloudRes.error || 'تعذر الاتصال الفوري بقاعدة البيانات السحابية.');
        }

        signedSubmissionForQueue = cloudRes.submission || candidateSubmission;
        const failureErr: any = new Error(
          formatStudentFailureMessageAr(cloudRes.error, cloudRes.errorCode)
        );
        failureErr.isSubmissionFailed = true;
        failureErr.errorCode = cloudRes.errorCode;
        throw failureErr;
      }

      // Submission persisted cleanly to Firestore -> clear active draft storage immediately
      if (activeSession) {
        localStorage.removeItem(`philoscan_name_${activeSession.sessionId}`);
        localStorage.removeItem(`philoscan_answers_${activeSession.sessionId}`);
        localStorage.removeItem(`philoscan_custom_answers_${activeSession.sessionId}`);
        localStorage.removeItem(`philoscan_step_${activeSession.sessionId}`);
        localStorage.removeItem(`philoscan_vseq_${activeSession.sessionId}`);
        localStorage.removeItem(`philoscan_timeline_${activeSession.sessionId}`);
      }
      sessionStorage.removeItem(`violations_${activeSession.sessionId}`);
      if (activeSession.supervisedMode) {
        sessionStorage.removeItem(`reliability_${activeSession.sessionId}`);
        sessionStorage.removeItem(`studentName_${activeSession.sessionId}`);
        sessionStorage.removeItem(`reloaded_${activeSession.sessionId}`);
      }

      if (submitEpoch !== studentIdentityEpochRef.current) {
        return;
      }
      setOfflineSavedBanner(false);
      setSubmissionStatus('synced');
      setSubmissionFailureReason(null);
      setShowFailureAlert(false);
      setFormLockNotice(null);
      setResult(cloudRes.submission);
      setShowSuccessAlert(true);

      // Run secondary cleanup/telemetry tasks in the background without blocking receipt confirmation
      void flushPendingViolationEventsInFirestore(activeSession.sessionId).catch(() => {});
      void tryExitFullscreen();
      if (activeSession.supervisedMode) {
        void syncStudentPresenceToFirestore(activeSession.sessionId, {
          studentLabel: studentName.trim(),
          status: 'submitted',
          violationCount: violations.reduce((sum, v) => sum + (v.count || 1), 0),
          currentQuestionIndex: maxStep,
        }).catch(() => {});
      }
    } catch (err: any) {
      const httpStatus = Number(err?.httpStatus || 0);
      const isNonRetryableClientError =
        Boolean(err?.isSubmissionFailed) ||
        (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429);
      const isNetworkIssue =
        !isNonRetryableClientError &&
        (forceQueueFallback ||
          (typeof navigator !== 'undefined' && !navigator.onLine) ||
          httpStatus >= 500 ||
          httpStatus === 408 ||
          httpStatus === 429 ||
          err?.name === 'TypeError' ||
          String(err?.message || '').toLowerCase().includes('fetch') ||
          String(err?.message || '').toLowerCase().includes('network') ||
          String(err?.message || '').toLowerCase().includes('offline') ||
          String(err?.message || '').toLowerCase().includes('unavailable'));

      if (isNetworkIssue) {
        await enqueueOfflineSubmission({
          localQueueId: clientSubmissionId,
          sessionId: activeSession.sessionId.trim().toUpperCase(),
          studentName: studentName.trim(),
          status: 'cloud_pending',
          payload: {
            ...payload,
            institution: activeSession.institution,
            level: activeSession.level,
            stream: activeSession.stream,
            classNumber: activeSession.classNumber,
            ...(signedSubmissionForQueue ? { signedSubmission: signedSubmissionForQueue } : {}),
          },
          queuedAt: new Date().toISOString(),
          attempts: 1,
          lastError: err?.message || 'انقطاع الاتصال',
        });
        const updatedQueue = await getPendingOfflineSubmissions();
        setPendingOfflineQueue(updatedQueue);
        setSubmissionStatus('cloud_pending');
        setSubmissionFailureReason(null);
        setShowFailureAlert(false);
        setOfflineSavedBanner(true);
        setError('تعذر الاتصال الفوري بالسحابة (cloud_pending). تم حفظ إجاباتك محلياً في ذاكرة الجهاز (IndexedDB) وسيتم إرسالها لأستاذك عند عودة الاتصال أو عبر زر إعادة المحاولة.');
      } else {
        const failureMsg = err?.message || 'تعذر إرسال الاستمارة إلى السحابة. تم الاحتفاظ بإجاباتك محلياً لتتمكن من إعادة المحاولة.';
        await enqueueOfflineSubmission({
          localQueueId: clientSubmissionId,
          sessionId: activeSession.sessionId.trim().toUpperCase(),
          studentName: studentName.trim(),
          status: 'verification_required',
          errorCode: err?.errorCode || (httpStatus ? `http_${httpStatus}` : 'submission_failed'),
          payload: {
            ...payload,
            institution: activeSession.institution,
            level: activeSession.level,
            stream: activeSession.stream,
            classNumber: activeSession.classNumber,
            ...(signedSubmissionForQueue ? { signedSubmission: signedSubmissionForQueue } : {}),
          },
          queuedAt: new Date().toISOString(),
          attempts: 1,
          lastError: failureMsg,
        });
        const updatedQueue = await getPendingOfflineSubmissions();
        setPendingOfflineQueue(updatedQueue);
        setSubmissionStatus('submission_failed');
        setSubmissionFailureReason(failureMsg);
        setOfflineSavedBanner(false);
        setShowSuccessAlert(false);
        setShowFailureAlert(true);
        setError(failureMsg);
        if (typeof window !== 'undefined') {
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
      }
    } finally {
      isSubmittingRef.current = false;
      setLoading(false);
    }
  };

  const resetForm = async () => {
    const wasSubmitted = Boolean(result);
    const activeSid = activeSession?.sessionId;
    studentIdentityEpochRef.current += 1;
    if (pasteNoticeTimerRef.current) {
      clearTimeout(pasteNoticeTimerRef.current);
      pasteNoticeTimerRef.current = null;
    }

    let pendingWarningMessage: string | null = null;
    if (wasSubmitted && activeSid) {
      const currentIdentity = await resolveActiveStudentIdentity().catch(() => null);
      const currentUid = currentIdentity?.isFirebaseAnon && currentIdentity.uid ? currentIdentity.uid : undefined;
      if (currentUid) {
        const beforePending = await getPendingViolationEvents(activeSid, currentUid).catch(() => []);
        if (beforePending.length > 0) {
          await flushPendingViolationEventsInFirestore(activeSid).catch(() => {});
          const afterPending = await getPendingViolationEvents(activeSid, currentUid).catch(() => []);
          if (afterPending.length > 0) {
            pendingWarningMessage = `تنبيه: بقيت ${afterPending.length} أحداث مراقبة غير مزامَنة محفوظة ومعزولة تحت هوية التلميذ السابق دون حذفها.`;
          }
        }
      } else {
        const unboundPending = await getPendingViolationEvents(activeSid).catch(() => []);
        if (unboundPending.length > 0) {
          pendingWarningMessage = `تنبيه: بقيت ${unboundPending.length} أحداث مراقبة محلية غير مزامَنة محفوظة ومعزولة عن التلميذ التالي.`;
        }
      }
    }

    setIsRestoredProgress(false);
    setAutoSaveStatus(null);
    if (activeSession) {
      localStorage.removeItem(`philoscan_name_${activeSession.sessionId}`);
      localStorage.removeItem(`philoscan_answers_${activeSession.sessionId}`);
      localStorage.removeItem(`philoscan_custom_answers_${activeSession.sessionId}`);
      localStorage.removeItem(`philoscan_step_${activeSession.sessionId}`);
      localStorage.removeItem(`philoscan_vseq_${activeSession.sessionId}`);
      localStorage.removeItem(`philoscan_timeline_${activeSession.sessionId}`);
      sessionStorage.removeItem(`violations_${activeSession.sessionId}`);
    }
    if (activeSession?.supervisedMode) {
      sessionStorage.removeItem(`reliability_${activeSession.sessionId}`);
      sessionStorage.removeItem(`studentName_${activeSession.sessionId}`);
      sessionStorage.removeItem(`reloaded_${activeSession.sessionId}`);
    }
    if (wasSubmitted) {
      await rotateStudentSubmissionIdentityAfterCompletion().catch(() => {});
    }

    setStudentName('');
    setCustomAnswers({});
    setAnswers({
      philosophyMeaning: '',
      sourceOfIdea: '',
      feelingWhenHearing: '',
      feelingJustification: '',
      reactionToFreedomQuestion: '',
      selectedPhilosophicalQuestions: [],
      valueRating: 3,
      philosophyPrimaryGoal: '',
      debateReaction: '',
      expectSuccess: ''
    });
    setStep(0);
    setResult(null);
    setError(pendingWarningMessage);
    setSubmissionStatus('idle');
    setSubmissionFailureReason(null);
    setOfflineSavedBanner(false);
    setShowSuccessAlert(false);
    setShowFailureAlert(false);
    setViolations([]);
    integrityTimelineRef.current = [];
    violationSeqRef.current = 0;
    integrityDeduplicatorRef.current.reset(0);
    setPasteGuardNotice(null);
    reliabilityRef.current = 100;
    setReliabilityIndex(100);
    setMonitoringActive(false);
  };

  const getThemeColors = (cls: string) => {
    switch (cls) {
      case 'خوف معرفي':
      case 'تخوف':
        return {
          bg: 'bg-red-50 border-red-200',
          text: 'text-red-700',
          accent: 'bg-red-500',
          badge: 'bg-red-100 text-red-800 border-red-200',
          darkText: 'text-red-950',
          lightBg: 'bg-red-50/50'
        };
      case 'تفكير سطحي':
        return {
          bg: 'bg-amber-50 border-amber-200',
          text: 'text-amber-800',
          accent: 'bg-amber-500',
          badge: 'bg-amber-100 text-amber-800 border-amber-200',
          darkText: 'text-amber-950',
          lightBg: 'bg-amber-50/50'
        };
      case 'فضول معرفي':
        return {
          bg: 'bg-blue-50 border-blue-200',
          text: 'text-blue-700',
          accent: 'bg-blue-500',
          badge: 'bg-blue-100 text-blue-800 border-blue-200',
          darkText: 'text-blue-950',
          lightBg: 'bg-blue-50/50'
        };
      case 'تفكير نقدي':
      default:
        return {
          bg: 'bg-emerald-50 border-emerald-200',
          text: 'text-emerald-700',
          accent: 'bg-emerald-500',
          badge: 'bg-emerald-100 text-emerald-800 border-emerald-200',
          darkText: 'text-emerald-950',
          lightBg: 'bg-emerald-50/50'
        };
    }
  };

  const currentAnsweredCount = (() => {
    let count = 0;
    if (answers.philosophyMeaning?.trim() !== '') count++;
    if (answers.sourceOfIdea?.trim() !== '') count++;
    if (answers.feelingWhenHearing?.trim() !== '') count++;
    if (answers.feelingJustification?.trim() !== '') count++;
    if (answers.reactionToFreedomQuestion?.trim() !== '') count++;
    if (answers.selectedPhilosophicalQuestions && answers.selectedPhilosophicalQuestions.length > 0) count++;
    if (typeof answers.valueRating === 'number' && answers.valueRating > 0) count++;
    if (answers.philosophyPrimaryGoal?.trim() !== '') count++;
    if (answers.debateReaction?.trim() !== '') count++;
    if (answers.expectSuccess?.trim() !== '') count++;

    // Add custom questions answered count
    customQuestions.forEach((q: FormQuestion) => {
      if (isQuestionAnswered(q, customAnswers[q.id])) {
        count++;
      }
    });

    return count;
  })();
  const totalQuestionsNeeded = 10 + customQuestions.length;
  const completionPercentage = Math.round((currentAnsweredCount / totalQuestionsNeeded) * 100);

  return (
    <div
      className={
        isFormLocked
          ? 'fixed inset-0 z-[90] overflow-y-auto bg-[#F4F7F9] px-3 sm:px-6 py-4 sm:py-8'
          : 'max-w-3xl w-full mx-auto px-1 sm:px-4 py-4 sm:py-8 relative'
      }
      onClickCapture={() => {
        if (isFormLocked && isFullscreenEnforced && !isFullscreenActive && !monitoringActive && !showAgreementModal) {
          tryEnterFullscreen();
        }
      }}
    >
      <div className={isFormLocked ? 'max-w-4xl w-full mx-auto min-h-full flex flex-col justify-center relative' : 'relative'}>
      {isFormLocked && activeSession && (
        <div className="mb-2.5 sm:mb-4 px-1 space-y-1" dir="rtl">
          <div className="flex items-center justify-between gap-2 text-xs text-slate-600 min-h-[40px]">
            <div className="flex items-center gap-1.5 sm:gap-2 font-bold min-w-0">
              <Lock className="w-3.5 h-3.5 text-slate-700 shrink-0" />
              <span className="text-slate-900 font-extrabold truncate">وضع الشاشة الموسعة المقيد</span>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span className="font-mono tabular-nums text-slate-700 shrink-0">{activeSession.sessionId}</span>
              <span aria-hidden="true" className="hidden md:inline text-slate-300">·</span>
              <span className="hidden md:inline text-slate-500 font-semibold truncate">
                تظهر الاستمارة فقط ولا يمكن الرجوع إلا بعد الإرسال
              </span>
            </div>
            {isFullscreenEnforced && !isFullscreenActive && (
              <button
                type="button"
                onClick={() => tryEnterFullscreen()}
                className="min-h-[40px] sm:min-h-[36px] px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold text-slate-800 inline-flex items-center gap-1.5 cursor-pointer transition whitespace-nowrap shrink-0"
              >
                <Maximize2 className="w-3.5 h-3.5 text-blue-600" />
                <span>ملء الشاشة</span>
              </button>
            )}
          </div>
          {isFullscreenEnforced && !isFullscreenActive && fullscreenUnsupportedNote && (
            <p className="text-[11px] text-slate-500 font-medium">
              متصفح هذا الجهاز لا يدعم وضع ملء الشاشة التلقائي؛ تبقى الاستمارة معزولة ومحمية بالكامل داخل هذه النافذة.
            </p>
          )}
        </div>
      )}
      {/* 1. MONITORING AGREEMENT OVERLAY MODAL */}
      <AnimatePresence>
        {showAgreementModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-slate-900/75 backdrop-blur-md flex items-center justify-center z-[110] p-3 sm:p-4 text-right"
            dir="rtl"
          >
            <motion.div
              initial={{ scale: 0.94, y: 15 }}
              animate={{ scale: 1, y: 0 }}
              exit={{ scale: 0.94, y: 15 }}
              className="bg-white rounded-3xl sm:rounded-[32px] max-w-lg w-full max-h-[92vh] overflow-y-auto p-5 sm:p-8 border border-slate-200 shadow-2xl space-y-5 sm:space-y-6"
            >
              <div className="text-center">
                <div className="w-16 h-16 bg-blue-100 border border-blue-200 text-blue-600 rounded-2xl flex items-center justify-center mx-auto mb-4 animate-pulse">
                  <Brain className="w-8 h-8" />
                </div>
                <h3 className="text-xl sm:text-2xl font-black text-slate-900">الوضع التشخيصي المراقب 🛡️</h3>
                <p className="text-xs text-blue-600 font-bold mt-1">منصة PhiloScan - من تشخيص التمثلات إلى بناء التعلمات الأصيلة</p>
              </div>

              <div className="space-y-3 bg-slate-50 border border-slate-200 p-4 sm:p-5 rounded-2xl text-xs leading-relaxed text-slate-600 font-bold">
                <p className="font-extrabold text-slate-800 text-sm border-b pb-2 mb-2">📌 قواعد السلامة وبناء التعلمات الذاتية:</p>
                <p>• تفكيرك الشخصي هو رأسمال هذه التجربة، وليس العثور على إجابات جاهزة.</p>
                <p>• لقد قام الأستاذ بتفعيل <strong>الوضع المراقب النشط</strong> لضمان موثوقية التشخيص الفلسفي.</p>
                <p>• <strong>المخالفات المرصودة تلقائياً تشمل:</strong> مغادرة التبويب، تصغير النافذة، الخروج من وضع ملء الشاشة، وإجراءات النسخ واللصق.</p>
                <p>• تدوين أي مخالفة سيؤثر على <strong>مؤشر الموثوقية (Trust Score)</strong> المعروض في تقرير أستاذك.</p>
                <p className="text-blue-700 mt-2">* يرجى إغلاق كافة البرامج وإلغاء تشتيت الانتباه قبل البدء للتعبير بصدق.</p>
              </div>

              <div className="flex flex-col sm:flex-row gap-3">
                <button
                  type="button"
                  onClick={() => setShowAgreementModal(false)}
                  className="sm:flex-1 min-h-[46px] py-3 text-slate-600 hover:bg-slate-50 border border-slate-200 rounded-xl font-bold transition text-xs"
                >
                  تراجع وإلغاء
                </button>
                <button
                  type="button"
                  onClick={handleAcceptAgreement}
                  className="sm:flex-[1.5] min-h-[46px] py-3 px-4 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-black transition text-xs shadow-md shadow-blue-500/20 active:scale-[0.98]"
                >
                  فهمت وأوافق (تفعيل ملء الشاشة والبدء)
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 2. FORCE FULLSCREEN SHIELD OVERLAY */}
      <AnimatePresence>
        {monitoringActive && isFullscreenEnforced && !isFullscreenActive && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-slate-950/90 backdrop-blur-lg flex items-center justify-center z-[120] p-3 sm:p-4 text-center overflow-y-auto"
            dir="rtl"
          >
            <motion.div
              initial={{ scale: 0.95, y: 15 }}
              animate={{ scale: 1, y: 0 }}
              className="bg-slate-900 border border-slate-800 text-white rounded-3xl sm:rounded-[32px] p-5 sm:p-8 max-w-md w-full max-h-[92vh] overflow-y-auto space-y-5 sm:space-y-6 shadow-2xl relative"
            >
              <div className="absolute top-4 left-4 bg-red-500 text-[10px] font-extrabold px-2.5 py-0.5 rounded-full uppercase tracking-wider animate-pulse">
                محظور
              </div>
              <div className="w-16 h-16 bg-red-900/40 border border-red-500/30 text-red-500 rounded-2xl flex items-center justify-center mx-auto mb-2 animate-bounce">
                <AlertCircle className="w-9 h-9" />
              </div>
              <div className="space-y-1.5">
                <h3 className="text-lg sm:text-xl font-black text-red-400">عذراً، يجب البقاء في وضع ملء الشاشة!</h3>
                <p className="text-xs text-slate-400 leading-relaxed font-semibold">
                  تحت شروط وضع المراقبة التشخيصي المعتمد من قبل أستاذ المادة، لا يسمح بمتابعة ملء الأسئلة الفلسفية خارج وضع التكبير الشامل لضمان النزاهة البيداغوجية.
                </p>
              </div>

              <div className="bg-slate-950/50 p-4 rounded-2xl text-xs text-slate-400 leading-relaxed border border-slate-800 font-mono text-right space-y-1">
                <p className="text-amber-400 font-sans font-bold">⚠️ تم تسجيل الخروج كـ (مخالفة لملء الشاشة).</p>
                <p>مؤشر الموثوقية الحالي الخاص بك: <span className="text-red-500 font-extrabold">{reliabilityIndex}%</span></p>
              </div>

              <button
                type="button"
                onClick={async () => {
                  try {
                    if (document.documentElement.requestFullscreen) {
                      await document.documentElement.requestFullscreen();
                      setIsFullscreenActive(true);
                    }
                  } catch (e) {
                    console.warn(e);
                  }
                }}
                className="w-full py-3.5 min-h-[48px] bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white rounded-xl font-black text-sm transition shadow-lg shadow-blue-500/10 active:scale-95"
              >
                إعادة تفعيل ملء الشاشة واستئناف العمل 🔄
              </button>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 2.1 FORCE MULTI-TAB BLOCKER SHIELD OVERLAY */}
      <AnimatePresence>
        {isMultiTabDetected && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-slate-950/95 backdrop-blur-xl flex items-center justify-center z-[130] p-3 sm:p-4 text-center overflow-y-auto"
            dir="rtl"
          >
            <motion.div
              initial={{ scale: 0.95, y: 15 }}
              animate={{ scale: 1, y: 0 }}
              className="bg-slate-900 border-2 border-red-500/30 text-white rounded-3xl sm:rounded-[32px] p-5 sm:p-8 max-w-lg w-full max-h-[92vh] overflow-y-auto space-y-5 sm:space-y-6 shadow-2xl relative"
            >
              <div className="absolute top-4 left-4 bg-red-600 text-white text-[10px] font-extrabold px-3 py-1 rounded-full uppercase tracking-wider animate-pulse">
                تنبيـه ازدواجيـة الدخـول ⚠️
              </div>
              <div className="w-16 h-16 sm:w-20 sm:h-20 bg-red-950 border-2 border-red-500 text-red-500 rounded-3xl flex items-center justify-center mx-auto mb-2 animate-pulse">
                <AlertCircle className="w-9 h-9 sm:w-11 sm:h-11" />
              </div>
              <div className="space-y-2">
                <h3 className="text-lg sm:text-2xl font-black text-red-400">تم رصد فتح الاختبار في علامة تبويب أخرى!</h3>
                <p className="text-xs sm:text-sm text-slate-300 leading-relaxed font-semibold">
                  يا <span className="text-blue-400 font-extrabold">{studentName}</span>، يثبت نظام الحماية النشط لمنصة <strong>فِيلوسكان</strong> وجود علامة تبويب أخرى مفتوحة باسمك في هذه الجلسة.
                </p>
                <p className="text-xs text-slate-400 leading-relaxed font-medium">
                  لغرض تأمين نزاهة ومصداقية التقويم البيداغوجي وتجنب تشويش البيانات أو إرسال إجابات مكررة، تم حظر هذه الصفحة مؤقتاً.
                </p>
              </div>

              <div className="bg-slate-950 p-4 sm:p-5 rounded-2xl text-xs text-slate-400 leading-relaxed border border-slate-800 text-right space-y-2 font-medium">
                <p className="text-amber-500 font-bold">• الإجراء المطلوب:</p>
                <p>يرجى إغلاق هذه الصفحة فوراً، والعودة إلى علامة التبويب الأصلية التي بدأت منها الاختبار.</p>
                <p>إذا كنت قد أغلقت الصفحة السابقة عن طريق الخطأ، يرجى إعادة تحميل هذه الصفحة لتحديث الاتصال بالخادم.</p>
              </div>

              <button
                type="button"
                onClick={() => {
                  window.location.reload();
                }}
                className="w-full py-3.5 min-h-[48px] bg-gradient-to-r from-red-600 to-red-700 hover:from-red-700 hover:to-red-800 text-white rounded-xl font-black text-sm transition shadow-lg shadow-red-500/10 active:scale-95 cursor-pointer"
              >
                تحديث وحل الاتصال الحدي 🔄
              </button>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 3. STUDENT REAL-TIME WARNING TOAST POPUP */}
      <AnimatePresence>
        {isAlertVisible && (
          <motion.div
            initial={{ opacity: 0, y: -60, x: '-50%' }}
            animate={{ opacity: 1, y: 0, x: '-50%' }}
            exit={{ opacity: 0, y: -20, x: '-50%' }}
            className="fixed top-24 left-1/2 -translate-x-1/2 z-[100] bg-red-950 border border-red-800 text-red-200 rounded-2xl shadow-2xl p-4 flex items-start gap-3 w-[min(90vw,540px)] text-right relative"
            dir="rtl"
          >
            <div className="bg-red-900/30 p-2 rounded-xl text-red-400 flex-shrink-0">
              <AlertCircle className="w-5 h-5 animate-pulse" />
            </div>
            <div className="flex-1">
              <h5 className="font-extrabold text-xs text-red-300 mb-0.5">⚠️ تنبيه من محرك السلامة فِيلوسكان</h5>
              <p className="text-[11px] leading-relaxed text-red-200/90 font-medium">
                {alertMessage}
              </p>
              <div className="flex items-center gap-2 mt-1 px-1.5 py-0.5 bg-red-900/40 rounded-lg w-max text-[9px] font-semibold text-amber-300">
                <span>درجة الموثوقية: {reliabilityIndex}/100</span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setIsAlertVisible(false)}
              className="text-red-400 hover:text-red-300 font-bold text-[10px] bg-red-900/20 px-2 py-1 rounded transition self-center cursor-pointer"
            >
              فهمت
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showSuccessAlert && (
          <motion.div
            initial={{ opacity: 0, y: -50, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -20, scale: 0.9 }}
            className="fixed top-6 left-1/2 -translate-x-1/2 z-[100] bg-emerald-500 border border-emerald-400 text-white rounded-2xl shadow-xl px-6 py-4 flex items-center gap-3 w-[min(90vw,480px)] text-right"
            dir="rtl"
          >
            <div className="bg-white/20 p-2 rounded-xl text-white flex-shrink-0">
              <CheckCircle2 className="w-6 h-6 animate-pulse" />
            </div>
            <div className="flex-1">
              <h4 className="font-extrabold text-sm mb-0.5">تم وبحمد الله إرسال الاستمارة!</h4>
              <p className="text-xs text-emerald-50/90 font-medium">وصلت إجاباتك بنجاح وأمان إلى فضاء أستاذك الموجه.</p>
            </div>
            <button
              type="button"
              onClick={() => setShowSuccessAlert(false)}
              className="text-white hover:text-emerald-100 font-bold text-xs mr-2 cursor-pointer bg-emerald-600 hover:bg-emerald-700 px-2.5 py-1.5 rounded-lg border border-emerald-400/40 transition duration-150"
            >
              إغلاق
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showFailureAlert && (submissionStatus === 'submission_failed' || pendingOfflineQueue.some((q) => q.status === 'verification_required')) && (
          <motion.div
            role="alert"
            aria-live="assertive"
            initial={{ opacity: 0, y: -50, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -20, scale: 0.95 }}
            className="fixed top-6 left-1/2 -translate-x-1/2 z-[120] bg-red-600 border border-red-400 text-white rounded-2xl shadow-2xl px-4 sm:px-5 py-4 flex flex-col sm:flex-row sm:items-center gap-3 w-[min(94vw,560px)] text-right"
            dir="rtl"
          >
            <div className="flex items-start gap-3 flex-1">
              <div className="bg-white/20 p-2 rounded-xl text-white flex-shrink-0 mt-0.5">
                <AlertCircle className="w-5 h-5" />
              </div>
              <div className="flex-1 space-y-0.5">
                <h4 className="font-black text-xs sm:text-sm">
                  تنبيه فوري: تعذر إرسال الاستمارة (submission_failed)
                </h4>
                <p className="text-[11px] sm:text-xs text-red-50 font-semibold leading-relaxed">
                  {submissionFailureReason || error || 'لم يُكتمل الإرسال إلى السحابة؛ بياناتك محفوظة محلياً في جهازك ولن تُحذف.'}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
              <button
                type="button"
                disabled={retryingQueue || loading}
                onClick={handleManualRetry}
                className="min-h-[38px] px-3 py-1.5 bg-white text-red-700 hover:bg-red-50 disabled:opacity-60 font-black text-xs rounded-xl flex items-center gap-1.5 cursor-pointer transition shadow-sm"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${retryingQueue || loading ? 'animate-spin' : ''}`} />
                <span>{retryingQueue || loading ? 'جاري المحاولة...' : 'إعادة المحاولة الآن'}</span>
              </button>
              <button
                type="button"
                onClick={() => setShowFailureAlert(false)}
                className="min-h-[38px] text-white hover:text-red-100 font-bold text-xs cursor-pointer bg-red-700/80 hover:bg-red-800 px-2.5 py-1.5 rounded-xl border border-red-400/40 transition"
              >
                إغلاق
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {(pendingOfflineQueue.length > 0 || offlineSavedBanner || submissionStatus === 'submission_failed') && (() => {
        const hasVerificationRequiredItems =
          submissionStatus === 'submission_failed' ||
          pendingOfflineQueue.some((q) => q.status === 'verification_required');
        const queueCount = Math.max(pendingOfflineQueue.length, hasVerificationRequiredItems ? 1 : 0);
        return (
          <div
            role={hasVerificationRequiredItems ? 'alert' : 'status'}
            className={`mb-4 rounded-2xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-right border shadow-sm ${
              hasVerificationRequiredItems
                ? 'bg-red-50 border-red-300'
                : 'bg-amber-50 border-amber-200'
            }`}
            dir="rtl"
          >
            <div className="flex items-start gap-2.5">
              {hasVerificationRequiredItems ? (
                <AlertCircle className="w-5 h-5 shrink-0 mt-0.5 text-red-700" />
              ) : (
                <WifiOff className="w-5 h-5 shrink-0 mt-0.5 text-amber-700" />
              )}
              <div>
                <p
                  className={`text-xs font-black ${
                    hasVerificationRequiredItems ? 'text-red-900' : 'text-amber-900'
                  }`}
                >
                  {hasVerificationRequiredItems
                    ? `تنبيه تعذر التأكيد السحابي (submission_failed · ${queueCount}): بقيت المشاركة معلّقة في الطابور ولم تُعتبر مرسلة`
                    : `حالة معلّقة سحابياً (cloud_pending): لديك (${queueCount}) استمارة محفوظة محلياً بانتظار الإرسال لأستاذك`}
                </p>
                <p
                  className={`text-[11px] mt-0.5 leading-relaxed ${
                    hasVerificationRequiredItems ? 'text-red-800' : 'text-amber-800'
                  }`}
                >
                  {hasVerificationRequiredItems
                    ? (submissionFailureReason ||
                      'رفضت السحابة أو الخادم الكتابة دون إثبات تأكيد مسبق للمشاركة؛ لذلك تم الإبقاء على إجاباتك في الطابور المحلي والتخزين المحلي ولم تُحذف. استخدم زر إعادة المحاولة اليدوية عند جاهزية الجلسة.')
                    : 'لم تصل المشاركة إلى السحابة بعد؛ إجاباتك محفوظة محلياً ولن تضيع. يمكنك إعادة المحاولة يدوياً بمجرد توفر الشبكة.'}
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={retryingQueue || loading}
              onClick={handleManualRetry}
              className={`min-h-[42px] px-4 py-2 text-white rounded-xl text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer transition shrink-0 ${
                hasVerificationRequiredItems
                  ? 'bg-red-600 hover:bg-red-700 disabled:bg-red-400'
                  : 'bg-amber-600 hover:bg-amber-700 disabled:bg-amber-400'
              }`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${retryingQueue || loading ? 'animate-spin' : ''}`} />
              <span>{retryingQueue || loading ? 'جاري الإرسال...' : 'إعادة الإرسال يدوياً'}</span>
            </button>
          </div>
        );
      })()}

      <AnimatePresence mode="wait">
        {loading && (
          <motion.div
            key="loading"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-slate-900/45 backdrop-blur-md flex flex-col items-center justify-center z-[115] p-6 text-center"
          >
            <div className="bg-white rounded-3xl p-8 max-w-md w-full shadow-2xl border border-slate-100 flex flex-col items-center">
              <div className="relative w-20 h-20 mb-6">
                <div className="absolute inset-0 rounded-full border-4 border-slate-100 border-t-blue-600 animate-spin"></div>
                <Brain className="absolute inset-0 m-auto text-blue-600 w-8 h-8 animate-pulse" />
              </div>
              <h3 className="text-xl font-bold text-slate-800 mb-3">جاري تحليل وعيك الفلسفي...</h3>
              <p className="text-slate-500 text-sm leading-relaxed mb-4">
                يقوم محرك فـيــلـوسـكـان الذكي الآن بمراجعة إجاباتك العميقة، وتقييم مؤشرات حجاجك العقلي وتصنيفك في الأنماط الفكرية الأربعة...
              </p>
              <div className="flex gap-1.5 justify-center items-center">
                <span className="w-2.5 h-2.5 bg-blue-500 rounded-full animate-bounce delay-75"></span>
                <span className="w-2.5 h-2.5 bg-blue-500 rounded-full animate-bounce delay-150"></span>
                <span className="w-2.5 h-2.5 bg-blue-500 rounded-full animate-bounce delay-300"></span>
              </div>
            </div>
          </motion.div>
        )}

        {result ? (
          // ==================== RESULT CONFIRMATION (TEACHER ONLY ACCESS ON REAL DISCLOSURES) ====================
          <motion.div
            key="result"
            initial={{ opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-white rounded-3xl sm:rounded-[32px] shadow-sm border border-slate-200 overflow-hidden text-center"
          >
            {/* Elegant Header with Victory Halo */}
            <div className="bg-slate-900 border-b border-slate-800 text-white p-6 sm:p-10 relative flex flex-col items-center">
              <div className="absolute inset-0 bg-gradient-to-b from-blue-600/10 to-transparent"></div>
              
              {/* Dynamic success logo circle */}
              <div className="relative w-16 h-16 sm:w-20 sm:h-20 bg-emerald-500 rounded-2xl flex items-center justify-center shadow-xl border border-emerald-400 mb-5 sm:mb-6 animate-bounce">
                <CheckCircle2 className="w-8 h-8 sm:w-10 sm:h-10 text-white" />
              </div>

              <span className="bg-emerald-500/20 text-emerald-300 text-xs font-bold px-3 py-1 rounded-full border border-emerald-500/30">
                تم تقديم وإرسال الاستمارة بنجاح 🎯
              </span>
              <h2 className="text-2xl sm:text-3xl font-black mt-4 mb-2">شكراً لك يا {result.studentName}!</h2>
              <p className="text-slate-400 text-xs sm:text-sm max-w-md leading-relaxed">
                لقد تم حفظ وتصنيف إجاباتك العميقة وتوقعاتك بنجاح في قاعدة البيانات السحابية لمنصة فِيلوسكان.
              </p>
            </div>

            <div className="p-5 sm:p-8 max-w-xl mx-auto space-y-5 sm:space-y-6">
              {/* Verified Direct-to-Teacher Delivery Receipt Card */}
              <div className="bg-emerald-50/70 border border-emerald-200 rounded-2xl p-4 sm:p-5 text-right space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-200/70 pb-3">
                  <div>
                    <span className="text-[11px] font-black text-emerald-800 block">إيصال تأكيد التسليم المباشر لفضاء الأستاذ</span>
                    <span className="text-base sm:text-lg font-mono font-black text-slate-900 tracking-wide">
                      {result.deliveryReceiptId || `REC-${(result.sessionId || result.session_id || 'PS').slice(-4)}-${result.id.slice(-5).toUpperCase()}`}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const code = result.deliveryReceiptId || result.id;
                      navigator.clipboard?.writeText(code).catch(() => {});
                      setReceiptCopied(true);
                      setTimeout(() => setReceiptCopied(false), 2000);
                    }}
                    className="min-h-[40px] px-3 py-1.5 bg-white hover:bg-emerald-100 text-emerald-800 border border-emerald-200 rounded-xl text-xs font-black flex items-center gap-1.5 cursor-pointer transition"
                  >
                    {receiptCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{receiptCopied ? 'تم النسخ' : 'نسخ رقم الإيصال'}</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs text-slate-700 tabular-nums">
                  <div className="bg-white/90 rounded-xl p-2.5 border border-emerald-100">
                    <span className="text-[10px] text-slate-500 block">رمز الجلسة والمؤسسة</span>
                    <strong className="font-bold text-slate-900">
                      {result.sessionId || result.session_id} · {result.institution || activeSession?.institution || '—'}
                    </strong>
                  </div>
                  <div className="bg-white/90 rounded-xl p-2.5 border border-emerald-100">
                    <span className="text-[10px] text-slate-500 block">توقيت التسليم الفعلي</span>
                    <strong className="font-mono font-bold text-slate-900">
                      {new Date(result.deliveredAt || result.submittedAt).toLocaleString('ar-MA')}
                    </strong>
                  </div>
                </div>

                <p className="text-[11px] font-bold text-emerald-900 leading-relaxed">
                  تم بث استمارتك وتوصيلها بنجاح مباشرة إلى لوحة تحكم أستاذ المادة مع التوثيق الزمني. احتفظ برقم الإيصال أعلاه عند الحاجة.
                </p>
              </div>

              <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 sm:p-6 text-right space-y-4">
                <div className="flex gap-3 items-start">
                  <div className="p-2 bg-indigo-50 text-indigo-600 rounded-xl mt-1 shrink-0">
                    <Info className="w-5 h-5" />
                  </div>
                  <div>
                    <h4 className="font-extrabold text-slate-900 text-sm sm:text-base mb-1.5">لماذا لا تظهر لي نسب التحليلات هنا؟</h4>
                    <p className="text-slate-600 text-xs leading-relaxed">
                      وفقاً للميثاق التربوي الخاص بمنصة <strong>فِيلوسكان (PhiloScan)</strong> والتعليمات الصارمة لمصمم المنصة والمفتشين الموجهين: 
                      فإن نتائج الاستمارات والصيغ الدقيقة للمؤشرات الفكرية والنفسية يقتصر الاطلاع عليها <strong>حصرياً على أستاذ المادة الخاص بك</strong> من خلال فضائه المحمي.
                    </p>
                  </div>
                </div>

                <div className="border-t border-slate-200 pt-3">
                  <p className="text-slate-500 text-xs leading-relaxed">
                    يساعد هذا التنظيم التربوي على تلافي المقارنات الجانبية، ويتيح لأستاذك فرصة صياغة التوجيه البيداغوجي الفردي، تكييف الإشكالات داخل الفصل، وصقل استعدادك الفكري بدون ضغوط مسبقة.
                  </p>
                </div>
              </div>

              {/* Action buttons simple return/new form */}
              <div className="flex flex-col sm:flex-row gap-3 pt-2 sm:pt-4">
                <button
                  type="button"
                  onClick={onBackToHome}
                  className="flex-1 py-3.5 min-h-[48px] px-6 rounded-xl border border-slate-200 text-slate-700 font-bold hover:bg-slate-50 hover:text-slate-900 transition duration-150 flex items-center justify-center gap-2 text-sm"
                >
                  <ChevronRight className="w-4.5 h-4.5" />
                  الرجوع للرئيسية
                </button>
                <button
                  type="button"
                  onClick={resetForm}
                  className="flex-1 py-3.5 min-h-[48px] px-6 bg-slate-900 text-white rounded-xl font-bold hover:bg-slate-800 transition duration-150 flex items-center justify-center gap-2 text-sm shadow-lg shadow-slate-900/10"
                >
                  <RotateCcw className="w-4.5 h-4.5" />
                  تعبئة استمارة أخرى
                </button>
              </div>
            </div>
          </motion.div>
        ) : urlSessionInvalid ? (
          // ==================== FRIENDLY SESSION NOT FOUND VIEW WITH INLINE RETRY ====================
          <motion.div
            key="url_session_invalid"
            initial={{ opacity: 0, y: 15 }}
            animate={{ opacity: 1, y: 0 }}
            className="bg-white rounded-3xl sm:rounded-[32px] w-full max-w-xl mx-auto shadow-sm border border-slate-200 overflow-hidden text-right"
            dir="rtl"
          >
            <div className="bg-red-50 border-b border-slate-100 text-slate-900 p-5 sm:p-8 text-center relative">
              <div className="absolute inset-0 bg-gradient-to-b from-red-500/5 to-transparent"></div>
              <div className="relative w-16 h-16 bg-red-100 border border-red-200 text-red-600 rounded-2xl flex items-center justify-center mx-auto mb-4 scale-105 shadow-sm">
                <AlertCircle className="w-8 h-8 text-red-600" />
              </div>
              <h2 className="text-xl sm:text-2xl font-black mb-1 text-red-900">رمز الجلسة غير صالح أو منتهي</h2>
              <p className="text-red-700/90 text-xs font-bold">عذراً، لم نتمكن من التحقق من هذه الجلسة التشخيصية للفلسفة.</p>
            </div>

            <div className="p-5 sm:p-8 space-y-5 sm:space-y-6">
              <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-3 leading-relaxed text-sm text-slate-600 font-semibold" dir="rtl">
                <p className="font-extrabold text-slate-800">تفاصيل التحقق من الرمز:</p>
                <p className="text-xs text-slate-500">• {sessionError || 'يبدو أن رابط الجلسة أو الرمز المدخل غير مسجل أو قد تم إيقافه من طرف الأستاذ.'}</p>
                <p className="text-xs text-slate-500">• يمكنك تعديل الرمز أو لصق رابط الجلسة هنا مباشرة والمحاولة مجدداً:</p>
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  loadSessionDetails(sessionIdInput, false);
                }}
                className="flex flex-col sm:flex-row gap-2.5"
              >
                <input
                  type="text"
                  value={sessionIdInput}
                  disabled={sessionLoading}
                  onChange={(e) => setSessionIdInput(e.target.value)}
                  placeholder="أدخل الرمز مثل PS-DE7M00..."
                  dir="ltr"
                  className="flex-1 bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 min-h-[48px] text-center text-base font-mono font-black tracking-widest text-slate-800 uppercase focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                />
                <button
                  type="submit"
                  disabled={sessionLoading}
                  className="py-3 min-h-[48px] px-5 bg-blue-600 hover:bg-blue-700 disabled:bg-slate-400 text-white font-bold rounded-xl transition text-sm flex items-center justify-center gap-2 cursor-pointer shrink-0"
                >
                  {sessionLoading ? 'جاري التحقق...' : 'إعادة التحقق والدخول'}
                </button>
              </form>

              <button
                type="button"
                onClick={onBackToHome}
                className="w-full py-3.5 min-h-[48px] px-6 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-xl transition duration-150 flex items-center justify-center gap-2 text-sm shadow-md shadow-slate-900/10 cursor-pointer"
              >
                <Home className="w-4 h-4 ml-1" />
                <span>الرجوع إلى الصفحة الرئيسية</span>
              </button>
            </div>
          </motion.div>
        ) : sessionLoading ? (
          // ==================== URL SESSION VALIDATION SPINNER ====================
          <motion.div
            key="url_session_checking"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            className="bg-white rounded-3xl sm:rounded-[32px] p-8 sm:p-12 shadow-sm border border-slate-200 text-center space-y-6 max-w-xl mx-auto"
          >
            <div className="relative w-16 h-16 mx-auto">
              <div className="absolute inset-0 rounded-full border-4 border-slate-100 border-t-blue-600 animate-spin"></div>
              <Brain className="absolute inset-0 m-auto text-blue-600 w-6 h-6 animate-pulse" />
            </div>
            <div className="space-y-1.5">
              <h3 className="font-extrabold text-slate-800 text-lg">جاري التحقق من رمز الجلسة...</h3>
              <p className="text-xs text-slate-400 font-semibold">تتحقق المنصة من الرمز لتسجيل حضورك في نظام PhiloScan.</p>
            </div>
          </motion.div>
        ) : !activeSession ? (
          // ==================== SESSION CODE LOOKUP VIEW ====================
          <motion.div
            key="session_lookup"
            initial={{ opacity: 0, y: 15 }}
            animate={{ opacity: 1, y: 0 }}
            className="bg-white rounded-3xl sm:rounded-[32px] shadow-sm border border-slate-200 overflow-hidden text-right"
          >
            <div className="bg-slate-900 border-b border-slate-800 text-white p-6 sm:p-8 text-center relative">
              <div className="absolute inset-0 bg-gradient-to-b from-blue-600/10 to-transparent"></div>
              <div className="relative w-14 h-14 sm:w-16 sm:h-16 bg-blue-600/10 border border-blue-500/20 text-blue-500 rounded-2xl flex items-center justify-center mx-auto mb-3 sm:mb-4 scale-105 shadow-md">
                <Brain className="w-7 h-7 sm:w-8 sm:h-8 text-blue-500" />
              </div>
              <h2 className="text-xl sm:text-2xl font-black mb-1">حضور جلسة تشخيصية بالفلسفة</h2>
              <p className="text-slate-400 text-xs">منصة فِيلوسكان - PhiloScan للتحليل البيداغوجي الذكي</p>
            </div>

            <div className="p-5 sm:p-8 space-y-5 sm:space-y-6">
              {sessionError && (
                <div className="bg-red-50 border-r-4 border-red-500 text-red-800 p-4 rounded-xl text-sm leading-relaxed font-semibold">
                  {sessionError}
                </div>
              )}

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  loadSessionDetails(sessionIdInput);
                }}
                className="space-y-3"
              >
                <label className="block text-slate-700 font-black text-xs sm:text-sm">
                  رمز الجلسة المسلم لك من طرف الأستاذ (مثال: PS-DE7M00):
                </label>
                <div className="flex flex-col sm:flex-row gap-2.5">
                  <input
                    type="text"
                    value={sessionIdInput}
                    disabled={sessionLoading}
                    onChange={(e) => setSessionIdInput(e.target.value)}
                    placeholder="ضع رمز الجلسة أو الرابط هنا..."
                    dir="ltr"
                    className="flex-1 bg-slate-50 border border-slate-200 rounded-xl py-3.5 px-4 min-h-[48px] text-center text-base sm:text-lg font-mono font-black tracking-widest text-slate-800 uppercase focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                  />
                  <button
                    type="submit"
                    disabled={sessionLoading}
                    className="py-3.5 min-h-[48px] px-6 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-400 text-white font-bold rounded-xl active:scale-95 transition text-sm flex items-center justify-center gap-2 shadow-md shadow-slate-900/10 cursor-pointer"
                  >
                    {sessionLoading ? 'جاري التحقق...' : 'تأكيد الحضور والبدء'}
                  </button>
                </div>
              </form>

              <div className="bg-blue-50/50 border border-blue-100 rounded-2xl p-4 text-xs text-slate-600 space-y-1.5 leading-relaxed">
                <p className="font-extrabold text-blue-800">💡 توجيهات للتلاميذ:</p>
                <p>• تأكد من إدخال الرمز المكون من 6 أحرف والمسبوق بـ PS- بدقة تامة.</p>
                <p>• لا تتطلب المنصة إنشاء حساب تلميذ، بل يتم ربط إجاباتك بجلسة أستاذك مباشرة لتقييم مستواك.</p>
              </div>

              <div className="flex flex-col sm:flex-row gap-2.5">
                <button
                  type="button"
                  onClick={() => setIsSimulatorOpen(true)}
                  className="flex-1 py-3 min-h-[48px] px-4 rounded-xl border border-indigo-200 bg-indigo-50/70 hover:bg-indigo-100 text-indigo-800 text-xs sm:text-sm font-black transition flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Eye className="w-4 h-4" />
                  <span>معاينة (محاكاة التلميذ)</span>
                </button>
                <button
                  type="button"
                  onClick={onBackToHome}
                  className="flex-1 py-3 min-h-[48px] px-4 rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 text-xs sm:text-sm font-bold transition flex items-center justify-center gap-1 cursor-pointer"
                >
                  الرجوع إلى الصفحة الرئيسية
                </button>
              </div>
            </div>
          </motion.div>
        ) : !SESSION_LIFECYCLE_META[normalizeSessionLifecycle(activeSession)].acceptsSubmissions ? (
          // ==================== REJECT FROZEN OR CLOSED SESSION VIEW ====================
          <motion.div
            key="frozen_session"
            initial={{ opacity: 0, y: 15 }}
            animate={{ opacity: 1, y: 0 }}
            className="bg-white rounded-3xl sm:rounded-[32px] shadow-sm border border-slate-200 overflow-hidden text-right max-w-xl mx-auto"
            dir="rtl"
          >
            {(() => {
              const lc = normalizeSessionLifecycle(activeSession);
              const isClosed = lc === 'closed';
              return (
                <div className={`${isClosed ? 'bg-slate-700 border-slate-800' : 'bg-amber-500 border-amber-600'} border-b text-white p-6 sm:p-8 text-center relative`}>
                  <div className="absolute inset-0 bg-gradient-to-b from-white/10 to-transparent"></div>
                  <div className="relative w-16 h-16 bg-white/20 border border-white/30 text-white rounded-2xl flex items-center justify-center mx-auto mb-4 scale-105 shadow-md">
                    <Lock className="w-8 h-8 text-white animate-bounce" />
                  </div>
                  <h2 className="text-xl sm:text-2xl font-black mb-1">
                    {isClosed ? 'هذه الجلسة التشخيصية مغلقة ومنتهية' : 'هذه الجلسة التشخيصية مجمدة مؤقتاً'}
                  </h2>
                  <p className={`${isClosed ? 'text-slate-200' : 'text-amber-100'} text-xs`}>
                    {isClosed
                      ? 'انتهت مدة استقبال المشاركات في هذه الجلسة.'
                      : 'تم إيقاف تلقي ردود التلاميذ مؤقتاً من طرف الأستاذ الموجه.'}
                  </p>
                </div>
              );
            })()}

            <div className="p-5 sm:p-8 space-y-5 sm:space-y-6">
              <div className="bg-amber-50/50 border border-amber-200 rounded-2xl p-4 sm:p-5 text-sm text-amber-800 space-y-2 leading-relaxed">
                <p className="font-extrabold text-amber-900 flex items-center gap-1.5">
                  <AlertCircle className="w-5 h-5 shrink-0 text-amber-600" />
                  <span>انتهى الوقت المخصص للتشخيص:</span>
                </p>
                <p className="text-xs text-slate-600">• قام الأستاذ بتجميد الجلسة (<strong>{activeSession.sessionId}</strong>) لمنع إرسال استمارات جديدة بعد انتهاء الزمن المحدد للنشاط الصفّي.</p>
                <p className="text-xs text-slate-600">• إذا كنت قد أرسلت استمارتك بالفعل، فقد تم حفظها بنجاح في سجل النتائج والتقرير التحليلي الخاص بالقسم.</p>
                <p className="text-xs text-slate-600">• يرجى من التلاميذ المتأخرين مراجعة أستاذ المادة مباشرة لتنسيق فتح الجلسة مؤقتاً أو تزويدهم برمز نشاط جديد.</p>
              </div>

              <div className="border-t border-slate-100 pt-4 flex gap-3">
                <button
                  type="button"
                  onClick={onBackToHome}
                  className="w-full py-3.5 min-h-[48px] px-6 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-xl transition duration-150 flex items-center justify-center gap-2 text-sm shadow-md shadow-slate-900/10"
                >
                  <Home className="w-4 h-4 ml-1" />
                  <span>الرجوع إلى الصفحة الرئيسية</span>
                </button>
              </div>
            </div>
          </motion.div>
        ) : (
          // ==================== THE FORM STEPS ====================
          <motion.div
            ref={formCardRef}
            key="form"
            initial={{ opacity: 0, y: 15 }}
            animate={{ opacity: 1, y: 0 }}
            className="bg-white rounded-2xl sm:rounded-[32px] shadow-sm border border-slate-200 overflow-hidden relative scroll-mt-4"
          >
            {/* Real-time high-fidelity progress bar at the very top of the diagnostic session */}
            <div className="w-full bg-slate-100 h-2.5 relative overflow-hidden flex items-stretch select-none" dir="rtl">
              <motion.div
                className="h-full bg-gradient-to-l from-emerald-500 via-teal-500 to-indigo-600 rounded-l-full shadow-[0_0_12px_rgba(16,185,129,0.3)] flex-shrink-0"
                initial={{ width: 0 }}
                animate={{ width: `${completionPercentage}%` }}
                transition={{ duration: 0.5, ease: 'easeOut' }}
              />
              <div className="absolute right-4 top-1/2 -translate-y-1/2 flex items-center gap-1.5 pointer-events-none">
                <span className="text-[10px] font-black tracking-tight text-slate-800 bg-white/95 border border-slate-200/70 px-2 py-0.5 rounded-md font-mono tabular-nums">
                  منجز: {completionPercentage}%
                </span>
                <span className="hidden sm:inline text-[10px] font-bold text-slate-600 font-sans tabular-nums">
                  ({currentAnsweredCount} من أصل {totalQuestionsNeeded} أسئلة متكاملة)
                </span>
              </div>
            </div>
            {/* Form Progress Segment */}
            <div className="bg-slate-50 border-b border-slate-100 p-4 sm:p-6 flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="p-2 bg-blue-100 text-blue-700 rounded-lg">
                  {step === 0 && <User className="w-5 h-5" />}
                  {step === 1 && <BookOpen className="w-5 h-5" />}
                  {step === 2 && <Heart className="w-5 h-5" />}
                  {step === 3 && <Brain className="w-5 h-5" />}
                  {step === 4 && <Award className="w-5 h-5" />}
                  {step === 5 && <MessageSquare className="w-5 h-5" />}
                  {step === 6 && <Sparkles className="w-5 h-5" />}
                </div>
                <div>
                  <span className="text-slate-400 text-xs block">المحور الحسابي {step}/{maxStep}</span>
                  <h3 className="font-bold text-slate-800 text-sm md:text-base leading-none">
                    {AXIS_TITLES[step]}
                  </h3>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                {!isFormLocked && (
                  <button
                    type="button"
                    onClick={() => setIsSimulatorOpen(true)}
                    className="min-h-[40px] px-3.5 py-1.5 rounded-xl border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-800 text-xs font-black inline-flex items-center gap-1.5 cursor-pointer transition whitespace-nowrap shrink-0"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>معاينة (محاكاة التلميذ)</span>
                  </button>
                )}

                {/* Visual Auto-save indicator */}
                {autoSaveStatus && (
                  <motion.div
                    initial={{ opacity: 0, scale: 0.96 }}
                    animate={{ opacity: 1, scale: 1 }}
                    className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-colors duration-200 font-sans ${
                      autoSaveStatus === 'saving'
                        ? 'bg-amber-50 text-amber-700 border-amber-200'
                        : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    }`}
                    dir="rtl"
                  >
                    {autoSaveStatus === 'saving' ? (
                      <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                    ) : (
                      <CheckCircle2 className="w-3 h-3 shrink-0" />
                    )}
                    <span>{autoSaveStatus === 'saving' ? 'جاري الحفظ...' : 'تم الحفظ التلقائي'}</span>
                  </motion.div>
                )}

                {/* Visual Step Progress Bar */}
                <div className="flex items-center gap-1.5">
                  {Array.from({ length: maxStep + 1 }).map((_, i) => (
                    <div
                      key={i}
                      className={`h-2 rounded-full transition-all duration-300 ${
                        i === step ? 'w-8 bg-blue-600' : 'w-2.5 bg-slate-200'
                      }`}
                    ></div>
                  ))}
                </div>
                <span className="text-slate-500 text-xs font-mono font-semibold tabular-nums">
                  {Math.round((step / maxStep) * 100)}%
                </span>
              </div>
            </div>

            {/* Answered Questions Progress Bar */}
            <div className="bg-blue-50/40 border-b border-slate-100 px-4 sm:px-6 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 font-sans" dir="rtl">
              <div className="flex items-center gap-2 shrink-0">
                <span className="text-[11px] font-black text-slate-700">✍️ نسبة اكتمال الإجابة على أسئلة الاستمارة:</span>
                <span className="text-[11px] font-mono font-black text-blue-700 bg-blue-100 border border-blue-200/50 px-2 py-0.5 rounded-lg">
                  {completionPercentage}%
                </span>
              </div>
              <div className="flex-1 max-w-md w-full bg-slate-200 h-2 rounded-full overflow-hidden relative">
                <motion.div
                  className="bg-gradient-to-l from-blue-600 to-indigo-500 h-full rounded-full"
                  initial={{ width: 0 }}
                  animate={{
                    width: `${(() => {
                      let count = 0;
                      if (answers.philosophyMeaning?.trim() !== '') count++;
                      if (answers.sourceOfIdea?.trim() !== '') count++;
                      if (answers.feelingWhenHearing?.trim() !== '') count++;
                      if (answers.feelingJustification?.trim() !== '') count++;
                      if (answers.reactionToFreedomQuestion?.trim() !== '') count++;
                      if (answers.selectedPhilosophicalQuestions && answers.selectedPhilosophicalQuestions.length > 0) count++;
                      if (typeof answers.valueRating === 'number' && answers.valueRating > 0) count++;
                      if (answers.philosophyPrimaryGoal?.trim() !== '') count++;
                      if (answers.debateReaction?.trim() !== '') count++;
                      if (answers.expectSuccess?.trim() !== '') count++;
                      return Math.min(100, Math.round((count / 10) * 100));
                    })()}%`
                  }}
                  transition={{ duration: 0.4, ease: 'easeOut' }}
                />
              </div>
              <div className="text-[10px] text-slate-500 font-bold select-none shrink-0 arab-num">
                {(() => {
                  let count = 0;
                  if (answers.philosophyMeaning?.trim() !== '') count++;
                  if (answers.sourceOfIdea?.trim() !== '') count++;
                  if (answers.feelingWhenHearing?.trim() !== '') count++;
                  if (answers.feelingJustification?.trim() !== '') count++;
                  if (answers.reactionToFreedomQuestion?.trim() !== '') count++;
                  if (answers.selectedPhilosophicalQuestions && answers.selectedPhilosophicalQuestions.length > 0) count++;
                  if (typeof answers.valueRating === 'number' && answers.valueRating > 0) count++;
                  if (answers.philosophyPrimaryGoal?.trim() !== '') count++;
                  if (answers.debateReaction?.trim() !== '') count++;
                  if (answers.expectSuccess?.trim() !== '') count++;
                  return `${count} من أصل 10 أسئلة مكتملة`;
                })()}
              </div>
            </div>

            {/* 2.2 STUDENTS' REAL-TIME TRUST & INTEGRITY MONITORING DIAL */}
            {activeSession.supervisedMode && monitoringActive && (
              <div className="bg-slate-900 border-b border-slate-800 text-slate-100 p-4 sm:p-5 flex flex-col md:flex-row items-center justify-between gap-3 sm:gap-4 transition-all" dir="rtl">
                <div className="flex items-center gap-3.5">
                  <div className={`w-12 h-12 rounded-2xl flex items-center justify-center border-t-2 relative flex-shrink-0 ${
                    reliabilityIndex >= 85 
                      ? 'bg-emerald-950/40 border-emerald-500 text-emerald-400' 
                      : reliabilityIndex >= 55 
                      ? 'bg-amber-950/40 border-amber-500 text-amber-400 animate-pulse' 
                      : 'bg-red-950/40 border-red-500 text-red-400 animate-bounce'
                  }`}>
                    <ShieldAlert className="w-6 h-6" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-extrabold text-xs text-slate-300">مؤشر موثوقية النزاهة البيداغوجي (استرشادي فقط):</span>
                      <span className={`text-sm font-black px-2.5 py-0.5 rounded-lg ${
                        reliabilityIndex >= 85 
                          ? 'bg-emerald-500/10 text-emerald-400' 
                          : reliabilityIndex >= 55 
                          ? 'bg-amber-500/10 text-amber-400' 
                          : 'bg-red-500/10 text-red-500'
                      }`}>
                        {reliabilityIndex}/100
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-400 font-bold mt-1 max-w-xl">
                      {reliabilityIndex >= 85 
                        ? '🟢 مؤشر استرشادي ممتاز — يظهر انتظام جلسة الإجابة دون تشتيت متصفح.' 
                        : reliabilityIndex >= 55 
                        ? '🟡 مؤشر استرشادي: تم رصد تنقلات أو اختصارات في المتصفح (للمراجعة التربوية فقط).' 
                        : '🔴 تنبيه استرشادي للأستاذ: كثرة الخروج أو النسخ قد تستدعي متابعة تربوية مباشرة (لا يُعد حكماً تلقائياً).'}
                    </p>
                  </div>
                </div>

                <div className="flex gap-4 flex-shrink-0 text-center font-semibold text-xs border-t md:border-t-0 md:border-r border-slate-800 pt-3 md:pt-0 md:pr-4 w-full md:w-auto justify-around md:justify-end">
                  <div>
                    <span className="text-slate-400 block text-[9px] mb-0.5">المخالفات المسجلة</span>
                    <span className={`text-xs font-black px-2 py-0.5 rounded ${violations.length > 0 ? 'text-red-400 bg-red-950/30' : 'text-slate-400 bg-slate-800/20'}`}>
                      {violations.reduce((acc, v) => acc + (v.count || 0), 0)} مخلوف
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-400 block text-[9px] mb-0.5">درع الحماية</span>
                    <span className="text-emerald-400 text-[10px] font-black flex items-center justify-center gap-1 bg-emerald-500/5 px-2 py-0.5 rounded border border-emerald-500/10 animate-pulse">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                      نشط 🛡️
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* Calm non-accusatory inline notice when paste is prevented in any session */}
            {pasteGuardNotice && (
              <div
                role="status"
                aria-live="polite"
                className="bg-amber-50 border border-amber-200 text-amber-900 px-4 py-3 mx-4 sm:mx-6 mt-4 rounded-xl text-xs font-bold flex items-center justify-between gap-3"
                dir="rtl"
              >
                <div className="flex items-center gap-2">
                  <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0" />
                  <span>{pasteGuardNotice}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setPasteGuardNotice(null)}
                  className="text-amber-700 hover:text-amber-950 text-[11px] font-black cursor-pointer shrink-0"
                >
                  إغلاق
                </button>
              </div>
            )}

            {/* Inline notice when student attempts browser back during locked form mode */}
            {formLockNotice && (
              <div
                role="status"
                aria-live="polite"
                className="bg-slate-900 text-white px-4 py-3 mx-4 sm:mx-6 mt-4 rounded-xl text-xs font-bold flex items-center justify-between gap-3"
                dir="rtl"
              >
                <div className="flex items-center gap-2">
                  <Lock className="w-4 h-4 text-sky-400 shrink-0" />
                  <span>{formLockNotice}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setFormLockNotice(null)}
                  className="text-slate-300 hover:text-white text-[11px] font-black cursor-pointer shrink-0"
                >
                  إغلاق
                </button>
              </div>
            )}

            {/* Error / Submission Failed / Cloud Pending Notification */}
            {(error || submissionStatus === 'submission_failed') && (
              <div
                role="alert"
                className="bg-red-50 border-r-4 border-red-500 text-red-900 p-4 m-4 sm:m-6 rounded-xl text-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-right"
                dir="rtl"
              >
                <div className="flex items-start gap-2.5">
                  <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    {submissionStatus === 'submission_failed' && (
                      <span className="inline-block text-[11px] font-black text-red-700 bg-red-100 border border-red-200 px-2 py-0.5 rounded-md">
                        تعذر الإرسال (submission_failed) — إجاباتك محفوظة محلياً ولم تُرسل بعد
                      </span>
                    )}
                    <p className="font-bold leading-relaxed">
                      {error || submissionFailureReason || 'تعذر إرسال الاستمارة إلى السحابة.'}
                    </p>
                  </div>
                </div>
                {submissionStatus === 'submission_failed' && (
                  <button
                    type="button"
                    disabled={loading || retryingQueue}
                    onClick={handleManualRetry}
                    className="min-h-[40px] px-4 py-2 bg-red-600 hover:bg-red-700 disabled:bg-red-300 text-white rounded-xl text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer transition shrink-0"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loading || retryingQueue ? 'animate-spin' : ''}`} />
                    <span>{loading || retryingQueue ? 'جاري إعادة المحاولة...' : 'إعادة محاولة الإرسال يدوياً'}</span>
                  </button>
                )}
              </div>
            )}

            {/* The core interactive field steps */}
            <div className={`p-4 sm:p-8 ${monitoringActive ? 'select-none' : ''}`}>
              <AnimatePresence mode="wait">
                <motion.div
                  key={step}
                  initial={{ opacity: 0, x: -10 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: 10 }}
                  transition={{ duration: 0.15 }}
                >
                  {/* STEP 0: BASIC INFORMATION WITH SESSIONS BANNERS */}
                  {step === 0 && (
                    <div className="space-y-6">
                      {/* Enriched Diagnostic Session Header for multi-teachers */}
                      <div className="bg-slate-50 border border-slate-200 rounded-2xl p-5 space-y-3.5 text-right">
                        <div className="flex items-center justify-between border-b border-slate-200/60 pb-2.5">
                          <span className="bg-blue-100 text-blue-800 border border-blue-200 text-xs font-extrabold px-3 py-0.5 rounded-full">
                            جلسة تشخيص مفعلة: {activeSession.sessionId}
                          </span>
                          <h4 className="font-extrabold text-slate-800 text-sm">تفاصيل الصف الدراسي</h4>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs font-bold text-slate-600">
                          <div>
                            <span className="text-slate-400 block mb-1">المؤسسة التعليمية:</span>
                            <span className="text-slate-800 text-sm font-extrabold">{activeSession.institution}</span>
                          </div>
                          <div>
                            <span className="text-slate-400 block mb-1">المدينة / الإقليم:</span>
                            <span className="text-slate-800 text-sm font-extrabold">{activeSession.province}</span>
                          </div>
                          <div>
                            <span className="text-slate-400 block mb-1">المستوى والمسلك:</span>
                            <span className="text-slate-800 text-sm font-extrabold">{activeSession.level} - {activeSession.stream}</span>
                          </div>
                          <div>
                            <span className="text-slate-400 block mb-1">عنوان الجلسة / القسم:</span>
                            <span className="text-indigo-600 text-sm font-extrabold">{activeSession.title} (القسم: {activeSession.classNumber})</span>
                          </div>
                        </div>
                      </div>

                      <div className="border bg-gradient-to-br from-indigo-50 to-blue-50/40 border-indigo-100 rounded-2xl p-6 text-indigo-950">
                        <h4 className="font-extrabold text-lg mb-2 flex items-center gap-2 text-indigo-900">
                          <Sparkles className="w-5 h-5 text-indigo-500" />
                          أهلاً بك يا بطل الفكر في فِيلوسكان
                        </h4>
                        <p className="text-sm text-indigo-800/90 leading-relaxed">
                          هذه استمارة تشخيصية وليست اختباراً مدرسياً بالاختيار الخاطئ أو الصحيح. الغرض منها هو مساعدتك ومساعدة معلمك على معرفة الطريقة التي يشتغل بها ذهنك الإبداعي لتأسيس نقاش مثمر يناسبك. يرجى الإجابة بمنتهى الأمانة والشفافية.
                        </p>
                      </div>

                      <div>
                        <label className="block text-slate-700 font-bold mb-2.5">
                          الاسم واللقب (الاسم الكامل):
                        </label>
                        <div className="relative">
                          <input
                            type="text"
                            value={studentName}
                            onChange={(e) => setStudentName(e.target.value)}
                            {...buildAnswerFieldIntegrityProps('studentName', handleAnswerPasteBlocked)}
                            onPaste={(e) => buildAnswerFieldIntegrityProps('studentName', handleAnswerPasteBlocked).onPaste(e)}
                            placeholder="اكتب اسمك الكامل هنا..."
                            className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3.5 px-4 pr-11 text-slate-800 text-base focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition duration-150"
                            dir="rtl"
                          />
                          <User className="absolute right-4 top-4 text-slate-400 w-5 h-5" />
                        </div>
                        <p className="text-slate-400 text-xs mt-2">
                          * نستخدم اسمك من أجل تدوين التقرير في فضاء الأستاذ لمساعدتك تربوياً.
                        </p>
                      </div>
                    </div>
                  )}

                  {/* STEP 1: AXIS 1 - ORIGINAL CONCEIPT OF PHILOSOPHY */}
                  {step === 1 && (
                    <div className="space-y-6">
                      <div>
                        <label className="block text-slate-700 font-bold mb-2.5">
                          ما معنى الفلسفة بالنسبة لك؟ (عبّر بحُرية تامة):
                        </label>
                        <textarea
                          rows={4}
                          value={answers.philosophyMeaning}
                          onChange={(e) => handleTextChange('philosophyMeaning', e.target.value)}
                          {...buildAnswerFieldIntegrityProps('philosophyMeaning', handleAnswerPasteBlocked)}
                          onPaste={(e) => buildAnswerFieldIntegrityProps('philosophyMeaning', handleAnswerPasteBlocked).onPaste(e)}
                          placeholder="اكتب المعنى التلقائي أو ما تظنه بصدق عن الفلسفة..."
                          className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 text-slate-800 text-base focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition"
                        ></textarea>
                      </div>

                      <div>
                        <label className="block text-slate-700 font-bold mb-3">
                          كيف تشكلت لديك هذه الفكرة المسبقة؟
                        </label>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          {['المدرسة', 'الإنترنت', 'المحيط الاجتماعي', 'لا فكرة مسبقة'].map((opt) => (
                            <button
                              key={opt}
                              type="button"
                              onClick={() => handleSelectChange('sourceOfIdea', opt)}
                              className={`min-h-[48px] p-4 rounded-xl border text-right transition duration-150 flex items-center justify-between text-sm ${
                                answers.sourceOfIdea === opt
                                  ? 'bg-blue-50/60 border-blue-500 text-blue-700 font-bold'
                                  : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                              }`}
                            >
                              <span>{opt}</span>
                              {answers.sourceOfIdea === opt && <CheckCircle2 className="w-5 h-5 text-blue-600 shrink-0" />}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* STEP 2: AXIS 2 - EMOTIONAL DIMENSION */}
                  {step === 2 && (
                    <div className="space-y-6">
                      <div>
                        <label className="block text-slate-700 font-bold mb-3">
                          عند سماع كلمة “الفلسفة”، بماذا تشعر في الغالب؟
                        </label>
                        <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                          {[
                            { name: 'فضول', color: 'hover:border-blue-400', active: 'bg-blue-50 border-blue-500 text-blue-700 font-bold' },
                            { name: 'خوف', color: 'hover:border-red-400', active: 'bg-red-50 border-red-500 text-red-700 font-bold' },
                            { name: 'صعوبة', color: 'hover:border-amber-400', active: 'bg-amber-50 border-amber-500 text-amber-700 font-bold' },
                            { name: 'حياد', color: 'hover:border-slate-400', active: 'bg-slate-100 border-slate-400 text-slate-700 font-bold' },
                            { name: 'إعجاب', color: 'hover:border-emerald-400', active: 'bg-emerald-50 border-emerald-500 text-emerald-700 font-bold' }
                          ].map((opt) => (
                            <button
                              key={opt.name}
                              type="button"
                              onClick={() => handleSelectChange('feelingWhenHearing', opt.name)}
                              className={`min-h-[48px] p-4 rounded-xl border text-center transition duration-150 text-sm flex items-center justify-center ${
                                answers.feelingWhenHearing === opt.name
                                  ? opt.active
                                  : `bg-white border-slate-200 text-slate-700 ${opt.color}`
                              }`}
                            >
                              <span>{opt.name}</span>
                            </button>
                          ))}
                        </div>
                      </div>

                      <div>
                        <label className="block text-slate-700 font-bold mb-2.5">
                          علل برأيك الشخصي سبب اختيارك لهذا الشعور:
                        </label>
                        <textarea
                          rows={3}
                          value={answers.feelingJustification}
                          onChange={(e) => handleTextChange('feelingJustification', e.target.value)}
                          {...buildAnswerFieldIntegrityProps('feelingJustification', handleAnswerPasteBlocked)}
                          onPaste={(e) => buildAnswerFieldIntegrityProps('feelingJustification', handleAnswerPasteBlocked).onPaste(e)}
                          placeholder="مثلاً: أخاف من صعوبتها، يراودني الفضول للمواضيع الغريبة، أعتبرها مادة للحفظ فقط..."
                          className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 text-slate-800 text-base focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition"
                        ></textarea>
                      </div>
                    </div>
                  )}

                  {/* STEP 3: AXIS 3 - THINKING STYLE */}
                  {step === 3 && (
                    <div className="space-y-6">
                      <div>
                        <label className="block text-slate-700 font-bold mb-3">
                          عند مواجهة سؤال كبير مثل: “ما معنى الحرية؟”، كيف يتفاعل ذهنك؟
                        </label>
                        <div className="grid grid-cols-1 gap-3">
                          {[
                            'أفكر في أمثلة من الواقع',
                            'أبحث عن جواب جاهز',
                            'أعتبره صعباً',
                            'أطلب المساعدة'
                          ].map((opt) => (
                            <button
                              key={opt}
                              type="button"
                              onClick={() => handleSelectChange('reactionToFreedomQuestion', opt)}
                              className={`min-h-[48px] p-4 rounded-xl border text-right transition duration-150 flex items-center justify-between text-sm ${
                                answers.reactionToFreedomQuestion === opt
                                  ? 'bg-blue-50 border-blue-500 text-blue-700 font-bold'
                                  : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                              }`}
                            >
                              <span>{opt}</span>
                              {answers.reactionToFreedomQuestion === opt && <CheckCircle2 className="w-5 h-5 text-blue-600 shrink-0" />}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div>
                        <label className="block text-slate-700 font-bold mb-2.5">
                          برأيك، أي الأسئلة التالية تعتبر سؤالاً فلسفياً؟ (يمكنك اختيار أكثر من سؤال):
                        </label>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          {[
                            'لماذا نعيش؟',
                            'كيف تعمل السيارة؟',
                            'هل الخير موجود؟',
                            'ما أكبر عدد؟'
                          ].map((q) => {
                            const isSelected = answers.selectedPhilosophicalQuestions.includes(q);
                            return (
                              <button
                                key={q}
                                type="button"
                                onClick={() => handleToggleQuestion(q)}
                                className={`min-h-[48px] p-4 rounded-xl border text-right transition duration-150 flex items-center justify-between cursor-pointer text-sm ${
                                  isSelected
                                    ? 'bg-blue-50/80 border-blue-400 text-blue-700 font-bold'
                                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                                }`}
                              >
                                <span>{q}</span>
                                <input
                                  type="checkbox"
                                  checked={isSelected}
                                  onChange={() => {}}
                                  className="w-5 h-5 accent-blue-600 shrink-0"
                                />
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* STEP 6: CUSTOM ADDITIONAL QUESTIONS */}
                  {step === 6 && customQuestions.length > 0 && (
                    <div className="space-y-6 text-right" dir="rtl">
                      <div className="bg-indigo-50/50 border border-indigo-100 rounded-2xl p-4 mb-4 text-right">
                        <span className="text-indigo-800 text-xs font-black">
                          الأسئلة الإضافية المخصصة للأستاذ · {customQuestions.length} بنود
                        </span>
                        <p className="text-xs text-indigo-700 font-semibold mt-1.5">
                          أضاف أستاذك هذه الأسئلة المخصصة لاستكشاف مهارات ومعارف إضافية تتماشى مع خطته البيداغوجية لقسمك:
                        </p>
                      </div>

                      <QuestionRenderer
                        questions={customQuestions}
                        answers={customAnswers}
                        onChange={(qid, val) => setCustomAnswers((prev) => ({ ...prev, [qid]: val }))}
                        onIntegrityEvent={handleAnswerPasteBlocked}
                        onProctorViolation={monitoringActive ? addViolation : undefined}
                      />
                    </div>
                  )}

                  {/* STEP 4: AXIS 4 - COGNITIVE VALUE */}
                  {step === 4 && (
                    <div className="space-y-8">
                      <div className="space-y-3">
                        <label className="text-slate-700 font-bold flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                          <span>ما مدى موافقتك على القول: “الفلسفة تساعد على فهم الذات والعالم”؟</span>
                          <span className="text-blue-600 font-bold font-mono text-base">{answers.valueRating} / 5</span>
                        </label>
                        <div className="flex justify-between text-xs text-slate-400">
                          <span>أرفض بشدة (1)</span>
                          <span>متردد (3)</span>
                          <span>أوافق تماماً (5)</span>
                        </div>
                        <div className="grid grid-cols-5 gap-2">
                          {[1, 2, 3, 4, 5].map((num) => (
                            <button
                              key={num}
                              type="button"
                              onClick={() => handleNumberChange('valueRating', num)}
                              className={`min-h-[46px] rounded-xl border font-mono font-black text-base transition cursor-pointer ${
                                answers.valueRating === num
                                  ? 'bg-blue-600 border-blue-600 text-white shadow-sm'
                                  : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                              }`}
                            >
                              {num}
                            </button>
                          ))}
                        </div>
                        <input
                          type="range"
                          min="1"
                          max="5"
                          step="1"
                          value={answers.valueRating}
                          onChange={(e) => handleNumberChange('valueRating', parseInt(e.target.value))}
                          className="w-full h-3 bg-slate-200 rounded-lg appearance-none cursor-pointer accent-blue-600"
                        />
                      </div>

                      <div>
                        <label className="block text-slate-700 font-bold mb-3">
                          برأيك الخاص، ما هو الهدف الأسمى والأساسي للفلسفة؟
                        </label>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          {['النجاح الدراسي', 'تعلم التفكير', 'حفظ المعلومات', 'النقاش'].map((opt) => (
                            <button
                              key={opt}
                              type="button"
                              onClick={() => handleSelectChange('philosophyPrimaryGoal', opt)}
                              className={`min-h-[48px] p-4 rounded-xl border text-right transition duration-150 flex items-center justify-between cursor-pointer text-sm ${
                                answers.philosophyPrimaryGoal === opt
                                  ? 'bg-blue-50 border-blue-500 text-blue-700 font-bold'
                                  : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                              }`}
                            >
                              <span>{opt}</span>
                              {answers.philosophyPrimaryGoal === opt && <CheckCircle2 className="w-5 h-5 text-blue-600 shrink-0" />}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* STEP 5: AXIS 5 - DEBATE READINESS */}
                  {step === 5 && (
                    <div className="space-y-6">
                      <div>
                        <label className="block text-slate-700 font-bold mb-3">
                          خلال مناقشة حول موضوع شائك ليس له جواب نهائي واحد ووحيد:
                        </label>
                        <div className="grid grid-cols-1 gap-3">
                          {[
                            'أشارك برأيي',
                            'أستمع فقط',
                            'أتوتر',
                            'أرفض المشاركة'
                          ].map((opt) => (
                            <button
                              key={opt}
                              type="button"
                              onClick={() => handleSelectChange('debateReaction', opt)}
                              className={`min-h-[48px] p-4 rounded-xl border text-right transition duration-150 flex items-center justify-between text-sm ${
                                answers.debateReaction === opt
                                  ? 'bg-blue-50 border-blue-500 text-blue-700 font-bold'
                                  : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                              }`}
                            >
                              <span>{opt}</span>
                              {answers.debateReaction === opt && <CheckCircle2 className="w-5 h-5 text-blue-600 shrink-0" />}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div>
                        <label className="block text-slate-700 font-bold mb-2.5">
                          هل تتوقع النجاح الحقيقي في دراسة الفلسفة هذا العام؟ ولماذا؟
                        </label>
                        <textarea
                          rows={3}
                          value={answers.expectSuccess}
                          onChange={(e) => handleTextChange('expectSuccess', e.target.value)}
                          {...buildAnswerFieldIntegrityProps('expectSuccess', handleAnswerPasteBlocked)}
                          onPaste={(e) => buildAnswerFieldIntegrityProps('expectSuccess', handleAnswerPasteBlocked).onPaste(e)}
                          placeholder="نعم لأنني أحب الكتابة، أو لا لأنني أجد التعبير صعباً، أو أخاف من صرامة التصحيح..."
                          className="w-full bg-slate-50 border border-slate-200 rounded-xl py-3 px-4 text-slate-800 text-base focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition"
                        ></textarea>
                      </div>
                    </div>
                  )}
                </motion.div>
              </AnimatePresence>

              {/* Navigation Actions below cards */}
              <div className={`flex items-center mt-6 sm:mt-8 pt-5 sm:pt-6 border-t border-slate-100 gap-2.5 sm:gap-4 ${step === 0 && isFormLocked ? 'justify-end' : 'justify-between'}`}>
                {(step > 0 || !isFormLocked) && (
                  <button
                    type="button"
                    disabled={loading}
                    onClick={step === 0 ? onBackToHome : prevStep}
                    className="flex-1 sm:flex-initial min-h-[48px] py-3 px-4 sm:px-6 rounded-xl border border-slate-200 font-bold text-xs sm:text-sm text-slate-600 hover:bg-slate-50 hover:text-slate-800 disabled:opacity-50 disabled:cursor-not-allowed transition duration-150 flex items-center justify-center gap-1 sm:gap-1.5"
                  >
                    <ChevronRight className="w-4 h-4 sm:w-5 sm:h-5" />
                    <span>{step === 0 ? 'إلغاء واسترجاع' : 'السابق'}</span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={loading}
                  onClick={nextStep}
                  className="flex-[1.3] sm:flex-initial min-h-[48px] py-3 px-5 sm:px-8 bg-blue-600 text-white rounded-xl font-bold text-xs sm:text-sm hover:bg-blue-700 disabled:bg-slate-400 disabled:cursor-not-allowed transition duration-150 flex items-center justify-center gap-1 sm:gap-1.5 focus:ring-4 focus:ring-blue-500/10 shadow-lg shadow-blue-500/10"
                >
                  {loading ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin"></div>
                      <span>جاري المعالجة...</span>
                    </>
                  ) : (
                    <>
                      <span>{step === maxStep ? 'تقديم وتحليل المعطيات 🤖' : 'التالي'}</span>
                      <ChevronLeft className="w-4 h-4 sm:w-5 sm:h-5" />
                    </>
                  )}
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <StudentSimulator
        isOpen={isSimulatorOpen}
        mode="modal"
        title={activeSession?.title || 'استمارة تشخيص تمثلات الفلسفة'}
        description={
          activeSession?.formTitle
            ? `معاينة الاستمارة المخصصة: ${activeSession.formTitle}`
            : 'معاينة تفاعلية كاملة لجميع أسئلة الجلسة التشخيصية كما تظهر للتلميذ.'
        }
        questions={simulatorQuestions}
        sessionMeta={{
          sessionId: activeSession?.sessionId,
          institution: activeSession?.institution,
          province: activeSession?.province,
          level: activeSession?.level,
          stream: activeSession?.stream,
          classNumber: activeSession?.classNumber,
        }}
        initialAnswers={simulatorInitialAnswers}
        returnLabel="إغلاق والعودة إلى الاستمارة"
        onClose={() => setIsSimulatorOpen(false)}
      />
      </div>
    </div>
  );
}
