/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DiagnosticSession, FormDocument, FormQuestion } from '../types';

export const OFFICIAL_PERCEPTIONS_FORM_ID = 'official-perceptions';
export const DEFAULT_OFFICIAL_FORM_TITLE = 'تشخيص التصورات حول الفلسفة';
export const DEFAULT_SUPERVISED_MODE = true;

export function normalizeSessionCodeKey(raw: unknown): string {
  return String(raw || '')
    .toUpperCase()
    .trim()
    .replace(/[^A-Z0-9_-]/g, '');
}

export function isSessionActiveForFormBinding(session: Partial<DiagnosticSession> | null | undefined): boolean {
  if (!session) return false;
  return session.isActive !== false && !session.isFrozen;
}

export function getActiveSessionsForForm(
  sessions: DiagnosticSession[],
  formId: string
): DiagnosticSession[] {
  const cleanFormId = String(formId || '').trim();
  if (!cleanFormId || !Array.isArray(sessions) || sessions.length === 0) return [];

  const seen = new Set<string>();
  const matched: DiagnosticSession[] = [];

  for (const sess of sessions) {
    if (!isSessionActiveForFormBinding(sess)) continue;
    const sessFormId = String(sess.formId || OFFICIAL_PERCEPTIONS_FORM_ID).trim();
    if (sessFormId !== cleanFormId) continue;
    const key = normalizeSessionCodeKey(sess.sessionId);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    matched.push(sess);
  }

  return matched.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

export interface SessionFormBindingResult {
  ok: boolean;
  formId?: string;
  formTitle?: string;
  questions?: FormQuestion[];
  supervisedMode?: boolean;
  boundQuestionCount?: number;
  error?: string;
}

export function resolveSessionFormBinding(params: {
  formId?: string;
  formTitle?: string;
  availableForms?: Array<Partial<FormDocument>>;
  directQuestions?: FormQuestion[];
  supervisedMode?: boolean;
  sanitizeQuestions?: (questions: any[] | undefined, maxItems?: number) => FormQuestion[];
}): SessionFormBindingResult {
  const formId = String(params.formId || OFFICIAL_PERCEPTIONS_FORM_ID).trim() || OFFICIAL_PERCEPTIONS_FORM_ID;
  const matchedForm = Array.isArray(params.availableForms)
    ? params.availableForms.find((f) => String(f?.formId || '').trim() === formId)
    : undefined;

  const rawQuestions =
    Array.isArray(params.directQuestions) && params.directQuestions.length > 0
      ? params.directQuestions
      : Array.isArray(matchedForm?.questions)
      ? matchedForm.questions
      : [];

  const cleanQuestions = params.sanitizeQuestions
    ? params.sanitizeQuestions(rawQuestions, 100)
    : rawQuestions.filter((q): q is FormQuestion => Boolean(q && typeof q === 'object' && String(q.id || '').trim()));

  const isOfficialDefault = formId === OFFICIAL_PERCEPTIONS_FORM_ID;
  if (!isOfficialDefault && cleanQuestions.length === 0) {
    return {
      ok: false,
      error: 'تعذر ربط رمز الجلسة بنسخة الأسئلة المخصصة لأن الاستمارة المختارة لا تحتوي على أسئلة جاهزة. يرجى إعادة تحميل بنك الاستمارات والمحاولة مرة أخرى.',
    };
  }

  const resolvedTitle = String(
    params.formTitle || matchedForm?.title || (isOfficialDefault ? DEFAULT_OFFICIAL_FORM_TITLE : 'استمارة تشخيصية مخصصة')
  )
    .trim()
    .slice(0, 200);

  return {
    ok: true,
    formId: formId.slice(0, 120),
    formTitle: resolvedTitle,
    questions: cleanQuestions,
    supervisedMode:
      typeof params.supervisedMode === 'boolean' ? params.supervisedMode : DEFAULT_SUPERVISED_MODE,
    boundQuestionCount: cleanQuestions.length,
  };
}

export type LiveConnectionState = 'live' | 'syncing' | 'cached' | 'offline';

export interface LiveConnectionView {
  state: LiveConnectionState;
  label: string;
  tone: 'emerald' | 'amber' | 'rose';
}

export function resolveLiveConnectionView(params: {
  isOnline: boolean;
  realtimeStatus: 'connected' | 'reconnecting' | 'offline';
  isSyncing?: boolean;
  isFromCache?: boolean;
  isAuthoritative?: boolean;
  selectedSession?: Partial<DiagnosticSession> | null;
}): LiveConnectionView {
  if (!params.isOnline) {
    return { state: 'offline', label: 'غير متصل', tone: 'rose' };
  }
  if (params.isSyncing) {
    return { state: 'syncing', label: 'جاري التحديث', tone: 'amber' };
  }
  if (params.selectedSession?.syncState === 'cloud_pending') {
    return { state: 'cached', label: 'بيانات مؤقتة', tone: 'amber' };
  }
  if (params.isFromCache) {
    return { state: 'cached', label: 'بيانات مؤقتة', tone: 'amber' };
  }
  if (params.isAuthoritative || params.realtimeStatus === 'connected') {
    return { state: 'live', label: 'متصل فورياً', tone: 'emerald' };
  }
  if (params.realtimeStatus === 'offline') {
    return { state: 'offline', label: 'غير متصل', tone: 'rose' };
  }
  return { state: 'syncing', label: 'جاري التحديث', tone: 'amber' };
}

export function formatLastUpdatedTimeAr(isoOrDate: string | Date | null | undefined): string | null {
  if (!isoOrDate) return null;
  const parsed = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}
