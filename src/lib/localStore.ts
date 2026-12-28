/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DiagnosticSession,
  FormDocument,
  FormQuestion,
  GoogleSheetExportRecord,
  StudentSubmission,
  ViolationCategory,
  ViolationEventType,
  ViolationOutcome,
  ViolationStatus,
} from '../types';

const DB_NAME = 'philoscan_local_db_v1';
const DB_VERSION = 5;

const STORE_SUBMISSIONS = 'submissions';
const STORE_SESSIONS = 'sessions';
const STORE_PENDING_QUEUE = 'pendingSubmissions';
const STORE_SHEET_EXPORTS = 'sheetExports';
const STORE_META = 'meta';
const STORE_FORM_DRAFTS = 'formDrafts';
const STORE_FORMS = 'forms';
const STORE_PENDING_FORMS = 'pendingForms';
const STORE_PENDING_SESSIONS = 'pendingSessions';
const STORE_PENDING_SUBMISSIONS_SYNC = 'pendingSubmissionSyncs';
const STORE_PENDING_VIOLATIONS = 'pendingViolationEvents';

export interface PendingViolationEventSync {
  queueKey: string;
  sessionId: string;
  studentAuthUid?: string;
  seq: number;
  event: {
    type: ViolationEventType;
    category: ViolationCategory;
    status: ViolationStatus;
    outcome: ViolationOutcome;
    summary: string;
    fieldHint?: string;
    details?: string;
    clientOccurredAt: string;
  };
  queuedAt: string;
  attempts: number;
  lastError?: string;
}

export function buildViolationQueueKey(
  sessionId: string,
  studentAuthUid: string,
  seq: number
): string {
  const sid = String(sessionId || '').toUpperCase().trim();
  const uid = String(studentAuthUid || 'unbound').trim();
  return `${sid}::${uid}::${Math.max(1, Math.min(50, Math.round(seq)))}`;
}

export interface PendingSubmissionSync {
  submissionId: string;
  action: 'upsert' | 'delete';
  teacherEmail: string;
  payload?: StudentSubmission;
  queuedAt: string;
  attempts: number;
  lastError?: string;
}

export interface PendingFormSync {
  formId: string;
  action: 'upsert' | 'delete';
  teacherEmail: string;
  payload?: FormDocument;
  queuedAt: string;
  attempts: number;
  lastError?: string;
}

export interface PendingSessionSync {
  sessionId: string;
  action: 'create' | 'update' | 'delete';
  teacherEmail: string;
  payload?: DiagnosticSession;
  queuedAt: string;
  attempts: number;
  lastError?: string;
}

export interface FormBuilderDraft {
  draftKey: string;
  teacherEmail: string;
  editFormId: string | null;
  formTitle: string;
  formDesc: string;
  formStatus: 'saved' | 'published' | 'ready';
  questions: FormQuestion[];
  metaLevel: string;
  metaStream: string;
  metaClassNumber: string;
  metaLessonTopic: string;
  metaPedagogicalGoal: string;
  savedAt: string;
}

export interface PendingOfflineSubmission {
  localQueueId: string;
  sessionId: string;
  studentName: string;
  payload: any;
  queuedAt: string;
  attempts: number;
  lastError?: string;
  status?: 'cloud_pending' | 'verification_required';
  errorCode?: string;
}

export interface ConfirmedSubmissionReceipt {
  submissionId: string;
  sessionId: string;
  studentAuthUid: string;
  deliveryReceiptId?: string;
  answersHash?: string;
  confirmedAt: string;
}

export interface SyncSnapshotMeta {
  key: string;
  teacherEmail: string;
  lastServerSyncAt?: string;
  lastCloudSyncAt?: string;
  lastSheetsSyncAt?: string;
  localCount: number;
  serverCount: number;
  cloudCount: number;
}

function isIndexedDbAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!isIndexedDbAvailable()) {
      reject(new Error('IndexedDB unavailable'));
      return;
    }

    const request = window.indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_SUBMISSIONS)) {
        db.createObjectStore(STORE_SUBMISSIONS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
        db.createObjectStore(STORE_SESSIONS, { keyPath: 'sessionId' });
      }
      if (!db.objectStoreNames.contains(STORE_PENDING_QUEUE)) {
        db.createObjectStore(STORE_PENDING_QUEUE, { keyPath: 'localQueueId' });
      }
      if (!db.objectStoreNames.contains(STORE_SHEET_EXPORTS)) {
        db.createObjectStore(STORE_SHEET_EXPORTS, { keyPath: 'spreadsheetId' });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_FORM_DRAFTS)) {
        db.createObjectStore(STORE_FORM_DRAFTS, { keyPath: 'draftKey' });
      }
      if (!db.objectStoreNames.contains(STORE_FORMS)) {
        db.createObjectStore(STORE_FORMS, { keyPath: 'formId' });
      }
      if (!db.objectStoreNames.contains(STORE_PENDING_FORMS)) {
        db.createObjectStore(STORE_PENDING_FORMS, { keyPath: 'formId' });
      }
      if (!db.objectStoreNames.contains(STORE_PENDING_SESSIONS)) {
        db.createObjectStore(STORE_PENDING_SESSIONS, { keyPath: 'sessionId' });
      }
      if (!db.objectStoreNames.contains(STORE_PENDING_SUBMISSIONS_SYNC)) {
        db.createObjectStore(STORE_PENDING_SUBMISSIONS_SYNC, { keyPath: 'submissionId' });
      }
      if (!db.objectStoreNames.contains(STORE_PENDING_VIOLATIONS)) {
        db.createObjectStore(STORE_PENDING_VIOLATIONS, { keyPath: 'queueKey' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Failed to open IndexedDB'));
  });
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T> | Promise<T>
): Promise<T> {
  const db = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);

    let resultVal: T;
    let settled = false;

    tx.oncomplete = () => {
      db.close();
      if (settled) resolve(resultVal);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('IndexedDB transaction failed'));
    };

    Promise.resolve(fn(store))
      .then((maybeReq: any) => {
        if (maybeReq && typeof maybeReq === 'object' && 'onsuccess' in maybeReq && 'onerror' in maybeReq) {
          maybeReq.onsuccess = () => {
            resultVal = maybeReq.result;
            settled = true;
          };
          maybeReq.onerror = () => reject(maybeReq.error);
        } else {
          resultVal = maybeReq;
          settled = true;
        }
      })
      .catch(reject);
  });
}

async function getAllFromStore<T>(storeName: string): Promise<T[]> {
  if (!isIndexedDbAvailable()) return [];
  try {
    return await withStore<T[]>(storeName, 'readonly', (store) => store.getAll());
  } catch {
    return [];
  }
}

async function putManyInStore<T>(storeName: string, items: T[]): Promise<void> {
  if (!isIndexedDbAvailable() || items.length === 0) return;
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    items.forEach((item) => store.put(item));
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function saveLocalSubmissions(submissions: StudentSubmission[]): Promise<void> {
  try {
    await putManyInStore(
      STORE_SUBMISSIONS,
      submissions.map((s) => ({
        ...s,
        localUpdatedAt: s.localUpdatedAt || new Date().toISOString(),
      }))
    );
  } catch (err) {
    console.warn('Local IndexedDB submissions write skipped:', err);
  }
}

export async function saveLocalSubmission(submission: StudentSubmission): Promise<void> {
  await saveLocalSubmissions([submission]);
}

export async function deleteLocalSubmission(submissionId: string): Promise<void> {
  if (!isIndexedDbAvailable()) return;
  try {
    await withStore(STORE_SUBMISSIONS, 'readwrite', (store) => store.delete(submissionId));
  } catch {
    // non-fatal
  }
}

export async function getLocalSubmissions(
  teacherEmail?: string,
  knownSessionIds?: string[]
): Promise<StudentSubmission[]> {
  const all = await getAllFromStore<StudentSubmission>(STORE_SUBMISSIONS);
  if (!teacherEmail && (!knownSessionIds || knownSessionIds.length === 0)) return all;
  const lower = (teacherEmail || '').trim().toLowerCase();
  const sessionSet = new Set(
    (knownSessionIds || []).map((id) => String(id || '').toUpperCase().trim()).filter(Boolean)
  );
  return all.filter((s) => {
    const em = (s.teacherEmail || s.teacher_email || '').trim().toLowerCase();
    const sid = String(s.sessionId || s.session_id || '').toUpperCase().trim();
    if (lower && em === lower) return true;
    if (sessionSet.size > 0 && sid && sessionSet.has(sid)) return true;
    return false;
  });
}

export async function saveLocalSessions(sessions: DiagnosticSession[]): Promise<void> {
  try {
    await putManyInStore(
      STORE_SESSIONS,
      sessions.map((s) => ({
        ...s,
        localUpdatedAt: s.localUpdatedAt || new Date().toISOString(),
      }))
    );
  } catch (err) {
    console.warn('Local IndexedDB sessions write skipped:', err);
  }
}

export async function saveLocalSession(session: DiagnosticSession): Promise<void> {
  await saveLocalSessions([session]);
}

export async function deleteLocalSession(sessionId: string): Promise<void> {
  if (!isIndexedDbAvailable()) return;
  try {
    await withStore(STORE_SESSIONS, 'readwrite', (store) => store.delete(sessionId));
  } catch {
    // non-fatal
  }
}

export async function getLocalSessions(teacherEmail?: string): Promise<DiagnosticSession[]> {
  const all = await getAllFromStore<DiagnosticSession>(STORE_SESSIONS);
  if (!teacherEmail) return all;
  const lower = teacherEmail.trim().toLowerCase();
  return all.filter((s) => (s.teacherEmail || '').trim().toLowerCase() === lower);
}

export async function saveLocalForms(forms: FormDocument[]): Promise<void> {
  try {
    await putManyInStore(
      STORE_FORMS,
      forms.map((f) => ({
        ...f,
        localUpdatedAt: f.localUpdatedAt || new Date().toISOString(),
      }))
    );
  } catch (err) {
    console.warn('Local IndexedDB forms write skipped:', err);
  }
}

export async function saveLocalForm(form: FormDocument): Promise<void> {
  await saveLocalForms([form]);
}

export async function deleteLocalForm(formId: string): Promise<void> {
  if (!isIndexedDbAvailable()) return;
  try {
    await withStore(STORE_FORMS, 'readwrite', (store) => store.delete(formId));
  } catch {
    // non-fatal
  }
}

export async function getLocalForms(teacherEmail?: string): Promise<FormDocument[]> {
  const all = await getAllFromStore<FormDocument>(STORE_FORMS);
  if (!teacherEmail) return all;
  const lower = teacherEmail.trim().toLowerCase();
  return all.filter(
    (f) => f.isTemplate || (f.teacherEmail || '').trim().toLowerCase() === lower
  );
}

const LS_PENDING_FORMS_KEY = 'philoscan_pending_forms_queue';
const LS_PENDING_SESSIONS_KEY = 'philoscan_pending_sessions_queue';
const LS_PENDING_SUBMISSIONS_SYNC_KEY = 'philoscan_pending_submissions_sync_queue';
const LS_PENDING_VIOLATIONS_KEY = 'philoscan_pending_violations_queue';

function readLsArray<T>(key: string): T[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLsArray<T>(key: string, items: T[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(items));
  } catch {
    // ignore storage quota errors
  }
}

export async function enqueuePendingFormSync(item: PendingFormSync): Promise<void> {
  if (isIndexedDbAvailable()) {
    try {
      await putManyInStore(STORE_PENDING_FORMS, [item]);
      return;
    } catch {
      // fall through to localStorage
    }
  }
  const existing = readLsArray<PendingFormSync>(LS_PENDING_FORMS_KEY).filter(
    (x) => x.formId !== item.formId
  );
  existing.push(item);
  writeLsArray(LS_PENDING_FORMS_KEY, existing);
}

function matchesTeacherQueueScope(itemEmail?: string, targetEmail?: string): boolean {
  if (!targetEmail) return true;
  const target = targetEmail.trim().toLowerCase();
  if (!target) return true;
  const item = (itemEmail || '').trim().toLowerCase();
  return !item || item === target;
}

export async function getPendingFormSyncs(teacherEmail?: string): Promise<PendingFormSync[]> {
  const idbItems = await getAllFromStore<PendingFormSync>(STORE_PENDING_FORMS);
  const lsItems = readLsArray<PendingFormSync>(LS_PENDING_FORMS_KEY);
  const map = new Map<string, PendingFormSync>();
  [...idbItems, ...lsItems].forEach((it) => {
    if (matchesTeacherQueueScope(it.teacherEmail, teacherEmail)) {
      map.set(it.formId, it);
    }
  });
  return Array.from(map.values());
}

export async function removePendingFormSync(formId: string): Promise<void> {
  if (isIndexedDbAvailable()) {
    try {
      await withStore(STORE_PENDING_FORMS, 'readwrite', (store) => store.delete(formId));
    } catch {
      // ignore
    }
  }
  const remaining = readLsArray<PendingFormSync>(LS_PENDING_FORMS_KEY).filter(
    (x) => x.formId !== formId
  );
  writeLsArray(LS_PENDING_FORMS_KEY, remaining);
}

export async function enqueuePendingSessionSync(item: PendingSessionSync): Promise<void> {
  if (isIndexedDbAvailable()) {
    try {
      await putManyInStore(STORE_PENDING_SESSIONS, [item]);
      return;
    } catch {
      // fall through to localStorage
    }
  }
  const existing = readLsArray<PendingSessionSync>(LS_PENDING_SESSIONS_KEY).filter(
    (x) => x.sessionId !== item.sessionId
  );
  existing.push(item);
  writeLsArray(LS_PENDING_SESSIONS_KEY, existing);
}

export async function getPendingSessionSyncs(teacherEmail?: string): Promise<PendingSessionSync[]> {
  const idbItems = await getAllFromStore<PendingSessionSync>(STORE_PENDING_SESSIONS);
  const lsItems = readLsArray<PendingSessionSync>(LS_PENDING_SESSIONS_KEY);
  const map = new Map<string, PendingSessionSync>();
  [...idbItems, ...lsItems].forEach((it) => {
    if (matchesTeacherQueueScope(it.teacherEmail, teacherEmail)) {
      map.set(it.sessionId, it);
    }
  });
  return Array.from(map.values());
}

export async function removePendingSessionSync(sessionId: string): Promise<void> {
  if (isIndexedDbAvailable()) {
    try {
      await withStore(STORE_PENDING_SESSIONS, 'readwrite', (store) => store.delete(sessionId));
    } catch {
      // ignore
    }
  }
  const remaining = readLsArray<PendingSessionSync>(LS_PENDING_SESSIONS_KEY).filter(
    (x) => x.sessionId !== sessionId
  );
  writeLsArray(LS_PENDING_SESSIONS_KEY, remaining);
}

export async function enqueuePendingSubmissionSync(item: PendingSubmissionSync): Promise<void> {
  if (isIndexedDbAvailable()) {
    try {
      await putManyInStore(STORE_PENDING_SUBMISSIONS_SYNC, [item]);
      return;
    } catch {
      // fall through to localStorage
    }
  }
  const existing = readLsArray<PendingSubmissionSync>(LS_PENDING_SUBMISSIONS_SYNC_KEY).filter(
    (x) => x.submissionId !== item.submissionId
  );
  existing.push(item);
  writeLsArray(LS_PENDING_SUBMISSIONS_SYNC_KEY, existing);
}

export async function getPendingSubmissionSyncs(teacherEmail?: string): Promise<PendingSubmissionSync[]> {
  const idbItems = await getAllFromStore<PendingSubmissionSync>(STORE_PENDING_SUBMISSIONS_SYNC);
  const lsItems = readLsArray<PendingSubmissionSync>(LS_PENDING_SUBMISSIONS_SYNC_KEY);
  const map = new Map<string, PendingSubmissionSync>();
  [...idbItems, ...lsItems].forEach((it) => {
    if (matchesTeacherQueueScope(it.teacherEmail, teacherEmail)) {
      map.set(it.submissionId, it);
    }
  });
  return Array.from(map.values());
}

export async function removePendingSubmissionSync(submissionId: string): Promise<void> {
  if (isIndexedDbAvailable()) {
    try {
      await withStore(STORE_PENDING_SUBMISSIONS_SYNC, 'readwrite', (store) => store.delete(submissionId));
    } catch {
      // ignore
    }
  }
  const remaining = readLsArray<PendingSubmissionSync>(LS_PENDING_SUBMISSIONS_SYNC_KEY).filter(
    (x) => x.submissionId !== submissionId
  );
  writeLsArray(LS_PENDING_SUBMISSIONS_SYNC_KEY, remaining);
}

export function mergeSubmissionsPreferringPending(
  cloudSubs: StudentSubmission[],
  localSubs: StudentSubmission[],
  pendingSyncs: PendingSubmissionSync[],
  options?: { pruneMissingSyncedFromCloud?: boolean }
): StudentSubmission[] {
  const pendingMap = new Map(pendingSyncs.map((p) => [p.submissionId, p]));
  const mergedMap = new Map<string, StudentSubmission>();

  cloudSubs.forEach((cs) => {
    if (!cs?.id) return;
    const pending = pendingMap.get(cs.id);
    if (pending?.action === 'delete') return;
    mergedMap.set(cs.id, { ...cs, syncState: 'synced' });
  });

  localSubs.forEach((ls) => {
    if (!ls?.id) return;
    const pending = pendingMap.get(ls.id);
    if (pending?.action === 'delete') {
      mergedMap.delete(ls.id);
      return;
    }
    const isLocallyPending =
      Boolean(pending?.action === 'upsert') ||
      ls.syncState === 'cloud_pending' ||
      ls.syncState === 'local_pending' ||
      ls.syncState === 'sync_failed';

    const cloudExisting = mergedMap.get(ls.id);
    if (!cloudExisting) {
      if (!options?.pruneMissingSyncedFromCloud || isLocallyPending) {
        mergedMap.set(ls.id, ls);
      }
      return;
    }
    if (isLocallyPending) {
      const localTs = Date.parse(String(ls.localUpdatedAt || ls.submittedAt || '0')) || 0;
      const cloudTs = Date.parse(String(cloudExisting.cloudSyncedAt || cloudExisting.localUpdatedAt || '0')) || 0;
      if (pending?.action === 'upsert' || ls.syncState === 'sync_failed' || localTs >= cloudTs) {
        mergedMap.set(ls.id, {
          ...cloudExisting,
          ...ls,
          syncState:
            ls.syncState === 'sync_failed'
              ? 'sync_failed'
              : ls.syncState === 'local_pending'
              ? 'local_pending'
              : 'cloud_pending',
        });
      }
    }
  });

  pendingSyncs.forEach((p) => {
    if (p.action === 'delete') {
      mergedMap.delete(p.submissionId);
    } else if (p.action === 'upsert' && p.payload) {
      const existing = mergedMap.get(p.submissionId);
      mergedMap.set(p.submissionId, {
        ...(existing || {}),
        ...p.payload,
        syncState: 'cloud_pending',
      });
    }
  });

  return Array.from(mergedMap.values()).sort((a, b) =>
    String(b.submittedAt || '').localeCompare(String(a.submittedAt || ''))
  );
}

// Offline student submission queue (survives browser reloads & connectivity drops)
export async function enqueueOfflineSubmission(item: PendingOfflineSubmission): Promise<void> {
  if (isIndexedDbAvailable()) {
    try {
      await putManyInStore(STORE_PENDING_QUEUE, [item]);
      return;
    } catch {
      // fall through to localStorage
    }
  }
  if (typeof localStorage !== 'undefined') {
    try {
      const existing: PendingOfflineSubmission[] = JSON.parse(
        localStorage.getItem('philoscan_offline_queue') || '[]'
      ).filter((x: PendingOfflineSubmission) => x.localQueueId !== item.localQueueId);
      existing.push(item);
      localStorage.setItem('philoscan_offline_queue', JSON.stringify(existing));
    } catch {
      // ignore storage quota errors
    }
  }
}

export async function getPendingOfflineSubmissions(): Promise<PendingOfflineSubmission[]> {
  const idbItems = await getAllFromStore<PendingOfflineSubmission>(STORE_PENDING_QUEUE);
  try {
    const lsItems: PendingOfflineSubmission[] = JSON.parse(
      (typeof localStorage !== 'undefined' ? localStorage.getItem('philoscan_offline_queue') : null) || '[]'
    );
    const map = new Map<string, PendingOfflineSubmission>();
    [...idbItems, ...lsItems].forEach((it) => map.set(it.localQueueId, it));
    return Array.from(map.values());
  } catch {
    return idbItems;
  }
}

export async function removePendingOfflineSubmission(localQueueId: string): Promise<void> {
  if (isIndexedDbAvailable()) {
    try {
      await withStore(STORE_PENDING_QUEUE, 'readwrite', (store) => store.delete(localQueueId));
    } catch {
      // ignore
    }
  }
  try {
    const existing: PendingOfflineSubmission[] = JSON.parse(
      localStorage.getItem('philoscan_offline_queue') || '[]'
    );
    localStorage.setItem(
      'philoscan_offline_queue',
      JSON.stringify(existing.filter((x) => x.localQueueId !== localQueueId))
    );
  } catch {
    // ignore
  }
}

const LS_CONFIRMED_RECEIPTS_KEY = 'philoscan_confirmed_receipts_v1';

export async function recordConfirmedSubmissionReceipt(
  receipt: ConfirmedSubmissionReceipt
): Promise<void> {
  const cleanId = String(receipt?.submissionId || '').trim();
  const cleanSession = String(receipt?.sessionId || '').toUpperCase().trim();
  const cleanUid = String(receipt?.studentAuthUid || '').trim();
  if (!cleanId || !cleanSession || !cleanUid) return;

  const normalized: ConfirmedSubmissionReceipt = {
    submissionId: cleanId,
    sessionId: cleanSession,
    studentAuthUid: cleanUid,
    ...(receipt.deliveryReceiptId ? { deliveryReceiptId: String(receipt.deliveryReceiptId).trim() } : {}),
    ...(receipt.answersHash ? { answersHash: String(receipt.answersHash).trim() } : {}),
    confirmedAt: receipt.confirmedAt || new Date().toISOString(),
  };

  if (isIndexedDbAvailable()) {
    try {
      await putManyInStore(STORE_META, [
        {
          key: `confirmed_sub_${cleanId}`,
          ...normalized,
        } as any,
      ]);
    } catch {
      // fall through to localStorage
    }
  }

  if (typeof localStorage !== 'undefined') {
    try {
      const existing = readLsArray<ConfirmedSubmissionReceipt>(LS_CONFIRMED_RECEIPTS_KEY).filter(
        (r) => r.submissionId !== cleanId
      );
      existing.push(normalized);
      writeLsArray(LS_CONFIRMED_RECEIPTS_KEY, existing.slice(-200));
    } catch {
      // ignore storage quota errors
    }
  }
}

export async function getConfirmedSubmissionReceipt(
  submissionId: string
): Promise<ConfirmedSubmissionReceipt | null> {
  const cleanId = String(submissionId || '').trim();
  if (!cleanId) return null;

  if (isIndexedDbAvailable()) {
    try {
      const idbRecord = await withStore<(ConfirmedSubmissionReceipt & { key: string }) | undefined>(
        STORE_META,
        'readonly',
        (store) => store.get(`confirmed_sub_${cleanId}`)
      );
      if (idbRecord?.submissionId) {
        return {
          submissionId: idbRecord.submissionId,
          sessionId: idbRecord.sessionId,
          studentAuthUid: idbRecord.studentAuthUid,
          deliveryReceiptId: idbRecord.deliveryReceiptId,
          answersHash: idbRecord.answersHash,
          confirmedAt: idbRecord.confirmedAt,
        };
      }
    } catch {
      // fall through to localStorage
    }
  }

  const lsMatch = readLsArray<ConfirmedSubmissionReceipt>(LS_CONFIRMED_RECEIPTS_KEY).find(
    (r) => r.submissionId === cleanId
  );
  return lsMatch || null;
}

export async function hasVerifiedConfirmedSubmissionReceipt(params: {
  submissionId: string;
  sessionId: string;
  studentAuthUid: string;
  answersHash?: string;
  deliveryReceiptId?: string;
}): Promise<boolean> {
  const cleanId = String(params?.submissionId || '').trim();
  const cleanSession = String(params?.sessionId || '').toUpperCase().trim();
  const cleanUid = String(params?.studentAuthUid || '').trim();
  const expectedAnswersHash =
    typeof params?.answersHash === 'string' ? params.answersHash.trim() : '';

  if (!cleanId || !cleanSession || !cleanUid || !expectedAnswersHash) {
    return false;
  }

  const receipt = await getConfirmedSubmissionReceipt(cleanId);
  if (!receipt) return false;
  if (
    String(receipt.submissionId || '').trim() !== cleanId ||
    String(receipt.sessionId || '').toUpperCase().trim() !== cleanSession ||
    String(receipt.studentAuthUid || '').trim() !== cleanUid
  ) {
    return false;
  }

  const storedAnswersHash =
    typeof receipt.answersHash === 'string' ? receipt.answersHash.trim() : '';
  if (!storedAnswersHash || storedAnswersHash !== expectedAnswersHash) {
    return false;
  }

  if (params.deliveryReceiptId !== undefined) {
    const expectedDeliveryReceiptId =
      typeof params.deliveryReceiptId === 'string' ? params.deliveryReceiptId.trim() : '';
    const storedDeliveryReceiptId =
      typeof receipt.deliveryReceiptId === 'string' ? receipt.deliveryReceiptId.trim() : '';
    if (
      !expectedDeliveryReceiptId ||
      !storedDeliveryReceiptId ||
      storedDeliveryReceiptId !== expectedDeliveryReceiptId
    ) {
      return false;
    }
  }

  return true;
}

// Offline queued violation events (preserving deterministic seq across reconnects and late sync)
export async function enqueuePendingViolationEvent(item: PendingViolationEventSync): Promise<void> {
  if (isIndexedDbAvailable()) {
    try {
      await putManyInStore(STORE_PENDING_VIOLATIONS, [item]);
      return;
    } catch {
      // fall through to localStorage
    }
  }
  const existing = readLsArray<PendingViolationEventSync>(LS_PENDING_VIOLATIONS_KEY).filter(
    (x) => x.queueKey !== item.queueKey
  );
  existing.push(item);
  writeLsArray(LS_PENDING_VIOLATIONS_KEY, existing);
}

export async function getPendingViolationEvents(
  sessionId?: string,
  studentAuthUid?: string
): Promise<PendingViolationEventSync[]> {
  const idbItems = await getAllFromStore<PendingViolationEventSync>(STORE_PENDING_VIOLATIONS);
  const lsItems = readLsArray<PendingViolationEventSync>(LS_PENDING_VIOLATIONS_KEY);
  const map = new Map<string, PendingViolationEventSync>();
  [...idbItems, ...lsItems].forEach((it) => {
    if (it?.queueKey) map.set(it.queueKey, it);
  });
  let all = Array.from(map.values()).sort((a, b) => a.seq - b.seq);
  if (sessionId) {
    const target = String(sessionId).toUpperCase().trim();
    all = all.filter((x) => String(x.sessionId || '').toUpperCase().trim() === target);
  }
  if (studentAuthUid) {
    const targetUid = String(studentAuthUid).trim();
    // Phase C1.3: Strictly isolate queued events per studentAuthUid on shared devices.
    // Never assign legacy/unbound events or another student's events to a newly rotated identity.
    all = all.filter((x) => String(x.studentAuthUid || '').trim() === targetUid);
  }
  return all;
}

export async function removePendingViolationEvent(queueKey: string): Promise<void> {
  if (isIndexedDbAvailable()) {
    try {
      await withStore(STORE_PENDING_VIOLATIONS, 'readwrite', (store) => store.delete(queueKey));
    } catch {
      // ignore
    }
  }
  const remaining = readLsArray<PendingViolationEventSync>(LS_PENDING_VIOLATIONS_KEY).filter(
    (x) => x.queueKey !== queueKey
  );
  writeLsArray(LS_PENDING_VIOLATIONS_KEY, remaining);
}

// Google Sheets export history
export async function saveSheetExportRecord(record: GoogleSheetExportRecord): Promise<void> {
  try {
    await putManyInStore(STORE_SHEET_EXPORTS, [record]);
  } catch {
    // non-fatal
  }
}

export async function getSheetExportRecords(): Promise<GoogleSheetExportRecord[]> {
  const records = await getAllFromStore<GoogleSheetExportRecord>(STORE_SHEET_EXPORTS);
  return records.sort(
    (a, b) => new Date(b.lastExportedAt).getTime() - new Date(a.lastExportedAt).getTime()
  );
}

// Sync snapshot metadata per teacher
export async function saveSyncSnapshotMeta(meta: SyncSnapshotMeta): Promise<void> {
  try {
    await putManyInStore(STORE_META, [meta]);
  } catch {
    // non-fatal
  }
}

export async function getSyncSnapshotMeta(teacherEmail: string): Promise<SyncSnapshotMeta | null> {
  if (!isIndexedDbAvailable()) return null;
  try {
    const key = `sync_${teacherEmail.trim().toLowerCase()}`;
    return (await withStore<SyncSnapshotMeta | undefined>(STORE_META, 'readonly', (store) => store.get(key))) || null;
  } catch {
    return null;
  }
}

export function computeSyncDiff(
  localSubs: StudentSubmission[],
  serverSubs: StudentSubmission[],
  cloudSubs: StudentSubmission[]
) {
  const localIds = new Set(localSubs.map((s) => s.id));
  const serverIds = new Set(serverSubs.map((s) => s.id));
  const cloudIds = new Set(cloudSubs.map((s) => s.id));

  const localOnlyCount = localSubs.filter((s) => !serverIds.has(s.id)).length;
  const serverNotInCloudCount = serverSubs.filter((s) => !cloudIds.has(s.id)).length;
  const cloudNotInLocalCount = cloudSubs.filter((s) => !localIds.has(s.id) && !serverIds.has(s.id)).length;
  const pendingEditCount = localSubs.filter(
    (s) => s.syncState === 'local_pending' || s.syncState === 'cloud_pending' || s.syncState === 'sync_failed'
  ).length;
  const syncFailedCount = localSubs.filter((s) => s.syncState === 'sync_failed').length;

  return {
    localCount: localSubs.length,
    serverCount: serverSubs.length,
    cloudCount: cloudSubs.length,
    localOnlyCount,
    serverNotInCloudCount,
    cloudNotInLocalCount,
    pendingEditCount,
    syncFailedCount,
    needsSync: localOnlyCount > 0 || serverNotInCloudCount > 0 || cloudNotInLocalCount > 0 || pendingEditCount > 0,
  };
}

function getDraftStorageKey(teacherEmail: string): string {
  return `philoscan_form_draft_${(teacherEmail || 'default').trim().toLowerCase()}`;
}

export async function saveFormDraftLocal(draft: Omit<FormBuilderDraft, 'draftKey'>): Promise<void> {
  const draftKey = getDraftStorageKey(draft.teacherEmail);
  const fullDraft: FormBuilderDraft = { ...draft, draftKey };

  try {
    localStorage.setItem(draftKey, JSON.stringify(fullDraft));
  } catch {
    // ignore localStorage quota errors
  }

  if (!isIndexedDbAvailable()) return;
  try {
    await putManyInStore(STORE_FORM_DRAFTS, [fullDraft]);
  } catch {
    // non-fatal
  }
}

export async function getFormDraftLocal(teacherEmail: string): Promise<FormBuilderDraft | null> {
  const draftKey = getDraftStorageKey(teacherEmail);
  if (isIndexedDbAvailable()) {
    try {
      const idbDraft = await withStore<FormBuilderDraft | undefined>(
        STORE_FORM_DRAFTS,
        'readonly',
        (store) => store.get(draftKey)
      );
      if (idbDraft) return idbDraft;
    } catch {
      // fall through to localStorage
    }
  }
  try {
    const raw = localStorage.getItem(draftKey);
    return raw ? (JSON.parse(raw) as FormBuilderDraft) : null;
  } catch {
    return null;
  }
}

export async function clearFormDraftLocal(teacherEmail: string): Promise<void> {
  const draftKey = getDraftStorageKey(teacherEmail);
  try {
    localStorage.removeItem(draftKey);
  } catch {
    // ignore
  }
  if (!isIndexedDbAvailable()) return;
  try {
    await withStore(STORE_FORM_DRAFTS, 'readwrite', (store) => store.delete(draftKey));
  } catch {
    // ignore
  }
}

