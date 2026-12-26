/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { createPortal } from 'react-dom';
import { DiagnosticSession, StudentSubmission, TeacherSession, ViolationEventRecord } from '../types';
import {
  NON_PUNITIVE_POLICY_NOTICE_AR,
  computeIntegrityAnalytics,
  getReviewStatusLabelAr,
  getViolationStatusLabelAr,
  getViolationTypeLabelAr,
} from '../lib/answerIntegrity';

import {
  UNAVAILABLE_METRIC_LABEL_AR,
  formatVerifiedMetric,
  getVerificationStatusLabelAr,
  resolveSubmissionVerificationStatus,
  selectSubmissionsForAggregation,
  type SubmissionVerificationMap,
} from '../lib/verifiedAnalytics';

interface PrintReportPortalProps {
  mode: 'student' | 'cohort' | null;
  student: StudentSubmission | null;
  submissions: StudentSubmission[];
  sessions: DiagnosticSession[];
  selectedSessionId: string;
  teacherSession: TeacherSession | null;
  violationEvents?: ViolationEventRecord[];
  verificationMap?: SubmissionVerificationMap;
  isSimulationData?: boolean;
}

export const PrintReportPortal: React.FC<PrintReportPortalProps> = ({
  mode,
  student,
  submissions,
  sessions,
  selectedSessionId,
  teacherSession,
  violationEvents = [],
  verificationMap,
  isSimulationData = false,
}) => {
  if (!mode || typeof document === 'undefined') return null;

  const studentIntegrity = student
    ? computeIntegrityAnalytics(
        [student],
        violationEvents.filter(
          (ev) =>
            (!student.sessionId || ev.sessionId === student.sessionId) &&
            (!student.studentAuthUid || ev.studentAuthUid === student.studentAuthUid)
        ),
        { sessionId: student.sessionId || 'all' }
      ).students[0]
    : undefined;

  const cohortIntegrity =
    mode === 'cohort'
      ? computeIntegrityAnalytics(submissions, violationEvents, {
          sessionId: selectedSessionId,
        })
      : null;

  const activeSession =
    selectedSessionId !== 'all'
      ? sessions.find((s) => s.sessionId === selectedSessionId) || null
      : null;

  const printDate = new Date().toLocaleString('ar-MA');

  const content = (
    <div
      className="philoscan-print-portal hidden print:block bg-white text-slate-900 p-6 text-right font-sans"
      dir="rtl"
    >
      {/* Institutional Header */}
      <div className="border-b-2 border-slate-900 pb-4 mb-6 flex justify-between items-start gap-4">
        <div>
          <p className="text-[11px] font-bold text-slate-500 uppercase tracking-wide">
            المملكة المغربية — منصة فِيلوسكان للتشخيص الفلسفي الذكي (PhiloScan)
          </p>
          <h1 className="text-2xl font-black text-slate-900 mt-1">
            {mode === 'student'
              ? `التقرير التشخيصي الفردي: ${student?.studentName || ''}`
              : activeSession
              ? `التقرير التحليلي للفصل: ${activeSession.title}`
              : 'التقرير التحليلي العام لجميع الفصول الدراسية'}
          </h1>
          <p className="text-xs text-slate-600 mt-1">
            الأستاذ الموجه: <strong>{teacherSession?.fullName || '—'}</strong> · المؤسسة:{' '}
            <strong>{activeSession?.institution || teacherSession?.school || '—'}</strong> · الأكاديمية:{' '}
            <strong>{teacherSession?.regionalAcademy || '—'}</strong>
          </p>
        </div>
        <div className="text-left text-xs text-slate-600 shrink-0 tabular-nums">
          <p>تاريخ الإصدار: {printDate}</p>
          {mode === 'student' && student?.deliveryReceiptId && (
            <p className="font-mono font-bold text-slate-900 mt-1">
              رقم الإيصال: {student.deliveryReceiptId}
            </p>
          )}
          {mode === 'cohort' && (
            <p className="font-bold text-slate-900 mt-1">
              رمز الجلسة: {activeSession ? activeSession.sessionId : 'جميع الجلسات'}
            </p>
          )}
        </div>
      </div>

      {mode === 'student' && student && (
        <div className="space-y-6">
          {/* Student Overview Strip */}
          <div className="grid grid-cols-4 gap-3 border border-slate-300 rounded-xl p-4 bg-slate-50">
            <div>
              <span className="text-[11px] text-slate-500 block">التصنيف المعتمد</span>
              <strong className="text-sm font-black text-slate-900">
                {student.overriddenClassification || student.analysis?.classification || '—'}
              </strong>
            </div>
            <div>
              <span className="text-[11px] text-slate-500 block">الفصل والمستوى</span>
              <strong className="text-sm font-bold text-slate-900">
                {student.level || '—'} · قسم {student.classNumber || student.class || '—'}
              </strong>
            </div>
            <div>
              <span className="text-[11px] text-slate-500 block">مؤشر المصداقية</span>
              <strong className="text-sm font-black font-mono tabular-nums text-slate-900">
                {Math.round(student.analysis?.credibilityAssessment?.overallScore ?? student.reliabilityIndex ?? 100)}%{' '}
                ({student.analysis?.credibilityAssessment?.verdict || 'موثوقة'})
              </strong>
            </div>
            <div>
              <span className="text-[11px] text-slate-500 block">تاريخ الإرسال</span>
              <strong className="text-xs font-mono tabular-nums text-slate-800">
                {new Date(student.submittedAt).toLocaleString('ar-MA')}
              </strong>
            </div>
          </div>

          {/* 4 Metrics */}
          <div className="grid grid-cols-4 gap-3 tabular-nums">
            <div className="border border-slate-200 rounded-lg p-3">
              <span className="text-xs text-slate-500 block">التفكير النقدي</span>
              <span className="text-lg font-black font-mono">
                {Math.round(student.analysis?.metrics?.criticalThinking || 0)}%
              </span>
            </div>
            <div className="border border-slate-200 rounded-lg p-3">
              <span className="text-xs text-slate-500 block">الفضول المعرفي</span>
              <span className="text-lg font-black font-mono">
                {Math.round(student.analysis?.metrics?.cognitiveCuriosity || 0)}%
              </span>
            </div>
            <div className="border border-slate-200 rounded-lg p-3">
              <span className="text-xs text-slate-500 block">الخوف المعرفي</span>
              <span className="text-lg font-black font-mono">
                {Math.round(student.analysis?.metrics?.cognitiveFear || 0)}%
              </span>
            </div>
            <div className="border border-slate-200 rounded-lg p-3">
              <span className="text-xs text-slate-500 block">التفكير السطحي</span>
              <span className="text-lg font-black font-mono">
                {Math.round(student.analysis?.metrics?.shallowThinking || 0)}%
              </span>
            </div>
          </div>

          {/* Pedagogical Explanation */}
          <div className="border border-slate-300 rounded-xl p-4 space-y-2">
            <h2 className="text-sm font-black text-slate-900">الخلاصة التربوية التشخيصية</h2>
            <p className="text-xs leading-relaxed text-slate-700">{student.analysis?.explanation}</p>
          </div>

          {/* Contradictions & Obstacles */}
          {((student.analysis?.contradictions && student.analysis.contradictions.length > 0) ||
            (student.analysis?.cognitiveObstacles && student.analysis.cognitiveObstacles.length > 0)) && (
            <div className="grid grid-cols-2 gap-4">
              <div className="border border-slate-300 rounded-xl p-4 space-y-2">
                <h2 className="text-sm font-black text-slate-900">التناقضات الدلالية المرصودة</h2>
                {student.analysis?.contradictions && student.analysis.contradictions.length > 0 ? (
                  <ul className="space-y-2 text-xs text-slate-700">
                    {student.analysis.contradictions.map((c, idx) => (
                      <li key={idx} className="border-r-2 border-amber-500 pr-2">
                        <strong className="block">{c.pairLabel} ({c.severity})</strong>
                        <span>{c.description}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-slate-500">لم تُرصد تناقضات جوهرية في إجابات التلميذ.</p>
                )}
              </div>

              <div className="border border-slate-300 rounded-xl p-4 space-y-2">
                <h2 className="text-sm font-black text-slate-900">العوائق المعرفية المصنفة</h2>
                {student.analysis?.cognitiveObstacles && student.analysis.cognitiveObstacles.length > 0 ? (
                  <ul className="space-y-2 text-xs text-slate-700">
                    {student.analysis.cognitiveObstacles.map((obs, idx) => (
                      <li key={idx} className="border-r-2 border-rose-500 pr-2">
                        <strong className="block">
                          {obs.title} [{obs.category}]
                        </strong>
                        <span>{obs.intervention}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-slate-500">لا توجد عوائق معرفية مسجلة.</p>
                )}
              </div>
            </div>
          )}

          {/* Question-by-question breakdown */}
          {student.analysis?.questionBreakdown && student.analysis.questionBreakdown.length > 0 && (
            <div className="space-y-2">
              <h2 className="text-sm font-black text-slate-900">التفكيك الدقيق لكل سؤال</h2>
              <table className="w-full border-collapse border border-slate-300 text-xs">
                <thead>
                  <tr className="bg-slate-100">
                    <th className="border border-slate-300 p-2 text-right">السؤال / المحور</th>
                    <th className="border border-slate-300 p-2 text-right">جواب التلميذ</th>
                    <th className="border border-slate-300 p-2 text-center">العمق</th>
                    <th className="border border-slate-300 p-2 text-right">القراءة الديدكتيكية</th>
                  </tr>
                </thead>
                <tbody>
                  {student.analysis.questionBreakdown.map((qb, i) => (
                    <tr key={i}>
                      <td className="border border-slate-300 p-2 font-bold">{qb.questionLabel}</td>
                      <td className="border border-slate-300 p-2">{qb.answerText}</td>
                      <td className="border border-slate-300 p-2 text-center font-mono tabular-nums">
                        {Math.round(qb.depthScore)}%
                      </td>
                      <td className="border border-slate-300 p-2">{qb.semanticNote}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Remedial Plan */}
          {student.analysis?.remedialPlan && student.analysis.remedialPlan.length > 0 && (
            <div className="border border-slate-300 rounded-xl p-4 space-y-2">
              <h2 className="text-sm font-black text-slate-900">خطة التدخل العلاجي الفردية</h2>
              <div className="space-y-2">
                {student.analysis.remedialPlan.map((step, i) => (
                  <div key={i} className="text-xs border-b border-slate-200 last:border-b-0 pb-2 last:pb-0">
                    <strong className="block text-slate-900">{step.phase}</strong>
                    <p className="text-slate-700 mt-0.5">{step.action}</p>
                    <p className="text-slate-500 text-[11px]">الهدف البيداغوجي: {step.objective}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {student.teacherNotes && (
            <div className="border border-slate-300 rounded-xl p-4 bg-slate-50">
              <h2 className="text-sm font-black text-slate-900 mb-1">ملاحظات الأستاذ الموجه</h2>
              <p className="text-xs text-slate-700 whitespace-pre-line">{student.teacherNotes}</p>
            </div>
          )}

          {/* Student Integrity Timeline Section (Non-Punitive) */}
          {studentIntegrity && (
            <div className="border border-slate-300 rounded-xl p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2">
                <h2 className="text-sm font-black text-slate-900">تقرير النزاهة ومنع اللصق (استرشادي)</h2>
                <span className="text-xs font-bold text-slate-800 border border-slate-300 rounded px-2 py-0.5">
                  الحالة: {getReviewStatusLabelAr(studentIntegrity.reviewStatus)}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-3 text-xs tabular-nums">
                <div className="border border-slate-200 rounded-lg p-2">
                  <span className="text-slate-500 block">إجمالي الأحداث</span>
                  <strong className="font-mono">{studentIntegrity.totalEvents}</strong>
                </div>
                <div className="border border-slate-200 rounded-lg p-2">
                  <span className="text-slate-500 block">محاولات لصق ممنوعة</span>
                  <strong className="font-mono">{studentIntegrity.blockedPasteCount}</strong>
                </div>
                <div className="border border-slate-200 rounded-lg p-2">
                  <span className="text-slate-500 block">أحداث التركيز والتبويب</span>
                  <strong className="font-mono">{studentIntegrity.focusLeaveCount}</strong>
                </div>
              </div>
              {studentIntegrity.timeline.length > 0 ? (
                <table className="w-full border-collapse border border-slate-300 text-xs">
                  <thead>
                    <tr className="bg-slate-100">
                      <th className="border border-slate-300 p-1.5 text-right">الوقت</th>
                      <th className="border border-slate-300 p-1.5 text-right">الحدث</th>
                      <th className="border border-slate-300 p-1.5 text-center">الحالة</th>
                    </tr>
                  </thead>
                  <tbody>
                    {studentIntegrity.timeline.slice(0, 30).map((ev, idx) => (
                      <tr key={idx}>
                        <td className="border border-slate-300 p-1.5 font-mono tabular-nums">
                          {ev.clientOccurredAt ? new Date(ev.clientOccurredAt).toLocaleTimeString('ar-MA') : '—'}
                        </td>
                        <td className="border border-slate-300 p-1.5">
                          {getViolationTypeLabelAr(ev.type)} — {ev.summary}
                        </td>
                        <td className="border border-slate-300 p-1.5 text-center">
                          {getViolationStatusLabelAr(ev.status)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="text-xs text-slate-600">سجل نظيف: لم تُرصد أي محاولات لصق أو تشتت تركيز.</p>
              )}
              <p className="text-[11px] text-slate-500">{NON_PUNITIVE_POLICY_NOTICE_AR}</p>
            </div>
          )}
        </div>
      )}

      {mode === 'cohort' && (
        <div className="space-y-6">
          {(() => {
            const { eligible: verifiedSubs, partition } = selectSubmissionsForAggregation(
              submissions,
              { verificationMap, isSimulationData }
            );
            const n = verifiedSubs.length;
            const receivedCount = partition.counts.received;
            const avg = (getter: (s: StudentSubmission) => number): number | null =>
              n > 0 ? Math.round(verifiedSubs.reduce((acc, s) => acc + getter(s), 0) / n) : null;

            const styleCounts = {
              critical: verifiedSubs.filter((s) => (s.overriddenClassification || s.analysis?.classification) === 'تفكير نقدي').length,
              curiosity: verifiedSubs.filter((s) => (s.overriddenClassification || s.analysis?.classification) === 'فضول معرفي').length,
              fear: verifiedSubs.filter((s) => {
                const c = s.overriddenClassification || s.analysis?.classification;
                return c === 'خوف معرفي' || (c as string) === 'تخوف';
              }).length,
              shallow: verifiedSubs.filter((s) => (s.overriddenClassification || s.analysis?.classification) === 'تفكير سطحي').length,
            };

            return (
              <>
                <div className="grid grid-cols-5 gap-3 tabular-nums">
                  <div className="border border-slate-300 rounded-xl p-3 bg-slate-50">
                    <span className="text-[11px] text-slate-500 block">مُتحقَّق / مستلم</span>
                    <strong className="text-lg font-black font-mono">{n} / {receivedCount}</strong>
                  </div>
                  <div className="border border-slate-300 rounded-xl p-3">
                    <span className="text-[11px] text-slate-500 block">متوسط النقدي</span>
                    <strong className="text-lg font-black font-mono">{formatVerifiedMetric(avg((s) => s.analysis?.metrics?.criticalThinking || 0), n)}</strong>
                  </div>
                  <div className="border border-slate-300 rounded-xl p-3">
                    <span className="text-[11px] text-slate-500 block">متوسط الفضول</span>
                    <strong className="text-lg font-black font-mono">{formatVerifiedMetric(avg((s) => s.analysis?.metrics?.cognitiveCuriosity || 0), n)}</strong>
                  </div>
                  <div className="border border-slate-300 rounded-xl p-3">
                    <span className="text-[11px] text-slate-500 block">متوسط التخوف</span>
                    <strong className="text-lg font-black font-mono">{formatVerifiedMetric(avg((s) => s.analysis?.metrics?.cognitiveFear || 0), n)}</strong>
                  </div>
                  <div className="border border-slate-300 rounded-xl p-3">
                    <span className="text-[11px] text-slate-500 block">متوسط المصداقية</span>
                    <strong className="text-lg font-black font-mono">
                      {formatVerifiedMetric(avg((s) => s.analysis?.credibilityAssessment?.overallScore ?? s.reliabilityIndex ?? 100), n)}
                    </strong>
                  </div>
                </div>

                <div className="grid grid-cols-4 gap-3 text-xs tabular-nums">
                  <div className="border border-slate-200 rounded-lg p-3">تفكير نقدي: <strong>{n > 0 ? styleCounts.critical : UNAVAILABLE_METRIC_LABEL_AR}</strong></div>
                  <div className="border border-slate-200 rounded-lg p-3">فضول معرفي: <strong>{n > 0 ? styleCounts.curiosity : UNAVAILABLE_METRIC_LABEL_AR}</strong></div>
                  <div className="border border-slate-200 rounded-lg p-3">تخوف: <strong>{n > 0 ? styleCounts.fear : UNAVAILABLE_METRIC_LABEL_AR}</strong></div>
                  <div className="border border-slate-200 rounded-lg p-3">تفكير سطحي: <strong>{n > 0 ? styleCounts.shallow : UNAVAILABLE_METRIC_LABEL_AR}</strong></div>
                </div>

                <div>
                  <h2 className="text-sm font-black text-slate-900 mb-2">لائحة النتائج الفردية التفصيلية ({receivedCount} مستلمة · {n} مُتحقَّق منها)</h2>
                  <table className="w-full border-collapse border border-slate-300 text-xs">
                    <thead>
                      <tr className="bg-slate-100">
                        <th className="border border-slate-300 p-2 text-right">التلميذ(ة)</th>
                        <th className="border border-slate-300 p-2 text-center">حالة التحقق</th>
                        <th className="border border-slate-300 p-2 text-right">النمط</th>
                        <th className="border border-slate-300 p-2 text-center">النقدي</th>
                        <th className="border border-slate-300 p-2 text-center">الفضول</th>
                        <th className="border border-slate-300 p-2 text-center">الخوف</th>
                        <th className="border border-slate-300 p-2 text-center">السطحي</th>
                        <th className="border border-slate-300 p-2 text-center">المصداقية</th>
                      </tr>
                    </thead>
                    <tbody className="tabular-nums">
                      {submissions.map((sub) => (
                        <tr key={sub.id}>
                          <td className="border border-slate-300 p-2 font-bold">{sub.studentName}</td>
                          <td className="border border-slate-300 p-2 text-center">
                            {isSimulationData
                              ? 'محاكاة'
                              : getVerificationStatusLabelAr(resolveSubmissionVerificationStatus(sub, verificationMap))}
                          </td>
                          <td className="border border-slate-300 p-2">
                            {sub.overriddenClassification || sub.analysis?.classification}
                          </td>
                          <td className="border border-slate-300 p-2 text-center font-mono">
                            {Math.round(sub.analysis?.metrics?.criticalThinking || 0)}%
                          </td>
                          <td className="border border-slate-300 p-2 text-center font-mono">
                            {Math.round(sub.analysis?.metrics?.cognitiveCuriosity || 0)}%
                          </td>
                          <td className="border border-slate-300 p-2 text-center font-mono">
                            {Math.round(sub.analysis?.metrics?.cognitiveFear || 0)}%
                          </td>
                          <td className="border border-slate-300 p-2 text-center font-mono">
                            {Math.round(sub.analysis?.metrics?.shallowThinking || 0)}%
                          </td>
                          <td className="border border-slate-300 p-2 text-center font-mono">
                            {Math.round(sub.analysis?.credibilityAssessment?.overallScore ?? sub.reliabilityIndex ?? 100)}%
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Cross-class comparison summary when multiple classes/sessions are included */}
                {(() => {
                  const classMap = new Map<string, { title: string; subs: StudentSubmission[] }>();
                  verifiedSubs.forEach((s) => {
                    const sid = String(s.sessionId || s.session_id || 'DEFAULT').toUpperCase();
                    if (!classMap.has(sid)) {
                      const matchedSess = sessions.find((xs) => xs.sessionId.toUpperCase() === sid);
                      classMap.set(sid, {
                        title: matchedSess ? `${matchedSess.title} (قسم ${matchedSess.classNumber})` : sid,
                        subs: [],
                      });
                    }
                    classMap.get(sid)!.subs.push(s);
                  });
                  const classRows = Array.from(classMap.entries());
                  if (classRows.length <= 1) return null;
                  const rowAvg = (arr: StudentSubmission[], fn: (x: StudentSubmission) => number) =>
                    arr.length > 0 ? Math.round(arr.reduce((a, x) => a + fn(x), 0) / arr.length) : 0;

                  return (
                    <div>
                      <h2 className="text-sm font-black text-slate-900 mb-2">مقارنة الفصول الدراسية</h2>
                      <table className="w-full border-collapse border border-slate-300 text-xs tabular-nums">
                        <thead>
                          <tr className="bg-slate-100">
                            <th className="border border-slate-300 p-2 text-right">الجلسة / الفصل</th>
                            <th className="border border-slate-300 p-2 text-center">المشاركون</th>
                            <th className="border border-slate-300 p-2 text-center">النقدي</th>
                            <th className="border border-slate-300 p-2 text-center">الفضول</th>
                            <th className="border border-slate-300 p-2 text-center">الخوف</th>
                            <th className="border border-slate-300 p-2 text-center">المصداقية</th>
                          </tr>
                        </thead>
                        <tbody>
                          {classRows.map(([sid, grp]) => (
                            <tr key={sid}>
                              <td className="border border-slate-300 p-2 font-bold">
                                {grp.title} <span className="font-mono text-[10px] text-slate-500">({sid})</span>
                              </td>
                              <td className="border border-slate-300 p-2 text-center font-mono">{grp.subs.length}</td>
                              <td className="border border-slate-300 p-2 text-center font-mono">
                                {rowAvg(grp.subs, (x) => x.analysis?.metrics?.criticalThinking || 0)}%
                              </td>
                              <td className="border border-slate-300 p-2 text-center font-mono">
                                {rowAvg(grp.subs, (x) => x.analysis?.metrics?.cognitiveCuriosity || 0)}%
                              </td>
                              <td className="border border-slate-300 p-2 text-center font-mono">
                                {rowAvg(grp.subs, (x) => x.analysis?.metrics?.cognitiveFear || 0)}%
                              </td>
                              <td className="border border-slate-300 p-2 text-center font-mono">
                                {rowAvg(grp.subs, (x) => x.analysis?.credibilityAssessment?.overallScore ?? x.reliabilityIndex ?? 100)}%
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  );
                })()}

                {/* Custom session questions summary when activeSession defines questions */}
                {activeSession?.questions && activeSession.questions.length > 0 && (
                  <div>
                    <h2 className="text-sm font-black text-slate-900 mb-2">ملخص إجابات الأسئلة المخصصة</h2>
                    <table className="w-full border-collapse border border-slate-300 text-xs">
                      <thead>
                        <tr className="bg-slate-100">
                          <th className="border border-slate-300 p-2 text-right">السؤال المخصص</th>
                          <th className="border border-slate-300 p-2 text-center">نسبة التجاوب</th>
                          <th className="border border-slate-300 p-2 text-right">عينة من الإجابات</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeSession.questions.map((q) => {
                          const vals = submissions
                            .map((s) => {
                              const raw = s.answers?.[q.id] ?? s.responses?.[q.id];
                              if (Array.isArray(raw)) return raw.join('، ');
                              if (raw && typeof raw === 'object') return JSON.stringify(raw);
                              return raw !== undefined && raw !== null ? String(raw).trim() : '';
                            })
                            .filter(Boolean);
                          return (
                            <tr key={q.id}>
                              <td className="border border-slate-300 p-2 font-bold">{q.label}</td>
                              <td className="border border-slate-300 p-2 text-center font-mono tabular-nums">
                                {vals.length} / {n}
                              </td>
                              <td className="border border-slate-300 p-2 text-slate-700">
                                {vals.length > 0 ? vals.slice(0, 3).join(' · ') : 'لا توجد إجابات مسجلة'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {cohortIntegrity && (
                  <div className="border border-slate-300 rounded-xl p-4 space-y-3">
                    <h2 className="text-sm font-black text-slate-900">
                      ملخص النزاهة البيداغوجية ومنع اللصق للفوج
                    </h2>
                    <div className="grid grid-cols-5 gap-2 text-xs tabular-nums">
                      <div className="border border-slate-200 rounded-lg p-2">
                        <span className="text-slate-500 block">سجل نظيف (تلاميذ)</span>
                        <strong className="font-mono">
                          {cohortIntegrity.studentsZeroEventsCount} ({cohortIntegrity.pctStudentsZeroEvents}%)
                        </strong>
                      </div>
                      <div className="border border-slate-200 rounded-lg p-2">
                        <span className="text-slate-500 block">تلاميذ بأحداث</span>
                        <strong className="font-mono">
                          {cohortIntegrity.studentsWithEventsCount} ({cohortIntegrity.pctStudentsWithEvents}%)
                        </strong>
                      </div>
                      <div className="border border-slate-200 rounded-lg p-2">
                        <span className="text-slate-500 block">تحتاج مراجعة</span>
                        <strong className="font-mono">{cohortIntegrity.needsReviewStudentsCount}</strong>
                      </div>
                      <div className="border border-slate-200 rounded-lg p-2">
                        <span className="text-slate-500 block">إجمالي الأحداث</span>
                        <strong className="font-mono">{cohortIntegrity.totalEventsCount}</strong>
                      </div>
                      <div className="border border-slate-200 rounded-lg p-2">
                        <span className="text-slate-500 block">لصق ممنوع</span>
                        <strong className="font-mono">
                          {cohortIntegrity.blockedPasteCount} ({cohortIntegrity.pctPasteOfTotalEvents}%)
                        </strong>
                      </div>
                    </div>
                    <p className="text-[11px] text-slate-500">{NON_PUNITIVE_POLICY_NOTICE_AR}</p>
                  </div>
                )}
              </>
            );
          })()}
        </div>
      )}
    </div>
  );

  return createPortal(content, document.body);
};

export default PrintReportPortal;
