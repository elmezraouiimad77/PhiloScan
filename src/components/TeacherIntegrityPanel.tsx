/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Download,
  Eye,
  FileSpreadsheet,
  Filter,
  Info,
  Printer,
  Search,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  Users,
} from 'lucide-react';
import type {
  DiagnosticSession,
  StudentSubmission,
  ViolationCategory,
  ViolationEventRecord,
} from '../types';
import {
  BROWSER_LIMITATIONS_DISCLOSURE_AR,
  NON_PUNITIVE_POLICY_NOTICE_AR,
  buildIntegrityCsvReport,
  computeIntegrityAnalytics,
  getReviewStatusLabelAr,
  getViolationCategoryLabelAr,
  getViolationStatusLabelAr,
  getViolationTypeLabelAr,
  type StudentIntegrityProfile,
} from '../lib/answerIntegrity';

interface TeacherIntegrityPanelProps {
  sessions: DiagnosticSession[];
  selectedSessionId: string;
  onSelectSessionId?: (sessionId: string) => void;
  submissions: StudentSubmission[];
  violationEvents: ViolationEventRecord[];
  liveProctoringData?: any;
  onInspectStudentSubmission?: (submission: StudentSubmission) => void;
  onInspectTimelineProfile: (profile: StudentIntegrityProfile) => void;
  onPrintCohortReport?: () => void;
}

type ReviewFilter = 'all' | 'needs_review' | 'observed' | 'clean';
type CategoryFilter = 'all' | ViolationCategory;
type ViewMode = 'students' | 'events';

export const TeacherIntegrityPanel: React.FC<TeacherIntegrityPanelProps> = ({
  sessions,
  selectedSessionId,
  onSelectSessionId,
  submissions,
  violationEvents,
  liveProctoringData,
  onInspectStudentSubmission,
  onInspectTimelineProfile,
  onPrintCohortReport,
}) => {
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [viewMode, setViewMode] = useState<ViewMode>('students');

  const participatingOverride = useMemo(() => {
    if (!liveProctoringData || typeof liveProctoringData !== 'object') return 0;
    const liveStudentsCount = Object.keys(liveProctoringData.students || {}).length;
    const connected = Number(liveProctoringData.connectedStudentsCount || 0);
    return Math.max(liveStudentsCount, connected);
  }, [liveProctoringData]);

  const analytics = useMemo(
    () =>
      computeIntegrityAnalytics(submissions, violationEvents, {
        sessionId: selectedSessionId,
        participatingCountOverride: participatingOverride,
      }),
    [submissions, violationEvents, selectedSessionId, participatingOverride]
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredStudents = useMemo(() => {
    return analytics.students.filter((st) => {
      if (reviewFilter !== 'all' && st.reviewStatus !== reviewFilter) return false;
      if (categoryFilter !== 'all' && (st.byCategory[categoryFilter] || 0) === 0) return false;
      if (normalizedQuery) {
        const matchesName = st.studentName.toLowerCase().includes(normalizedQuery);
        const matchesSession = st.sessionId.toLowerCase().includes(normalizedQuery);
        if (!matchesName && !matchesSession) return false;
      }
      return true;
    });
  }, [analytics.students, reviewFilter, categoryFilter, normalizedQuery]);

  const filteredEvents = useMemo(() => {
    return analytics.allEvents.filter((ev) => {
      if (categoryFilter !== 'all' && ev.category !== categoryFilter) return false;
      if (reviewFilter === 'needs_review' && ev.status !== 'needs_review') return false;
      if (normalizedQuery) {
        const matchesName = ev.studentName.toLowerCase().includes(normalizedQuery);
        const matchesSummary = String(ev.summary || '').toLowerCase().includes(normalizedQuery);
        if (!matchesName && !matchesSummary) return false;
      }
      return true;
    });
  }, [analytics.allEvents, categoryFilter, reviewFilter, normalizedQuery]);

  const submissionById = useMemo(() => {
    const map = new Map<string, StudentSubmission>();
    for (const sub of submissions) {
      map.set(sub.id, sub);
    }
    return map;
  }, [submissions]);

  const handleExportCsv = () => {
    const csv = buildIntegrityCsvReport(analytics);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `PhiloScan_Integrity_${selectedSessionId || 'ALL'}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleExportJson = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      sessionId: selectedSessionId,
      advisoryNotice: NON_PUNITIVE_POLICY_NOTICE_AR,
      browserTechnicalDisclosure: BROWSER_LIMITATIONS_DISCLOSURE_AR,
      summary: {
        participatingStudentsCount: analytics.participatingStudentsCount,
        submissionsCount: analytics.submissionsCount,
        studentsZeroEventsCount: analytics.studentsZeroEventsCount,
        studentsWithEventsCount: analytics.studentsWithEventsCount,
        needsReviewStudentsCount: analytics.needsReviewStudentsCount,
        totalEventsCount: analytics.totalEventsCount,
        blockedPasteCount: analytics.blockedPasteCount,
        focusLeaveCount: analytics.focusLeaveCount,
        pctPasteOfTotalEvents: analytics.pctPasteOfTotalEvents,
        avgEventsPerStudent: analytics.avgEventsPerStudent,
        breakdownByCategory: analytics.breakdownByCategory,
        breakdownByType: analytics.breakdownByType,
      },
      students: analytics.students,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `PhiloScan_Integrity_${selectedSessionId || 'ALL'}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const renderReviewBadge = (status: StudentIntegrityProfile['reviewStatus']) => {
    if (status === 'needs_review') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-bold text-amber-800 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-md whitespace-nowrap">
          <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
          <span>{getReviewStatusLabelAr(status)}</span>
        </span>
      );
    }
    if (status === 'observed') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-bold text-sky-800 bg-sky-50 border border-sky-200 px-2.5 py-1 rounded-md whitespace-nowrap">
          <Eye className="w-3.5 h-3.5 text-sky-600 shrink-0" />
          <span>{getReviewStatusLabelAr(status)}</span>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded-md whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
        <span>{getReviewStatusLabelAr(status)}</span>
      </span>
    );
  };

  const renderEventStatusBadge = (status: 'blocked' | 'observed' | 'needs_review') => {
    if (status === 'blocked') {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-bold text-rose-800 bg-rose-50 border border-rose-200 px-2 py-0.5 rounded-md whitespace-nowrap">
          <ShieldAlert className="w-3 h-3 text-rose-600 shrink-0" />
          <span>{getViolationStatusLabelAr(status)}</span>
        </span>
      );
    }
    if (status === 'needs_review') {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-bold text-amber-800 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-md whitespace-nowrap">
          <AlertTriangle className="w-3 h-3 text-amber-600 shrink-0" />
          <span>{getViolationStatusLabelAr(status)}</span>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-700 bg-slate-100 border border-slate-200 px-2 py-0.5 rounded-md whitespace-nowrap">
        <Eye className="w-3 h-3 text-slate-600 shrink-0" />
        <span>{getViolationStatusLabelAr(status)}</span>
      </span>
    );
  };

  const categoryRows: Array<{ key: ViolationCategory; count: number; tone: string }> = [
    { key: 'paste', count: analytics.breakdownByCategory.paste || 0, tone: 'bg-rose-600' },
    { key: 'focus', count: analytics.breakdownByCategory.focus || 0, tone: 'bg-amber-600' },
    { key: 'shortcut', count: analytics.breakdownByCategory.shortcut || 0, tone: 'bg-indigo-600' },
    { key: 'environment', count: analytics.breakdownByCategory.environment || 0, tone: 'bg-slate-600' },
  ];

  const topTypes = useMemo(() => {
    return Object.entries(analytics.breakdownByType)
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .slice(0, 6);
  }, [analytics.breakdownByType]);

  return (
    <section
      className="bg-white border border-slate-200 rounded-2xl p-5 sm:p-6 space-y-6 text-right font-sans"
      dir="rtl"
      aria-label="تحليلات النزاهة البيداغوجية ومنع اللصق"
    >
      {/* Header + Export Controls */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-emerald-700 shrink-0" />
            <h3 className="text-base sm:text-lg font-black text-slate-900">
              لوحة النزاهة البيداغوجية ومنع اللصق
            </h3>
          </div>
          <p className="text-xs text-slate-500">
            تغطي محاولات اللصق في جميع الجلسات (العادية والمراقبة) مع فصل دقيق بين أعداد التلاميذ وإجمالي الأحداث.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {onSelectSessionId && sessions.length > 0 && (
            <select
              value={selectedSessionId}
              onChange={(e) => onSelectSessionId(e.target.value)}
              aria-label="تحديد الجلسة لتحليلات النزاهة"
              className="min-h-[38px] bg-slate-50 border border-slate-200 rounded-xl px-3 py-1.5 text-xs font-bold text-slate-800 focus:outline-none focus:border-slate-400"
            >
              <option value="all">جميع الجلسات</option>
              {sessions.map((s) => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.title} ({s.sessionId})
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            onClick={handleExportCsv}
            className="min-h-[38px] px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-200 text-slate-800 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap shrink-0"
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
            <span>تصدير CSV</span>
          </button>

          <button
            type="button"
            onClick={handleExportJson}
            className="min-h-[38px] px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-200 text-slate-800 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5 text-slate-700 shrink-0" />
            <span>تصدير JSON</span>
          </button>

          {onPrintCohortReport && (
            <button
              type="button"
              onClick={onPrintCohortReport}
              className="min-h-[38px] px-3.5 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap shrink-0"
            >
              <Printer className="w-3.5 h-3.5 shrink-0" />
              <span>طباعة تقرير النزاهة</span>
            </button>
          )}
        </div>
      </div>

      {/* Pedagogical Non-Punitive Notice & Technical Disclosure */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-xs">
        <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 flex items-start gap-2.5">
          <Info className="w-4 h-4 text-slate-700 shrink-0 mt-0.5" />
          <p className="text-slate-700 leading-relaxed">{NON_PUNITIVE_POLICY_NOTICE_AR}</p>
        </div>
        <div className="bg-amber-50/60 border border-amber-200 rounded-xl p-3.5 flex items-start gap-2.5">
          <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
          <p className="text-amber-900 leading-relaxed">{BROWSER_LIMITATIONS_DISCLOSURE_AR}</p>
        </div>
      </div>

      {/* KPIs Strip — Strict Separation: Unique Students vs Total Events */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-xs font-black text-slate-600 uppercase tracking-wide">
            أولاً: مؤشرات التلاميذ الفريدين (Unique Students)
          </h4>
          <span className="text-[11px] text-slate-500 font-mono tabular-nums">
            إجمالي المشاركات المسلمة: {analytics.submissionsCount}
          </span>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-1">
            <span className="text-[11px] font-bold text-slate-500 flex items-center gap-1.5">
              <Users className="w-3.5 h-3.5 text-slate-600 shrink-0" />
              <span>التلاميذ المشاركون</span>
            </span>
            <p className="text-2xl font-black text-slate-900 font-mono tabular-nums">
              {analytics.participatingStudentsCount}
            </p>
            <p className="text-[11px] text-slate-500 font-mono tabular-nums">
              {analytics.submissionsCount} إرسال موثق
            </p>
          </div>

          <div className="bg-emerald-50/50 border border-emerald-200 rounded-xl p-3.5 space-y-1">
            <span className="text-[11px] font-bold text-emerald-800 flex items-center gap-1.5">
              <UserCheck className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
              <span>سجل نظيف (0 أحداث)</span>
            </span>
            <p className="text-2xl font-black text-emerald-900 font-mono tabular-nums">
              {analytics.studentsZeroEventsCount}
            </p>
            <p className="text-[11px] text-emerald-700 font-mono tabular-nums">
              {analytics.pctStudentsZeroEvents}% من المشاركين
            </p>
          </div>

          <div className="bg-sky-50/50 border border-sky-200 rounded-xl p-3.5 space-y-1">
            <span className="text-[11px] font-bold text-sky-900 flex items-center gap-1.5">
              <Eye className="w-3.5 h-3.5 text-sky-700 shrink-0" />
              <span>تلاميذ لديهم أحداث</span>
            </span>
            <p className="text-2xl font-black text-sky-950 font-mono tabular-nums">
              {analytics.studentsWithEventsCount}
            </p>
            <p className="text-[11px] text-sky-700 font-mono tabular-nums">
              {analytics.pctStudentsWithEvents}% من المشاركين
            </p>
          </div>

          <div className="bg-amber-50/60 border border-amber-200 rounded-xl p-3.5 space-y-1">
            <span className="text-[11px] font-bold text-amber-900 flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0" />
              <span>تحتاج مراجعة تربوية</span>
            </span>
            <p className="text-2xl font-black text-amber-950 font-mono tabular-nums">
              {analytics.needsReviewStudentsCount}
            </p>
            <p className="text-[11px] text-amber-800">
              عند تكرار اللصق أو الأحداث
            </p>
          </div>
        </div>

        <div className="pt-2">
          <h4 className="text-xs font-black text-slate-600 uppercase tracking-wide mb-2.5">
            ثانياً: مؤشرات الأحداث المسجلة (Total Events — مفصولة عن عدد التلاميذ)
          </h4>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="bg-white border border-slate-200 rounded-xl p-3.5 space-y-1">
              <span className="text-[11px] font-bold text-slate-500">إجمالي الأحداث</span>
              <p className="text-2xl font-black text-slate-900 font-mono tabular-nums">
                {analytics.totalEventsCount}
              </p>
              <p className="text-[11px] text-slate-500">أحداث مزالة التكرار</p>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-3.5 space-y-1">
              <span className="text-[11px] font-bold text-rose-700">محاولات اللصق الممنوعة</span>
              <p className="text-2xl font-black text-rose-800 font-mono tabular-nums">
                {analytics.blockedPasteCount}
              </p>
              <p className="text-[11px] text-slate-500 font-mono tabular-nums">
                {analytics.pctPasteOfTotalEvents}% من إجمالي الأحداث
              </p>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-3.5 space-y-1">
              <span className="text-[11px] font-bold text-amber-700">أحداث التركيز والتبويب</span>
              <p className="text-2xl font-black text-slate-900 font-mono tabular-nums">
                {analytics.focusLeaveCount}
              </p>
              <p className="text-[11px] text-slate-500">تشتت أو خروج من النافذة</p>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-3.5 space-y-1">
              <span className="text-[11px] font-bold text-slate-500">متوسط الأحداث / تلميذ</span>
              <p className="text-2xl font-black text-slate-900 font-mono tabular-nums">
                {analytics.avgEventsPerStudent}
              </p>
              <p className="text-[11px] text-slate-500">حدث لكل مشارك</p>
            </div>
          </div>
        </div>
      </div>

      {/* Category & Event-Type Breakdown */}
      {analytics.totalEventsCount > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-1">
          <div className="bg-slate-50/70 border border-slate-200 rounded-xl p-4 space-y-3">
            <h4 className="text-xs font-black text-slate-800">التوزيع حسب فئة الحدث</h4>
            <div className="space-y-2.5">
              {categoryRows.map((row) => {
                const pct =
                  analytics.totalEventsCount > 0
                    ? Math.round((row.count / analytics.totalEventsCount) * 100)
                    : 0;
                return (
                  <div key={row.key} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold text-slate-700">
                        {getViolationCategoryLabelAr(row.key)}
                      </span>
                      <span className="font-mono tabular-nums text-slate-600 font-bold">
                        {row.count} ({pct}%)
                      </span>
                    </div>
                    <div className="h-1.5 bg-slate-200 rounded-full overflow-hidden">
                      <div
                        className={`h-full ${row.tone} rounded-full transition-all`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="bg-slate-50/70 border border-slate-200 rounded-xl p-4 space-y-3">
            <h4 className="text-xs font-black text-slate-800">أكثر أنواع الأحداث تسجيلاً</h4>
            <div className="divide-y divide-slate-200">
              {topTypes.map(([typeKey, count]) => (
                <div key={typeKey} className="py-2 first:pt-0 last:pb-0 flex items-center justify-between text-xs gap-2">
                  <span className="text-slate-700 font-semibold truncate">
                    {getViolationTypeLabelAr(typeKey)}
                  </span>
                  <span className="font-mono tabular-nums font-bold text-slate-900 shrink-0">
                    {count}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Filter Bar + View Switcher */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pt-2 border-t border-slate-200">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex bg-slate-100 p-1 rounded-xl border border-slate-200">
            {(
              [
                { id: 'all', label: 'الكل' },
                { id: 'needs_review', label: 'تحتاج مراجعة' },
                { id: 'observed', label: 'مرصودة' },
                { id: 'clean', label: 'سجل نظيف' },
              ] as Array<{ id: ReviewFilter; label: string }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setReviewFilter(tab.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer whitespace-nowrap ${
                  reviewFilter === tab.id
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="inline-flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-xl px-2.5 py-1">
            <Filter className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value as CategoryFilter)}
              aria-label="تصفية حسب الفئة"
              className="bg-transparent text-xs font-bold text-slate-700 focus:outline-none py-1"
            >
              <option value="all">كل الفئات</option>
              <option value="paste">منع اللصق والإفلات</option>
              <option value="focus">التركيز والتبويب</option>
              <option value="shortcut">اختصارات محظورة</option>
              <option value="environment">سياق الجلسة</option>
            </select>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 sm:w-56">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="بحث باسم التلميذ أو الجلسة..."
              className="w-full min-h-[38px] bg-slate-50 border border-slate-200 rounded-xl pr-8 pl-3 py-1.5 text-xs text-slate-800 placeholder-slate-400 focus:outline-none focus:border-slate-400"
            />
          </div>

          <div className="inline-flex bg-slate-100 p-1 rounded-xl border border-slate-200">
            <button
              type="button"
              onClick={() => setViewMode('students')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer whitespace-nowrap ${
                viewMode === 'students'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              التلاميذ ({filteredStudents.length})
            </button>
            <button
              type="button"
              onClick={() => setViewMode('events')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer whitespace-nowrap ${
                viewMode === 'events'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              السجل الزمني ({filteredEvents.length})
            </button>
          </div>
        </div>
      </div>

      {/* Main Data View */}
      {viewMode === 'students' ? (
        filteredStudents.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded-xl">
            لا توجد سجلات مطابقة لمعايير التصفية الحالية.
          </div>
        ) : (
          <div className="overflow-x-auto border border-slate-200 rounded-xl">
            <table className="w-full text-right border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-extrabold">
                  <th className="py-3 px-4">التلميذ(ة)</th>
                  <th className="py-3 px-3">الجلسة</th>
                  <th className="py-3 px-3">التصنيف الاسترشادي</th>
                  <th className="py-3 px-3 text-center">لصق ممنوع</th>
                  <th className="py-3 px-3 text-center">التركيز</th>
                  <th className="py-3 px-3 text-center">إجمالي الأحداث</th>
                  <th className="py-3 px-3 text-center">مؤشر الانتباه</th>
                  <th className="py-3 px-4 text-left">التدقيق</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredStudents.map((st) => {
                  const linkedSub = st.submissionId ? submissionById.get(st.submissionId) : undefined;
                  return (
                    <tr key={st.studentKey} className="hover:bg-slate-50/70 transition">
                      <td className="py-3 px-4 font-bold text-slate-900">{st.studentName}</td>
                      <td className="py-3 px-3 font-mono text-slate-600">{st.sessionId}</td>
                      <td className="py-3 px-3">{renderReviewBadge(st.reviewStatus)}</td>
                      <td className="py-3 px-3 text-center font-mono tabular-nums font-bold text-rose-700">
                        {st.blockedPasteCount}
                      </td>
                      <td className="py-3 px-3 text-center font-mono tabular-nums font-bold text-amber-700">
                        {st.focusLeaveCount}
                      </td>
                      <td className="py-3 px-3 text-center font-mono tabular-nums font-bold text-slate-900">
                        {st.totalEvents}
                      </td>
                      <td className="py-3 px-3 text-center font-mono tabular-nums font-bold text-slate-700">
                        {st.reliabilityIndex}%
                      </td>
                      <td className="py-3 px-4 text-left">
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => onInspectTimelineProfile(st)}
                            className="px-2.5 py-1.5 bg-white hover:bg-slate-100 border border-slate-200 text-slate-800 rounded-lg text-[11px] font-bold inline-flex items-center gap-1 transition cursor-pointer whitespace-nowrap shrink-0"
                          >
                            <Clock className="w-3 h-3 shrink-0" />
                            <span>السجل الزمني</span>
                          </button>
                          {linkedSub && onInspectStudentSubmission && (
                            <button
                              type="button"
                              onClick={() => onInspectStudentSubmission(linkedSub)}
                              className="px-2.5 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-[11px] font-bold inline-flex items-center gap-1 transition cursor-pointer whitespace-nowrap shrink-0"
                            >
                              <ClipboardCheck className="w-3 h-3 shrink-0" />
                              <span>الدفتر</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      ) : filteredEvents.length === 0 ? (
        <div className="py-10 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded-xl">
          لا توجد أحداث زمنية مسجلة مطابقة للتصفية الحالية.
        </div>
      ) : (
        <div className="overflow-x-auto border border-slate-200 rounded-xl max-h-[420px] overflow-y-auto">
          <table className="w-full text-right border-collapse text-xs">
            <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-600 font-extrabold">
              <tr>
                <th className="py-2.5 px-4">الوقت</th>
                <th className="py-2.5 px-3">التلميذ(ة)</th>
                <th className="py-2.5 px-3">نوع الحدث</th>
                <th className="py-2.5 px-3">الحالة</th>
                <th className="py-2.5 px-3">التفصيل</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredEvents.slice(0, 120).map((ev, idx) => (
                <tr key={`${ev.eventId}_${idx}`} className="hover:bg-slate-50/70 transition">
                  <td className="py-2.5 px-4 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                    {ev.clientOccurredAt
                      ? new Date(ev.clientOccurredAt).toLocaleTimeString('ar-MA')
                      : '—'}
                  </td>
                  <td className="py-2.5 px-3 font-bold text-slate-900 whitespace-nowrap">
                    {ev.studentName}
                  </td>
                  <td className="py-2.5 px-3 font-semibold text-slate-800">
                    {getViolationTypeLabelAr(ev.type)}
                    {ev.fieldHint ? (
                      <span className="text-[10px] text-slate-400 font-mono mr-1.5">
                        ({ev.fieldHint})
                      </span>
                    ) : null}
                  </td>
                  <td className="py-2.5 px-3">{renderEventStatusBadge(ev.status)}</td>
                  <td className="py-2.5 px-3 text-slate-600">
                    {ev.summary}
                    {ev.count && ev.count > 1 ? (
                      <span className="mr-1.5 font-mono text-[11px] font-bold text-slate-500">
                        ×{ev.count}
                      </span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
};

export default TeacherIntegrityPanel;
