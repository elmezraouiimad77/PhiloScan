/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Download,
  MessageSquare,
  Printer,
  Users,
} from 'lucide-react';
import type { DiagnosticSession, StudentSubmission, ThinkingStyle } from '../types';
import {
  buildDepartmentSummaryTextAr,
  buildRepresentationGroups,
} from '../lib/classroomInsights';
import {
  selectSubmissionsForAggregation,
  type SubmissionVerificationMap,
} from '../lib/verifiedAnalytics';

interface ProfileGroupsPanelProps {
  sessions: DiagnosticSession[];
  submissions: StudentSubmission[];
  selectedSessionId: string;
  teacherName?: string;
  verificationMap?: SubmissionVerificationMap;
  isSimulationData?: boolean;
  onPrintSummary: () => void;
}

export const ProfileGroupsPanel: React.FC<ProfileGroupsPanelProps> = ({
  sessions,
  submissions,
  selectedSessionId,
  teacherName,
  verificationMap,
  isSimulationData = false,
  onPrintSummary,
}) => {
  const [expandedStyle, setExpandedStyle] = useState<ThinkingStyle | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<boolean>(false);

  const activeSession = useMemo(
    () =>
      selectedSessionId !== 'all'
        ? sessions.find((s) => s.sessionId === selectedSessionId) || null
        : null,
    [sessions, selectedSessionId]
  );

  const verificationOptions = useMemo(
    () => ({ verificationMap, isSimulationData }),
    [verificationMap, isSimulationData]
  );
  const { partition } = useMemo(
    () => selectSubmissionsForAggregation(submissions, verificationOptions),
    [submissions, verificationOptions]
  );
  const groups = useMemo(
    () => buildRepresentationGroups(submissions, verificationOptions),
    [submissions, verificationOptions]
  );
  const totalCount = partition.counts.verified;
  const receivedCount = partition.counts.received;

  const handleDownloadExecutiveSummary = () => {
    const content = buildDepartmentSummaryTextAr(
      activeSession,
      submissions,
      teacherName,
      verificationOptions
    );
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const codeSlug = activeSession?.sessionId || 'all-sessions';
    link.href = url;
    link.download = `philoscan-summary-${codeSlug}.txt`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    setDownloadNotice(true);
    setTimeout(() => setDownloadNotice(false), 2600);
  };

  return (
    <section
      dir="rtl"
      aria-label="تجميع التلاميذ حسب التمثلات الفلسفية"
      className="bg-white rounded-3xl border border-slate-200 p-4 sm:p-6 space-y-5 text-right font-sans"
    >
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-100 pb-4">
        <div className="space-y-1 min-w-0">
          <h3 className="text-base sm:text-lg font-extrabold text-slate-900 flex items-center gap-2">
            <Users className="w-5 h-5 text-indigo-600 shrink-0" />
            <span>مجموعات التلاميذ حسب التمثلات الفلسفية</span>
          </h3>
          <p className="text-xs text-slate-500 leading-relaxed">
            توزيع عملي لبناء فرق الحوار داخل القسم على أساس المشاركات المُتحقَّق منها فقط ({totalCount} من أصل {receivedCount} مستلمة). الأسماء مرئية للأستاذ فقط وتُحجب تماماً في وضع عرض القسم.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={totalCount === 0}
            onClick={handleDownloadExecutiveSummary}
            className="min-h-[44px] px-4 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 disabled:opacity-50 text-xs font-extrabold text-slate-800 inline-flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer transition"
          >
            <Download className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{downloadNotice ? 'تم تنزيل الملخص' : 'ملخص اجتماع الشعبة'}</span>
          </button>

          <button
            type="button"
            onClick={onPrintSummary}
            className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-extrabold inline-flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer transition"
          >
            <Printer className="w-4 h-4 shrink-0" />
            <span>طباعة التقرير الموحّد</span>
          </button>
        </div>
      </div>

      {totalCount === 0 ? (
        <div className="py-10 px-4 text-center rounded-2xl border border-dashed border-slate-200 bg-slate-50/70 space-y-1.5">
          <p className="text-sm font-extrabold text-slate-800">
            {receivedCount > 0 && !isSimulationData
              ? `تم استلام ${receivedCount} مشاركة — غير متاح لتشكيل المجموعات الموثوقة بعد`
              : 'لا توجد استجابات لتشكيل المجموعات بعد'}
          </p>
          <p className="text-xs text-slate-500">
            {receivedCount > 0 && !isSimulationData
              ? 'لا تُحتسَب المشاركات غير المُتحقَّق منها في تشكيل مجموعات التمثلات. تحقق من توقيع الخادم أولاً من التقرير التحليلي.'
              : 'بمجرد تسليم التلاميذ لإجاباتهم والتحقق منها، ستظهر المجموعات تلقائياً مع مقترحات فتح النقاش الصفي.'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {groups.map((group) => {
            const isExpanded = expandedStyle === group.style;
            return (
              <div
                key={group.style}
                className={`rounded-2xl border ${group.accentBorder} ${group.accentBg} p-4 sm:p-5 space-y-3 flex flex-col justify-between`}
              >
                <div className="space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className={`text-xs font-bold block ${group.accentText}`}>
                        {group.style}
                      </span>
                      <h4 className="text-sm sm:text-base font-black text-slate-900 mt-0.5">
                        {group.label}
                      </h4>
                    </div>
                    <div className="text-left shrink-0 font-mono tabular-nums">
                      <span className="text-lg font-black text-slate-900">{group.count}</span>
                      <span className="text-[11px] font-bold text-slate-500 block">
                        {group.percentage}%
                      </span>
                    </div>
                  </div>

                  <div className="w-full h-2 rounded-full bg-white/80 overflow-hidden border border-white">
                    <div
                      className="h-full rounded-full transition-all duration-300"
                      style={{ width: `${group.percentage}%`, backgroundColor: group.barColor }}
                    />
                  </div>

                  <div className="flex items-start gap-2 text-xs text-slate-700 leading-relaxed pt-1">
                    <MessageSquare className="w-3.5 h-3.5 text-slate-500 shrink-0 mt-0.5" />
                    <p>
                      <strong className="text-slate-900">سؤال الانطلاق:</strong> {group.openingPrompt}
                    </p>
                  </div>
                  <p className="text-[11px] text-slate-600 leading-relaxed">
                    <strong className="text-slate-800">نشاط مقترح:</strong> {group.suggestedActivity}
                  </p>
                </div>

                {group.count > 0 && (
                  <div className="pt-2 border-t border-black/5">
                    <button
                      type="button"
                      onClick={() => setExpandedStyle(isExpanded ? null : group.style)}
                      className="w-full min-h-[40px] flex items-center justify-between text-xs font-extrabold text-slate-800 hover:text-slate-950 cursor-pointer transition"
                      aria-expanded={isExpanded}
                    >
                      <span>
                        {isExpanded ? 'إخفاء قائمة المجموعة' : `عرض أعضاء المجموعة (${group.count})`}
                      </span>
                      {isExpanded ? (
                        <ChevronUp className="w-4 h-4 shrink-0" />
                      ) : (
                        <ChevronDown className="w-4 h-4 shrink-0" />
                      )}
                    </button>

                    {isExpanded && (
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {group.members.map((m) => (
                          <span
                            key={m.id}
                            className="inline-flex items-center gap-1.5 bg-white border border-slate-200 text-slate-800 rounded-lg px-2.5 py-1 text-xs font-bold"
                          >
                            <span>{m.name}</span>
                            <span className="font-mono tabular-nums text-[10px] text-slate-500">
                              {m.critical}%
                            </span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};

export default ProfileGroupsPanel;
