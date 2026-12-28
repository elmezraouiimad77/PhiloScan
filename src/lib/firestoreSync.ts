/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { resolveApiUrl } from './apiClient';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  auth,
  db,
  generateOwnerRef,
  getStudentRequestHeaders,
  handleFirestoreError,
  invalidateStudentGuestToken,
  OperationType,
  resolveActiveStudentIdentity,
  studentAuth,
  studentDb,
} from './firebase';
import { normalizeSessionCodeInput } from './sessionCode';
import {
  deriveLegacySessionFlags,
  normalizeSessionLifecycle,
  type SyncState,
} from './domainContracts';
import {
  DiagnosticSession,
  FormDocument,
  FormQuestion,
  IntegritySummary,
  PedagogicalNotification,
  PedagogicalResource,
  StudentSubmission,
  TeacherNotificationSettings,
  ViolationEventRecord,
} from '../types';
import {
  getViolationEventMeta,
  MAX_VIOLATION_EVENTS_PER_SESSION,
} from './answerIntegrity';
import {
  enqueueOfflineSubmission,
  getPendingOfflineSubmissions,
  getPendingViolationEvents,
  hasVerifiedConfirmedSubmissionReceipt,
  PendingOfflineSubmission,
  recordConfirmedSubmissionReceipt,
  removePendingOfflineSubmission,
  removePendingViolationEvent,
} from './localStore';

export interface FirestoreOps {
  collection: typeof collection;
  deleteDoc: typeof deleteDoc;
  doc: typeof doc;
  getDoc: typeof getDoc;
  getDocs: typeof getDocs;
  onSnapshot: typeof onSnapshot;
  orderBy: typeof orderBy;
  query: typeof query;
  serverTimestamp: typeof serverTimestamp;
  setDoc: typeof setDoc;
  updateDoc: typeof updateDoc;
  where: typeof where;
  writeBatch: typeof writeBatch;
}

const defaultFirestoreOps: FirestoreOps = {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
};

function resolveOps(ctx?: FirestoreSyncContextOverride): FirestoreOps {
  if (!ctx?.ops) return defaultFirestoreOps;
  return { ...defaultFirestoreOps, ...ctx.ops };
}

export type PublicSessionLookupSource =
  | 'firestore-sdk'
  | 'firestore-rest'
  | 'firestore-private'
  | 'server-api'
  | 'none';

export interface PublicSessionLookupResult {
  ok: boolean;
  session: DiagnosticSession | null;
  errorCode?: string;
  errorMessage?: string;
  httpStatus?: number;
  source?: PublicSessionLookupSource;
}

export interface FirestoreSyncContextOverride {
  db?: any;
  studentDb?: any;
  uid?: string | null;
  email?: string | null;
  isAdmin?: boolean;
  ops?: Partial<FirestoreOps>;
  fetchPublicRest?: (
    cleanId: string
  ) => Promise<DiagnosticSession | PublicSessionLookupResult | null>;
}

export interface FormSaveResult {
  ok: boolean;
  form: FormDocument;
  error?: string;
}

export interface SessionSaveResult {
  ok: boolean;
  session: DiagnosticSession;
  skippedOwnershipMismatch?: boolean;
  error?: string;
}

export type SubmissionFailureKind = 'cloud_pending' | 'submission_failed' | 'verification_required';

export interface SubmissionSaveResult {
  ok: boolean;
  submission: StudentSubmission;
  alreadyExists?: boolean;
  verificationRequired?: boolean;
  failureKind?: SubmissionFailureKind;
  errorCode?: string;
  error?: string;
}

export interface FirestoreActionResult {
  ok: boolean;
  error?: string;
}

function sanitizeId(raw: string): string {
  return (raw || 'id_' + Date.now().toString(36)).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
}

function toIsoTimestamp(val: any): string | undefined {
  if (!val) return undefined;
  if (typeof val === 'string') return val;
  if (typeof val?.toDate === 'function') {
    try {
      return val.toDate().toISOString();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function isPermissionDeniedError(error: any): boolean {
  const msg = String(error?.message || '');
  const code = String(error?.code || '');
  return (
    code === 'permission-denied' ||
    msg.includes('Missing or insufficient permissions') ||
    msg.includes('PERMISSION_DENIED')
  );
}

function stripUndefinedDeep<T>(value: T): T {
  if (value === undefined) {
    return undefined as T;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => stripUndefinedDeep(item))
      .filter((item) => item !== undefined) as unknown as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    // Preserve Firestore FieldValue sentinels (e.g. serverTimestamp()), Date instances, etc.
    return value;
  }
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(value as Record<string, any>)) {
    if (v === undefined) continue;
    const cleaned = stripUndefinedDeep(v);
    if (cleaned !== undefined) {
      clean[k] = cleaned;
    }
  }
  return clean as T;
}

export function classifyFirestoreFailure(error: any): {
  failureKind: SubmissionFailureKind;
  errorCode: string;
} {
  const code = String(error?.code || '').toLowerCase().trim();
  const msg = String(error?.message || '').toLowerCase();

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { failureKind: 'cloud_pending', errorCode: code || 'offline' };
  }

  if (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    code === 'aborted' ||
    code === 'resource-exhausted' ||
    code === 'internal' ||
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network error') ||
    msg.includes('the client is offline') ||
    msg.includes('unavailable') ||
    msg.includes('timeout')
  ) {
    return { failureKind: 'cloud_pending', errorCode: code || 'network-unavailable' };
  }

  if (
    isPermissionDeniedError(error) ||
    code === 'unauthenticated' ||
    code === 'invalid-argument' ||
    code === 'failed-precondition' ||
    code === 'not-found' ||
    code === 'already-exists' ||
    msg.includes('unsupported field value') ||
    msg.includes('invalid data') ||
    msg.includes('permission')
  ) {
    return { failureKind: 'submission_failed', errorCode: code || 'firestore-rejected' };
  }

  return { failureKind: 'cloud_pending', errorCode: code || 'unknown-transient' };
}

function recordFirestoreErrorSafe(error: unknown, operationType: OperationType, path: string | null): string {
  const rawMsg = error instanceof Error ? error.message : String(error || 'Firestore error');
  if (isPermissionDeniedError(error)) {
    try {
      handleFirestoreError(error, operationType, path);
    } catch {
      // Structured error already logged by handleFirestoreError; caller handles failureKind cleanly
    }
  }
  return rawMsg;
}

function resolveTeacherContext(ctx?: FirestoreSyncContextOverride) {
  if (ctx && ('db' in ctx || 'uid' in ctx || 'email' in ctx || 'isAdmin' in ctx)) {
    const email = ctx.email ? String(ctx.email).toLowerCase().trim() : null;
    return {
      targetDb: ctx.db || db,
      uid: ctx.uid ?? null,
      email,
      isAdmin: Boolean(ctx.isAdmin || email === 'phillofikr@gmail.com'),
    };
  }
  const user = auth.currentUser;
  const isVerifiedTeacher = Boolean(user && !user.isAnonymous && user.emailVerified && user.email);
  const email = isVerifiedTeacher && user?.email ? user.email.toLowerCase().trim() : null;
  return {
    targetDb: db,
    uid: isVerifiedTeacher ? user!.uid : null,
    email,
    isAdmin: Boolean(isVerifiedTeacher && email === 'phillofikr@gmail.com'),
  };
}

/**
 * Phase C1.1: Strict UID-first ownership verification shared by client sync paths.
 * - Never grants implicit ownership to platform admin role.
 * - Never allows email match to override a non-empty UID mismatch.
 * - Allows normalized email match ONLY as legacy compatibility when record has no UID.
 */
function isVerifiedOwnerOfFirestoreRecord(
  uid: string | null | undefined,
  email: string | null | undefined,
  record:
    | { teacherId?: unknown; teacher_id?: unknown; teacherEmail?: unknown; teacher_email?: unknown }
    | null
    | undefined
): boolean {
  if (!uid || !record) return false;
  const recUid = String(record.teacherId ?? record.teacher_id ?? '').trim();
  const recEmail = String(record.teacherEmail ?? record.teacher_email ?? '').toLowerCase().trim();
  const actorUid = String(uid).trim();
  const actorEmail = String(email || '').toLowerCase().trim();

  if (recUid) {
    return Boolean(actorUid && recUid === actorUid);
  }
  if (recEmail && actorEmail) {
    return recEmail === actorEmail;
  }
  return false;
}

function resolveStudentReadDb(ctx?: FirestoreSyncContextOverride) {
  return ctx?.studentDb || ctx?.db || studentDb;
}

export function sanitizeQuestionsForFirestore(
  questions: any[] | undefined,
  maxItems = 100
): FormQuestion[] {
  if (!Array.isArray(questions)) return [];
  const allowedTypes = new Set([
    'short',
    'long',
    'single',
    'multi',
    'scale',
    'boolean',
    'order',
    'grid',
    'file',
    'open',
  ]);
  const allowedDims = new Set([
    'التصور الأولي',
    'البعد الوجداني',
    'التفكير النقدي',
    'الاستدلال والحجاج',
    'الاستعداد للمناقشة',
    'تقييم عام',
  ]);

  return questions.slice(0, maxItems).map((q: any, idx: number) => {
    const rawType = String(q?.type || 'long').trim();
    const type = (allowedTypes.has(rawType) ? rawType : 'long') as FormQuestion['type'];
    const clean: FormQuestion & { isCustom?: boolean } = {
      id: String(q?.id || `q_${idx + 1}`).trim().slice(0, 128) || `q_${idx + 1}`,
      type,
      label: String(q?.label || 'سؤال تشخيصي').trim().slice(0, 1000) || 'سؤال تشخيصي',
    };

    if (Array.isArray(q?.options)) {
      const opts = q.options
        .map((o: any) => String(o ?? '').trim().slice(0, 300))
        .filter(Boolean)
        .slice(0, 30);
      if (opts.length > 0) clean.options = opts;
    }
    if (typeof q?.required === 'boolean') {
      clean.required = q.required;
    }
    if (typeof q?.dimension === 'string' && allowedDims.has(q.dimension)) {
      clean.dimension = q.dimension as FormQuestion['dimension'];
    }
    if (typeof q?.weight === 'number' && Number.isFinite(q.weight)) {
      clean.weight = Math.max(1, Math.min(5, Math.round(q.weight)));
    }
    if (typeof q?.hint === 'string' && q.hint.trim()) {
      clean.hint = q.hint.trim().slice(0, 500);
    }
    if (Array.isArray(q?.gridColumns)) {
      const cols = q.gridColumns
        .map((c: any) => String(c ?? '').trim().slice(0, 120))
        .filter(Boolean)
        .slice(0, 12);
      if (cols.length > 0) clean.gridColumns = cols;
    }
    if (typeof q?.acceptedFileTypes === 'string' && q.acceptedFileTypes.trim()) {
      clean.acceptedFileTypes = q.acceptedFileTypes.trim().slice(0, 120);
    }
    if (typeof q?.isCustom === 'boolean') {
      clean.isCustom = q.isCustom;
    }
    return clean;
  });
}

function generateSessionCodeCandidate(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return `PS-${suffix}`;
}

const inFlightTeacherEnsure = new Map<string, Promise<{ exists: boolean; isDisabled: boolean; role: string }>>();
const verifiedTeacherCache = new Map<string, { exists: boolean; isDisabled: boolean; role: string }>();

export function clearTeacherProfileCache(uid?: string) {
  if (uid) {
    inFlightTeacherEnsure.delete(uid);
    verifiedTeacherCache.delete(uid);
  } else {
    inFlightTeacherEnsure.clear();
    verifiedTeacherCache.clear();
  }
}

/**
 * Ensures a verified Firebase user has a valid /teachers/{uid} profile adhering to strict self-registration rules.
 * Deduplicates concurrent calls per UID to prevent create/read races on startup.
 */
export async function ensureTeacherProfileInFirestore(profile: {
  fullName?: string;
  school?: string;
  regionalAcademy?: string;
  province?: string;
  specialty?: string;
  yearsOfExperience?: string | number;
}): Promise<{ exists: boolean; isDisabled: boolean; role: string }> {
  const user = auth.currentUser;
  if (!user || user.isAnonymous || !user.emailVerified || !user.email) {
    return { exists: false, isDisabled: false, role: 'teacher' };
  }

  const cached = verifiedTeacherCache.get(user.uid);
  if (cached && cached.exists) {
    return cached;
  }

  const existingInFlight = inFlightTeacherEnsure.get(user.uid);
  if (existingInFlight) {
    return existingInFlight;
  }

  const promise = (async () => {
    try {
      const teacherRef = doc(db, 'teachers', user.uid);
      const snap = await getDoc(teacherRef);
      if (snap.exists()) {
        const data = snap.data() as any;
        const isDisabled = Boolean(data.isDisabled);
        if (!isDisabled && (!data.uid || data.isDisabled === undefined || !data.createdAt)) {
          const backfill: Record<string, any> = {
            updatedAt: serverTimestamp(),
          };
          if (!data.uid) backfill.uid = user.uid;
          if (data.isDisabled === undefined) backfill.isDisabled = false;
          if (!data.createdAt) backfill.createdAt = serverTimestamp();
          await updateDoc(teacherRef, backfill).catch(() => {});
        }
        const res = {
          exists: true,
          isDisabled,
          role: String(data.role || 'teacher'),
        };
        verifiedTeacherCache.set(user.uid, res);
        return res;
      }

      const parsedYears =
        profile.yearsOfExperience !== undefined && profile.yearsOfExperience !== ''
          ? Math.max(0, Math.min(80, Math.round(Number(profile.yearsOfExperience) || 0)))
          : undefined;

      const resolvedFullName =
        String(profile.fullName || user.displayName || user.email.split('@')[0] || 'الأستاذ')
          .trim()
          .slice(0, 256) || 'الأستاذ';

      const payload: Record<string, any> = {
        uid: user.uid,
        email: user.email.trim(),
        fullName: resolvedFullName,
        role: 'teacher',
        isDisabled: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (profile.school && String(profile.school).trim()) {
        payload.school = String(profile.school).trim().slice(0, 256);
      }
      if (profile.regionalAcademy && String(profile.regionalAcademy).trim()) {
        payload.regionalAcademy = String(profile.regionalAcademy).trim().slice(0, 256);
      }
      if (profile.province && String(profile.province).trim()) {
        payload.province = String(profile.province).trim().slice(0, 128);
      }
      if (profile.specialty && String(profile.specialty).trim()) {
        payload.specialty = String(profile.specialty).trim().slice(0, 128);
      }
      if (parsedYears !== undefined && !Number.isNaN(parsedYears)) {
        payload.yearsExperience = parsedYears;
      }

      await setDoc(teacherRef, payload);
      const created = { exists: true, isDisabled: false, role: 'teacher' };
      verifiedTeacherCache.set(user.uid, created);
      return created;
    } catch (err: any) {
      console.warn('Firestore teacher profile registration warning:', err?.message || err);
      return { exists: false, isDisabled: false, role: 'teacher' };
    } finally {
      inFlightTeacherEnsure.delete(user.uid);
    }
  })();

  inFlightTeacherEnsure.set(user.uid, promise);
  return promise;
}

async function ensureVerifiedTeacherReady(ctx?: FirestoreSyncContextOverride): Promise<boolean> {
  if (ctx && ('db' in ctx || 'uid' in ctx || 'email' in ctx || 'isAdmin' in ctx)) {
    return Boolean(ctx.uid);
  }
  const user = auth.currentUser;
  if (!user || user.isAnonymous || !user.emailVerified || !user.email) {
    return false;
  }
  if (user.email.toLowerCase().trim() === 'phillofikr@gmail.com') {
    return true;
  }
  let hint: Record<string, any> = {};
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem('philoscan_teacher_session');
      if (raw) hint = JSON.parse(raw) || {};
    } catch {
      // ignore invalid cache
    }
  }
  const res = await ensureTeacherProfileInFirestore({
    fullName: user.displayName || hint.fullName || undefined,
    school: hint.school || undefined,
    regionalAcademy: hint.regionalAcademy || undefined,
    province: hint.province || undefined,
    specialty: hint.specialty || undefined,
    yearsOfExperience: hint.yearsOfExperience,
  });
  return res.exists && !res.isDisabled;
}

/**
 * Creates or updates a questionnaire form in Firestore (`forms/{formId}`).
 * Never marks `syncState: 'synced'` unless the Firestore write succeeds.
 */
export async function saveFormToFirestore(
  form: FormDocument,
  ctx?: FirestoreSyncContextOverride
): Promise<FormSaveResult> {
  const { targetDb, uid, email } = resolveTeacherContext(ctx);
  const nowIso = new Date().toISOString();
  const cleanId = sanitizeId(form.formId || `form-${Date.now()}`);
  const sanitizedQuestions = sanitizeQuestionsForFirestore(form.questions, 100);
  const baseForm: FormDocument = {
    ...form,
    formId: cleanId,
    questions: sanitizedQuestions,
    teacherEmail: (email || form.teacherEmail || '').toLowerCase().trim(),
  };

  if (!uid) {
    return {
      ok: false,
      form: {
        ...baseForm,
        syncState: 'cloud_pending',
        localUpdatedAt: nowIso,
      },
      error: 'يتطلب الحفظ السحابي تسجيل الدخول بحساب الأستاذ في Firebase.',
    };
  }

  const path = `forms/${cleanId}`;
  try {
    const teacherReady = await ensureVerifiedTeacherReady(ctx);
    if (!teacherReady) {
      return {
        ok: false,
        form: {
          ...baseForm,
          syncState: 'cloud_pending',
          localUpdatedAt: nowIso,
        },
        error: 'يتطلب الحفظ السحابي اكتمال التحقق من ملف الأستاذ في Firestore.',
      };
    }
    const formRef = doc(targetDb, 'forms', cleanId);
    const existingSnap = await getDoc(formRef);

    if (existingSnap.exists()) {
      const existingData = existingSnap.data() as any;
      const updatePayload: Record<string, any> = {
        title: String(baseForm.title || 'استمارة تشخيصية').trim().slice(0, 200),
        description: String(baseForm.description || '').trim().slice(0, 2000),
        questions: sanitizedQuestions,
        status: ['saved', 'published', 'ready'].includes(baseForm.status) ? baseForm.status : 'saved',
        updatedAt: serverTimestamp(),
      };
      if (baseForm.teacherEmail) updatePayload.teacherEmail = baseForm.teacherEmail.slice(0, 200);
      if (baseForm.level !== undefined) updatePayload.level = String(baseForm.level || '').slice(0, 100);
      if (baseForm.stream !== undefined) updatePayload.stream = String(baseForm.stream || '').slice(0, 100);
      if (baseForm.classNumber !== undefined) updatePayload.classNumber = String(baseForm.classNumber || '').slice(0, 40);
      if (baseForm.lessonTopic !== undefined) updatePayload.lessonTopic = String(baseForm.lessonTopic || '').slice(0, 200);
      if (baseForm.pedagogicalGoal !== undefined) updatePayload.pedagogicalGoal = String(baseForm.pedagogicalGoal || '').slice(0, 1000);
      if (baseForm.aim !== undefined) updatePayload.aim = String(baseForm.aim || '').slice(0, 1000);
      if (Array.isArray(baseForm.measuredIndicators)) {
        updatePayload.measuredIndicators = baseForm.measuredIndicators
          .map((x) => String(x || '').slice(0, 120))
          .filter(Boolean)
          .slice(0, 20);
      }

      await updateDoc(formRef, updatePayload);
      return {
        ok: true,
        form: {
          ...baseForm,
          teacherId: existingData.teacherId || uid,
          isTemplate: Boolean(existingData.isTemplate),
          createdAt: toIsoTimestamp(existingData.createdAt) || baseForm.createdAt || nowIso,
          updatedAt: nowIso,
          syncState: 'synced',
          cloudSyncedAt: nowIso,
          localUpdatedAt: nowIso,
        },
      };
    }

    const createPayload: Record<string, any> = {
      formId: cleanId,
      title: String(baseForm.title || 'استمارة تشخيصية').trim().slice(0, 200),
      description: String(baseForm.description || '').trim().slice(0, 2000),
      teacherId: uid,
      teacherEmail: (baseForm.teacherEmail || '').slice(0, 200),
      questions: sanitizedQuestions,
      status: ['saved', 'published', 'ready'].includes(baseForm.status) ? baseForm.status : 'saved',
      isTemplate: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (baseForm.level) createPayload.level = String(baseForm.level).slice(0, 100);
    if (baseForm.stream) createPayload.stream = String(baseForm.stream).slice(0, 100);
    if (baseForm.classNumber) createPayload.classNumber = String(baseForm.classNumber).slice(0, 40);
    if (baseForm.lessonTopic) createPayload.lessonTopic = String(baseForm.lessonTopic).slice(0, 200);
    if (baseForm.pedagogicalGoal) createPayload.pedagogicalGoal = String(baseForm.pedagogicalGoal).slice(0, 1000);
    if (baseForm.aim) createPayload.aim = String(baseForm.aim).slice(0, 1000);
    if (Array.isArray(baseForm.measuredIndicators) && baseForm.measuredIndicators.length > 0) {
      createPayload.measuredIndicators = baseForm.measuredIndicators
        .map((x) => String(x || '').slice(0, 120))
        .filter(Boolean)
        .slice(0, 20);
    }

    await setDoc(formRef, createPayload);
    return {
      ok: true,
      form: {
        ...baseForm,
        teacherId: uid,
        isTemplate: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        syncState: 'synced',
        cloudSyncedAt: nowIso,
        localUpdatedAt: nowIso,
      },
    };
  } catch (error: any) {
    const errMsg = recordFirestoreErrorSafe(error, OperationType.WRITE, path);
    console.warn('Firestore form save warning:', errMsg);
    return {
      ok: false,
      form: {
        ...baseForm,
        teacherId: baseForm.teacherId || uid,
        syncState: 'cloud_pending',
        localUpdatedAt: nowIso,
      },
      error: errMsg,
    };
  }
}

/**
 * Deletes a teacher-owned form from Firestore (`forms/{formId}`).
 */
export async function deleteFormInFirestore(
  formId: string,
  ctx?: FirestoreSyncContextOverride
): Promise<FirestoreActionResult> {
  const { targetDb, uid } = resolveTeacherContext(ctx);
  if (!uid) {
    return { ok: false, error: 'يتطلب الحذف السحابي تسجيل الدخول بحساب الأستاذ.' };
  }
  const cleanId = sanitizeId(formId);
  const path = `forms/${cleanId}`;
  try {
    await deleteDoc(doc(targetDb, 'forms', cleanId));
    return { ok: true };
  } catch (error: any) {
    const errMsg = recordFirestoreErrorSafe(error, OperationType.DELETE, path);
    console.warn('Firestore form delete warning:', errMsg);
    return { ok: false, error: errMsg };
  }
}

/**
 * Atomically creates a new diagnostic session across:
 * 1) `sessions/{sessionId}` (private teacher record + sanitized questions + customWeights)
 * 2) `publicSessions/{sessionId}` (zero PII, includes sanitized questions capped at 100)
 * 3) `ownerLinks/{ownerRef}` (opaque teacher linkage)
 */
export async function createSessionInFirestore(
  input: {
    sessionId?: string;
    institution: string;
    province?: string;
    level: string;
    stream: string;
    classNumber: string;
    title: string;
    teacherEmail?: string;
    teacherId?: string;
    formId?: string;
    formTitle?: string;
    questions?: FormQuestion[];
    supervisedMode?: boolean;
    customWeights?: DiagnosticSession['customWeights'];
  },
  ctx?: FirestoreSyncContextOverride
): Promise<SessionSaveResult> {
  const { targetDb, uid, email } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  const nowIso = new Date().toISOString();
  const sanitizedQuestions = sanitizeQuestionsForFirestore(input.questions, 100);
  const ownerRef = generateOwnerRef();

  const buildLocalDraft = (sid: string): DiagnosticSession => ({
    sessionId: sid,
    ownerRef,
    teacherId: uid || input.teacherId || '',
    teacherEmail: (email || input.teacherEmail || '').toLowerCase().trim(),
    institution: String(input.institution || '').slice(0, 200),
    province: String(input.province || '').slice(0, 120),
    level: String(input.level || '').slice(0, 100),
    stream: String(input.stream || '').slice(0, 100),
    classNumber: String(input.classNumber || '1').slice(0, 40),
    title: String(input.title || '').slice(0, 200),
    isActive: true,
    isFrozen: false,
    supervisedMode: Boolean(input.supervisedMode),
    formId: String(input.formId || 'official-perceptions').slice(0, 120),
    formTitle: String(input.formTitle || '').slice(0, 200),
    questions: sanitizedQuestions,
    ...(input.customWeights ? { customWeights: input.customWeights } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
    localUpdatedAt: nowIso,
  });

  if (!uid) {
    const fallbackId = sanitizeId((input.sessionId || generateSessionCodeCandidate()).toUpperCase().trim());
    return {
      ok: false,
      session: {
        ...buildLocalDraft(fallbackId),
        syncState: 'cloud_pending',
      },
      error: 'يتطلب إنشاء الجلسة في Firestore تسجيل الدخول بحساب الأستاذ.',
    };
  }

  let cleanId = input.sessionId ? sanitizeId(input.sessionId.toUpperCase().trim()) : '';
  const pathBase = cleanId || 'sessions';

  try {
    const teacherReady = await ensureVerifiedTeacherReady(ctx);
    if (!teacherReady) {
      const fallbackId = cleanId || generateSessionCodeCandidate();
      return {
        ok: false,
        session: {
          ...buildLocalDraft(fallbackId),
          syncState: 'cloud_pending',
        },
        error: 'يتطلب إنشاء الجلسة في Firestore اكتمال التحقق من ملف الأستاذ.',
      };
    }

    if (!cleanId) {
      for (let attempt = 0; attempt < 8; attempt++) {
        const candidate = generateSessionCodeCandidate();
        const existsSnap = await ops.getDoc(ops.doc(targetDb, 'publicSessions', candidate));
        if (!existsSnap.exists()) {
          cleanId = candidate;
          break;
        }
      }
      if (!cleanId) {
        cleanId = `PS-${Date.now().toString(36).toUpperCase().slice(-6)}`;
      }
    }

    const sessionRef = ops.doc(targetDb, 'sessions', cleanId);
    const publicRef = ops.doc(targetDb, 'publicSessions', cleanId);
    const ownerLinkRef = ops.doc(targetDb, 'ownerLinks', ownerRef);

    const privatePayload: Record<string, any> = {
      sessionId: cleanId,
      ownerRef,
      teacherId: uid,
      teacherEmail: (email || input.teacherEmail || '').toLowerCase().trim().slice(0, 200),
      institution: String(input.institution || '').slice(0, 200),
      level: String(input.level || '').slice(0, 100),
      stream: String(input.stream || '').slice(0, 100),
      class: String(input.classNumber || '1').slice(0, 128),
      classNumber: String(input.classNumber || '1').slice(0, 40),
      title: String(input.title || '').slice(0, 200),
      province: String(input.province || '').slice(0, 120),
      isActive: true,
      supervisedMode: Boolean(input.supervisedMode),
      formId: String(input.formId || 'official-perceptions').slice(0, 120),
      formTitle: String(input.formTitle || '').slice(0, 200),
      questions: sanitizedQuestions,
      createdAt: ops.serverTimestamp(),
      updatedAt: ops.serverTimestamp(),
    };
    if (input.customWeights && typeof input.customWeights === 'object') {
      privatePayload.customWeights = input.customWeights;
    }

    // Strict Zero-PII public lookup payload (NEVER includes teacherId, teacherEmail, or customWeights)
    const publicPayload: Record<string, any> = {
      sessionId: cleanId,
      ownerRef,
      title: String(input.title || '').slice(0, 200),
      institution: String(input.institution || '').slice(0, 200),
      level: String(input.level || '').slice(0, 100),
      stream: String(input.stream || '').slice(0, 100),
      class: String(input.classNumber || '1').slice(0, 128),
      classNumber: String(input.classNumber || '1').slice(0, 40),
      province: String(input.province || '').slice(0, 120),
      isActive: true,
      supervisedMode: Boolean(input.supervisedMode),
      formId: String(input.formId || 'official-perceptions').slice(0, 120),
      formTitle: String(input.formTitle || '').slice(0, 200),
      questions: sanitizedQuestions,
      createdAt: ops.serverTimestamp(),
      updatedAt: ops.serverTimestamp(),
    };

    const batch = ops.writeBatch(targetDb);
    batch.set(sessionRef, privatePayload);
    batch.set(publicRef, publicPayload);
    batch.set(ownerLinkRef, {
      ownerRef,
      teacherId: uid,
      sessionId: cleanId,
      createdAt: ops.serverTimestamp(),
    });
    await batch.commit();

    return {
      ok: true,
      session: {
        ...buildLocalDraft(cleanId),
        syncState: 'synced',
        cloudSyncedAt: nowIso,
      },
    };
  } catch (error: any) {
    const fallbackId = cleanId || generateSessionCodeCandidate();
    const errMsg = recordFirestoreErrorSafe(error, OperationType.WRITE, `sessions/${cleanId || pathBase}`);
    console.warn('Firestore session creation warning:', errMsg);
    return {
      ok: false,
      session: {
        ...buildLocalDraft(fallbackId),
        syncState: 'cloud_pending',
      },
      error: errMsg,
    };
  }
}

function isForeignFirebaseTeacherId(
  sessionTeacherId: unknown,
  currentUid: string,
  isAdmin: boolean
): boolean {
  if (isAdmin) return false;
  const raw = typeof sessionTeacherId === 'string' ? sessionTeacherId.trim() : '';
  if (!raw || /^TCH-/i.test(raw)) return false;
  return raw !== currentUid;
}

/**
 * Mirrors/updates a diagnostic session document atomically across:
 * 1) sessions/{sessionId} (private to owner teacher & admin)
 * 2) publicSessions/{sessionId} (sanitized public metadata + questions, zero PII)
 * 3) ownerLinks/{ownerRef} (mapping ownerRef -> teacherId + sessionId on creation)
 */
export async function saveSessionToFirestore(
  session: DiagnosticSession,
  ctx?: FirestoreSyncContextOverride
): Promise<SessionSaveResult> {
  const { targetDb, uid, email, isAdmin } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  const nowIso = new Date().toISOString();
  const cleanId = sanitizeId((session.sessionId || '').toUpperCase().trim());

  if (!uid || !cleanId) {
    return {
      ok: false,
      session: {
        ...session,
        sessionId: cleanId || session.sessionId,
        syncState: 'cloud_pending',
        localUpdatedAt: nowIso,
      },
      error: 'يتطلب حفظ الجلسة السحابي وجود جلسة مصادق عليها في Firebase.',
    };
  }

  const path = `sessions/${cleanId}`;
  try {
    const teacherReady = await ensureVerifiedTeacherReady(ctx);
    if (!teacherReady) {
      return {
        ok: false,
        session: {
          ...session,
          sessionId: cleanId,
          syncState: 'cloud_pending',
          localUpdatedAt: nowIso,
        },
        error: 'يتطلب حفظ الجلسة السحابي اكتمال التحقق من ملف الأستاذ.',
      };
    }

    if (isForeignFirebaseTeacherId(session.teacherId, uid, isAdmin)) {
      return {
        ok: false,
        skippedOwnershipMismatch: true,
        session: {
          ...session,
          sessionId: cleanId,
          localUpdatedAt: nowIso,
        },
      };
    }

    const sessionRef = ops.doc(targetDb, 'sessions', cleanId);
    const publicRef = ops.doc(targetDb, 'publicSessions', cleanId);
    const publicSnap = await ops.getDoc(publicRef);
    let sessionSnap: any;
    try {
      sessionSnap = await ops.getDoc(sessionRef);
    } catch (readErr: any) {
      if (!isAdmin && isPermissionDeniedError(readErr)) {
        // Teacher profile is verified & active and sessionId is sanitized; permission-denied on
        // single-doc sessions/{cleanId} read indicates the session belongs to another UID in Firestore.
        return {
          ok: false,
          skippedOwnershipMismatch: true,
          session: {
            ...session,
            sessionId: cleanId,
            localUpdatedAt: nowIso,
          },
        };
      }
      throw readErr;
    }

    const publicExists = publicSnap.exists();
    const sessionExists = sessionSnap.exists();
    const sessionData = sessionExists ? (sessionSnap!.data() as any) : {};
    const publicData = publicExists ? (publicSnap!.data() as any) : {};

    if (
      sessionExists &&
      !isAdmin &&
      sessionData?.teacherId &&
      sessionData.teacherId !== uid &&
      !(
        !sessionData.ownerRef &&
        typeof sessionData.teacherEmail === 'string' &&
        email &&
        sessionData.teacherEmail.toLowerCase().trim() === email
      )
    ) {
      return {
        ok: false,
        skippedOwnershipMismatch: true,
        session: {
          ...session,
          sessionId: cleanId,
          localUpdatedAt: nowIso,
        },
      };
    }

    const existingData = sessionExists ? sessionData : publicData;
    const sanitizedQuestions = Array.isArray(session.questions)
      ? sanitizeQuestionsForFirestore(session.questions, 100)
      : Array.isArray(existingData?.questions)
      ? sanitizeQuestionsForFirestore(existingData.questions, 100)
      : [];
    const sessionOwnerRef = sessionData?.ownerRef;
    const publicOwnerRef = publicData?.ownerRef;
    const ownerRef =
      typeof sessionOwnerRef === 'string' && /^own_[a-f0-9]{32}$/.test(sessionOwnerRef)
        ? sessionOwnerRef
        : typeof publicOwnerRef === 'string' && /^own_[a-f0-9]{32}$/.test(publicOwnerRef)
        ? publicOwnerRef
        : typeof session.ownerRef === 'string' && /^own_[a-f0-9]{32}$/.test(session.ownerRef)
        ? session.ownerRef
        : generateOwnerRef();

    const resolvedIsFrozen = Boolean(
      session.isFrozen !== undefined ? session.isFrozen : existingData?.isActive === false || existingData?.isFrozen
    );
    const resolvedIsActive = !resolvedIsFrozen;
    const resolvedSupervised = Boolean(
      session.supervisedMode !== undefined ? session.supervisedMode : existingData?.supervisedMode
    );
    const resolvedClass = String(
      session.classNumber || (session as any).class || existingData?.classNumber || existingData?.class || '1'
    );
    const resolvedTeacherId =
      sessionExists && existingData?.teacherId && (existingData.teacherId === uid || (isAdmin && existingData.ownerRef))
        ? String(existingData.teacherId)
        : uid;
    const resolvedTeacherEmail = (
      session.teacherEmail ||
      existingData?.teacherEmail ||
      email ||
      ''
    )
      .toLowerCase()
      .trim()
      .slice(0, 200);
    const resolvedCustomWeights =
      session.customWeights && typeof session.customWeights === 'object'
        ? session.customWeights
        : existingData?.customWeights && typeof existingData.customWeights === 'object'
        ? existingData.customWeights
        : undefined;

    const batch = ops.writeBatch(targetDb);

    const privateNormalized: Record<string, any> = {
      sessionId: sessionExists && sessionData?.sessionId ? String(sessionData.sessionId) : cleanId,
      ownerRef,
      teacherId: resolvedTeacherId,
      ...(resolvedTeacherEmail ? { teacherEmail: resolvedTeacherEmail } : {}),
      institution: String(session.institution || existingData?.institution || '').slice(0, 200),
      level: String(session.level || existingData?.level || '').slice(0, 100),
      stream: String(session.stream || existingData?.stream || '').slice(0, 100),
      class: resolvedClass.slice(0, 128),
      classNumber: resolvedClass.slice(0, 40),
      title: String(session.title || existingData?.title || cleanId).slice(0, 200),
      province: String(session.province || existingData?.province || '').slice(0, 120),
      isActive: resolvedIsActive,
      supervisedMode: resolvedSupervised,
      formId: String(session.formId || existingData?.formId || 'official-perceptions').slice(0, 120),
      formTitle: String(session.formTitle || existingData?.formTitle || '').slice(0, 200),
      questions: sanitizedQuestions,
      ...(resolvedCustomWeights ? { customWeights: resolvedCustomWeights } : {}),
      createdAt: sessionExists && sessionData?.createdAt ? sessionData.createdAt : ops.serverTimestamp(),
      updatedAt: ops.serverTimestamp(),
    };

    const publicAllowedKeys = new Set([
      'sessionId', 'ownerRef', 'title', 'institution', 'level', 'stream',
      'class', 'classNumber', 'province', 'isActive', 'supervisedMode',
      'formId', 'formTitle', 'questions', 'createdAt', 'updatedAt',
    ]);
    const publicHasUnexpectedKeys =
      publicExists && Object.keys(publicData || {}).some((k) => !publicAllowedKeys.has(k));

    const publicNormalized: Record<string, any> = {
      sessionId: cleanId,
      ownerRef,
      title: String(session.title || existingData?.title || cleanId).slice(0, 200),
      institution: String(session.institution || existingData?.institution || '').slice(0, 200),
      level: String(session.level || existingData?.level || '').slice(0, 100),
      stream: String(session.stream || existingData?.stream || '').slice(0, 100),
      class: resolvedClass.slice(0, 128),
      classNumber: resolvedClass.slice(0, 40),
      province: String(session.province || existingData?.province || '').slice(0, 120),
      isActive: resolvedIsActive,
      supervisedMode: resolvedSupervised,
      formId: String(session.formId || existingData?.formId || 'official-perceptions').slice(0, 120),
      formTitle: String(session.formTitle || existingData?.formTitle || '').slice(0, 200),
      questions: sanitizedQuestions,
      createdAt: publicExists && publicData?.createdAt ? publicData.createdAt : ops.serverTimestamp(),
      updatedAt: ops.serverTimestamp(),
    };

    const publicUpdate: Record<string, any> = {
      title: publicNormalized.title,
      institution: publicNormalized.institution,
      level: publicNormalized.level,
      stream: publicNormalized.stream,
      class: publicNormalized.class,
      classNumber: publicNormalized.classNumber,
      province: publicNormalized.province,
      isActive: resolvedIsActive,
      supervisedMode: resolvedSupervised,
      formId: publicNormalized.formId,
      formTitle: publicNormalized.formTitle,
      questions: sanitizedQuestions,
      updatedAt: ops.serverTimestamp(),
    };

    // Always normalize private doc via set() to strip deprecated legacy fields & backfill ownerRef/createdAt/class
    batch.set(sessionRef, privateNormalized);

    if (!publicExists || publicHasUnexpectedKeys || !publicData?.ownerRef || !publicData?.sessionId || !publicData?.class) {
      batch.set(publicRef, publicNormalized);
    } else {
      batch.update(publicRef, publicUpdate);
    }

    const ownerLinkRef = ops.doc(targetDb, 'ownerLinks', ownerRef);
    let shouldCreateOwnerLink = !sessionExists && !publicExists;
    if (!shouldCreateOwnerLink && (!sessionData?.ownerRef || !publicExists)) {
      try {
        const ownerLinkSnap = await ops.getDoc(ownerLinkRef);
        shouldCreateOwnerLink = !ownerLinkSnap.exists();
      } catch {
        shouldCreateOwnerLink = false;
      }
    }
    if (shouldCreateOwnerLink) {
      batch.set(ownerLinkRef, {
        ownerRef,
        teacherId: resolvedTeacherId,
        sessionId: cleanId,
        createdAt: ops.serverTimestamp(),
      });
    }

    await batch.commit();
    return {
      ok: true,
      session: {
        ...session,
        sessionId: cleanId,
        ownerRef,
        teacherId: resolvedTeacherId,
        teacherEmail: resolvedTeacherEmail,
        classNumber: resolvedClass,
        questions: sanitizedQuestions,
        isFrozen: resolvedIsFrozen,
        isActive: resolvedIsActive,
        supervisedMode: resolvedSupervised,
        updatedAt: nowIso,
        syncState: 'synced',
        cloudSyncedAt: nowIso,
        localUpdatedAt: nowIso,
      },
    };
  } catch (error: any) {
    const errMsg = recordFirestoreErrorSafe(error, OperationType.WRITE, path);
    console.warn('Firestore session mirror warning:', errMsg);
    return {
      ok: false,
      session: {
        ...session,
        sessionId: cleanId,
        syncState: 'cloud_pending',
        localUpdatedAt: nowIso,
      },
      error: errMsg,
    };
  }
}

export interface LegacySessionRepairResult {
  sessions: DiagnosticSession[];
  repairedIds: string[];
  failedIds: string[];
}

/**
 * Verifies each teacher-owned Firestore session has a valid, PII-free `publicSessions/{sessionId}`
 * document and valid `ownerRef`. Automatically repairs & publishes legacy/incomplete sessions.
 */
export async function repairUnpublishedSessionsInFirestore(
  sessions: DiagnosticSession[],
  ctx?: FirestoreSyncContextOverride
): Promise<LegacySessionRepairResult> {
  const { targetDb, uid, isAdmin } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  if (!uid || !Array.isArray(sessions) || sessions.length === 0) {
    return { sessions: Array.isArray(sessions) ? sessions : [], repairedIds: [], failedIds: [] };
  }

  const repairedIds: string[] = [];
  const failedIds: string[] = [];
  const nextSessions: DiagnosticSession[] = [];

  for (const sess of sessions) {
    const cleanId = sanitizeId(String(sess?.sessionId || '').toUpperCase().trim());
    if (!cleanId) {
      nextSessions.push(sess);
      continue;
    }

    if (isForeignFirebaseTeacherId(sess.teacherId, uid, isAdmin)) {
      nextSessions.push({ ...sess, sessionId: cleanId });
      continue;
    }

    let needsRepair =
      !sess.ownerRef ||
      !/^own_[a-f0-9]{32}$/.test(sess.ownerRef) ||
      sess.syncState === 'cloud_pending';

    if (!needsRepair) {
      try {
        const pubSnap = await ops.getDoc(ops.doc(targetDb, 'publicSessions', cleanId));
        if (!pubSnap.exists()) {
          needsRepair = true;
        } else {
          const pubData = pubSnap.data() as any;
          const expectedActive = sess.isActive !== false && !sess.isFrozen;
          if (
            !pubData?.ownerRef ||
            !/^own_[a-f0-9]{32}$/.test(String(pubData.ownerRef)) ||
            pubData?.ownerRef !== sess.ownerRef ||
            pubData?.isActive !== expectedActive ||
            'teacherId' in pubData ||
            'teacherEmail' in pubData ||
            'customWeights' in pubData ||
            !pubData?.class
          ) {
            needsRepair = true;
          }
        }
      } catch {
        // On transient read failure do not aggressively rewrite
        needsRepair = false;
      }
    }

    if (!needsRepair) {
      nextSessions.push({ ...sess, sessionId: cleanId });
      continue;
    }

    const repairRes = await saveSessionToFirestore({ ...sess, sessionId: cleanId }, ctx);
    if (repairRes.ok) {
      repairedIds.push(cleanId);
      nextSessions.push(repairRes.session);
    } else if (repairRes.skippedOwnershipMismatch) {
      nextSessions.push({ ...sess, sessionId: cleanId });
    } else {
      failedIds.push(cleanId);
      nextSessions.push(repairRes.session);
    }
  }

  return { sessions: nextSessions, repairedIds, failedIds };
}

export async function syncSessionToFirestore(
  session: DiagnosticSession,
  ctx?: FirestoreSyncContextOverride
): Promise<boolean> {
  const result = await saveSessionToFirestore(session, ctx);
  return result.ok;
}

export async function toggleSessionFreezeInFirestore(
  sessionId: string,
  nextIsFrozen: boolean,
  ctx?: FirestoreSyncContextOverride
): Promise<FirestoreActionResult & { isFrozen?: boolean }> {
  const { targetDb, uid } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  if (!uid) {
    return { ok: false, error: 'يتطلب تعديل حالة التجميد تسجيل الدخول بحساب الأستاذ.' };
  }
  const cleanId = sanitizeId((sessionId || '').toUpperCase().trim());
  const path = `sessions/${cleanId}`;
  try {
    const batch = ops.writeBatch(targetDb);
    batch.update(ops.doc(targetDb, 'sessions', cleanId), {
      isActive: !nextIsFrozen,
      updatedAt: ops.serverTimestamp(),
    });
    batch.update(ops.doc(targetDb, 'publicSessions', cleanId), {
      isActive: !nextIsFrozen,
      updatedAt: ops.serverTimestamp(),
    });
    await batch.commit();
    return { ok: true, isFrozen: nextIsFrozen };
  } catch (error: any) {
    const errMsg = recordFirestoreErrorSafe(error, OperationType.UPDATE, path);
    console.warn('Firestore session freeze toggle warning:', errMsg);
    return { ok: false, error: errMsg };
  }
}

export async function toggleSessionSupervisedInFirestore(
  sessionId: string,
  nextSupervised: boolean,
  ctx?: FirestoreSyncContextOverride
): Promise<FirestoreActionResult & { supervisedMode?: boolean }> {
  const { targetDb, uid } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  if (!uid) {
    return { ok: false, error: 'يتطلب تعديل الوضع المراقب تسجيل الدخول بحساب الأستاذ.' };
  }
  const cleanId = sanitizeId((sessionId || '').toUpperCase().trim());
  const path = `sessions/${cleanId}`;
  try {
    const batch = ops.writeBatch(targetDb);
    batch.update(ops.doc(targetDb, 'sessions', cleanId), {
      supervisedMode: Boolean(nextSupervised),
      updatedAt: ops.serverTimestamp(),
    });
    batch.update(ops.doc(targetDb, 'publicSessions', cleanId), {
      supervisedMode: Boolean(nextSupervised),
      updatedAt: ops.serverTimestamp(),
    });
    await batch.commit();
    return { ok: true, supervisedMode: Boolean(nextSupervised) };
  } catch (error: any) {
    const errMsg = recordFirestoreErrorSafe(error, OperationType.UPDATE, path);
    console.warn('Firestore supervised mode toggle warning:', errMsg);
    return { ok: false, error: errMsg };
  }
}

/**
 * Updates private session risk weights in `sessions/{sessionId}` ONLY (never in `publicSessions`).
 */
export async function updateSessionWeightsInFirestore(
  sessionId: string,
  customWeights: DiagnosticSession['customWeights'],
  ctx?: FirestoreSyncContextOverride
): Promise<FirestoreActionResult> {
  const { targetDb, uid } = resolveTeacherContext(ctx);
  if (!uid) {
    return { ok: false, error: 'يتطلب تعديل أوزان الخطورة تسجيل الدخول بحساب الأستاذ.' };
  }
  const cleanId = sanitizeId((sessionId || '').toUpperCase().trim());
  const path = `sessions/${cleanId}`;
  try {
    await updateDoc(doc(targetDb, 'sessions', cleanId), {
      customWeights: customWeights || {},
      updatedAt: serverTimestamp(),
    });
    return { ok: true };
  } catch (error: any) {
    const errMsg = recordFirestoreErrorSafe(error, OperationType.UPDATE, path);
    console.warn('Firestore session weights update warning:', errMsg);
    return { ok: false, error: errMsg };
  }
}

/**
 * Atomically deletes `sessions/{sessionId}`, `publicSessions/{sessionId}`, and `ownerLinks/{ownerRef}`.
 */
export async function deleteSessionInFirestore(
  sessionId: string,
  ctx?: FirestoreSyncContextOverride
): Promise<FirestoreActionResult> {
  const { targetDb, uid } = resolveTeacherContext(ctx);
  if (!uid) {
    return { ok: false, error: 'يتطلب حذف الجلسة تسجيل الدخول بحساب الأستاذ.' };
  }
  const cleanId = sanitizeId((sessionId || '').toUpperCase().trim());
  const path = `sessions/${cleanId}`;
  try {
    const sessionRef = doc(targetDb, 'sessions', cleanId);
    const publicRef = doc(targetDb, 'publicSessions', cleanId);
    const snap = await getDoc(sessionRef);
    const ownerRef = snap.exists() ? (snap.data() as any)?.ownerRef : undefined;

    const batch = writeBatch(targetDb);
    batch.delete(sessionRef);
    batch.delete(publicRef);
    if (typeof ownerRef === 'string' && /^own_[a-f0-9]{32}$/.test(ownerRef)) {
      batch.delete(doc(targetDb, 'ownerLinks', ownerRef));
    }
    await batch.commit();
    return { ok: true };
  } catch (error: any) {
    const errMsg = recordFirestoreErrorSafe(error, OperationType.DELETE, path);
    console.warn('Firestore session delete warning:', errMsg);
    return { ok: false, error: errMsg };
  }
}

function normalizeFirestoreSubmissionDoc(d: any): StudentSubmission {
  const data = d.data() as any;
  const nowIso = new Date().toISOString();
  const sid = String(data.sessionId || data.session_id || '').toUpperCase().trim();
  const submittedIso = toIsoTimestamp(data.submittedAt) || String(data.deliveredAt || nowIso);
  const cloudIso = toIsoTimestamp(data.cloudSyncedAt) || submittedIso;
  return {
    ...data,
    id: data.id || d.id,
    studentName: data.studentName || data.student_name || 'تلميذ',
    student_name: data.studentName || data.student_name || 'تلميذ',
    sessionId: sid,
    session_id: sid,
    teacherId: data.teacherId || data.teacher_id || '',
    teacherEmail: data.teacherEmail || data.teacher_email || '',
    teacher_email: data.teacherEmail || data.teacher_email || '',
    class: data.classNumber || data.class || '',
    classNumber: data.classNumber || data.class || '',
    reliabilityIndex:
      typeof data.reliabilityIndex === 'number'
        ? Math.max(0, Math.min(100, Math.round(data.reliabilityIndex)))
        : 100,
    submittedAt: submittedIso,
    cloudSyncedAt: cloudIso,
    syncState: 'synced',
  } as StudentSubmission;
}

/**
 * Saves or updates a student submission document in Firestore (supports analysis, signedEnvelope,
 * teacherNotes, overriddenClassification, and teacherId/teacherEmail backfill on first teacher sync).
 * Under Option A, trustedAnalysis, analysisStatus, and syncState are NEVER persisted to Firestore.
 */
export async function saveSubmissionToFirestore(
  submission: StudentSubmission,
  ctx?: FirestoreSyncContextOverride
): Promise<SubmissionSaveResult> {
  const { targetDb, uid, email } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  if (!uid) {
    return {
      ok: false,
      submission: { ...submission, syncState: 'cloud_pending' },
      error: 'المستخدم غير متصل بحساب Google/Firebase.',
    };
  }

  const cleanSubId = sanitizeId(submission.id);
  const cleanSessionId = sanitizeId(
    (submission.sessionId || submission.session_id || 'DEFAULT').toUpperCase().trim()
  );
  const path = `submissions/${cleanSubId}`;
  const nowIso = new Date().toISOString();

  try {
    const docRef = ops.doc(targetDb, 'submissions', cleanSubId);
    const existingSnap = await ops.getDoc(docRef);

    if (existingSnap.exists()) {
      const existingData = existingSnap.data() as any;
      const updatePayload: Record<string, any> = {
        studentName: (submission.studentName || submission.student_name || existingData.studentName || 'تلميذ').slice(0, 128),
        teacherNotes: (submission.teacherNotes ?? existingData.teacherNotes ?? '').slice(0, 2000),
        overriddenClassification:
          submission.overriddenClassification === undefined
            ? existingData.overriddenClassification ?? null
            : submission.overriddenClassification || null,
        deliveryReceiptId: String(submission.deliveryReceiptId || existingData.deliveryReceiptId || '').slice(0, 64),
        deliveredAt: String(
          submission.deliveredAt || existingData.deliveredAt || submission.submittedAt || nowIso
        ).slice(0, 40),
        localUpdatedAt: String(submission.localUpdatedAt || nowIso).slice(0, 40),
        cloudSyncedAt: ops.serverTimestamp(),
      };

      if (submission.analysis && typeof submission.analysis === 'object') {
        updatePayload.analysis = stripUndefinedDeep(submission.analysis);
      }
      if (submission.signedEnvelope && typeof submission.signedEnvelope === 'object') {
        updatePayload.signedEnvelope = stripUndefinedDeep(submission.signedEnvelope);
      }
      if (!existingData.teacherId) {
        updatePayload.teacherId = uid;
      }
      const resolvedTeacherEmail = (
        existingData.teacherEmail ||
        submission.teacherEmail ||
        submission.teacher_email ||
        email ||
        ''
      )
        .toLowerCase()
        .trim()
        .slice(0, 200);
      if (!existingData.teacherEmail && resolvedTeacherEmail) {
        updatePayload.teacherEmail = resolvedTeacherEmail;
      }

      await ops.updateDoc(docRef, stripUndefinedDeep(updatePayload));
      return {
        ok: true,
        submission: {
          ...submission,
          id: cleanSubId,
          sessionId: existingData.sessionId || cleanSessionId,
          session_id: existingData.sessionId || cleanSessionId,
          teacherId: existingData.teacherId || uid,
          teacherEmail: existingData.teacherEmail || resolvedTeacherEmail,
          teacher_email: existingData.teacherEmail || resolvedTeacherEmail,
          cloudSyncedAt: nowIso,
          syncState: 'synced',
        },
      };
    }

    let resolvedOwnerRef =
      typeof submission.ownerRef === 'string' && /^own_[a-f0-9]{32}$/.test(submission.ownerRef)
        ? submission.ownerRef
        : '';
    if (!resolvedOwnerRef) {
      const sessSnap = await ops.getDoc(ops.doc(targetDb, 'sessions', cleanSessionId)).catch(() => null);
      const pubSnap = !sessSnap?.exists()
        ? await ops.getDoc(ops.doc(targetDb, 'publicSessions', cleanSessionId)).catch(() => null)
        : null;
      const fromDoc = (sessSnap?.data() as any)?.ownerRef || (pubSnap?.data() as any)?.ownerRef;
      resolvedOwnerRef =
        typeof fromDoc === 'string' && /^own_[a-f0-9]{32}$/.test(fromDoc)
          ? fromDoc
          : generateOwnerRef();
    }

    const studentAuthUid = sanitizeId(submission.studentAuthUid || uid);
    const resolvedEmail = (submission.teacherEmail || submission.teacher_email || email || '')
      .toLowerCase()
      .trim()
      .slice(0, 200);
    const roundedReliability =
      typeof submission.reliabilityIndex === 'number' && Number.isFinite(submission.reliabilityIndex)
        ? Math.max(0, Math.min(100, Math.round(submission.reliabilityIndex)))
        : 100;

    const sanitizedIntegrity = sanitizeIntegritySummaryForFirestore(submission.integritySummary);
    const validDeliveryChannel =
      submission.deliveryChannel === 'realtime_direct' ||
      submission.deliveryChannel === 'offline_requeued' ||
      submission.deliveryChannel === 'standard_api'
        ? submission.deliveryChannel
        : undefined;
    const createPayload: Record<string, any> = stripUndefinedDeep({
      id: cleanSubId,
      sessionId: cleanSessionId.slice(0, 64),
      ownerRef: resolvedOwnerRef,
      studentAuthUid,
      studentName: (submission.studentName || submission.student_name || 'تلميذ').slice(0, 128),
      teacherId: uid,
      ...(resolvedEmail ? { teacherEmail: resolvedEmail } : {}),
      answers: submission.answers || submission.responses || {},
      analysis: submission.analysis || {},
      ...(submission.signedEnvelope ? { signedEnvelope: submission.signedEnvelope } : {}),
      teacherNotes: (submission.teacherNotes || '').slice(0, 2000),
      overriddenClassification: submission.overriddenClassification || null,
      deliveryReceiptId: (submission.deliveryReceiptId || '').slice(0, 64),
      deliveredAt: String(submission.deliveredAt || submission.submittedAt || nowIso).slice(0, 40),
      ...(validDeliveryChannel ? { deliveryChannel: validDeliveryChannel } : {}),
      ...(Array.isArray(submission.violations) ? { violations: submission.violations.slice(0, 50) } : {}),
      ...(sanitizedIntegrity ? { integritySummary: sanitizedIntegrity } : {}),
      ...(typeof submission.proctoringAdvisory === 'boolean'
        ? { proctoringAdvisory: submission.proctoringAdvisory }
        : {}),
      reliabilityIndex: roundedReliability,
      institution: (submission.institution || '').slice(0, 200),
      level: (submission.level || '').slice(0, 100),
      stream: (submission.stream || '').slice(0, 100),
      classNumber: String(submission.classNumber || submission.class || '').slice(0, 40),
      submittedAt: submission.submittedAt || nowIso,
      localUpdatedAt: String(submission.localUpdatedAt || nowIso).slice(0, 40),
    });
    createPayload.cloudSyncedAt = ops.serverTimestamp();

    await ops.setDoc(docRef, createPayload);
    return {
      ok: true,
      submission: {
        ...submission,
        id: cleanSubId,
        sessionId: cleanSessionId,
        session_id: cleanSessionId,
        ownerRef: resolvedOwnerRef,
        studentAuthUid,
        teacherId: uid,
        teacherEmail: resolvedEmail,
        teacher_email: resolvedEmail,
        reliabilityIndex: roundedReliability,
        cloudSyncedAt: nowIso,
        syncState: 'synced',
      },
    };
  } catch (error: any) {
    const errMsg = recordFirestoreErrorSafe(error, OperationType.WRITE, path);
    const { failureKind, errorCode } = classifyFirestoreFailure(error);
    console.warn('Firestore submission sync warning:', errMsg);
    return {
      ok: false,
      failureKind,
      errorCode,
      submission: { ...submission, syncState: 'cloud_pending' },
      error: errMsg,
    };
  }
}

export async function syncSubmissionToFirestore(
  submission: StudentSubmission,
  ctx?: FirestoreSyncContextOverride
): Promise<boolean> {
  const res = await saveSubmissionToFirestore(submission, ctx);
  return res.ok;
}

/**
 * Deletes a submission document directly from Firestore.
 */
export async function deleteSubmissionInFirestore(
  submissionId: string,
  ctx?: FirestoreSyncContextOverride
): Promise<FirestoreActionResult> {
  const { targetDb, uid } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  if (!uid) return { ok: false, error: 'المستخدم غير متصل بحساب Google/Firebase.' };
  const cleanId = sanitizeId(submissionId);
  const path = `submissions/${cleanId}`;
  try {
    await ops.deleteDoc(ops.doc(targetDb, 'submissions', cleanId));
    return { ok: true };
  } catch (error: any) {
    const errMsg = recordFirestoreErrorSafe(error, OperationType.DELETE, path);
    console.warn('Firestore submission delete warning:', errMsg);
    return { ok: false, error: errMsg };
  }
}

/**
 * Fetches all teacher-accessible submissions directly from Firestore using session-scoped queries
 * (catching student-created submissions that omit teacherId) as well as teacherId-owned records.
 */
export interface SubmissionsFetchDetailedResult {
  items: StudentSubmission[];
  authoritative: boolean;
  error?: string;
}

export async function fetchSubmissionsFromFirestoreDetailed(
  ctx?: FirestoreSyncContextOverride,
  knownSessionIds?: string[]
): Promise<SubmissionsFetchDetailedResult> {
  const { targetDb, uid, isAdmin } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  if (!uid) return { items: [], authoritative: false, error: 'unauthenticated' };

  const path = 'submissions';
  try {
    const teacherReady = await ensureVerifiedTeacherReady(ctx);
    if (!teacherReady) return { items: [], authoritative: false, error: 'teacher-not-ready' };

    // Phase B0: Platform admin role does NOT automatically grant cross-teacher read access
    // to private student submissions. Queries are always strictly scoped to `uid`.
    const cloudSessions = await fetchSessionsFromFirestore(ctx);
    const cloudSessionSet = new Set(
      cloudSessions.map((s) => sanitizeId(String(s.sessionId || '').toUpperCase().trim())).filter(Boolean)
    );
    const sessionIds =
      Array.isArray(knownSessionIds) && knownSessionIds.length > 0
        ? Array.from(
            new Set([
              ...Array.from(cloudSessionSet),
              ...knownSessionIds
                .map((s) => sanitizeId(String(s).toUpperCase().trim()))
                .filter((sid) => sid && cloudSessionSet.has(sid)),
            ])
          )
        : Array.from(cloudSessionSet);

    let failedQueries = 0;
    let lastQueryErr = '';
    const queries = [
      ops.getDocs(ops.query(ops.collection(targetDb, path), ops.where('teacherId', '==', uid))).catch((err) => {
        failedQueries += 1;
        lastQueryErr = err?.message || String(err || '');
        return null;
      }),
      ...sessionIds.map((sid) =>
        ops.getDocs(ops.query(ops.collection(targetDb, path), ops.where('sessionId', '==', sid))).catch((err) => {
          failedQueries += 1;
          lastQueryErr = err?.message || String(err || '');
          return null;
        })
      ),
    ];

    const snaps = await Promise.all(queries);
    const merged = new Map<string, StudentSubmission>();
    snaps.forEach((snap) => {
      snap?.docs.forEach((d) => {
        const normalized = normalizeFirestoreSubmissionDoc(d);
        merged.set(normalized.id, normalized);
      });
    });

    const items = Array.from(merged.values()).sort((a, b) =>
      String(b.submittedAt || '').localeCompare(String(a.submittedAt || ''))
    );
    return {
      items,
      authoritative: failedQueries === 0,
      ...(lastQueryErr ? { error: lastQueryErr } : {}),
    };
  } catch (error: any) {
    if (!ctx?.uid && (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)) {
      return { items: [], authoritative: false, error: 'unauthenticated' };
    }
    const errMsg = recordFirestoreErrorSafe(error, OperationType.LIST, path);
    console.warn('Firestore submissions fetch warning:', errMsg);
    return { items: [], authoritative: false, error: errMsg };
  }
}

/**
 * Fetches all teacher-accessible submissions directly from Firestore using session-scoped queries
 * (catching student-created submissions that omit teacherId) as well as teacherId-owned records.
 */
export async function fetchSubmissionsFromFirestore(
  ctx?: FirestoreSyncContextOverride,
  knownSessionIds?: string[]
): Promise<StudentSubmission[]> {
  const res = await fetchSubmissionsFromFirestoreDetailed(ctx, knownSessionIds);
  return res.items;
}

function normalizeFirestoreSessionDoc(d: any, nowIso = new Date().toISOString()): DiagnosticSession {
  const data = d.data() as any;
  const createdIso = toIsoTimestamp(data.createdAt) || nowIso;
  const updatedIso = toIsoTimestamp(data.updatedAt) || createdIso;
  // Phase B0: NEVER auto-interpret legacy isActive === false as frozen!
  const lifecycleState = normalizeSessionLifecycle({
    lifecycleState: data.lifecycleState,
    isActive: data.isActive,
    isFrozen: data.isFrozen,
    closedAt: toIsoTimestamp(data.closedAt) || data.closedAt,
  });
  const legacyFlags = deriveLegacySessionFlags(lifecycleState);
  return {
    ...data,
    sessionId: String(data.sessionId || d.id).toUpperCase().trim(),
    classNumber: data.classNumber || data.class || '1',
    questions: Array.isArray(data.questions) ? data.questions : [],
    isActive: legacyFlags.isActive,
    isFrozen: legacyFlags.isFrozen,
    lifecycleState,
    createdAt: createdIso,
    updatedAt: updatedIso,
    syncState: 'synced',
    cloudSyncedAt: updatedIso,
  } as DiagnosticSession;
}

/**
 * Fetches all teacher-owned (or admin-visible) sessions directly from Firestore.
 */
export async function fetchSessionsFromFirestore(
  ctx?: FirestoreSyncContextOverride
): Promise<DiagnosticSession[]> {
  const { targetDb, uid } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  if (!uid) return [];

  const path = 'sessions';
  const nowIso = new Date().toISOString();
  try {
    const teacherReady = await ensureVerifiedTeacherReady(ctx);
    if (!teacherReady) return [];

    // Phase B0: Platform admin role does NOT automatically fetch all teachers' private sessions.
    const q = ops.query(ops.collection(targetDb, path), ops.where('teacherId', '==', uid));
    const snap = await ops.getDocs(q);
    return snap.docs.map((d) => normalizeFirestoreSessionDoc(d, nowIso));
  } catch (error: any) {
    if (!ctx?.uid && (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)) {
      return [];
    }
    const errMsg = recordFirestoreErrorSafe(error, OperationType.LIST, path);
    console.warn('Firestore sessions fetch warning:', errMsg);
    return [];
  }
}

/**
 * Subscribes to live Firestore updates for the authenticated teacher's own sessions
 * (create / update / delete). Strictly scoped by teacherId == uid even for platform admins.
 */
export function subscribeTeacherSessionsFirestore(
  onSessions: (
    items: DiagnosticSession[],
    meta: { fromCache: boolean; authoritative: boolean }
  ) => void,
  opts?: { ctx?: FirestoreSyncContextOverride }
): () => void {
  const { targetDb, uid } = resolveTeacherContext(opts?.ctx);
  const ops = resolveOps(opts?.ctx);
  if (!uid) return () => {};

  const path = 'sessions';
  let cancelled = false;
  let unsubSnapshot: (() => void) | null = null;

  ensureVerifiedTeacherReady(opts?.ctx)
    .then((ready) => {
      if (cancelled || !ready) return;
      const q = ops.query(ops.collection(targetDb, path), ops.where('teacherId', '==', uid));
      unsubSnapshot = ops.onSnapshot(
        q,
        (snapshot: any) => {
          if (cancelled) return;
          const nowIso = new Date().toISOString();
          const items = (snapshot.docs || [])
            .map((d: any) => normalizeFirestoreSessionDoc(d, nowIso))
            .sort((a: DiagnosticSession, b: DiagnosticSession) =>
              String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
            );
          const fromCache = Boolean(snapshot.metadata?.fromCache);
          onSessions(items, { fromCache, authoritative: !fromCache });
        },
        (error: any) => {
          if (
            !opts?.ctx &&
            (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)
          ) {
            return;
          }
          const msg = recordFirestoreErrorSafe(error, OperationType.LIST, path);
          console.warn('Firestore sessions onSnapshot warning:', msg);
        }
      );
    })
    .catch(() => {
      // Safe no-op on readiness failure
    });

  return () => {
    cancelled = true;
    if (unsubSnapshot) unsubSnapshot();
  };
}

/**
 * Subscribes to live Firestore submission updates for the authenticated teacher (or admin),
 * listening across both teacherId-owned records and session-scoped student-created records.
 * Waits until all expected buckets have attached & produced their first snapshot before emitting,
 * preventing premature empty snapshots while supporting authoritative remote deletions.
 */
export function subscribeTeacherSubmissionsFirestore(
  onSubmissions: (
    items: StudentSubmission[],
    meta?: { isCompleteSnapshot: boolean; fromCache: boolean; authoritative: boolean }
  ) => void,
  sessionIdsOrOpts?: string[] | { sessionIds?: string[]; ctx?: FirestoreSyncContextOverride }
): () => void {
  const opts = Array.isArray(sessionIdsOrOpts)
    ? { sessionIds: sessionIdsOrOpts }
    : sessionIdsOrOpts || {};
  const { targetDb, uid, isAdmin } = resolveTeacherContext(opts.ctx);
  const ops = resolveOps(opts.ctx);
  if (!uid) return () => {};

  const path = 'submissions';
  const bucketMap = new Map<string, Map<string, StudentSubmission>>();
  const bucketFromCache = new Map<string, boolean>();
  const expectedBuckets = new Set<string>();
  const settledBuckets = new Set<string>();
  const erroredBuckets = new Set<string>();
  let allListenersAttached = false;

  const emitMerged = (latestFromCache: boolean) => {
    const isCompleteSnapshot =
      allListenersAttached &&
      expectedBuckets.size > 0 &&
      settledBuckets.size >= expectedBuckets.size;
    if (!isCompleteSnapshot) return;

    const merged = new Map<string, StudentSubmission>();
    bucketMap.forEach((subMap) => {
      subMap.forEach((val, key) => merged.set(key, val));
    });
    const sorted = Array.from(merged.values()).sort((a, b) =>
      String(b.submittedAt || '').localeCompare(String(a.submittedAt || ''))
    );
    const anyBucketFromCache =
      latestFromCache ||
      erroredBuckets.size > 0 ||
      Array.from(bucketFromCache.values()).some(Boolean);
    const authoritative = isCompleteSnapshot && !anyBucketFromCache && erroredBuckets.size === 0;
    onSubmissions(sorted, { isCompleteSnapshot, fromCache: anyBucketFromCache, authoritative });
  };

  const unsubs: Array<() => void> = [];
  let cancelled = false;
  const attachListener = (bucketKey: string, q: any) => {
    expectedBuckets.add(bucketKey);
    const unsub = ops.onSnapshot(
      q,
      (snapshot: any) => {
        if (cancelled) return;
        const nextBucket = new Map<string, StudentSubmission>();
        snapshot.docs.forEach((d: any) => {
          const item = normalizeFirestoreSubmissionDoc(d);
          nextBucket.set(item.id, item);
        });
        bucketMap.set(bucketKey, nextBucket);
        erroredBuckets.delete(bucketKey);
        const snapFromCache = Boolean(snapshot.metadata?.fromCache);
        bucketFromCache.set(bucketKey, snapFromCache);
        settledBuckets.add(bucketKey);
        emitMerged(snapFromCache);
      },
      (error: any) => {
        if (!opts.ctx && (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)) {
          return;
        }
        const msg = recordFirestoreErrorSafe(error, OperationType.LIST, path);
        console.warn('Firestore onSnapshot warning:', msg);
        erroredBuckets.add(bucketKey);
        bucketFromCache.set(bucketKey, true);
        settledBuckets.add(bucketKey);
        emitMerged(true);
      }
    );
    unsubs.push(unsub);
  };

  ensureVerifiedTeacherReady(opts.ctx)
    .then(async (ready) => {
      if (cancelled || !ready) return;
      // Phase B0: Real-time listeners are strictly scoped to the authenticated user's own workspace.
      // Admin role does NOT attach a cross-teacher wildcard listener on all submissions.
      const requestedSessionIds = new Set(
        (opts.sessionIds || []).map((s) => sanitizeId(String(s).toUpperCase().trim())).filter(Boolean)
      );
      const cloudSessions = await fetchSessionsFromFirestore(opts.ctx).catch(() => [] as DiagnosticSession[]);
      if (cancelled) return;
      const cloudSessionIds = cloudSessions
        .map((s) => sanitizeId(String(s.sessionId).toUpperCase().trim()))
        .filter(Boolean);
      const verifiedIds = Array.from(
        new Set(
          cloudSessionIds.filter((sid) => requestedSessionIds.size === 0 || requestedSessionIds.has(sid))
        )
      );

      const pendingAttachments: Array<[string, any]> = [
        ['teacher_uid', ops.query(ops.collection(targetDb, path), ops.where('teacherId', '==', uid))],
        ...verifiedIds.map(
          (sid) =>
            [`session_${sid}`, ops.query(ops.collection(targetDb, path), ops.where('sessionId', '==', sid))] as [
              string,
              any,
            ]
        ),
      ];
      pendingAttachments.forEach(([key]) => expectedBuckets.add(key));
      allListenersAttached = true;
      pendingAttachments.forEach(([key, q]) => attachListener(key, q));
    })
    .catch(() => {});

  return () => {
    cancelled = true;
    unsubs.forEach((fn) => fn());
  };
}

/**
 * Subscribes in real time to Firestore submissions filtered by studentSessionId
 * (scoped by sessionId for standard teachers to include student-created docs without teacherId).
 */
export function subscribeSessionSubmissionsFirestore(
  studentSessionId: string,
  onSubmissions: (
    items: StudentSubmission[],
    meta: { fromCache: boolean; updatedAt: string; isCompleteSnapshot?: boolean }
  ) => void,
  onError?: (errorMessage: string) => void,
  options?: { sessionIds?: string[]; ctx?: FirestoreSyncContextOverride }
): () => void {
  const { targetDb, uid, email } = resolveTeacherContext(options?.ctx);
  const ops = resolveOps(options?.ctx);
  if (!uid) return () => {};

  const path = 'submissions';
  const normalizedSession = (studentSessionId || 'all').trim();
  const isAllSessions = !normalizedSession || normalizedSession.toLowerCase() === 'all';
  const cleanSessionId = isAllSessions
    ? ''
    : sanitizeId(normalizedSession.toUpperCase()).slice(0, 64);

  const bucketMap = new Map<string, Map<string, StudentSubmission>>();
  const bucketFromCache = new Map<string, boolean>();
  const expectedBuckets = new Set<string>();
  const settledBuckets = new Set<string>();
  const erroredBuckets = new Set<string>();
  let allListenersAttached = false;
  const unsubs: Array<() => void> = [];
  let cancelled = false;

  const emit = (fromCache: boolean) => {
    if (cancelled) return;
    const isCompleteSnapshot =
      allListenersAttached &&
      expectedBuckets.size > 0 &&
      settledBuckets.size >= expectedBuckets.size;
    if (!isCompleteSnapshot) return;

    const merged = new Map<string, StudentSubmission>();
    bucketMap.forEach((b) => b.forEach((v, k) => merged.set(k, v)));
    const anyFromCache =
      fromCache || erroredBuckets.size > 0 || Array.from(bucketFromCache.values()).some(Boolean);
    onSubmissions(
      Array.from(merged.values()).sort((a, b) =>
        String(b.submittedAt || '').localeCompare(String(a.submittedAt || ''))
      ),
      { fromCache: anyFromCache, updatedAt: new Date().toISOString(), isCompleteSnapshot }
    );
  };

  const attach = (key: string, q: any) => {
    expectedBuckets.add(key);
    const u = ops.onSnapshot(
      q,
      (snap: any) => {
        if (cancelled) return;
        const next = new Map<string, StudentSubmission>();
        snap.docs.forEach((d: any) => {
          const item = normalizeFirestoreSubmissionDoc(d);
          next.set(item.id, item);
        });
        bucketMap.set(key, next);
        erroredBuckets.delete(key);
        const snapFromCache = Boolean(snap.metadata?.fromCache);
        bucketFromCache.set(key, snapFromCache);
        settledBuckets.add(key);
        emit(snapFromCache);
      },
      (error: any) => {
        if (cancelled) return;
        if (!options?.ctx && (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)) {
          return;
        }
        bucketMap.delete(key);
        erroredBuckets.add(key);
        bucketFromCache.set(key, true);
        settledBuckets.add(key);
        if (isPermissionDeniedError(error)) {
          onSubmissions([], { fromCache: true, updatedAt: new Date().toISOString(), isCompleteSnapshot: false });
          try {
            handleFirestoreError(error, OperationType.LIST, path);
          } catch (structuredErr: any) {
            onError?.(structuredErr?.message || 'تعذرت القراءة من Firestore بسبب الصلاحيات.');
          }
        } else {
          console.warn('Firestore session report subscription warning:', error?.message || error);
          onError?.(error?.message || 'تعذر الاتصال المباشر بـ Firestore.');
          emit(true);
        }
      }
    );
    unsubs.push(u);
  };

  ensureVerifiedTeacherReady(options?.ctx)
    .then(async (ready) => {
      if (cancelled) return;
      if (!ready) {
        onSubmissions([], { fromCache: true, updatedAt: new Date().toISOString(), isCompleteSnapshot: false });
        return;
      }

      // Phase C1.1: Strict Owner-only scoping for BOTH teachers and admins (no wildcard admin queries).
      if (cleanSessionId) {
        let sessionSnap: any = null;
        try {
          sessionSnap = await ops.getDoc(ops.doc(targetDb, 'sessions', cleanSessionId));
        } catch (err: any) {
          if (cancelled) return;
          onSubmissions([], { fromCache: true, updatedAt: new Date().toISOString(), isCompleteSnapshot: false });
          const msg = recordFirestoreErrorSafe(err, OperationType.GET, `sessions/${cleanSessionId}`);
          onError?.(msg || 'تعذر التحقق من ملكية الجلسة.');
          return;
        }
        if (cancelled) return;
        if (!sessionSnap?.exists() || !isVerifiedOwnerOfFirestoreRecord(uid, email, sessionSnap.data())) {
          onSubmissions([], { fromCache: true, updatedAt: new Date().toISOString(), isCompleteSnapshot: true });
          if (sessionSnap?.exists()) {
            onError?.('غير مصرح بعرض مشاركات جلسة لا تملكها.');
          }
          return;
        }
        allListenersAttached = true;
        attach(
          `session_${cleanSessionId}`,
          ops.query(ops.collection(targetDb, path), ops.where('sessionId', '==', cleanSessionId))
        );
        return;
      }

      // Viewing 'all' sessions: strictly combine owner teacherId query + verified owned session-scoped queries.
      const requestedIds = new Set(
        (options?.sessionIds || []).map((s) => sanitizeId(String(s).toUpperCase().trim())).filter(Boolean)
      );
      const sessions = await fetchSessionsFromFirestore(options?.ctx).catch(() => [] as DiagnosticSession[]);
      if (cancelled) return;
      const verifiedIds = Array.from(
        new Set(
          sessions
            .filter((s) => isVerifiedOwnerOfFirestoreRecord(uid, email, s))
            .map((s) => sanitizeId(String(s.sessionId).toUpperCase().trim()))
            .filter((cleanSid) => cleanSid && (requestedIds.size === 0 || requestedIds.has(cleanSid)))
        )
      );
      const pendingAttachments: Array<[string, any]> = [
        ['teacher_uid', ops.query(ops.collection(targetDb, path), ops.where('teacherId', '==', uid))],
        ...verifiedIds.map(
          (cleanSid) =>
            [`session_${cleanSid}`, ops.query(ops.collection(targetDb, path), ops.where('sessionId', '==', cleanSid))] as [
              string,
              any,
            ]
        ),
      ];
      pendingAttachments.forEach(([key]) => expectedBuckets.add(key));
      allListenersAttached = true;
      pendingAttachments.forEach(([key, q]) => attach(key, q));
    })
    .catch((err: any) => {
      if (!cancelled) {
        onSubmissions([], { fromCache: true, updatedAt: new Date().toISOString(), isCompleteSnapshot: false });
        if (err) {
          onError?.(err?.message || 'تعذر الاتصال بقاعدة البيانات.');
        }
      }
    });

  return () => {
    cancelled = true;
    unsubs.forEach((u) => u());
  };
}

function decodeFirestoreRestValue(val: any): any {
  if (!val || typeof val !== 'object') return undefined;
  if ('stringValue' in val) return String(val.stringValue);
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('timestampValue' in val) return String(val.timestampValue);
  if ('nullValue' in val) return null;
  if ('arrayValue' in val) {
    const arr = val.arrayValue?.values;
    return Array.isArray(arr) ? arr.map(decodeFirestoreRestValue) : [];
  }
  if ('mapValue' in val) {
    const fields = val.mapValue?.fields || {};
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreRestValue(v);
    }
    return out;
  }
  return undefined;
}

function normalizeFirestoreLookupErrorCode(
  error?: any,
  httpStatus?: number,
  restStatus?: string
): string {
  const rawRest = String(restStatus || '').trim().toUpperCase();
  if (rawRest) {
    return rawRest.toLowerCase().replace(/_/g, '-');
  }

  const rawCode = String(error?.code || '').trim().toLowerCase();
  if (rawCode) {
    return rawCode.startsWith('firestore/') ? rawCode.slice('firestore/'.length) : rawCode;
  }

  if (typeof httpStatus === 'number') {
    if (httpStatus === 404) return 'not-found';
    if (httpStatus === 403) return 'permission-denied';
    if (httpStatus === 401) return 'unauthenticated';
    if (httpStatus === 400) return 'failed-precondition';
    if (httpStatus === 502 || httpStatus === 503) return 'unavailable';
    if (httpStatus === 504) return 'deadline-exceeded';
  }

  const msg = String(error?.message || error || '');
  const upperMsg = msg.toUpperCase();
  if (upperMsg.includes('PERMISSION_DENIED') || msg.includes('Missing or insufficient permissions')) {
    return 'permission-denied';
  }
  if (upperMsg.includes('FAILED_PRECONDITION') || msg.toLowerCase().includes('precondition')) {
    return 'failed-precondition';
  }
  if (upperMsg.includes('UNAUTHENTICATED')) {
    return 'unauthenticated';
  }
  if (upperMsg.includes('NOT_FOUND') || msg.toLowerCase().includes('not found')) {
    return 'not-found';
  }
  if (upperMsg.includes('DEADLINE_EXCEEDED')) {
    return 'deadline-exceeded';
  }
  if (
    error?.name === 'AbortError' ||
    upperMsg.includes('UNAVAILABLE') ||
    msg.toLowerCase().includes('timeout') ||
    msg.toLowerCase().includes('offline') ||
    msg.toLowerCase().includes('network') ||
    msg.toLowerCase().includes('failed to fetch') ||
    msg.toLowerCase().includes('fetch failed')
  ) {
    return 'unavailable';
  }

  return 'unknown';
}

function logSessionLookupDiagnostic(details: {
  sessionId: string;
  source: PublicSessionLookupSource;
  errorCode: string;
  httpStatus?: number;
  detail?: string;
}): void {
  console.warn('[PhiloScan:SessionLookup]', {
    sessionId: details.sessionId,
    source: details.source,
    errorCode: details.errorCode,
    ...(typeof details.httpStatus === 'number' ? { httpStatus: details.httpStatus } : {}),
    ...(details.detail ? { detail: details.detail } : {}),
  });
}

export async function fetchPublicSessionViaFirestoreRest(
  cleanId: string
): Promise<PublicSessionLookupResult> {
  const normalizedId = sanitizeId(String(cleanId || '').toUpperCase().trim());
  if (!normalizedId) {
    return {
      ok: false,
      session: null,
      errorCode: 'invalid-code',
      errorMessage: 'Invalid or empty session ID',
      source: 'firestore-rest',
    };
  }
  if (typeof fetch !== 'function') {
    return {
      ok: false,
      session: null,
      errorCode: 'failed-precondition',
      errorMessage: 'Fetch API unavailable in current runtime',
      source: 'firestore-rest',
    };
  }
  const projectId = (firebaseConfig as any)?.projectId;
  const apiKey = (firebaseConfig as any)?.apiKey;
  const databaseId = (firebaseConfig as any)?.firestoreDatabaseId || '(default)';
  if (!projectId || !apiKey) {
    return {
      ok: false,
      session: null,
      errorCode: 'failed-precondition',
      errorMessage: 'Missing Firebase REST project configuration',
      source: 'firestore-rest',
    };
  }

  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/publicSessions/${encodeURIComponent(normalizedId)}?key=${encodeURIComponent(apiKey)}`;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 4500) : null;
  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      ...(controller ? { signal: controller.signal } : {}),
    });
    const json = await resp.json().catch(() => null);
    if (!resp.ok) {
      const errorCode = normalizeFirestoreLookupErrorCode(
        json?.error,
        resp.status,
        json?.error?.status
      );
      const errorMessage = String(json?.error?.message || `Firestore REST HTTP ${resp.status}`);
      logSessionLookupDiagnostic({
        sessionId: normalizedId,
        source: 'firestore-rest',
        errorCode,
        httpStatus: resp.status,
        detail: String(json?.error?.status || `HTTP_${resp.status}`),
      });
      return {
        ok: false,
        session: null,
        errorCode,
        errorMessage,
        httpStatus: resp.status,
        source: 'firestore-rest',
      };
    }

    const fields = json?.fields;
    if (!fields || typeof fields !== 'object') {
      logSessionLookupDiagnostic({
        sessionId: normalizedId,
        source: 'firestore-rest',
        errorCode: 'not-found',
        httpStatus: resp.status,
        detail: 'EMPTY_FIELDS',
      });
      return {
        ok: false,
        session: null,
        errorCode: 'not-found',
        errorMessage: 'Firestore REST document has no fields',
        httpStatus: resp.status,
        source: 'firestore-rest',
      };
    }

    const decoded: Record<string, any> = {};
    for (const [k, v] of Object.entries(fields)) {
      decoded[k] = decodeFirestoreRestValue(v);
    }
    const nowIso = new Date().toISOString();
    const createdIso = toIsoTimestamp(decoded.createdAt) || json?.createTime || nowIso;
    const updatedIso = toIsoTimestamp(decoded.updatedAt) || json?.updateTime || createdIso;
    const session = {
      ...decoded,
      sessionId: String(decoded.sessionId || normalizedId).toUpperCase().trim(),
      classNumber: decoded.classNumber || decoded.class || '1',
      questions: Array.isArray(decoded.questions) ? decoded.questions : [],
      isActive: decoded.isActive !== false && decoded.isFrozen !== true,
      isFrozen: Boolean(decoded.isFrozen || decoded.isActive === false),
      createdAt: createdIso,
      updatedAt: updatedIso,
      syncState: 'synced',
      cloudSyncedAt: updatedIso,
    } as DiagnosticSession;

    return {
      ok: true,
      session,
      httpStatus: resp.status,
      source: 'firestore-rest',
    };
  } catch (error: any) {
    const errorCode = normalizeFirestoreLookupErrorCode(error);
    const errorMessage = String(error?.message || error || 'Firestore REST lookup failed');
    logSessionLookupDiagnostic({
      sessionId: normalizedId,
      source: 'firestore-rest',
      errorCode,
      detail: String(error?.name || 'FetchError'),
    });
    return {
      ok: false,
      session: null,
      errorCode,
      errorMessage,
      source: 'firestore-rest',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function normalizeCustomRestLookupResult(
  raw: DiagnosticSession | PublicSessionLookupResult | null
): PublicSessionLookupResult {
  if (raw && typeof raw === 'object' && 'ok' in raw && 'session' in raw) {
    return {
      ...raw,
      source: raw.source || 'firestore-rest',
    };
  }
  if (raw && typeof raw === 'object' && 'sessionId' in raw) {
    return {
      ok: true,
      session: raw as DiagnosticSession,
      source: 'firestore-rest',
    };
  }
  return {
    ok: false,
    session: null,
    errorCode: 'not-found',
    errorMessage: 'Document not found via REST fallback',
    source: 'firestore-rest',
  };
}

/**
 * Resolves a single sanitized public session directly from publicSessions/{sessionId}
 * (falling back to browser/custom Firestore REST lookup even on negative SDK cache misses,
 * and private sessions/{sessionId} only if an authenticated owner/admin is signed in),
 * returning a structured result that preserves the original Firestore error code on failure.
 */
export async function fetchSessionFromFirestore(
  sessionId: string,
  ctx?: FirestoreSyncContextOverride
): Promise<PublicSessionLookupResult> {
  const normalized = normalizeSessionCodeInput(sessionId || '');
  const cleanId = normalized ? sanitizeId(normalized) : '';
  if (!cleanId) {
    return {
      ok: false,
      session: null,
      errorCode: 'invalid-code',
      errorMessage: 'Session code is empty or invalid',
      source: 'none',
    };
  }
  const targetStudentDb = resolveStudentReadDb(ctx);
  const { targetDb, uid } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  const nowIso = new Date().toISOString();

  const mapSessionData = (data: any): DiagnosticSession => {
    const createdIso = toIsoTimestamp(data.createdAt) || nowIso;
    const updatedIso = toIsoTimestamp(data.updatedAt) || createdIso;
    return {
      ...data,
      sessionId: String(data.sessionId || cleanId).toUpperCase().trim(),
      classNumber: data.classNumber || data.class || '1',
      questions: Array.isArray(data.questions) ? data.questions : [],
      isActive: data.isActive !== false && data.isFrozen !== true,
      isFrozen: Boolean(data.isFrozen || data.isActive === false),
      createdAt: createdIso,
      updatedAt: updatedIso,
      syncState: 'synced',
      cloudSyncedAt: updatedIso,
    } as DiagnosticSession;
  };

  let sdkResult: PublicSessionLookupResult = {
    ok: false,
    session: null,
    errorCode: 'not-found',
    errorMessage: 'Document does not exist in publicSessions',
    source: 'firestore-sdk',
  };

  try {
    let publicSnap: any = null;
    try {
      const getPromise = ops.getDoc(ops.doc(targetStudentDb, 'publicSessions', cleanId));
      if (!ctx) {
        let timerId: ReturnType<typeof setTimeout> | null = null;
        const timeoutPromise = new Promise<never>((_, reject) => {
          timerId = setTimeout(() => reject(new Error('Firestore publicSessions lookup timeout')), 4500);
        });
        try {
          publicSnap = await Promise.race([getPromise, timeoutPromise]);
        } finally {
          if (timerId) clearTimeout(timerId);
        }
      } else {
        publicSnap = await getPromise;
      }
    } catch (sdkErr: any) {
      const errorCode = normalizeFirestoreLookupErrorCode(sdkErr);
      const errorMessage = String(sdkErr?.message || sdkErr || 'Firestore SDK lookup error');
      logSessionLookupDiagnostic({
        sessionId: cleanId,
        source: 'firestore-sdk',
        errorCode,
      });
      sdkResult = {
        ok: false,
        session: null,
        errorCode,
        errorMessage,
        source: 'firestore-sdk',
      };
    }

    if (publicSnap?.exists()) {
      return {
        ok: true,
        session: mapSessionData(publicSnap.data()),
        source: 'firestore-sdk',
      };
    }

    // Always verify via Firestore REST when SDK misses or fails (covers negative cache, channel stall, or network edge cases)
    let restResult: PublicSessionLookupResult | null = null;
    if (ctx?.fetchPublicRest) {
      try {
        const rawRest = await ctx.fetchPublicRest(cleanId);
        restResult = normalizeCustomRestLookupResult(rawRest);
      } catch (restErr: any) {
        const errorCode = normalizeFirestoreLookupErrorCode(restErr);
        const errorMessage = String(restErr?.message || restErr || 'Firestore REST lookup error');
        logSessionLookupDiagnostic({
          sessionId: cleanId,
          source: 'firestore-rest',
          errorCode,
        });
        restResult = {
          ok: false,
          session: null,
          errorCode,
          errorMessage,
          source: 'firestore-rest',
        };
      }
    } else if (!ctx) {
      restResult = await fetchPublicSessionViaFirestoreRest(cleanId);
    }

    if (restResult?.ok && restResult.session) {
      return restResult;
    }

    if (uid) {
      try {
        const privateSnap = await ops.getDoc(ops.doc(targetDb, 'sessions', cleanId));
        if (privateSnap.exists()) {
          return {
            ok: true,
            session: mapSessionData(privateSnap.data()),
            source: 'firestore-private',
          };
        }
      } catch (privErr: any) {
        const errorCode = normalizeFirestoreLookupErrorCode(privErr);
        logSessionLookupDiagnostic({
          sessionId: cleanId,
          source: 'firestore-private',
          errorCode,
        });
      }
    }

    const finalFailure =
      restResult && restResult.errorCode && restResult.errorCode !== 'not-found'
        ? restResult
        : sdkResult.errorCode && sdkResult.errorCode !== 'not-found'
        ? sdkResult
        : restResult || sdkResult;

    logSessionLookupDiagnostic({
      sessionId: cleanId,
      source: finalFailure.source || 'none',
      errorCode: finalFailure.errorCode || 'unknown',
      httpStatus: finalFailure.httpStatus,
    });
    return finalFailure;
  } catch (error: any) {
    const errorCode = normalizeFirestoreLookupErrorCode(error);
    const errorMessage = String(error?.message || error || 'Unexpected Firestore lookup error');
    logSessionLookupDiagnostic({
      sessionId: cleanId,
      source: 'firestore-sdk',
      errorCode,
    });

    if (ctx?.fetchPublicRest) {
      try {
        const rawRest = await ctx.fetchPublicRest(cleanId);
        const normalizedRest = normalizeCustomRestLookupResult(rawRest);
        if (normalizedRest.ok || (normalizedRest.errorCode && normalizedRest.errorCode !== 'not-found')) {
          return normalizedRest;
        }
      } catch (restErr: any) {
        return {
          ok: false,
          session: null,
          errorCode: normalizeFirestoreLookupErrorCode(restErr),
          errorMessage: String(restErr?.message || restErr || errorMessage),
          source: 'firestore-rest',
        };
      }
    } else if (!ctx) {
      const restFallback = await fetchPublicSessionViaFirestoreRest(cleanId);
      if (restFallback.ok || (restFallback.errorCode && restFallback.errorCode !== 'not-found')) {
        return restFallback;
      }
    }

    return {
      ok: false,
      session: null,
      errorCode,
      errorMessage,
      source: 'firestore-sdk',
    };
  }
}

/**
 * Syncs student live presence in sessions/{sessionId}/presence/{studentUid} (event-first / fallback).
 */
export async function syncStudentPresenceToFirestore(
  sessionId: string,
  presence: {
    studentLabel?: string;
    status: 'active' | 'submitted' | 'away' | 'flagged';
    violationCount?: number;
    currentQuestionIndex?: number;
  }
): Promise<boolean> {
  const cleanSessionId = sanitizeId((sessionId || '').toUpperCase().trim());
  if (!cleanSessionId) return false;
  try {
    const identity = await resolveActiveStudentIdentity();
    // Phase C1.3: Never emit unauthenticated Firestore writes for student presence.
    if (!identity.isFirebaseAnon || !identity.uid) return false;

    const payload: Record<string, any> = {
      sessionId: cleanSessionId,
      studentAuthUid: identity.uid,
      status: presence.status,
      lastHeartbeatAt: serverTimestamp(),
    };
    if (presence.studentLabel) {
      payload.studentLabel = String(presence.studentLabel).slice(0, 128);
    }
    if (typeof presence.violationCount === 'number') {
      payload.violationCount = Math.max(0, Math.min(50, Math.round(presence.violationCount)));
    }
    if (typeof presence.currentQuestionIndex === 'number') {
      payload.currentQuestionIndex = Math.max(0, Math.min(100, Math.round(presence.currentQuestionIndex)));
    }
    await setDoc(doc(studentDb, 'sessions', cleanSessionId, 'presence', identity.uid), payload, { merge: true });
    return true;
  } catch {
    return false;
  }
}

export function sanitizeIntegritySummaryForFirestore(
  summary?: IntegritySummary | null
): IntegritySummary | undefined {
  if (!summary || typeof summary !== 'object') return undefined;
  const clampCount = (n: unknown) =>
    typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.min(200, Math.round(n))) : 0;

  const reviewStatus: IntegritySummary['reviewStatus'] =
    summary.reviewStatus === 'needs_review' || summary.reviewStatus === 'observed'
      ? summary.reviewStatus
      : 'clean';

  const cleanTimeline = Array.isArray(summary.timeline)
    ? summary.timeline.slice(0, MAX_VIOLATION_EVENTS_PER_SESSION).map((item) => ({
        eventId: String(item.eventId || '').slice(0, 160),
        ...(typeof item.seq === 'number' ? { seq: Math.max(1, Math.min(50, Math.round(item.seq))) } : {}),
        type: item.type,
        category: item.category,
        status: item.status,
        outcome: item.outcome,
        summary: String(item.summary || '').slice(0, 240),
        ...(item.fieldHint ? { fieldHint: String(item.fieldHint).slice(0, 64) } : {}),
        clientOccurredAt: String(item.clientOccurredAt || new Date().toISOString()).slice(0, 40),
        ...(typeof item.count === 'number' ? { count: Math.max(1, Math.min(50, Math.round(item.count))) } : {}),
      }))
    : [];

  return {
    totalEvents: clampCount(summary.totalEvents),
    blockedPasteCount: clampCount(summary.blockedPasteCount),
    observedFocusCount: clampCount(summary.observedFocusCount),
    needsReviewCount: clampCount(summary.needsReviewCount),
    reviewStatus,
    byType: summary.byType && typeof summary.byType === 'object' ? summary.byType : {},
    byCategory: {
      paste: clampCount(summary.byCategory?.paste),
      focus: clampCount(summary.byCategory?.focus),
      environment: clampCount(summary.byCategory?.environment),
      shortcut: clampCount(summary.byCategory?.shortcut),
    },
    timeline: cleanTimeline,
  };
}

export interface ViolationEventSaveResult {
  ok: boolean;
  alreadyExists?: boolean;
  retryable?: boolean;
  error?: string;
}

/**
 * Records an immutable structured advisory violation event in
 * sessions/{sessionId}/violationEvents/{uid}_{seq} (seq 1..50), never touching clipboard text.
 */
export async function recordStructuredViolationEventInFirestore(
  sessionId: string,
  seq: number,
  event: Pick<
    ViolationEventRecord,
    'type' | 'category' | 'status' | 'outcome' | 'summary' | 'fieldHint' | 'details' | 'clientOccurredAt'
  >,
  ctx?: FirestoreSyncContextOverride
): Promise<ViolationEventSaveResult> {
  const cleanSessionId = sanitizeId((sessionId || '').toUpperCase().trim());
  const boundedSeq = Math.max(1, Math.min(50, Math.round(seq)));
  if (!cleanSessionId || seq < 1 || seq > 50) {
    return { ok: false, retryable: false, error: 'معرف الجلسة أو تسلسل الحدث خارج النطاق.' };
  }

  const targetStudentDb = resolveStudentReadDb(ctx);
  let studentUid = ctx?.uid ?? null;
  if (!studentUid) {
    const identity = await resolveActiveStudentIdentity();
    // Phase C1.3: Strictly require Firebase Anonymous Auth for Firestore violationEvents writes.
    if (!identity.isFirebaseAnon || !identity.uid) {
      return {
        ok: false,
        retryable: true,
        error: 'المصادقة المجهولة (Anonymous Auth) غير مفعلة لحفظ سجل المراقبة في Firestore.',
      };
    }
    studentUid = identity.uid;
  }
  if (!studentUid) {
    return { ok: false, retryable: true, error: 'تعذر تحديد هوية التلميذ المؤقتة.' };
  }

  const eventId = `${studentUid}_${boundedSeq}`;
  const submissionId = `${cleanSessionId}_${studentUid}`;
  const meta = getViolationEventMeta(event.type, event.summary || event.details);

  const payload: Record<string, any> = {
    eventId,
    seq: boundedSeq,
    studentAuthUid: studentUid,
    sessionId: cleanSessionId,
    submissionId,
    type: event.type,
    category: event.category || meta.category,
    status: event.status || meta.status,
    outcome: event.outcome || meta.outcome,
    summary: String(event.summary || meta.summary).slice(0, 240),
    ...(event.fieldHint ? { fieldHint: String(event.fieldHint).slice(0, 64) } : {}),
    ...(event.details ? { details: String(event.details).slice(0, 400) } : {}),
    advisoryOnly: true,
    clientOccurredAt: String(event.clientOccurredAt || new Date().toISOString()).slice(0, 40),
    occurredAt: serverTimestamp(),
  };

  try {
    await setDoc(doc(targetStudentDb, 'sessions', cleanSessionId, 'violationEvents', eventId), payload);
    return { ok: true };
  } catch (error: any) {
    if (isPermissionDeniedError(error)) {
      // Check if publicSession is still within active / 24h late-sync grace; if so,
      // permission-denied indicates immutable {uid}_{seq} already exists (idempotent retry).
      try {
        const pubSnap = await getDoc(doc(targetStudentDb, 'publicSessions', cleanSessionId));
        if (pubSnap.exists()) {
          const pubData = pubSnap.data() as any;
          const updatedAtMs = pubData.updatedAt?.toMillis
            ? pubData.updatedAt.toMillis()
            : Date.parse(String(pubData.updatedAt || '0')) || 0;
          const withinGrace = pubData.isActive === true || (updatedAtMs > 0 && Date.now() - updatedAtMs < 24 * 3600 * 1000);
          if (withinGrace) {
            return { ok: true, alreadyExists: true };
          }
        }
      } catch {
        // network or lookup error
      }
      const errMsg = recordFirestoreErrorSafe(
        error,
        OperationType.CREATE,
        `sessions/${cleanSessionId}/violationEvents/${eventId}`
      );
      return { ok: false, retryable: false, error: errMsg };
    }
    return { ok: false, retryable: true, error: error?.message || 'تعذر حفظ الحدث في Firestore.' };
  }
}

export async function recordStudentViolationEventInFirestore(
  sessionId: string,
  seq: number,
  event: Pick<
    ViolationEventRecord,
    'type' | 'category' | 'status' | 'outcome' | 'summary' | 'fieldHint' | 'details' | 'clientOccurredAt'
  >,
  ctx?: FirestoreSyncContextOverride
): Promise<boolean> {
  const res = await recordStructuredViolationEventInFirestore(sessionId, seq, event, ctx);
  return res.ok;
}

/**
 * Flushes offline-queued violation events deterministically using preserved seq numbers.
 */
export async function flushPendingViolationEventsInFirestore(
  sessionId?: string,
  ctx?: FirestoreSyncContextOverride
): Promise<{ flushed: number; remaining: number }> {
  let activeStudentUid: string | null = ctx?.uid ?? null;
  if (!activeStudentUid) {
    const identity = await resolveActiveStudentIdentity().catch(() => null);
    if (identity?.isFirebaseAnon && identity.uid) {
      activeStudentUid = identity.uid;
    }
  }

  // Phase C1.3: Without a verified Firebase anonymous UID, keep events untouched and never leak across students.
  if (!activeStudentUid) {
    const allPending = await getPendingViolationEvents(sessionId);
    return { flushed: 0, remaining: allPending.length };
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine && !ctx) {
    const pending = await getPendingViolationEvents(sessionId, activeStudentUid);
    return { flushed: 0, remaining: pending.length };
  }

  const pending = await getPendingViolationEvents(sessionId, activeStudentUid);
  let flushed = 0;

  for (const item of pending) {
    const res = await recordStructuredViolationEventInFirestore(
      item.sessionId,
      item.seq,
      item.event,
      ctx
    );
    if (res.ok || res.retryable === false) {
      await removePendingViolationEvent(item.queueKey);
      if (res.ok) flushed += 1;
    }
  }

  const remaining = (await getPendingViolationEvents(sessionId, activeStudentUid)).length;
  return { flushed, remaining };
}

function normalizeViolationEventDoc(d: any): ViolationEventRecord {
  const data = d.data() as any;
  const occurredIso = toIsoTimestamp(data.occurredAt) || data.clientOccurredAt || new Date().toISOString();
  const meta = getViolationEventMeta(data.type || 'other', data.summary || data.details);
  return {
    eventId: data.eventId || d.id,
    seq: typeof data.seq === 'number' ? data.seq : 1,
    studentAuthUid: String(data.studentAuthUid || ''),
    sessionId: String(data.sessionId || '').toUpperCase().trim(),
    ...(data.submissionId ? { submissionId: String(data.submissionId) } : {}),
    type: data.type || 'other',
    category: data.category || meta.category,
    status: data.status || meta.status,
    outcome: data.outcome || meta.outcome,
    summary: data.summary || data.details || meta.summary,
    ...(data.fieldHint ? { fieldHint: String(data.fieldHint) } : {}),
    ...(data.details ? { details: String(data.details) } : {}),
    advisoryOnly: true,
    clientOccurredAt: String(data.clientOccurredAt || occurredIso),
    occurredAt: occurredIso,
  };
}

/**
 * Fetches all violationEvents strictly for a session owned by the verified caller
 * (Phase C1.1: no admin bypass; throws on permission-denied).
 */
export async function fetchSessionViolationEventsFromFirestore(
  sessionId: string,
  ctx?: FirestoreSyncContextOverride
): Promise<ViolationEventRecord[]> {
  const { targetDb, uid, email } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  if (!uid) return [];
  const cleanSessionId = sanitizeId((sessionId || '').toUpperCase().trim());
  if (!cleanSessionId || cleanSessionId === 'ALL') return [];

  const path = `sessions/${cleanSessionId}/violationEvents`;
  try {
    const teacherReady = await ensureVerifiedTeacherReady(ctx);
    if (!teacherReady) return [];

    // Phase C1.1: Verify parent session existence & ownership strictly for ALL roles (including admin).
    const sessionSnap = await ops.getDoc(ops.doc(targetDb, 'sessions', cleanSessionId));
    if (!sessionSnap?.exists() || !isVerifiedOwnerOfFirestoreRecord(uid, email, sessionSnap.data())) {
      return [];
    }

    const snap = await ops.getDocs(
      ops.query(ops.collection(targetDb, path), ops.orderBy('occurredAt', 'desc'))
    );
    return snap.docs.map(normalizeViolationEventDoc);
  } catch (error: any) {
    if (!ctx?.uid && (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)) {
      return [];
    }
    const errMsg = recordFirestoreErrorSafe(error, OperationType.LIST, path);
    if (isPermissionDeniedError(error)) {
      throw error;
    }
    console.warn('Firestore violationEvents fetch warning:', errMsg);
    return [];
  }
}

/**
 * Subscribes in real time to sessions/{sessionId}/violationEvents strictly for the verified session owner
 * (Phase C1.1: no admin bypass; verifies parent session ownership before subscribing; clears stale data on error/switch).
 */
export function subscribeSessionViolationEventsFirestore(
  sessionId: string,
  onEvents: (events: ViolationEventRecord[]) => void,
  onError?: (errorMessage: string) => void,
  ctx?: FirestoreSyncContextOverride
): () => void {
  const { targetDb, uid, email } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  if (!uid) {
    onEvents([]);
    return () => {};
  }
  const cleanSessionId = sanitizeId((sessionId || '').toUpperCase().trim());
  if (!cleanSessionId || cleanSessionId === 'ALL') {
    onEvents([]);
    return () => {};
  }

  const path = `sessions/${cleanSessionId}/violationEvents`;
  let cancelled = false;
  let unsubSnapshot: (() => void) | null = null;

  ensureVerifiedTeacherReady(ctx)
    .then(async (ready) => {
      if (cancelled) return;
      if (!ready) {
        onEvents([]);
        return;
      }

      // Phase C1.1: Always verify parent session ownership before subscribing (no admin bypass).
      let sessionSnap: any = null;
      try {
        sessionSnap = await ops.getDoc(ops.doc(targetDb, 'sessions', cleanSessionId));
      } catch (err: any) {
        if (cancelled) return;
        onEvents([]);
        const msg = recordFirestoreErrorSafe(err, OperationType.GET, `sessions/${cleanSessionId}`);
        onError?.(msg || 'تعذر التحقق من ملكية الجلسة.');
        return;
      }
      if (cancelled) return;
      if (!sessionSnap?.exists() || !isVerifiedOwnerOfFirestoreRecord(uid, email, sessionSnap.data())) {
        onEvents([]);
        if (sessionSnap?.exists()) {
          onError?.('غير مصرح بعرض أحداث مخالفات جلسة لا تملكها.');
        }
        return;
      }

      const q = ops.query(ops.collection(targetDb, path), ops.orderBy('occurredAt', 'desc'));
      unsubSnapshot = ops.onSnapshot(
        q,
        (snapshot: any) => {
          if (cancelled) return;
          onEvents(snapshot.docs.map(normalizeViolationEventDoc));
        },
        async (error: any) => {
          if (cancelled) return;
          if (!ctx?.uid && (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)) {
            onEvents([]);
            return;
          }
          // Always clear stale events immediately on any subscription error.
          onEvents([]);
          // Check whether the parent session was deleted while subscribed; Firestore emits
          // permission-denied on subcollection listeners when exists(sessions/{id}) turns false.
          let parentSnap: any = null;
          let parentLookupFailed = false;
          try {
            parentSnap = await ops.getDoc(ops.doc(targetDb, 'sessions', cleanSessionId));
          } catch {
            parentLookupFailed = true;
          }
          if (cancelled) return;
          if (!parentLookupFailed && !parentSnap?.exists()) {
            onEvents([]);
            return;
          }
          if (isPermissionDeniedError(error)) {
            const msg = recordFirestoreErrorSafe(error, OperationType.LIST, path);
            onError?.(msg || 'تعذرت قراءة أحداث المخالفات بسبب الصلاحيات.');
            return;
          }
          const msg = recordFirestoreErrorSafe(error, OperationType.LIST, path);
          onError?.(msg);
        }
      );
    })
    .catch((err: any) => {
      if (!cancelled) {
        onEvents([]);
        if (err) {
          onError?.(err?.message || 'تعذر التحقق من الجلسة.');
        }
      }
    });

  return () => {
    cancelled = true;
    if (unsubSnapshot) {
      unsubSnapshot();
      unsubSnapshot = null;
    }
  };
}

/**
 * Persists an anonymous-authenticated (or signed guest) student submission directly to Firestore
 * using deterministic ID: submissions/{sessionId}_{studentAuthUid} and ownerRef from publicSessions/{sessionId}.
 * Under Option A, zero PII (teacherId/teacherEmail) and zero server-trust fields (trustedAnalysis/analysisStatus) are written.
 * Never infers existence from permission-denied alone; idempotent deduplication relies strictly on a
 * previously recorded verified delivery confirmation receipt for the exact deterministic ID and answersHash.
 */
export async function createStudentSubmissionInFirestore(
  submission: StudentSubmission,
  ctx?: FirestoreSyncContextOverride,
  options?: { allowAlreadyExistsFallback?: boolean }
): Promise<SubmissionSaveResult> {
  const cleanSessionId = sanitizeId(
    (submission.sessionId || submission.session_id || '').toUpperCase().trim()
  );
  if (!cleanSessionId) {
    return {
      ok: false,
      failureKind: 'submission_failed',
      errorCode: 'missing-session-id',
      submission: { ...submission, syncState: 'cloud_pending' },
      error: 'معرّف الجلسة مفقود.',
    };
  }

  const targetStudentDb = resolveStudentReadDb(ctx);
  const ops = resolveOps(ctx);
  const nowIso = new Date().toISOString();

  let studentUid = ctx?.uid ?? null;
  if (!studentUid) {
    const identity = await resolveActiveStudentIdentity();
    // Phase C1.3: Strictly require Firebase Anonymous Auth; never fall back to untrusted client guestUid for Firestore writes.
    if (!identity.isFirebaseAnon || !identity.uid) {
      return {
        ok: false,
        failureKind: 'cloud_pending',
        errorCode: 'anonymous-auth-unavailable',
        submission: { ...submission, syncState: 'cloud_pending' },
        error:
          'المصادقة المجهولة (Firebase Anonymous Auth) غير مفعلة حالياً؛ تم الاحتفاظ بإجاباتك محلياً في الطابور المعلق دون تأكيد الإرسال السحابي.',
      };
    }
    if (
      submission.signedEnvelope?.studentAuthUid &&
      submission.signedEnvelope.studentAuthUid !== identity.uid
    ) {
      return {
        ok: false,
        failureKind: 'submission_failed',
        errorCode: 'identity-mismatch',
        submission: { ...submission, syncState: 'cloud_pending' },
        error: 'تعارضت هوية التلميذ الموقّعة مع جلسة المصادقة الحالية. يرجى إعادة المحاولة لإعادة التوقيع.',
      };
    }
    studentUid = identity.uid;
  }
  if (!studentUid) {
    return {
      ok: false,
      failureKind: 'submission_failed',
      errorCode: 'missing-student-uid',
      submission: { ...submission, syncState: 'cloud_pending' },
      error: 'تعذر تحديد هوية التلميذ المؤقتة لإرسال الاستمارة.',
    };
  }

  const deterministicId = `${cleanSessionId}_${studentUid}`;
  let pubData: any = null;
  try {
    const pubSnap = await ops.getDoc(ops.doc(targetStudentDb, 'publicSessions', cleanSessionId));
    if (!pubSnap.exists()) {
      return {
        ok: false,
        failureKind: 'submission_failed',
        errorCode: 'session-not-found',
        submission: { ...submission, id: deterministicId, studentAuthUid: studentUid, syncState: 'cloud_pending' },
        error: 'الجلسة غير موجودة في Firestore.',
      };
    }
    pubData = pubSnap.data() as any;
    if (pubData.isActive === false || !pubData.ownerRef) {
      return {
        ok: false,
        failureKind: 'submission_failed',
        errorCode: 'session-frozen',
        submission: { ...submission, id: deterministicId, studentAuthUid: studentUid, syncState: 'cloud_pending' },
        error: 'هذه الجلسة مجمدة حالياً ولا تقبل إرسالاً جديداً.',
      };
    }
  } catch (lookupErr: any) {
    const { failureKind, errorCode } = classifyFirestoreFailure(lookupErr);
    return {
      ok: false,
      failureKind,
      errorCode,
      submission: { ...submission, id: deterministicId, studentAuthUid: studentUid, syncState: 'cloud_pending' },
      error: lookupErr?.message || 'تعذر التحقق من الجلسة في Firestore.',
    };
  }

  const roundedReliability =
    typeof submission.reliabilityIndex === 'number' && Number.isFinite(submission.reliabilityIndex)
      ? Math.max(0, Math.min(100, Math.round(submission.reliabilityIndex)))
      : 100;

  const sanitizedIntegrity = sanitizeIntegritySummaryForFirestore(submission.integritySummary);
  const hasAdvisoryData =
    (Array.isArray(submission.violations) && submission.violations.length > 0) ||
    Boolean(sanitizedIntegrity && sanitizedIntegrity.totalEvents > 0);
  const validDeliveryChannel =
    submission.deliveryChannel === 'realtime_direct' ||
    submission.deliveryChannel === 'offline_requeued' ||
    submission.deliveryChannel === 'standard_api'
      ? submission.deliveryChannel
      : undefined;

  const cleanPayload: Record<string, any> = stripUndefinedDeep({
    id: deterministicId,
    studentAuthUid: studentUid,
    studentName: (submission.studentName || submission.student_name || 'تلميذ').trim().slice(0, 128) || 'تلميذ',
    sessionId: cleanSessionId.slice(0, 64),
    ownerRef: String(pubData.ownerRef),
    answers: submission.answers || submission.responses || {},
    analysis: submission.analysis || {},
    ...(submission.signedEnvelope ? { signedEnvelope: submission.signedEnvelope } : {}),
    teacherNotes: '',
    deliveryReceiptId: (submission.deliveryReceiptId || '').slice(0, 64),
    deliveredAt: String(submission.deliveredAt || submission.submittedAt || nowIso).slice(0, 40),
    ...(validDeliveryChannel ? { deliveryChannel: validDeliveryChannel } : {}),
    ...(Array.isArray(submission.violations) ? { violations: submission.violations.slice(0, 50) } : {}),
    ...(sanitizedIntegrity ? { integritySummary: sanitizedIntegrity } : {}),
    ...(hasAdvisoryData ? { proctoringAdvisory: true } : {}),
    reliabilityIndex: roundedReliability,
    institution: (submission.institution || pubData.institution || '').slice(0, 200),
    level: (submission.level || pubData.level || '').slice(0, 100),
    stream: (submission.stream || pubData.stream || '').slice(0, 100),
    classNumber: String(
      submission.classNumber || submission.class || pubData.classNumber || ''
    ).slice(0, 40),
  });
  cleanPayload.submittedAt = ops.serverTimestamp();

  const allowDup = options?.allowAlreadyExistsFallback === true;
  if (allowDup) {
    const confirmedEarlier = await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: deterministicId,
      sessionId: cleanSessionId,
      studentAuthUid: studentUid,
      answersHash: submission.signedEnvelope?.answersHash,
      deliveryReceiptId: submission.deliveryReceiptId,
    }).catch(() => false);
    if (confirmedEarlier) {
      return {
        ok: true,
        alreadyExists: true,
        submission: {
          ...submission,
          id: deterministicId,
          studentAuthUid: studentUid,
          sessionId: cleanSessionId,
          session_id: cleanSessionId,
          ownerRef: String(pubData.ownerRef),
          reliabilityIndex: roundedReliability,
          submittedAt: String(submission.deliveredAt || submission.submittedAt || nowIso),
          cloudSyncedAt: nowIso,
          syncState: 'synced',
        },
      };
    }
  }

  try {
    await ops.setDoc(ops.doc(targetStudentDb, 'submissions', deterministicId), cleanPayload);
    await recordConfirmedSubmissionReceipt({
      submissionId: deterministicId,
      sessionId: cleanSessionId,
      studentAuthUid: studentUid,
      deliveryReceiptId: submission.deliveryReceiptId,
      answersHash: submission.signedEnvelope?.answersHash,
      confirmedAt: nowIso,
    }).catch(() => {});
    return {
      ok: true,
      submission: {
        ...submission,
        id: deterministicId,
        studentAuthUid: studentUid,
        sessionId: cleanSessionId,
        session_id: cleanSessionId,
        ownerRef: String(pubData.ownerRef),
        reliabilityIndex: roundedReliability,
        submittedAt: String(submission.deliveredAt || submission.submittedAt || nowIso),
        cloudSyncedAt: nowIso,
        syncState: 'synced',
      },
    };
  } catch (error: any) {
    const errMsg = recordFirestoreErrorSafe(error, OperationType.CREATE, `submissions/${deterministicId}`);
    const { failureKind, errorCode } = classifyFirestoreFailure(error);
    console.warn('Firestore student submission write warning:', errMsg);

    if (allowDup && isPermissionDeniedError(error)) {
      return {
        ok: false,
        failureKind: 'verification_required',
        verificationRequired: true,
        errorCode: errorCode || 'permission-denied',
        submission: {
          ...submission,
          id: deterministicId,
          studentAuthUid: studentUid,
          sessionId: cleanSessionId,
          session_id: cleanSessionId,
          ownerRef: String(pubData.ownerRef),
          reliabilityIndex: roundedReliability,
          syncState: 'cloud_pending',
        },
        error:
          'تعذر تأكيد وجود المشاركة في السحابة بعد رفض الصلاحيات؛ تم الإبقاء عليها في الطابور المعلق لحين التحقق.',
      };
    }

    return {
      ok: false,
      failureKind,
      errorCode,
      submission: {
        ...submission,
        id: deterministicId,
        studentAuthUid: studentUid,
        sessionId: cleanSessionId,
        session_id: cleanSessionId,
        ownerRef: String(pubData.ownerRef),
        reliabilityIndex: roundedReliability,
        syncState: 'cloud_pending',
      },
      error: errMsg,
    };
  }
}

/**
 * Fetches central template forms + custom forms owned by the signed-in user (teachers AND admins).
 * Phase C1.1: Never executes an unfiltered collection('forms') query for any role.
 * Deduplicates merged results by document ID and rethrows permission-denied errors.
 */
export async function fetchFormsFromFirestore(
  _teacherEmail?: string,
  ctx?: FirestoreSyncContextOverride
): Promise<FormDocument[]> {
  const { targetDb, uid, email } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  if (!uid) return [];

  const path = 'forms';
  const nowIso = new Date().toISOString();
  try {
    const teacherReady = await ensureVerifiedTeacherReady(ctx);
    if (!teacherReady) return [];

    // Two explicit scoped queries for ALL roles (including admin):
    // A. Central templates (isTemplate == true)
    // B. Caller's own private forms (teacherId == uid)
    const [templatesSnap, ownedSnap] = await Promise.all([
      ops.getDocs(ops.query(ops.collection(targetDb, path), ops.where('isTemplate', '==', true))),
      ops.getDocs(ops.query(ops.collection(targetDb, path), ops.where('teacherId', '==', uid))),
    ]);

    const merged = new Map<string, FormDocument>();
    const normalizeDoc = (d: any) => {
      const data = d.data() as any;
      const docId = String(d.id || data.formId || '').trim();
      if (!docId) return;
      const fid = data.formId || docId;
      const createdIso = toIsoTimestamp(data.createdAt) || nowIso;
      const updatedIso = toIsoTimestamp(data.updatedAt) || createdIso;
      merged.set(docId, {
        ...data,
        formId: fid,
        questions: Array.isArray(data.questions) ? data.questions : [],
        createdAt: createdIso,
        updatedAt: updatedIso,
        syncState: 'synced',
        cloudSyncedAt: updatedIso,
      } as FormDocument);
    };

    templatesSnap?.docs.forEach((d: any) => {
      const data = d.data() as any;
      if (Boolean(data?.isTemplate)) {
        normalizeDoc(d);
      }
    });
    ownedSnap?.docs.forEach((d: any) => {
      const data = d.data() as any;
      if (isVerifiedOwnerOfFirestoreRecord(uid, email, data)) {
        normalizeDoc(d);
      }
    });

    return Array.from(merged.values());
  } catch (error: any) {
    if (!ctx?.uid && (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)) {
      return [];
    }
    const errMsg = recordFirestoreErrorSafe(error, OperationType.LIST, path);
    if (isPermissionDeniedError(error)) {
      throw error;
    }
    console.warn('Firestore forms fetch warning:', errMsg);
    return [];
  }
}

/**
 * Saves or updates the signed-in teacher's opt-in notification settings under users/{uid}/notificationSettings/default
 */
export async function saveNotificationSettingsToFirestore(
  settings: TeacherNotificationSettings,
  ctx?: FirestoreSyncContextOverride
): Promise<boolean> {
  const { targetDb, uid, email } = resolveTeacherContext(ctx);
  if (!uid) return false;

  const ops = resolveOps(ctx);
  const docPath = `users/${uid}/notificationSettings/default`;
  try {
    const teacherReady = await ensureVerifiedTeacherReady(ctx);
    if (!teacherReady) return false;

    const payload: TeacherNotificationSettings = {
      teacherId: uid,
      teacherEmail: String(email || settings.teacherEmail || '').toLowerCase().trim().slice(0, 200),
      consentAccepted: Boolean(settings.consentAccepted),
      consentTimestamp: settings.consentTimestamp ? String(settings.consentTimestamp).slice(0, 40) : null,
      disableAllExternal: Boolean(settings.disableAllExternal),
      channels: {
        inApp: Boolean(settings.channels?.inApp),
        email: Boolean(settings.channels?.email),
        whatsapp: Boolean(settings.channels?.whatsapp),
      },
      emailConfig: {
        address: String(settings.emailConfig?.address || '').trim().slice(0, 200),
        verified: Boolean(settings.emailConfig?.verified),
        ...(settings.emailConfig?.lastTestAt ? { lastTestAt: String(settings.emailConfig.lastTestAt).slice(0, 40) } : {}),
      },
      whatsappConfig: {
        countryCode: String(settings.whatsappConfig?.countryCode || '+212').slice(0, 10),
        phoneNumber: String(settings.whatsappConfig?.phoneNumber || '').slice(0, 24),
        e164Phone: String(settings.whatsappConfig?.e164Phone || '').slice(0, 32),
        consentAccepted: Boolean(settings.whatsappConfig?.consentAccepted),
        ...(settings.whatsappConfig?.consentTimestamp
          ? { consentTimestamp: String(settings.whatsappConfig.consentTimestamp).slice(0, 40) }
          : {}),
        verified: Boolean(settings.whatsappConfig?.verified),
        ...(settings.whatsappConfig?.lastTestAt
          ? { lastTestAt: String(settings.whatsappConfig.lastTestAt).slice(0, 40) }
          : {}),
      },
      messageTypes: {
        classAlerts: Boolean(settings.messageTypes?.classAlerts),
        studentAlerts: Boolean(settings.messageTypes?.studentAlerts),
        aiRecommendations: Boolean(settings.messageTypes?.aiRecommendations),
        sessionSummaries: Boolean(settings.messageTypes?.sessionSummaries),
      },
      updatedAt: (settings.updatedAt || new Date().toISOString()).slice(0, 40),
    };

    await ops.setDoc(ops.doc(targetDb, 'users', uid, 'notificationSettings', 'default'), payload);
    return true;
  } catch (error: any) {
    if (!ctx?.uid && (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)) {
      return false;
    }
    const errMsg = recordFirestoreErrorSafe(error, OperationType.WRITE, docPath);
    console.warn('Firestore notification settings save warning:', errMsg);
    return false;
  }
}

/**
 * Fetches the signed-in teacher's notification settings from Firestore.
 */
export async function fetchNotificationSettingsFromFirestore(
  ctx?: FirestoreSyncContextOverride
): Promise<TeacherNotificationSettings | null> {
  const { targetDb, uid } = resolveTeacherContext(ctx);
  if (!uid) return null;

  const ops = resolveOps(ctx);
  const docPath = `users/${uid}/notificationSettings/default`;
  try {
    const teacherReady = await ensureVerifiedTeacherReady(ctx);
    if (!teacherReady) return null;

    const snap = await ops.getDoc(ops.doc(targetDb, 'users', uid, 'notificationSettings', 'default'));
    if (!snap.exists()) return null;
    return snap.data() as TeacherNotificationSettings;
  } catch (error: any) {
    if (!ctx?.uid && (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)) {
      return null;
    }
    const errMsg = recordFirestoreErrorSafe(error, OperationType.GET, docPath);
    console.warn('Firestore notification settings fetch warning:', errMsg);
    return null;
  }
}

/**
 * Mirrors a pedagogical notification into users/{uid}/notifications/{notificationId}
 */
export async function syncPedagogicalNotificationToFirestore(
  notification: PedagogicalNotification,
  ctx?: FirestoreSyncContextOverride
): Promise<boolean> {
  const { targetDb, uid, email } = resolveTeacherContext(ctx);
  if (!uid) return false;

  const ops = resolveOps(ctx);
  const cleanId = sanitizeId(notification.id);
  const docPath = `users/${uid}/notifications/${cleanId}`;
  try {
    const teacherReady = await ensureVerifiedTeacherReady(ctx);
    if (!teacherReady) return false;

    const payload: Record<string, any> = {
      id: cleanId,
      teacherId: uid,
      teacherEmail: String(email || notification.teacherEmail || '').toLowerCase().trim().slice(0, 200),
      title: String(notification.title || '').slice(0, 240),
      indicatorType: notification.indicatorType,
      indicatorLabel: String(notification.indicatorLabel || '').slice(0, 160),
      category: notification.category,
      sessionId: sanitizeId(notification.sessionId || 'SESSION'),
      sessionTitle: String(notification.sessionTitle || '').slice(0, 200),
      classNameLabel: String(notification.classNameLabel || '').slice(0, 120),
      gradeLevel: String(notification.gradeLevel || '').slice(0, 120),
      summary: String(notification.summary || '').slice(0, 800),
      priority: notification.priority,
      recommendation: String(notification.recommendation || '').slice(0, 600),
      reportPath: String(notification.reportPath || '').slice(0, 260),
      isRead: Boolean(notification.isRead),
      createdAt: String(notification.createdAt || new Date().toISOString()).slice(0, 40),
    };
    if (notification.studentRefId) {
      payload.studentRefId = String(notification.studentRefId).slice(0, 128);
    }
    if (typeof notification.submissionCountAtTrigger === 'number') {
      payload.submissionCountAtTrigger = Math.max(0, Math.round(notification.submissionCountAtTrigger));
    }
    if (notification.readAt) {
      payload.readAt = String(notification.readAt).slice(0, 40);
    }
    await ops.setDoc(ops.doc(targetDb, 'users', uid, 'notifications', cleanId), payload, { merge: true });
    return true;
  } catch (error: any) {
    if (!ctx?.uid && (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)) {
      return false;
    }
    const errMsg = recordFirestoreErrorSafe(error, OperationType.WRITE, docPath);
    console.warn('Firestore notification sync warning:', errMsg);
    return false;
  }
}

export async function fetchPedagogicalNotificationsFromFirestore(
  ctx?: FirestoreSyncContextOverride
): Promise<PedagogicalNotification[]> {
  const { targetDb, uid } = resolveTeacherContext(ctx);
  if (!uid) return [];

  const ops = resolveOps(ctx);
  const colPath = `users/${uid}/notifications`;
  try {
    const teacherReady = await ensureVerifiedTeacherReady(ctx);
    if (!teacherReady) return [];

    const q = ops.query(ops.collection(targetDb, colPath), ops.orderBy('createdAt', 'desc'));
    const snap = await ops.getDocs(q);
    return snap.docs.map((d) => ({ ...(d.data() as PedagogicalNotification), id: d.id }));
  } catch (error: any) {
    if (!ctx?.uid && (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)) {
      return [];
    }
    const errMsg = recordFirestoreErrorSafe(error, OperationType.LIST, colPath);
    console.warn('Firestore notifications list warning:', errMsg);
    return [];
  }
}

export async function markPedagogicalNotificationReadInFirestore(
  notificationId: string,
  ctx?: FirestoreSyncContextOverride
): Promise<boolean> {
  const { targetDb, uid } = resolveTeacherContext(ctx);
  if (!uid) return false;

  const ops = resolveOps(ctx);
  const cleanId = sanitizeId(notificationId);
  const docPath = `users/${uid}/notifications/${cleanId}`;
  try {
    const teacherReady = await ensureVerifiedTeacherReady(ctx);
    if (!teacherReady) return false;

    await ops.updateDoc(ops.doc(targetDb, 'users', uid, 'notifications', cleanId), {
      isRead: true,
      readAt: new Date().toISOString(),
    });
    return true;
  } catch (error: any) {
    if (!ctx?.uid && (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)) {
      return false;
    }
    const errMsg = recordFirestoreErrorSafe(error, OperationType.UPDATE, docPath);
    console.warn('Firestore notification mark-read warning:', errMsg);
    return false;
  }
}

export async function deletePedagogicalNotificationInFirestore(
  notificationId: string,
  ctx?: FirestoreSyncContextOverride
): Promise<boolean> {
  const { targetDb, uid } = resolveTeacherContext(ctx);
  if (!uid) return false;

  const ops = resolveOps(ctx);
  const cleanId = sanitizeId(notificationId);
  const docPath = `users/${uid}/notifications/${cleanId}`;
  try {
    const teacherReady = await ensureVerifiedTeacherReady(ctx);
    if (!teacherReady) return false;

    await ops.deleteDoc(ops.doc(targetDb, 'users', uid, 'notifications', cleanId));
    return true;
  } catch (error: any) {
    if (!ctx?.uid && (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)) {
      return false;
    }
    const errMsg = recordFirestoreErrorSafe(error, OperationType.DELETE, docPath);
    console.warn('Firestore notification delete warning:', errMsg);
    return false;
  }
}

/**
 * Subscribes to live Firestore updates for the authenticated teacher's private notifications
 * at users/{uid}/notifications (create / mark-read update / delete).
 */
export function subscribeTeacherNotificationsFirestore(
  onNotifications: (
    items: PedagogicalNotification[],
    meta: { unreadCount: number; fromCache: boolean; authoritative: boolean }
  ) => void,
  opts?: { ctx?: FirestoreSyncContextOverride }
): () => void {
  const { targetDb, uid } = resolveTeacherContext(opts?.ctx);
  if (!uid) return () => {};

  const ops = resolveOps(opts?.ctx);
  const colPath = `users/${uid}/notifications`;
  let cancelled = false;
  let unsubSnapshot: (() => void) | null = null;

  ensureVerifiedTeacherReady(opts?.ctx)
    .then((ready) => {
      if (cancelled || !ready) return;
      const q = ops.query(ops.collection(targetDb, colPath), ops.orderBy('createdAt', 'desc'));
      unsubSnapshot = ops.onSnapshot(
        q,
        (snapshot: any) => {
          if (cancelled) return;
          const items: PedagogicalNotification[] = (snapshot.docs || [])
            .map((d: any) => ({ ...(d.data() as PedagogicalNotification), id: d.id }))
            .filter((n: PedagogicalNotification) => !n.teacherId || n.teacherId === uid)
            .sort((a: PedagogicalNotification, b: PedagogicalNotification) =>
              String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
            );
          const unreadCount = items.filter((n) => !n.isRead).length;
          const fromCache = Boolean(snapshot.metadata?.fromCache);
          onNotifications(items, { unreadCount, fromCache, authoritative: !fromCache });
        },
        (error: any) => {
          if (
            !opts?.ctx &&
            (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)
          ) {
            return;
          }
          const errMsg = recordFirestoreErrorSafe(error, OperationType.LIST, colPath);
          console.warn('Firestore notifications onSnapshot warning:', errMsg);
        }
      );
    })
    .catch(() => {
      // Safe no-op on readiness failure
    });

  return () => {
    cancelled = true;
    if (unsubSnapshot) unsubSnapshot();
  };
}

function sanitizeSafeHttpsUrl(raw: unknown): string {
  const val = String(raw ?? '').trim();
  if (!val) return '';
  if (/^https:\/\//i.test(val) && val.length <= 500) {
    return val;
  }
  return '';
}

function normalizePedagogicalResourceDoc(d: any): PedagogicalResource {
  const data = d.data() as any;
  const nowIso = new Date().toISOString();
  const createdIso = toIsoTimestamp(data.createdAt) || nowIso;
  const updatedIso = toIsoTimestamp(data.updatedAt) || createdIso;
  return {
    id: String(data.id || d.id),
    kind: data.kind === 'article' ? 'article' : 'resource',
    title: String(data.title || '').slice(0, 200),
    description: String(data.description || '').slice(0, 500),
    targetLevel: String(data.targetLevel || 'جميع المستويات').slice(0, 100),
    url: sanitizeSafeHttpsUrl(data.url),
    contentBody: String(data.contentBody || '').slice(0, 5000),
    status: data.status === 'archived' ? 'archived' : 'published',
    createdByUid: String(data.createdByUid || ''),
    createdByEmail: data.createdByEmail ? String(data.createdByEmail) : undefined,
    createdAt: createdIso,
    updatedAt: updatedIso,
  };
}

/**
 * Fetches pedagogical resources & articles from Firestore (`pedagogicalResources`).
 * Active teachers query `status == 'published'`; verified admin fetches all or published.
 */
export async function fetchPedagogicalResourcesFromFirestore(
  includeArchived = false,
  ctx?: FirestoreSyncContextOverride
): Promise<{ items: PedagogicalResource[]; error?: string }> {
  const { targetDb, uid, isAdmin } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  if (!uid) {
    return { items: [], error: 'يتطلب عرض الموارد التربوية تسجيل الدخول بحساب الأستاذ أو الإدارة.' };
  }

  const colPath = 'pedagogicalResources';
  try {
    const teacherReady = await ensureVerifiedTeacherReady(ctx);
    if (!teacherReady) {
      return { items: [], error: 'تعذر التحقق من صلاحية الحساب لعرض الموارد.' };
    }

    const q =
      isAdmin && includeArchived
        ? ops.query(ops.collection(targetDb, colPath))
        : ops.query(ops.collection(targetDb, colPath), ops.where('status', '==', 'published'));

    const snap = await ops.getDocs(q);
    const items = snap.docs
      .map(normalizePedagogicalResourceDoc)
      .sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
    return { items };
  } catch (error: any) {
    if (!ctx?.uid && (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified)) {
      return { items: [], error: 'unauthenticated' };
    }
    const errMsg = recordFirestoreErrorSafe(error, OperationType.LIST, colPath);
    console.warn('Firestore pedagogicalResources fetch warning:', errMsg);
    return { items: [], error: errMsg };
  }
}

/**
 * Creates or updates a pedagogical resource/article in Firestore (`pedagogicalResources/{id}`).
 * Restricted to verified admin accounts by security rules.
 */
export async function savePedagogicalResourceToFirestore(
  resource: Omit<PedagogicalResource, 'id' | 'createdByUid' | 'createdAt' | 'updatedAt'> & {
    id?: string;
    createdByUid?: string;
    createdAt?: string;
  },
  ctx?: FirestoreSyncContextOverride
): Promise<{ ok: boolean; resource?: PedagogicalResource; error?: string }> {
  const { targetDb, uid, email, isAdmin } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  if (!uid || !isAdmin) {
    return { ok: false, error: 'إدارة الموارد التربوية محصورة بحساب المشرف العام الموثق.' };
  }

  const rawUrl = String(resource.url ?? '').trim();
  if (rawUrl && !/^https:\/\//i.test(rawUrl)) {
    return { ok: false, error: 'يجب أن يبدأ الرابط الخارجي بـ https:// فقط لضمان الأمان.' };
  }

  const cleanTitle = String(resource.title || '').trim().slice(0, 200);
  if (!cleanTitle) {
    return { ok: false, error: 'عنوان المورد أو المنشور مطلوب.' };
  }

  const cleanId = sanitizeId(
    resource.id && resource.id.trim()
      ? resource.id.trim()
      : `RES-${Date.now().toString(36).toUpperCase()}`
  );
  const docPath = `pedagogicalResources/${cleanId}`;
  const nowIso = new Date().toISOString();

  try {
    const ref = ops.doc(targetDb, 'pedagogicalResources', cleanId);
    const existing = await ops.getDoc(ref).catch(() => null);
    const kind = resource.kind === 'article' ? 'article' : 'resource';
    const status = resource.status === 'archived' ? 'archived' : 'published';
    const description = String(resource.description || '').trim().slice(0, 500);
    const targetLevel = String(resource.targetLevel || 'جميع المستويات').trim().slice(0, 100) || 'جميع المستويات';
    const safeUrl = sanitizeSafeHttpsUrl(rawUrl);
    const contentBody = String(resource.contentBody || '').trim().slice(0, 5000);
    const createdByEmail = (email || resource.createdByEmail || '').toLowerCase().trim().slice(0, 200);

    if (existing && existing.exists()) {
      const existingData = existing.data() as any;
      const updatePayload: Record<string, any> = {
        kind,
        title: cleanTitle,
        description,
        targetLevel,
        url: safeUrl,
        contentBody,
        status,
        updatedAt: ops.serverTimestamp(),
      };
      await ops.updateDoc(ref, updatePayload);
      return {
        ok: true,
        resource: {
          id: cleanId,
          kind,
          title: cleanTitle,
          description,
          targetLevel,
          url: safeUrl,
          contentBody,
          status,
          createdByUid: String(existingData?.createdByUid || uid),
          createdByEmail: existingData?.createdByEmail || createdByEmail,
          createdAt: toIsoTimestamp(existingData?.createdAt) || nowIso,
          updatedAt: nowIso,
        },
      };
    }

    const createPayload: Record<string, any> = {
      id: cleanId,
      kind,
      title: cleanTitle,
      description,
      targetLevel,
      url: safeUrl,
      contentBody,
      status,
      createdByUid: uid,
      ...(createdByEmail ? { createdByEmail } : {}),
      createdAt: ops.serverTimestamp(),
      updatedAt: ops.serverTimestamp(),
    };
    await ops.setDoc(ref, createPayload);

    return {
      ok: true,
      resource: {
        id: cleanId,
        kind,
        title: cleanTitle,
        description,
        targetLevel,
        url: safeUrl,
        contentBody,
        status,
        createdByUid: uid,
        createdByEmail,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    };
  } catch (error: any) {
    const errMsg = recordFirestoreErrorSafe(error, OperationType.WRITE, docPath);
    console.warn('Firestore pedagogical resource save warning:', errMsg);
    return { ok: false, error: errMsg };
  }
}

/**
 * Deletes a pedagogical resource/article from Firestore (`pedagogicalResources/{id}`). Admin only.
 */
export async function deletePedagogicalResourceInFirestore(
  resourceId: string,
  ctx?: FirestoreSyncContextOverride
): Promise<FirestoreActionResult> {
  const { targetDb, uid, isAdmin } = resolveTeacherContext(ctx);
  const ops = resolveOps(ctx);
  if (!uid || !isAdmin) {
    return { ok: false, error: 'حذف الموارد التربوية محصور بحساب المشرف العام الموثق.' };
  }
  const cleanId = sanitizeId(resourceId);
  const docPath = `pedagogicalResources/${cleanId}`;
  try {
    await ops.deleteDoc(ops.doc(targetDb, 'pedagogicalResources', cleanId));
    return { ok: true };
  } catch (error: any) {
    const errMsg = recordFirestoreErrorSafe(error, OperationType.DELETE, docPath);
    console.warn('Firestore pedagogical resource delete warning:', errMsg);
    return { ok: false, error: errMsg };
  }
}

export interface FlushOfflineQueueOptions {
  ctx?: FirestoreSyncContextOverride;
  activeSessionId?: string;
  hasActiveResult?: boolean;
  isOnline?: boolean;
  /** When false (auto-flush on mount/reconnect), items already in `verification_required` are not retried automatically and instead emit `submission_failed` to await manual retry. Defaults to true. */
  includeVerificationRequired?: boolean;
  fetchFn?: typeof fetch;
  resolveIdentityFn?: typeof resolveActiveStudentIdentity;
  getHeadersFn?: typeof getStudentRequestHeaders;
  invalidateGuestTokenFn?: typeof invalidateStudentGuestToken;
  formatFailureMessageFn?: (rawError?: string, errorCode?: string) => string;
}

export interface FlushQueueItemOutcome {
  localQueueId: string;
  sessionId: string;
  status: 'synced' | 'failed' | 'pending' | 'skipped';
  itemSyncState?: SyncState;
  retainedInQueue: boolean;
  failureReason?: string;
  errorCode?: string;
  error?: string;
}

export interface FlushOfflineQueueResult {
  ok: boolean;
  success: boolean;
  flushedCount: number;
  remainingItems: PendingOfflineSubmission[];
  syncedActiveSubmission: StudentSubmission | null;
  syncedSessionIds: string[];
  failedSessionIds: string[];
  failureReasons: string[];
  itemOutcomes: FlushQueueItemOutcome[];
  deduplicatedInFlight?: boolean;
  hasPermissionDeniedOrVerificationFailure: boolean;
  hasNetworkPending: boolean;
  recommendedStatus: 'synced' | 'cloud_pending' | 'submission_failed' | null;
  lastError: string | null;
}

export function formatStudentSubmissionFailureAr(rawError?: string, errorCode?: string): string {
  const code = String(errorCode || '').toLowerCase();
  const raw = String(rawError || '');
  if (raw.includes('مجمدة')) return raw;
  if (raw.includes('غير موجودة')) return raw;
  if (code === 'identity-mismatch' || code === 'missing-student-uid') {
    return raw || 'تعذر التحقق من هوية التلميذ الموقّعة قبل الإرسال. يرجى إعادة المحاولة.';
  }
  if (code === 'verification-required' || raw.includes('تعذر تأكيد وجود المشاركة')) {
    return 'تعذر تأكيد وجود مشاركتك في السحابة بعد رفض الصلاحيات (permission-denied). لم تُحذف إجاباتك ولم تُعتبر مرسلة؛ ستبقى محفوظة في الطابور المحلي ويمكنك إعادة المحاولة أو مراجعة الأستاذ.';
  }
  if (
    code === 'permission-denied' ||
    raw.includes('permission-denied') ||
    raw.includes('Missing or insufficient permissions')
  ) {
    return 'تم رفض حفظ المشاركة من طرف قواعد أمان Firestore (permission-denied). لم يتم إرسال إجاباتك بعد؛ تم الاحتفاظ بها في الطابور المحلي ويمكنك إعادة المحاولة أو مراجعة حالة الجلسة مع الأستاذ.';
  }
  if (code === 'invalid-argument' || raw.includes('Unsupported field value')) {
    return 'تعذر قبول بنية بيانات المشاركة في Firestore (invalid-argument). تم الاحتفاظ بإجاباتك محلياً ولم تُرسل بعد.';
  }
  return raw || 'تعذر إرسال الاستمارة إلى السحابة. تم الاحتفاظ بإجاباتك محلياً ويمكنك إعادة المحاولة.';
}

let inFlightQueueSync: {
  promise: Promise<FlushOfflineQueueResult>;
  includeVerificationRequired: boolean;
} | null = null;

function appendUniqueReason(reasons: string[], reason?: string | null) {
  const clean = String(reason || '').trim();
  if (clean && !reasons.includes(clean)) {
    reasons.push(clean);
  }
}

async function executeStudentOfflineSubmissionQueueSync(
  options?: FlushOfflineQueueOptions
): Promise<FlushOfflineQueueResult> {
  const initialItems = await getPendingOfflineSubmissions();
  const isOnline =
    options?.isOnline ?? (typeof navigator === 'undefined' || navigator.onLine !== false);
  const currentSessionIdNorm = String(options?.activeSessionId || '').trim().toUpperCase();
  const includeVerificationRequired = options?.includeVerificationRequired !== false;
  const formatFailure = options?.formatFailureMessageFn || formatStudentSubmissionFailureAr;

  if (initialItems.length === 0 || !isOnline) {
    const verificationItems = initialItems.filter((i) => i.status === 'verification_required');
    const hasVerificationFailures = verificationItems.length > 0;
    const failureReasons: string[] = [];
    const itemOutcomes: FlushQueueItemOutcome[] = initialItems.map((item) => {
      const cleanSid = String(item.payload?.sessionId || item.sessionId || '').trim().toUpperCase();
      if (item.status === 'verification_required') {
        const reason =
          String(item.errorCode || '').toLowerCase() === 'permission-denied'
            ? 'permission-denied'
            : 'verification_required';
        appendUniqueReason(failureReasons, reason);
        return {
          localQueueId: item.localQueueId,
          sessionId: cleanSid,
          status: 'failed',
          retainedInQueue: true,
          failureReason: reason,
          errorCode: item.errorCode || 'permission-denied',
          error: item.lastError,
        };
      }
      appendUniqueReason(failureReasons, 'offline');
      return {
        localQueueId: item.localQueueId,
        sessionId: cleanSid,
        status: 'pending',
        retainedInQueue: true,
        failureReason: 'offline',
        errorCode: item.errorCode || 'offline',
        error: item.lastError,
      };
    });

    const matchingVerificationItem =
      verificationItems.find(
        (i) =>
          !currentSessionIdNorm ||
          String(i.payload?.sessionId || i.sessionId || '').trim().toUpperCase() === currentSessionIdNorm
      ) || verificationItems[0];
    const allClear = initialItems.length === 0;

    return {
      ok: allClear,
      success: allClear,
      flushedCount: 0,
      remainingItems: initialItems,
      syncedActiveSubmission: null,
      syncedSessionIds: [],
      failedSessionIds: verificationItems
        .map((i) => String(i.payload?.sessionId || i.sessionId || '').trim().toUpperCase())
        .filter(Boolean),
      failureReasons,
      itemOutcomes,
      hasPermissionDeniedOrVerificationFailure: hasVerificationFailures,
      hasNetworkPending: initialItems.some((i) => i.status !== 'verification_required'),
      recommendedStatus: hasVerificationFailures
        ? 'submission_failed'
        : initialItems.length > 0
        ? 'cloud_pending'
        : null,
      lastError: hasVerificationFailures
        ? matchingVerificationItem?.lastError ||
          formatFailure(undefined, matchingVerificationItem?.errorCode || 'permission-denied')
        : null,
    };
  }

  const fetchImpl = options?.fetchFn || fetch;
  const resolveIdentity = options?.resolveIdentityFn || resolveActiveStudentIdentity;
  const getHeaders = options?.getHeadersFn || getStudentRequestHeaders;
  const invalidateGuest = options?.invalidateGuestTokenFn || invalidateStudentGuestToken;

  const studentIdentity = await resolveIdentity();

  let flushedCount = 0;
  let syncedActiveSubmission: StudentSubmission | null = null;
  const syncedSessionIds: string[] = [];
  const failedSessionIds: string[] = [];
  const failureReasons: string[] = [];
  const itemOutcomes: FlushQueueItemOutcome[] = [];
  let hasPermissionDeniedOrVerificationFailure = false;
  let hasNetworkPending = false;
  let activeRecommendedStatus: 'synced' | 'cloud_pending' | 'submission_failed' | null = null;
  let lastError: string | null = null;

  for (const item of initialItems) {
    const cleanSid = String(item.payload?.sessionId || item.sessionId || '').trim().toUpperCase();
    try {
      if (!includeVerificationRequired && item.status === 'verification_required') {
        hasPermissionDeniedOrVerificationFailure = true;
        if (cleanSid) failedSessionIds.push(cleanSid);
        const itemMsg =
          item.lastError || formatFailure(undefined, item.errorCode || 'permission-denied');
        const reasonTag =
          String(item.errorCode || '').toLowerCase() === 'permission-denied'
            ? 'permission-denied'
            : 'verification_required';
        appendUniqueReason(failureReasons, reasonTag);
        itemOutcomes.push({
          localQueueId: item.localQueueId,
          sessionId: cleanSid,
          status: 'failed',
          retainedInQueue: true,
          failureReason: reasonTag,
          errorCode: item.errorCode || 'permission-denied',
          error: itemMsg,
        });
        if (!currentSessionIdNorm || cleanSid === currentSessionIdNorm) {
          activeRecommendedStatus = 'submission_failed';
          if (!lastError) {
            lastError = itemMsg;
          }
        }
        continue;
      }

      const expectedDocId =
        studentIdentity.uid && cleanSid ? `${cleanSid}_${studentIdentity.uid}` : '';
      let signedSubmission: StudentSubmission | null = item.payload?.signedSubmission || null;

      const envelopeMatchesUid =
        Boolean(signedSubmission?.signedEnvelope?.hmac) &&
        (!expectedDocId || signedSubmission?.signedEnvelope?.submissionId === expectedDocId);

      if (!signedSubmission || !envelopeMatchesUid) {
        let reqHeaders = await getHeaders(
          {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          cleanSid || undefined
        );
        let res = await fetchImpl(resolveApiUrl('/api/submissions/analyze-public'), {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify({
            ...item.payload,
            signedSubmission: undefined,
            clientSubmissionId: item.localQueueId,
            offlineRequeued: true,
          }),
        });

        if (res.status === 401) {
          invalidateGuest(cleanSid || undefined);
          reqHeaders = await getHeaders(
            {
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            cleanSid || undefined,
            { forceRefresh: true }
          );
          res = await fetchImpl(resolveApiUrl('/api/submissions/analyze-public'), {
            method: 'POST',
            headers: reqHeaders,
            body: JSON.stringify({
              ...item.payload,
              signedSubmission: undefined,
              clientSubmissionId: item.localQueueId,
              offlineRequeued: true,
            }),
          });
        }

        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          const errJson = await res.json().catch(() => ({}));
          const reason =
            errJson?.error ||
            'تعذر التحقق من المشاركة لدى الخادم أثناء إعادة المحاولة؛ بقيت محفوظة في الطابور المعلق ولم تُعتبر مرسلة.';
          const reasonTag = res.status === 403 ? 'permission-denied' : 'verification_required';
          const errCode = `http_${res.status}`;
          await enqueueOfflineSubmission({
            ...item,
            status: 'verification_required',
            errorCode: errCode,
            attempts: (item.attempts || 0) + 1,
            lastError: reason,
          });
          hasPermissionDeniedOrVerificationFailure = true;
          if (cleanSid) failedSessionIds.push(cleanSid);
          appendUniqueReason(failureReasons, reasonTag);
          itemOutcomes.push({
            localQueueId: item.localQueueId,
            sessionId: cleanSid,
            status: 'failed',
            retainedInQueue: true,
            failureReason: reasonTag,
            errorCode: errCode,
            error: reason,
          });
          if (!currentSessionIdNorm || cleanSid === currentSessionIdNorm) {
            activeRecommendedStatus = 'submission_failed';
            lastError = reason;
          }
          continue;
        }

        if (!res.ok) {
          const errCode = `http_${res.status}`;
          await enqueueOfflineSubmission({
            ...item,
            status: 'cloud_pending',
            errorCode: errCode,
            attempts: (item.attempts || 0) + 1,
            lastError: `HTTP ${res.status}`,
          });
          hasNetworkPending = true;
          appendUniqueReason(failureReasons, 'network_error');
          itemOutcomes.push({
            localQueueId: item.localQueueId,
            sessionId: cleanSid,
            status: 'pending',
            retainedInQueue: true,
            failureReason: 'network_error',
            errorCode: errCode,
            error: `HTTP ${res.status}`,
          });
          if (!currentSessionIdNorm || cleanSid === currentSessionIdNorm) {
            if (activeRecommendedStatus !== 'submission_failed') {
              activeRecommendedStatus = 'cloud_pending';
            }
          }
          continue;
        }

        const data = await res.json();
        const rawRel = Number(item.payload?.reliabilityIndex ?? 100);
        const roundedRel = Number.isFinite(rawRel)
          ? Math.max(0, Math.min(100, Math.round(rawRel)))
          : 100;
        const resolvedStudentUid = String(data.studentAuthUid || studentIdentity.uid || '').trim();
        signedSubmission = data.submission || {
          id: data.signedEnvelope?.submissionId || expectedDocId || item.localQueueId,
          studentAuthUid: resolvedStudentUid || undefined,
          studentName: String(item.payload?.studentName || item.studentName || 'تلميذ').trim(),
          sessionId: cleanSid,
          ownerRef: data.ownerRef,
          answers: item.payload?.answers || {},
          analysis: data.analysis,
          signedEnvelope: data.signedEnvelope,
          reliabilityIndex: roundedRel,
          violations: Array.isArray(item.payload?.violations) ? item.payload.violations : [],
          ...(item.payload?.integritySummary
            ? { integritySummary: item.payload.integritySummary }
            : {}),
          ...(item.payload?.proctoringAdvisory !== undefined
            ? { proctoringAdvisory: item.payload.proctoringAdvisory }
            : {}),
          deliveryChannel: 'offline_requeued',
          institution: item.payload?.institution || '',
          level: item.payload?.level || '',
          stream: item.payload?.stream || '',
          classNumber: item.payload?.classNumber || '',
          deliveryReceiptId: data.deliveryReceiptId,
          deliveredAt: data.deliveredAt,
          submittedAt: data.deliveredAt || new Date().toISOString(),
        };
      }

      if (signedSubmission) {
        const cloudRes = await createStudentSubmissionInFirestore(signedSubmission, options?.ctx, {
          allowAlreadyExistsFallback: true,
        });

        if (cloudRes.ok) {
          await removePendingOfflineSubmission(item.localQueueId);
          await flushPendingViolationEventsInFirestore(cleanSid, options?.ctx).catch(() => {});
          if (typeof localStorage !== 'undefined') {
            localStorage.removeItem(`philoscan_name_${cleanSid}`);
            localStorage.removeItem(`philoscan_answers_${cleanSid}`);
            localStorage.removeItem(`philoscan_custom_answers_${cleanSid}`);
            localStorage.removeItem(`philoscan_step_${cleanSid}`);
            localStorage.removeItem(`philoscan_vseq_${cleanSid}`);
            localStorage.removeItem(`philoscan_timeline_${cleanSid}`);
          }
          flushedCount += 1;
          if (cleanSid) syncedSessionIds.push(cleanSid);
          itemOutcomes.push({
            localQueueId: item.localQueueId,
            sessionId: cleanSid,
            status: 'synced',
            itemSyncState: 'synced',
            retainedInQueue: false,
          });
          if (
            !options?.hasActiveResult &&
            currentSessionIdNorm &&
            cleanSid === currentSessionIdNorm &&
            !syncedActiveSubmission
          ) {
            syncedActiveSubmission = cloudRes.submission;
            activeRecommendedStatus = 'synced';
          }
        } else if (
          cloudRes.failureKind === 'verification_required' ||
          cloudRes.failureKind === 'submission_failed' ||
          String(cloudRes.errorCode || '').toLowerCase() === 'permission-denied'
        ) {
          // CRITICAL: Never remove queued document on permission-denied / verification failure!
          const isPermDenied =
            String(cloudRes.errorCode || '').toLowerCase() === 'permission-denied' ||
            isPermissionDeniedError({ code: cloudRes.errorCode, message: cloudRes.error });
          const failureReasonTag = isPermDenied
            ? 'permission-denied'
            : cloudRes.failureKind === 'verification_required'
            ? 'verification_required'
            : String(cloudRes.errorCode || 'submission_failed');
          const reason = formatFailure(
            cloudRes.error,
            isPermDenied
              ? 'permission-denied'
              : cloudRes.failureKind === 'verification_required'
              ? 'verification-required'
              : cloudRes.errorCode || 'permission-denied'
          );
          const storedErrorCode = isPermDenied
            ? 'permission-denied'
            : cloudRes.errorCode || cloudRes.failureKind || 'submission_failed';

          await enqueueOfflineSubmission({
            ...item,
            status: 'verification_required',
            errorCode: storedErrorCode,
            attempts: (item.attempts || 0) + 1,
            lastError: reason,
            payload: {
              ...item.payload,
              signedSubmission,
            },
          });
          hasPermissionDeniedOrVerificationFailure = true;
          if (cleanSid) failedSessionIds.push(cleanSid);
          appendUniqueReason(failureReasons, failureReasonTag);
          itemOutcomes.push({
            localQueueId: item.localQueueId,
            sessionId: cleanSid,
            status: 'failed',
            itemSyncState: 'sync_failed',
            retainedInQueue: true,
            failureReason: failureReasonTag,
            errorCode: storedErrorCode,
            error: reason,
          });
          if (!currentSessionIdNorm || cleanSid === currentSessionIdNorm) {
            activeRecommendedStatus = 'submission_failed';
            lastError = reason;
          }
        } else {
          const reasonTag = String(cloudRes.errorCode || 'network_error');
          await enqueueOfflineSubmission({
            ...item,
            status: 'cloud_pending',
            errorCode: cloudRes.errorCode || 'cloud_pending',
            attempts: (item.attempts || 0) + 1,
            lastError: cloudRes.error || 'تعذر الاتصال الفوري بالسحابة.',
            payload: {
              ...item.payload,
              signedSubmission,
            },
          });
          hasNetworkPending = true;
          appendUniqueReason(failureReasons, reasonTag);
          itemOutcomes.push({
            localQueueId: item.localQueueId,
            sessionId: cleanSid,
            status: 'pending',
            itemSyncState: 'cloud_pending',
            retainedInQueue: true,
            failureReason: reasonTag,
            errorCode: cloudRes.errorCode || 'cloud_pending',
            error: cloudRes.error || 'تعذر الاتصال الفوري بالسحابة.',
          });
          if (!currentSessionIdNorm || cleanSid === currentSessionIdNorm) {
            if (activeRecommendedStatus !== 'submission_failed') {
              activeRecommendedStatus = 'cloud_pending';
            }
          }
        }
      } else {
        itemOutcomes.push({
          localQueueId: item.localQueueId,
          sessionId: cleanSid,
          status: 'skipped',
          retainedInQueue: true,
        });
      }
    } catch (err: any) {
      // Keep item queued for next retry
      const isPermDenied = isPermissionDeniedError(err);
      const reasonTag = isPermDenied ? 'permission-denied' : 'network_error';
      appendUniqueReason(failureReasons, reasonTag);
      if (isPermDenied) {
        hasPermissionDeniedOrVerificationFailure = true;
        if (cleanSid) failedSessionIds.push(cleanSid);
        const msg = formatFailure(err?.message, 'permission-denied');
        await enqueueOfflineSubmission({
          ...item,
          status: 'verification_required',
          errorCode: 'permission-denied',
          attempts: (item.attempts || 0) + 1,
          lastError: msg,
        }).catch(() => {});
        if (!currentSessionIdNorm || cleanSid === currentSessionIdNorm) {
          activeRecommendedStatus = 'submission_failed';
          lastError = msg;
        }
        itemOutcomes.push({
          localQueueId: item.localQueueId,
          sessionId: cleanSid,
          status: 'failed',
          itemSyncState: 'sync_failed',
          retainedInQueue: true,
          failureReason: 'permission-denied',
          errorCode: 'permission-denied',
          error: msg,
        });
      } else {
        hasNetworkPending = true;
        itemOutcomes.push({
          localQueueId: item.localQueueId,
          sessionId: cleanSid,
          status: 'pending',
          itemSyncState: 'cloud_pending',
          retainedInQueue: true,
          failureReason: 'network_error',
          errorCode: String(err?.code || 'network_error'),
          error: String(err?.message || err || 'Network error'),
        });
      }
    }
  }

  await flushPendingViolationEventsInFirestore(undefined, options?.ctx).catch(() => {});
  const remainingItems = await getPendingOfflineSubmissions();

  const recommendedStatus: FlushOfflineQueueResult['recommendedStatus'] =
    activeRecommendedStatus === 'submission_failed' || hasPermissionDeniedOrVerificationFailure
      ? 'submission_failed'
      : syncedActiveSubmission
      ? 'synced'
      : hasNetworkPending || remainingItems.length > 0
      ? 'cloud_pending'
      : flushedCount > 0
      ? 'synced'
      : null;

  const ok =
    !hasPermissionDeniedOrVerificationFailure &&
    !hasNetworkPending &&
    remainingItems.length === 0;

  return {
    ok,
    success: ok,
    flushedCount,
    remainingItems,
    syncedActiveSubmission,
    syncedSessionIds,
    failedSessionIds,
    failureReasons,
    itemOutcomes,
    hasPermissionDeniedOrVerificationFailure,
    hasNetworkPending,
    recommendedStatus,
    lastError,
  };
}

/**
 * Dedicated offline student submission queue sync service with in-flight single-flight deduplication
 * and detailed per-item outcomes. NEVER removes queued items on permission-denied or verification failure.
 */
export async function syncStudentOfflineSubmissionQueue(
  options?: FlushOfflineQueueOptions
): Promise<FlushOfflineQueueResult> {
  const includeVerificationRequired = options?.includeVerificationRequired !== false;

  if (inFlightQueueSync) {
    if (!includeVerificationRequired || inFlightQueueSync.includeVerificationRequired) {
      const sharedResult = await inFlightQueueSync.promise;
      return {
        ...sharedResult,
        deduplicatedInFlight: true,
      };
    }
    await inFlightQueueSync.promise.catch(() => null);
  }

  const runPromise = executeStudentOfflineSubmissionQueueSync(options).finally(() => {
    if (inFlightQueueSync?.promise === runPromise) {
      inFlightQueueSync = null;
    }
  });

  inFlightQueueSync = {
    promise: runPromise,
    includeVerificationRequired,
  };

  return runPromise;
}

/**
 * Dedicated alias for `syncStudentOfflineSubmissionQueue` preserving backward compatibility.
 */
export async function flushOfflineQueue(
  options?: FlushOfflineQueueOptions
): Promise<FlushOfflineQueueResult> {
  return syncStudentOfflineSubmissionQueue(options);
}


