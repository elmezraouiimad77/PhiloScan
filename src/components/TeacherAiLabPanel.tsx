/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { resolveApiUrl } from '../lib/apiClient';
import {
  AlertCircle,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  FileUp,
  Globe,
  Layers,
  Loader2,
  Printer,
  Scale,
  Search,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import type { DiagnosticSession, FormDocument, PedagogicalResource, StudentSubmission } from '../types';
import { getTeacherRequestHeaders } from '../lib/firebase';
import { fetchPedagogicalResourcesFromFirestore } from '../lib/firestoreSync';
import {
  extractSafeSubmissionSummaryText,
  validateDocumentUpload,
  type AiLabSubTab,
  type ConceptualCluster,
  type DocumentAnalysisResult,
  type GroundedSource,
  type QuestionQualityItem,
  type RubricEvaluationItem,
  type SemanticSearchCorpusItem,
  type SemanticSearchHit,
} from '../lib/aiLabHelpers';

interface TeacherAiLabPanelProps {
  sessions: DiagnosticSession[];
  submissions: StudentSubmission[];
  forms: FormDocument[];
  selectedSessionId: string;
  onShowToast?: (message: string, type?: 'success' | 'error') => void;
}

const PROFILE_LABELS_AR: Record<string, string> = {
  critical_thinking: 'تفكير نقدي',
  cognitive_curiosity: 'فضول معرفي',
  shallow_thinking: 'تفكير سطحي',
  cognitive_fear: 'تخوف معرفي',
  other: 'متنوع',
};

const PRIORITY_LABELS_AR: Record<string, string> = {
  urgent_support: 'دعم فوري',
  guided_scaffolding: 'مرافقة منهجية',
  enrichment: 'تعميق وإثراء',
  standard: 'متابعة عادية',
};

const DIMENSION_LABELS_AR: Record<string, string> = {
  initial_conception: 'التصور الأولي',
  affective: 'البعد الوجداني',
  critical_thinking: 'التفكير النقدي',
  argumentation: 'الاستدلال والحجاج',
  discussion_readiness: 'الاستعداد للنقاش',
  other: 'تقييم عام',
};

const SOURCE_TYPE_LABELS_AR: Record<string, string> = {
  resource: 'مورد تربوي',
  question: 'سؤال استمارة',
  submission: 'مشاركة تلميذ',
};

const DOC_PRESETS = [
  {
    id: 'summary',
    label: 'تلخيص المحاور والمفاهيم',
    prompt: 'لخّص المحاور الأساسية والمفاهيم الفلسفية الرئيسية الواردة في هذه الوثيقة على شكل نقاط منظمة جاهزة للتدريس.',
  },
  {
    id: 'problem',
    label: 'صياغة وضعيات مشكلة',
    prompt: 'استخرج أو اقترح وضعيات مشكلة محفّزة لتلاميذ الثانوي التأهيلي انطلاقاً من محتوى هذه الوثيقة.',
  },
  {
    id: 'rubric',
    label: 'شبكة تقويم تشخيصي',
    prompt: 'ابنِ شبكة تقويم تشخيصي مبسطة وموزونة من أربعة مستويات لقياس استيعاب مضامين هذه الوثيقة.',
  },
  {
    id: 'obstacles',
    label: 'رصد العوائق المعرفية',
    prompt: 'ما العوائق المعرفية والتمثلات الخاطئة المحتملة لدى التلاميذ عند التعامل مع مضامين هذه الوثيقة؟ وما سبل معالجتها؟',
  },
];

const WEB_SEARCH_SUGGESTIONS = [
  'أحدث المقاربات الديدكتيكية لتدريس مجزوءة الوضع البشري في الثانوي التأهيلي',
  'استراتيجيات تفريق التدريس لمعالجة الخوف المعرفي من مادة الفلسفة',
  'نماذج أنشطة حوارية فلسفية لتطوير مهارة الحجاج لدى التلاميذ',
];

export const TeacherAiLabPanel: React.FC<TeacherAiLabPanelProps> = ({
  sessions,
  submissions,
  forms,
  selectedSessionId,
  onShowToast,
}) => {
  const [activeSubTab, setActiveSubTab] = useState<AiLabSubTab>('decisions');

  // Shared session selector
  const [targetSessionId, setTargetSessionId] = useState<string>(selectedSessionId || 'all');
  const [targetFormId, setTargetFormId] = useState<string>('');

  // Tab 1: Decision 2 states
  const [isScoring, setIsScoring] = useState(false);
  const [scoringError, setScoringError] = useState<string | null>(null);
  const [rubricResults, setRubricResults] = useState<RubricEvaluationItem[]>([]);

  const [isAuditing, setIsAuditing] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [auditResults, setAuditResults] = useState<QuestionQualityItem[]>([]);

  // Tab 2: Embedding 2 states
  const [resources, setResources] = useState<PedagogicalResource[]>([]);
  const [isLoadingResources, setIsLoadingResources] = useState(false);
  const [semanticQuery, setSemanticQuery] = useState('');
  const [includeResources, setIncludeResources] = useState(true);
  const [includeQuestions, setIncludeQuestions] = useState(true);
  const [includeSubmissions, setIncludeSubmissions] = useState(true);
  const [isSearchingSemantic, setIsSearchingSemantic] = useState(false);
  const [semanticError, setSemanticError] = useState<string | null>(null);
  const [semanticHits, setSemanticHits] = useState<SemanticSearchHit[]>([]);
  const [hasSearchedSemantic, setHasSearchedSemantic] = useState(false);

  const [clusterThreshold, setClusterThreshold] = useState<number>(0.76);
  const [isClustering, setIsClustering] = useState(false);
  const [clusterError, setClusterError] = useState<string | null>(null);
  const [clusters, setClusters] = useState<ConceptualCluster[]>([]);
  const [hasClustered, setHasClustered] = useState(false);

  // Tab 3: Session-only Document Analysis states
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [selectedFile, setSelectedFile] = useState<{
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    base64Data: string;
  } | null>(null);
  const [docPrompt, setDocPrompt] = useState(DOC_PRESETS[0].prompt);
  const [docTaskLabel, setDocTaskLabel] = useState(DOC_PRESETS[0].label);
  const [isAnalyzingDoc, setIsAnalyzingDoc] = useState(false);
  const [docError, setDocError] = useState<string | null>(null);
  const [docResult, setDocResult] = useState<DocumentAnalysisResult | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  // Tab 4: Grounded Web Search states
  const [webQuery, setWebQuery] = useState('');
  const [isSearchingWeb, setIsSearchingWeb] = useState(false);
  const [webError, setWebError] = useState<string | null>(null);
  const [webAnswer, setWebAnswer] = useState<{ text: string; sources: GroundedSource[]; searchedAt: string } | null>(null);

  useEffect(() => {
    if (selectedSessionId) {
      setTargetSessionId(selectedSessionId);
    }
  }, [selectedSessionId]);

  useEffect(() => {
    if (!targetFormId && forms.length > 0) {
      setTargetFormId(forms[0].formId);
    }
  }, [forms, targetFormId]);

  useEffect(() => {
    let active = true;
    const loadResources = async () => {
      setIsLoadingResources(true);
      try {
        const res = await fetchPedagogicalResourcesFromFirestore(false);
        if (active && Array.isArray(res.items)) {
          setResources(res.items);
        }
      } catch {
        // Non-blocking: search still works on questions & submissions
      } finally {
        if (active) setIsLoadingResources(false);
      }
    };
    loadResources();
    return () => {
      active = false;
    };
  }, []);

  const scopedSubmissions = useMemo(() => {
    if (targetSessionId === 'all') return submissions;
    return submissions.filter(
      (s) => (s.sessionId || s.session_id || '').toUpperCase() === targetSessionId.toUpperCase()
    );
  }, [submissions, targetSessionId]);

  const targetForm = useMemo(() => {
    if (targetFormId) {
      const found = forms.find((f) => f.formId === targetFormId);
      if (found) return found;
    }
    return forms[0] || null;
  }, [forms, targetFormId]);

  const activeSessionQuestions = useMemo(() => {
    if (targetForm && Array.isArray(targetForm.questions) && targetForm.questions.length > 0) {
      return targetForm.questions;
    }
    const sess = sessions.find((s) => s.sessionId.toUpperCase() === targetSessionId.toUpperCase());
    if (sess && Array.isArray(sess.questions) && sess.questions.length > 0) {
      return sess.questions;
    }
    return [];
  }, [targetForm, sessions, targetSessionId]);

  const handleScoreSubmissions = async () => {
    setScoringError(null);
    const payloadItems = scopedSubmissions
      .map((sub, idx) => ({
        id: sub.id,
        label: `مشاركة #${idx + 1}`,
        text: extractSafeSubmissionSummaryText(sub),
      }))
      .filter((item) => item.text.length > 0)
      .slice(0, 15);

    if (payloadItems.length === 0) {
      setScoringError('لا توجد إجابات نصية كافية داخل الجلسة المختارة للتقييم.');
      return;
    }

    setIsScoring(true);
    try {
      const headers = await getTeacherRequestHeaders(undefined, { 'Content-Type': 'application/json' });
      const res = await fetch(resolveApiUrl('/api/ai/lab/score-submissions'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ items: payloadItems }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'تعذر تنفيذ التقييم المعياري.');
      }
      setRubricResults(Array.isArray(data.evaluations) ? data.evaluations : []);
      onShowToast?.(`تم تقييم وفرز ${data.evaluations?.length || 0} مشاركات بنجاح.`, 'success');
    } catch (err: any) {
      setScoringError(err?.message || 'حدث خطأ أثناء الاتصال بخدمة التقييم المعياري.');
    } finally {
      setIsScoring(false);
    }
  };

  const handleAuditQuestions = async () => {
    setAuditError(null);
    if (activeSessionQuestions.length === 0) {
      setAuditError('لا توجد أسئلة مخصصة متاحة للفحص. أنشئ استمارة أو اختر استمارة من القائمة.');
      return;
    }

    setIsAuditing(true);
    try {
      const headers = await getTeacherRequestHeaders(undefined, { 'Content-Type': 'application/json' });
      const res = await fetch(resolveApiUrl('/api/ai/lab/audit-questions'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          questions: activeSessionQuestions.slice(0, 20).map((q: any, idx: number) => ({
            id: q.id || `q-${idx + 1}`,
            label: q.label || '',
            dimension: q.dimension || 'تقييم عام',
            options: Array.isArray(q.options) ? q.options : [],
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'تعذر فحص جودة الأسئلة.');
      }
      setAuditResults(Array.isArray(data.results) ? data.results : []);
      onShowToast?.(`تم فحص جودة ${data.results?.length || 0} أسئلة.`, 'success');
    } catch (err: any) {
      setAuditError(err?.message || 'حدث خطأ أثناء فحص جودة الأسئلة.');
    } finally {
      setIsAuditing(false);
    }
  };

  const handleSemanticSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setSemanticError(null);
    const trimmed = semanticQuery.trim();
    if (!trimmed) {
      setSemanticError('يرجى إدخال عبارة أو فكرة فلسفية للبحث عنها بالمعنى.');
      return;
    }

    const corpus: SemanticSearchCorpusItem[] = [];
    if (includeResources) {
      for (const r of resources) {
        corpus.push({
          id: `res-${r.id}`,
          sourceType: 'resource',
          title: r.title,
          text: [r.description, r.contentBody].filter(Boolean).join(' — '),
          meta: r.targetLevel,
        });
      }
    }
    if (includeQuestions) {
      for (const f of forms) {
        for (const q of f.questions || []) {
          corpus.push({
            id: `q-${f.formId}-${q.id}`,
            sourceType: 'question',
            title: q.label,
            text: `${q.dimension || 'سؤال تشخيصي'} ${Array.isArray(q.options) ? q.options.join(' ') : ''}`.trim(),
            meta: f.title,
          });
        }
      }
    }
    if (includeSubmissions) {
      scopedSubmissions.slice(0, 30).forEach((sub, idx) => {
        const text = extractSafeSubmissionSummaryText(sub);
        if (text) {
          corpus.push({
            id: `sub-${sub.id}`,
            sourceType: 'submission',
            title: `مشاركة #${idx + 1}`,
            text,
            meta: sub.analysis?.classification || 'تشخيص',
          });
        }
      });
    }

    if (corpus.length === 0) {
      setSemanticError('لا توجد عناصر متاحة ضمن المصادر المحددة. فعّل مصدراً واحداً على الأقل.');
      return;
    }

    setIsSearchingSemantic(true);
    try {
      const headers = await getTeacherRequestHeaders(undefined, { 'Content-Type': 'application/json' });
      const res = await fetch(resolveApiUrl('/api/ai/lab/semantic-search'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          mode: 'search',
          query: trimmed,
          items: corpus.slice(0, 60),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'تعذر تنفيذ البحث الدلالي.');
      }
      setSemanticHits(Array.isArray(data.hits) ? data.hits : []);
      setHasSearchedSemantic(true);
    } catch (err: any) {
      setSemanticError(err?.message || 'حدث خطأ أثناء تنفيذ البحث الدلالي.');
    } finally {
      setIsSearchingSemantic(false);
    }
  };

  const handleClusterResponses = async () => {
    setClusterError(null);
    const items = scopedSubmissions
      .map((sub, idx) => ({
        id: sub.id,
        sourceType: 'submission' as const,
        title: `مشاركة #${idx + 1}`,
        text: extractSafeSubmissionSummaryText(sub),
      }))
      .filter((i) => i.text.length > 0)
      .slice(0, 40);

    if (items.length < 2) {
      setClusterError('يلزم توفر مشاركتين نصيتين على الأقل لإجراء المطابقة المفاهيمية.');
      return;
    }

    setIsClustering(true);
    try {
      const headers = await getTeacherRequestHeaders(undefined, { 'Content-Type': 'application/json' });
      const res = await fetch(resolveApiUrl('/api/ai/lab/semantic-search'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          mode: 'cluster',
          threshold: clusterThreshold,
          items,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'تعذر تنفيذ المطابقة المفاهيمية.');
      }
      setClusters(Array.isArray(data.clusters) ? data.clusters : []);
      setHasClustered(true);
    } catch (err: any) {
      setClusterError(err?.message || 'حدث خطأ أثناء مطابقة الإجابات المتشابهة.');
    } finally {
      setIsClustering(false);
    }
  };

  const readFileForSession = (file: File) => {
    setDocError(null);
    const check = validateDocumentUpload({
      fileName: file.name,
      mimeType: file.type,
      byteLength: file.size,
    });
    if (!check.ok || !check.normalizedMimeType || !check.safeFileName) {
      setDocError(check.error || 'ملف غير مدعوم.');
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result || '');
      const commaIdx = raw.indexOf(',');
      const base64Data = commaIdx >= 0 ? raw.slice(commaIdx + 1) : raw;
      setSelectedFile({
        fileName: check.safeFileName!,
        mimeType: check.normalizedMimeType!,
        sizeBytes: file.size,
        base64Data,
      });
      setDocResult(null);
    };
    reader.onerror = () => {
      setDocError('تعذرت قراءة الملف المختار.');
    };
    reader.readAsDataURL(file);
  };

  const handleAnalyzeDocument = async () => {
    setDocError(null);
    if (!selectedFile) {
      setDocError('يرجى اختيار ملف PDF أو Office أولاً.');
      return;
    }

    setIsAnalyzingDoc(true);
    try {
      const headers = await getTeacherRequestHeaders(undefined, { 'Content-Type': 'application/json' });
      const res = await fetch(resolveApiUrl('/api/ai/lab/analyze-document'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          fileName: selectedFile.fileName,
          mimeType: selectedFile.mimeType,
          base64Data: selectedFile.base64Data,
          prompt: docPrompt,
          taskLabel: docTaskLabel,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'تعذر تحليل الوثيقة.');
      }
      setDocResult({
        fileName: data.fileName,
        mimeType: data.mimeType,
        sizeBytes: data.sizeBytes,
        taskLabel: data.taskLabel,
        analysisText: data.analysisText,
        analyzedAt: data.analyzedAt,
      });
      onShowToast?.('اكتمل تحليل الوثيقة فورياً داخل الجلسة.', 'success');
    } catch (err: any) {
      setDocError(err?.message || 'حدث خطأ أثناء تحليل الوثيقة.');
    } finally {
      setIsAnalyzingDoc(false);
    }
  };

  const handleWebSearch = async (e?: React.FormEvent, overrideQuery?: string) => {
    if (e) e.preventDefault();
    const q = (overrideQuery ?? webQuery).trim();
    if (!q) {
      setWebError('يرجى كتابة موضوع البحث التربوي أولاً.');
      return;
    }
    if (overrideQuery) setWebQuery(overrideQuery);
    setWebError(null);
    setIsSearchingWeb(true);
    try {
      const headers = await getTeacherRequestHeaders(undefined, { 'Content-Type': 'application/json' });
      const res = await fetch(resolveApiUrl('/api/ai/lab/web-search'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ query: q }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'تعذر تنفيذ البحث بالويب.');
      }
      setWebAnswer({
        text: data.answerText,
        sources: Array.isArray(data.sources) ? data.sources : [],
        searchedAt: data.searchedAt,
      });
    } catch (err: any) {
      setWebError(err?.message || 'حدث خطأ أثناء البحث في الويب.');
    } finally {
      setIsSearchingWeb(false);
    }
  };

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onShowToast?.('تم نسخ النص إلى الحافظة.', 'success');
    } catch {
      onShowToast?.('تعذر النسخ التلقائي؛ يمكنك تحديد النص ونسخه يدوياً.', 'error');
    }
  };

  const formatBytesAr = (bytes: number) => {
    if (bytes < 1024) return `${bytes} بايت`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} ك.ب`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} م.ب`;
  };

  return (
    <section
      className="bg-white border border-slate-200 rounded-2xl sm:rounded-3xl p-4 sm:p-6 space-y-6 text-right"
      dir="rtl"
    >
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h2 className="text-lg sm:text-xl font-black text-slate-900 flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-indigo-600 shrink-0" />
            <span>مختبر الذكاء البيداغوجي الموحد</span>
          </h2>
          <p className="text-xs text-slate-500 mt-1">
            أدوات التقييم المعياري والبحث الدلالي وتحليل الوثائق الفوري والبحث التربوي الموثق بالنماذج القياسية فقط.
          </p>
        </div>

        {/* Sub-tab navigation */}
        <div className="grid grid-cols-2 sm:flex items-center gap-1.5 bg-slate-100 p-1 rounded-2xl">
          {[
            { id: 'decisions' as const, label: 'التقييم والفرز', icon: Scale },
            { id: 'semantic' as const, label: 'البحث الدلالي', icon: Search },
            { id: 'documents' as const, label: 'تحليل الوثائق', icon: FileUp },
            { id: 'webSearch' as const, label: 'بحث الويب الموثق', icon: Globe },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeSubTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveSubTab(tab.id)}
                className={`min-h-[44px] px-3 py-2 rounded-xl text-xs font-extrabold inline-flex items-center justify-center gap-1.5 transition cursor-pointer whitespace-nowrap ${
                  active ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-indigo-600' : 'text-slate-400'}`} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Shared Session Scope Bar for Decisions & Semantic Tabs */}
      {(activeSubTab === 'decisions' || activeSubTab === 'semantic') && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-slate-50 border border-slate-200 rounded-2xl p-3.5">
          <div>
            <label className="block text-[11px] font-bold text-slate-600 mb-1">الجلسة المستهدفة</label>
            <select
              value={targetSessionId}
              onChange={(e) => setTargetSessionId(e.target.value)}
              className="w-full min-h-[44px] px-3 py-2 bg-white border border-slate-200 rounded-xl text-base sm:text-xs font-bold text-slate-800 focus:outline-none focus:border-indigo-500"
            >
              <option value="all">جميع الجلسات ({submissions.length} مشاركة)</option>
              {sessions.map((s) => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.title} — {s.level} ({s.sessionId})
                </option>
              ))}
            </select>
          </div>
          {activeSubTab === 'decisions' && (
            <div>
              <label className="block text-[11px] font-bold text-slate-600 mb-1">الاستمارة المخصصة للفحص</label>
              <select
                value={targetFormId}
                onChange={(e) => setTargetFormId(e.target.value)}
                className="w-full min-h-[44px] px-3 py-2 bg-white border border-slate-200 rounded-xl text-base sm:text-xs font-bold text-slate-800 focus:outline-none focus:border-indigo-500"
              >
                {forms.length === 0 ? (
                  <option value="">أسئلة الجلسة النشطة (إن وُجدت)</option>
                ) : (
                  forms.map((f) => (
                    <option key={f.formId} value={f.formId}>
                      {f.title} ({f.questions?.length || 0} سؤال)
                    </option>
                  ))
                )}
              </select>
            </div>
          )}
          {activeSubTab === 'semantic' && (
            <div className="flex items-end">
              <p className="text-xs text-slate-600 font-semibold leading-relaxed">
                الفهرس الحالي: <span className="font-mono tabular-nums font-bold text-slate-900">{resources.length}</span> مورد منشور
                <span className="mx-1.5 text-slate-300">·</span>
                <span className="font-mono tabular-nums font-bold text-slate-900">
                  {forms.reduce((acc, f) => acc + (f.questions?.length || 0), 0)}
                </span>{' '}
                سؤال
                <span className="mx-1.5 text-slate-300">·</span>
                <span className="font-mono tabular-nums font-bold text-slate-900">{scopedSubmissions.length}</span> مشاركة منقاة.
                {isLoadingResources && <span className="mr-1.5 text-indigo-600">جاري تحميل الموارد...</span>}
              </p>
            </div>
          )}
        </div>
      )}

      {/* ==================== TAB 1: DECISIONS (gemini-decision-2) ==================== */}
      {activeSubTab === 'decisions' && (
        <div className="space-y-6">
          {/* Block A: Rubric Scoring & Triage */}
          <div className="border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-sm sm:text-base font-black text-slate-900 flex items-center gap-2">
                  <ClipboardCheck className="w-4 h-4 text-indigo-600 shrink-0" />
                  <span>تقييم وفرز إجابات التلاميذ وفق شبكة تنقيط</span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  يقيس وضوح الإشكال وعمق الحجاج وأولوية التدخل البيداغوجي دون إرسال أسماء التلاميذ (حتى 15 مشاركة في الدفعة).
                </p>
              </div>
              <button
                type="button"
                onClick={handleScoreSubmissions}
                disabled={isScoring}
                className="min-h-[44px] px-4 py-2 bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white rounded-xl text-xs font-extrabold inline-flex items-center justify-center gap-2 cursor-pointer shrink-0 transition"
              >
                {isScoring ? <Loader2 className="w-4 h-4 animate-spin" /> : <Scale className="w-4 h-4" />}
                <span>{isScoring ? 'جاري التقييم المعياري...' : 'فرز وتقييم الإجابات'}</span>
              </button>
            </div>

            {scoringError && (
              <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{scoringError}</span>
              </div>
            )}

            {rubricResults.length > 0 ? (
              <div className="space-y-3">
                {rubricResults.map((item) => (
                  <div
                    key={item.id}
                    className="p-4 bg-slate-50 border border-slate-200 rounded-2xl space-y-3"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="text-xs font-black text-slate-900">
                        {item.label}
                        <span className="mx-2 text-slate-300">·</span>
                        <span className="text-slate-600 font-bold">
                          {PROFILE_LABELS_AR[item.representationProfile.choice] || item.representationProfile.choice}
                        </span>
                        <span className="mx-2 text-slate-300">·</span>
                        <span className={item.interventionPriority.choice === 'urgent_support' ? 'text-rose-700' : 'text-indigo-700'}>
                          {PRIORITY_LABELS_AR[item.interventionPriority.choice] || item.interventionPriority.choice}
                        </span>
                      </div>
                      <div className="text-xs font-mono tabular-nums font-black text-slate-900">
                        المؤشر المركب: {item.compositeScore}%
                      </div>
                    </div>

                    <p className="text-xs text-slate-600 leading-relaxed line-clamp-2">{item.excerpt}</p>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-slate-200 text-xs">
                      <div>
                        <span className="block text-[11px] text-slate-500">وضوح الإشكال</span>
                        <strong className="font-mono tabular-nums text-slate-900">
                          {item.problemClarity.normalizedPercent}%
                        </strong>
                      </div>
                      <div>
                        <span className="block text-[11px] text-slate-500">عمق الحجاج</span>
                        <strong className="font-mono tabular-nums text-slate-900">
                          {item.argumentDepth.normalizedPercent}%
                        </strong>
                      </div>
                      <div>
                        <span className="block text-[11px] text-slate-500">احتمال الحاجة لدعم</span>
                        <strong className={`font-mono tabular-nums ${item.needsImmediateSupport.probability >= 0.65 ? 'text-rose-700' : 'text-slate-900'}`}>
                          {Math.round(item.needsImmediateSupport.probability * 100)}%
                        </strong>
                      </div>
                      <div>
                        <span className="block text-[11px] text-slate-500">تساؤل نقدي</span>
                        <strong className={`font-mono tabular-nums ${item.showsCriticalQuestioning.probability >= 0.6 ? 'text-emerald-700' : 'text-slate-900'}`}>
                          {Math.round(item.showsCriticalQuestioning.probability * 100)}%
                        </strong>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              !isScoring && (
                <p className="text-xs text-slate-500 bg-slate-50 border border-dashed border-slate-300 rounded-xl p-5 text-center">
                  اختر الجلسة ثم اضغط «فرز وتقييم الإجابات» لعرض ترتيب المشاركات حسب الحاجة إلى الدعم والتعميق.
                </p>
              )
            )}
          </div>

          {/* Block B: Form Question Quality Audit */}
          <div className="border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-sm sm:text-base font-black text-slate-900 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>فحص جودة وحيادية أسئلة الاستمارة المخصصة</span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  يتحقق من الوضوح اللغوي والحيادية وعدم الإيحاء، ويقترح تحسينات ديدكتيكية لكل سؤال (حتى 20 سؤالاً).
                </p>
              </div>
              <button
                type="button"
                onClick={handleAuditQuestions}
                disabled={isAuditing}
                className="min-h-[44px] px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white rounded-xl text-xs font-extrabold inline-flex items-center justify-center gap-2 cursor-pointer shrink-0 transition"
              >
                {isAuditing ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                <span>{isAuditing ? 'جاري فحص الأسئلة...' : 'فحص جودة الأسئلة'}</span>
              </button>
            </div>

            {auditError && (
              <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{auditError}</span>
              </div>
            )}

            {auditResults.length > 0 ? (
              <div className="space-y-3">
                {auditResults.map((q) => (
                  <div key={q.id} className="p-4 bg-slate-50 border border-slate-200 rounded-2xl space-y-2.5">
                    <p className="text-xs font-black text-slate-900 leading-relaxed">{q.label}</p>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-bold text-slate-600">
                      <span>
                        الوضوح:{' '}
                        <strong className={`font-mono tabular-nums ${q.isClear.probability >= 0.7 ? 'text-emerald-700' : 'text-amber-700'}`}>
                          {Math.round(q.isClear.probability * 100)}%
                        </strong>
                      </span>
                      <span>
                        الحيادية:{' '}
                        <strong className={`font-mono tabular-nums ${q.isNeutral.probability >= 0.7 ? 'text-emerald-700' : 'text-amber-700'}`}>
                          {Math.round(q.isNeutral.probability * 100)}%
                        </strong>
                      </span>
                      <span>
                        العمق المعرفي:{' '}
                        <strong className="font-mono tabular-nums text-slate-900">
                          {q.cognitiveDepth.normalizedPercent}%
                        </strong>
                      </span>
                      <span>
                        البُعد المقترح:{' '}
                        <strong className="text-indigo-700">
                          {DIMENSION_LABELS_AR[q.primaryDimension.choice] || q.primaryDimension.choice}
                        </strong>
                      </span>
                    </div>
                    <ul className="text-xs text-slate-700 space-y-1 pt-2 border-t border-slate-200">
                      {q.suggestions.map((sug, i) => (
                        <li key={i}>• {sug}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            ) : (
              !isAuditing && (
                <p className="text-xs text-slate-500 bg-slate-50 border border-dashed border-slate-300 rounded-xl p-5 text-center">
                  اختر استمارة من القائمة واضغط «فحص جودة الأسئلة» لمراجعة الوضوح والحيادية قبل مشاركتها مع التلاميذ.
                </p>
              )
            )}
          </div>
        </div>
      )}

      {/* ==================== TAB 2: SEMANTIC SEARCH & CLUSTERING (gemini-embedding-2) ==================== */}
      {activeSubTab === 'semantic' && (
        <div className="space-y-6">
          <div className="border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
            <div>
              <h3 className="text-sm sm:text-base font-black text-slate-900 flex items-center gap-2">
                <Search className="w-4 h-4 text-indigo-600 shrink-0" />
                <span>بحث دلالي موحد بالمعنى</span>
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                يجد الموارد والأسئلة والإجابات المرتبطة بفكرتك حتى لو اختلفت الكلمات المستخدمة.
              </p>
            </div>

            <form onSubmit={handleSemanticSearch} className="space-y-3">
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={semanticQuery}
                  onChange={(e) => setSemanticQuery(e.target.value)}
                  placeholder="مثال: خوف التلميذ من السؤال الفلسفي أو علاقة الحرية بالمسؤولية..."
                  className="flex-1 min-h-[44px] px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs font-semibold text-slate-900 focus:bg-white focus:outline-none focus:border-indigo-500"
                />
                <button
                  type="submit"
                  disabled={isSearchingSemantic}
                  className="min-h-[44px] px-5 py-2 bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white rounded-xl text-xs font-extrabold inline-flex items-center justify-center gap-2 cursor-pointer shrink-0 transition"
                >
                  {isSearchingSemantic ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
                  <span>بحث دلالي</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-4 text-xs font-bold text-slate-700">
                <label className="inline-flex items-center gap-2 cursor-pointer min-h-[36px]">
                  <input
                    type="checkbox"
                    checked={includeResources}
                    onChange={(e) => setIncludeResources(e.target.checked)}
                    className="w-4 h-4 accent-indigo-600"
                  />
                  <span>الموارد التربوية</span>
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer min-h-[36px]">
                  <input
                    type="checkbox"
                    checked={includeQuestions}
                    onChange={(e) => setIncludeQuestions(e.target.checked)}
                    className="w-4 h-4 accent-indigo-600"
                  />
                  <span>أسئلة الاستمارات</span>
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer min-h-[36px]">
                  <input
                    type="checkbox"
                    checked={includeSubmissions}
                    onChange={(e) => setIncludeSubmissions(e.target.checked)}
                    className="w-4 h-4 accent-indigo-600"
                  />
                  <span>مشاركات التلاميذ (بدون أسماء)</span>
                </label>
              </div>
            </form>

            {semanticError && (
              <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{semanticError}</span>
              </div>
            )}

            {hasSearchedSemantic && semanticHits.length === 0 && !isSearchingSemantic && (
              <p className="text-xs text-slate-500 bg-slate-50 border border-dashed border-slate-300 rounded-xl p-5 text-center">
                لم يتم العثور على نتائج ذات تقارب دلالي مرتفع لعبارتك الحالية. جرّب صياغة أوسع قليلاً.
              </p>
            )}

            {semanticHits.length > 0 && (
              <div className="space-y-2.5">
                {semanticHits.map((hit) => (
                  <div key={hit.id} className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-1.5">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-xs font-black text-slate-900">{hit.title}</p>
                        <p className="text-[11px] text-slate-500 font-semibold">
                          {SOURCE_TYPE_LABELS_AR[hit.sourceType] || hit.sourceType}
                          {hit.meta ? ` · ${hit.meta}` : ''}
                        </p>
                      </div>
                      <span className="font-mono tabular-nums text-xs font-black text-indigo-700 shrink-0">
                        {hit.similarityPercent}%
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed line-clamp-2">{hit.text}</p>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Block B: Automatic Conceptual Similarity Matching */}
          <div className="border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-sm sm:text-base font-black text-slate-900 flex items-center gap-2">
                  <Layers className="w-4 h-4 text-blue-600 shrink-0" />
                  <span>مطابقة الإجابات المتشابهة مفاهيمياً</span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  يجمع المشاركات التي تعبّر عن نفس الفكرة أو العائق الفكري حتى مع اختلاف الألفاظ لبناء مجموعات نقاش متقاربة.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="عتبة التشابه المفاهيمي"
                  value={clusterThreshold}
                  onChange={(e) => setClusterThreshold(Number(e.target.value))}
                  className="min-h-[44px] px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs font-bold text-slate-800"
                >
                  <option value={0.7}>عتبة تشابه 70%</option>
                  <option value={0.76}>عتبة تشابه 76%</option>
                  <option value={0.82}>عتبة تشابه 82%</option>
                </select>
                <button
                  type="button"
                  onClick={handleClusterResponses}
                  disabled={isClustering}
                  className="min-h-[44px] px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white rounded-xl text-xs font-extrabold inline-flex items-center justify-center gap-2 cursor-pointer shrink-0 transition"
                >
                  {isClustering ? <Loader2 className="w-4 h-4 animate-spin" /> : <Layers className="w-4 h-4" />}
                  <span>تجميع المتشابهات</span>
                </button>
              </div>
            </div>

            {clusterError && (
              <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{clusterError}</span>
              </div>
            )}

            {hasClustered && clusters.length === 0 && !isClustering && (
              <p className="text-xs text-slate-500 bg-slate-50 border border-dashed border-slate-300 rounded-xl p-5 text-center">
                لم تظهر مجموعات متطابقة عند عتبة التشابه المختارة. جرّب خفض العتبة إلى 70%.
              </p>
            )}

            {clusters.length > 0 && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {clusters.map((cluster, idx) => (
                  <div key={cluster.clusterId} className="p-4 bg-slate-50 border border-slate-200 rounded-2xl space-y-2.5">
                    <div className="flex items-center justify-between text-xs font-black text-slate-900">
                      <span>مجموعة مفاهيمية #{idx + 1}</span>
                      <span className="font-mono tabular-nums text-blue-700">
                        {cluster.items.length} مشاركات · تشابه {cluster.averageSimilarityPercent}%
                      </span>
                    </div>
                    <div className="space-y-2 pt-2 border-t border-slate-200">
                      {cluster.items.map((m) => (
                        <div key={m.id} className="text-xs text-slate-700">
                          <span className="font-bold text-slate-900">{m.label}: </span>
                          <span className="line-clamp-2">{m.excerpt}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ==================== TAB 3: SESSION-ONLY DOCUMENT ANALYSIS (gemini-helium) ==================== */}
      {activeSubTab === 'documents' && (
        <div className="space-y-5">
          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-700 flex items-start gap-2">
            <FileText className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
            <span>
              <strong>تحليل فوري داخل الجلسة فقط:</strong> تُعالج ملفات PDF و Word و Excel و PowerPoint (حتى 10 ميغابايت) دون تخزين دائم في قاعدة البيانات.
            </span>
          </div>

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingFile(true);
            }}
            onDragLeave={() => setIsDraggingFile(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDraggingFile(false);
              const file = e.dataTransfer.files?.[0];
              if (file) readFileForSession(file);
            }}
            className={`border-2 border-dashed rounded-2xl p-6 text-center transition ${
              isDraggingFile ? 'border-indigo-500 bg-indigo-50/50' : 'border-slate-300 bg-slate-50/60'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,.docx,.xlsx,.pptx"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) readFileForSession(file);
                e.target.value = '';
              }}
            />

            {selectedFile ? (
              <div className="flex flex-col sm:flex-row items-center justify-between gap-3 text-right">
                <div className="flex items-center gap-3 min-w-0">
                  {selectedFile.fileName.toLowerCase().endsWith('.xlsx') ? (
                    <FileSpreadsheet className="w-7 h-7 text-emerald-600 shrink-0" />
                  ) : (
                    <FileText className="w-7 h-7 text-indigo-600 shrink-0" />
                  )}
                  <div className="min-w-0">
                    <p className="text-xs font-black text-slate-900 truncate">{selectedFile.fileName}</p>
                    <p className="text-[11px] font-mono tabular-nums text-slate-500">
                      {formatBytesAr(selectedFile.sizeBytes)} · جاهز للتحليل الفوري
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="min-h-[40px] px-3 py-1.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-700 hover:bg-slate-100 cursor-pointer"
                  >
                    تغيير الملف
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedFile(null);
                      setDocResult(null);
                      setDocError(null);
                    }}
                    aria-label="إزالة الملف"
                    className="min-h-[40px] min-w-[40px] bg-white border border-slate-200 rounded-xl text-rose-600 hover:bg-rose-50 inline-flex items-center justify-center cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <Upload className="w-8 h-8 text-slate-400 mx-auto" />
                <p className="text-xs sm:text-sm font-black text-slate-800">
                  اسحب الوثيقة إلى هنا أو اخترها من جهازك
                </p>
                <p className="text-[11px] text-slate-500">الصيغ المدعومة: PDF · DOCX · XLSX · PPTX</p>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="min-h-[44px] px-4 py-2 bg-white border border-slate-300 hover:bg-slate-100 rounded-xl text-xs font-extrabold text-slate-800 cursor-pointer transition"
                >
                  اختيار ملف من الجهاز
                </button>
              </div>
            )}
          </div>

          {/* Preset tasks */}
          <div className="space-y-2">
            <p className="text-xs font-bold text-slate-700">مهام تحليل جاهزة:</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
              {DOC_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => {
                    setDocPrompt(preset.prompt);
                    setDocTaskLabel(preset.label);
                  }}
                  className={`min-h-[44px] px-3 py-2 rounded-xl text-xs font-bold border text-right cursor-pointer transition ${
                    docTaskLabel === preset.label
                      ? 'bg-indigo-50 border-indigo-300 text-indigo-900'
                      : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-bold text-slate-700">تعليمة التحليل للأستاذ</label>
            <textarea
              rows={3}
              value={docPrompt}
              onChange={(e) => {
                setDocPrompt(e.target.value);
                setDocTaskLabel('تحليل تربوي مخصص');
              }}
              className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs text-slate-800 focus:bg-white focus:outline-none focus:border-indigo-500 leading-relaxed"
            />
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleAnalyzeDocument}
              disabled={!selectedFile || isAnalyzingDoc}
              className="min-h-[44px] px-5 py-2 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white rounded-xl text-xs font-extrabold inline-flex items-center justify-center gap-2 cursor-pointer transition"
            >
              {isAnalyzingDoc ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
              <span>{isAnalyzingDoc ? 'جاري تحليل الوثيقة...' : 'تحليل الوثيقة الآن'}</span>
            </button>
          </div>

          {docError && (
            <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{docError}</span>
            </div>
          )}

          {docResult && (
            <div className="border border-slate-200 rounded-2xl p-4 sm:p-5 bg-slate-50 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-200 pb-3">
                <div>
                  <h4 className="text-sm font-black text-slate-900">{docResult.taskLabel}</h4>
                  <p className="text-[11px] text-slate-500">
                    {docResult.fileName} · {formatBytesAr(docResult.sizeBytes)} · غير مخزّن دائماً
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => copyText(docResult.analysisText)}
                    className="min-h-[40px] px-3 py-1.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-700 hover:bg-slate-100 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>نسخ</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => window.print()}
                    className="min-h-[40px] px-3 py-1.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-700 hover:bg-slate-100 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>طباعة</span>
                  </button>
                </div>
              </div>
              <div className="text-xs sm:text-sm text-slate-800 leading-loose whitespace-pre-line">
                {docResult.analysisText}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ==================== TAB 4: GROUNDED WEB SEARCH (gemini-helium + google_search) ==================== */}
      {activeSubTab === 'webSearch' && (
        <div className="space-y-5">
          <div>
            <h3 className="text-sm sm:text-base font-black text-slate-900 flex items-center gap-2">
              <Globe className="w-4 h-4 text-blue-600 shrink-0" />
              <span>البحث التربوي المدعوم بمصادر الويب الموثقة</span>
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              يسترجع معطيات حديثة من الويب حول ديدكتيك الفلسفة والمناهج، مع إرفاق روابط المصادر القابلة للنقر.
            </p>
          </div>

          <form onSubmit={(e) => handleWebSearch(e)} className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={webQuery}
              onChange={(e) => setWebQuery(e.target.value)}
              placeholder="اطرح سؤالاً بيداغوجياً أو ابحث عن مستجدات تدريس الفلسفة..."
              className="flex-1 min-h-[44px] px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs font-semibold text-slate-900 focus:bg-white focus:outline-none focus:border-blue-500"
            />
            <button
              type="submit"
              disabled={isSearchingWeb}
              className="min-h-[44px] px-5 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white rounded-xl text-xs font-extrabold inline-flex items-center justify-center gap-2 cursor-pointer shrink-0 transition"
            >
              {isSearchingWeb ? <Loader2 className="w-4 h-4 animate-spin" /> : <Globe className="w-4 h-4" />}
              <span>{isSearchingWeb ? 'جاري البحث...' : 'بحث موثق'}</span>
            </button>
          </form>

          <div className="flex flex-wrap gap-2">
            {WEB_SEARCH_SUGGESTIONS.map((s, i) => (
              <button
                key={i}
                type="button"
                onClick={() => handleWebSearch(undefined, s)}
                disabled={isSearchingWeb}
                className="min-h-[40px] px-3 py-1.5 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-xl text-[11px] font-bold text-slate-700 cursor-pointer transition text-right"
              >
                {s}
              </button>
            ))}
          </div>

          {webError && (
            <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{webError}</span>
            </div>
          )}

          {webAnswer && (
            <div className="border border-slate-200 rounded-2xl p-4 sm:p-5 bg-slate-50 space-y-4">
              <div className="flex items-center justify-between gap-2 border-b border-slate-200 pb-2.5">
                <span className="text-xs font-black text-slate-900">خلاصة البحث الموثق</span>
                <button
                  type="button"
                  onClick={() => copyText(webAnswer.text)}
                  className="min-h-[36px] px-3 py-1 bg-white border border-slate-200 rounded-lg text-xs font-bold text-slate-700 hover:bg-slate-100 inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>نسخ</span>
                </button>
              </div>

              <div className="text-xs sm:text-sm text-slate-800 leading-loose whitespace-pre-line">
                {webAnswer.text}
              </div>

              {webAnswer.sources.length > 0 && (
                <div className="pt-3 border-t border-slate-200 space-y-2">
                  <p className="text-[11px] font-black text-slate-700">المصادر الموثقة:</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {webAnswer.sources.map((src, idx) => (
                      <a
                        key={`${src.url}-${idx}`}
                        href={src.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="min-h-[42px] px-3 py-2 bg-white hover:bg-blue-50 border border-slate-200 hover:border-blue-300 rounded-xl text-xs font-bold text-blue-800 inline-flex items-center justify-between gap-2 transition"
                      >
                        <span className="truncate">{src.title || src.url}</span>
                        <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                      </a>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
};

export default TeacherAiLabPanel;
