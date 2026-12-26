/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from 'recharts';
import { Layers, Printer, AlertTriangle, CheckCircle2, FileSpreadsheet, Award, TrendingUp, ShieldCheck, ArrowUpRight, ArrowDownRight, Minus } from 'lucide-react';
import { DiagnosticSession, StudentSubmission } from '../types';
import { exportClassComparisonToCsv } from '../lib/csvExport';
import { buildClassComparisonRows, compareClassesOnSameForm } from '../lib/classroomInsights';
import {
  UNAVAILABLE_METRIC_LABEL_AR,
  selectSubmissionsForAggregation,
  type SubmissionVerificationMap,
} from '../lib/verifiedAnalytics';

interface ClassComparisonPanelProps {
  sessions: DiagnosticSession[];
  submissions: StudentSubmission[];
  verificationMap?: SubmissionVerificationMap;
  isSimulationData?: boolean;
  onSelectSession?: (sessionId: string) => void;
  onPrintCohortReport: () => void;
}

export const ClassComparisonPanel: React.FC<ClassComparisonPanelProps> = ({
  sessions,
  submissions,
  verificationMap,
  isSimulationData = false,
  onSelectSession,
  onPrintCohortReport,
}) => {
  const verificationOptions = useMemo(
    () => ({ verificationMap, isSimulationData }),
    [verificationMap, isSimulationData]
  );

  const { eligible: verifiedSubmissions, partition } = useMemo(
    () => selectSubmissionsForAggregation(submissions, verificationOptions),
    [submissions, verificationOptions]
  );

  const allMetricRows = useMemo(
    () => buildClassComparisonRows(sessions, submissions, verificationOptions),
    [sessions, submissions, verificationOptions]
  );

  const availableForms = useMemo(() => {
    const map = new Map<string, { formId: string; formTitle: string; count: number }>();
    allMetricRows.forEach((r) => {
      const existing = map.get(r.formId);
      if (existing) existing.count += 1;
      else map.set(r.formId, { formId: r.formId, formTitle: r.formTitle, count: 1 });
    });
    return Array.from(map.values()).sort((a, b) => b.count - a.count);
  }, [allMetricRows]);

  const [selectedFormFilter, setSelectedFormFilter] = useState<string>('all');
  const [classAId, setClassAId] = useState<string>('');
  const [classBId, setClassBId] = useState<string>('');

  const sameFormPool = useMemo(() => {
    if (selectedFormFilter !== 'all') {
      return allMetricRows.filter((r) => r.formId === selectedFormFilter);
    }
    const multiForm = availableForms.find((f) => f.count >= 2);
    return multiForm
      ? allMetricRows.filter((r) => r.formId === multiForm.formId)
      : allMetricRows;
  }, [allMetricRows, selectedFormFilter, availableForms]);

  useEffect(() => {
    if (sameFormPool.length >= 2) {
      if (!sameFormPool.some((r) => r.sessionId === classAId)) {
        setClassAId(sameFormPool[0].sessionId);
      }
      if (!sameFormPool.some((r) => r.sessionId === classBId) || classBId === classAId) {
        const alt = sameFormPool.find((r) => r.sessionId !== (sameFormPool.some((x) => x.sessionId === classAId) ? classAId : sameFormPool[0].sessionId));
        setClassBId(alt?.sessionId || '');
      }
    }
  }, [sameFormPool, classAId, classBId]);

  const pairComparison = useMemo(
    () => compareClassesOnSameForm(allMetricRows, classAId, classBId),
    [allMetricRows, classAId, classBId]
  );

  const comparisonRows = useMemo(
    () =>
      allMetricRows
        .filter((r) => selectedFormFilter === 'all' || r.formId === selectedFormFilter)
        .map((r) => ({
          ...r,
          label: `${r.title.slice(0, 18)} (${r.classNumber})`,
        })),
    [allMetricRows, selectedFormFilter]
  );

  const globalTopObstacles = useMemo(() => {
    const counts = new Map<string, { title: string; category: string; count: number; intervention: string }>();
    verifiedSubmissions.forEach((sub) => {
      (sub.analysis?.cognitiveObstacles || []).forEach((obs) => {
        const existing = counts.get(obs.title);
        if (existing) {
          existing.count += 1;
        } else {
          counts.set(obs.title, {
            title: obs.title,
            category: obs.category,
            count: 1,
            intervention: obs.intervention,
          });
        }
      });
    });
    return Array.from(counts.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 4);
  }, [verifiedSubmissions]);

  const benchmarks = useMemo(() => {
    const populated = comparisonRows.filter((r) => r.hasVerifiedData && r.critical !== null);
    if (populated.length === 0) return null;
    const topCritical = [...populated].sort((a, b) => (b.critical ?? 0) - (a.critical ?? 0))[0];
    const highestNeed = [...populated].sort(
      (a, b) => (b.fear ?? 0) + (b.shallow ?? 0) - ((a.fear ?? 0) + (a.shallow ?? 0))
    )[0];
    const avgCredibility = Math.round(
      populated.reduce((acc, r) => acc + (r.credibility ?? 0), 0) / populated.length
    );
    return { topCritical, highestNeed, avgCredibility, activeClassesCount: populated.length };
  }, [comparisonRows]);

  const fmtPct = (v: number | null) => (v === null ? UNAVAILABLE_METRIC_LABEL_AR : `${v}%`);

  return (
    <div className="bg-white rounded-[24px] sm:rounded-[32px] border border-slate-200 p-4 sm:p-6 space-y-6 text-right" dir="rtl">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-4">
        <div>
          <h4 className="text-base sm:text-lg font-black text-slate-900 flex items-center gap-2">
            <Layers className="w-5 h-5 text-indigo-600 shrink-0" />
            <span>المقارنة الدقيقة بين الفصول ومصفوفة العوائق المعرفية</span>
          </h4>
          <p className="text-xs text-slate-500 mt-1">
            مقارنة مستعرضة على أساس المشاركات المُتحقَّق منها فقط ({partition.counts.verified} من أصل {partition.counts.received} مستلمة).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={comparisonRows.length === 0}
            onClick={() => exportClassComparisonToCsv(comparisonRows)}
            className="min-h-[44px] px-4 py-2.5 bg-white hover:bg-slate-50 border border-slate-200 disabled:opacity-50 text-slate-800 rounded-xl text-xs font-black flex items-center justify-center gap-2 cursor-pointer transition whitespace-nowrap"
          >
            <FileSpreadsheet className="w-4 h-4 text-emerald-600" />
            <span>تصدير CSV / Excel</span>
          </button>

          <button
            type="button"
            onClick={onPrintCohortReport}
            className="min-h-[44px] px-4 py-2.5 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-black flex items-center justify-center gap-2 cursor-pointer transition whitespace-nowrap"
          >
            <Printer className="w-4 h-4" />
            <span>طباعة التقرير التحليلي للفصل</span>
          </button>
        </div>
      </div>

      {/* Same-Form Class A vs Class B Side-by-Side Comparison */}
      {availableForms.length > 0 && (
        <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-4 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <label className="space-y-1 text-xs font-bold text-slate-700">
              <span>تصفية حسب الاستمارة</span>
              <select
                value={selectedFormFilter}
                onChange={(e) => setSelectedFormFilter(e.target.value)}
                className="w-full min-h-[44px] rounded-xl border border-slate-200 bg-white px-3 text-xs font-bold text-slate-900 outline-none focus:border-indigo-500"
              >
                <option value="all">جميع الاستمارات ({allMetricRows.length} جلسة)</option>
                {availableForms.map((f) => (
                  <option key={f.formId} value={f.formId}>
                    {f.formTitle} ({f.count})
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1 text-xs font-bold text-slate-700">
              <span>الفصل أ (مرجع المقارنة)</span>
              <select
                value={classAId}
                onChange={(e) => setClassAId(e.target.value)}
                disabled={sameFormPool.length < 2}
                className="w-full min-h-[44px] rounded-xl border border-slate-200 bg-white px-3 text-xs font-bold text-slate-900 outline-none focus:border-indigo-500 disabled:opacity-60"
              >
                {sameFormPool.map((r) => (
                  <option key={`a-${r.sessionId}`} value={r.sessionId}>
                    {r.title} · فوج {r.classNumber} ({r.count})
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1 text-xs font-bold text-slate-700">
              <span>الفصل ب (نفس الاستمارة)</span>
              <select
                value={classBId}
                onChange={(e) => setClassBId(e.target.value)}
                disabled={sameFormPool.length < 2}
                className="w-full min-h-[44px] rounded-xl border border-slate-200 bg-white px-3 text-xs font-bold text-slate-900 outline-none focus:border-indigo-500 disabled:opacity-60"
              >
                {sameFormPool
                  .filter((r) => r.sessionId !== classAId)
                  .map((r) => (
                    <option key={`b-${r.sessionId}`} value={r.sessionId}>
                      {r.title} · فوج {r.classNumber} ({r.count})
                    </option>
                  ))}
              </select>
            </label>
          </div>

          {pairComparison ? (
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 tabular-nums">
              {[
                { key: 'critical', label: 'التفكير النقدي', a: pairComparison.classA.critical, b: pairComparison.classB.critical, delta: pairComparison.deltas.critical, higherIsBetter: true },
                { key: 'curiosity', label: 'الفضول المعرفي', a: pairComparison.classA.curiosity, b: pairComparison.classB.curiosity, delta: pairComparison.deltas.curiosity, higherIsBetter: true },
                { key: 'fear', label: 'الخوف المعرفي', a: pairComparison.classA.fear, b: pairComparison.classB.fear, delta: pairComparison.deltas.fear, higherIsBetter: false },
                { key: 'credibility', label: 'المصداقية', a: pairComparison.classA.credibility, b: pairComparison.classB.credibility, delta: pairComparison.deltas.credibility, higherIsBetter: true },
              ].map((item) => {
                const hasDelta = item.delta !== null;
                const isNeutral = !hasDelta || item.delta === 0;
                const isGood = hasDelta && (item.higherIsBetter ? item.delta! > 0 : item.delta! < 0);
                const deltaColor = isNeutral
                  ? 'text-slate-500'
                  : isGood
                  ? 'text-emerald-700'
                  : 'text-rose-700';
                return (
                  <div
                    key={item.key}
                    className="rounded-xl border border-slate-200 bg-white p-3 space-y-1.5"
                  >
                    <span className="text-[11px] font-bold text-slate-500 block">{item.label}</span>
                    <div className="flex items-baseline justify-between gap-2 font-mono">
                      <span className="text-sm font-black text-slate-900">
                        أ: {fmtPct(item.a)}
                      </span>
                      <span className="text-xs font-bold text-slate-500">
                        ب: {fmtPct(item.b)}
                      </span>
                    </div>
                    <div className={`inline-flex items-center gap-1 text-[11px] font-mono font-extrabold ${deltaColor}`}>
                      {isNeutral ? (
                        <Minus className="w-3.5 h-3.5" aria-hidden="true" />
                      ) : item.delta! > 0 ? (
                        <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
                      ) : (
                        <ArrowDownRight className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      <span>
                        {!hasDelta
                          ? UNAVAILABLE_METRIC_LABEL_AR
                          : item.delta! > 0
                          ? `+${item.delta}%`
                          : `${item.delta}%`}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-xs text-slate-500 font-medium">
              للمقارنة المباشرة جنباً إلى جنب، اختر فصلين مختلفين طُبّقت عليهما نفس الاستمارة التشخيصية.
            </p>
          )}
        </div>
      )}

      {comparisonRows.length === 0 ? (
        <div className="p-8 text-center text-xs text-slate-500 bg-slate-50 rounded-2xl border border-dashed border-slate-200">
          لا توجد جلسات أو إجابات كافية لعقد مقارنة بين الفصول بعد.
        </div>
      ) : (
        <>
          {benchmarks && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 tabular-nums">
              <div className="p-4 rounded-2xl border border-slate-200 bg-slate-50/70 space-y-1">
                <div className="flex items-center justify-between text-[11px] font-bold text-slate-500">
                  <span>الفصل الأعلى في التفكير النقدي</span>
                  <Award className="w-4 h-4 text-emerald-600 shrink-0" />
                </div>
                <p className="text-sm font-black text-slate-900 truncate">
                  {benchmarks.topCritical.title}
                </p>
                <p className="text-xs font-mono font-bold text-emerald-700">
                  {fmtPct(benchmarks.topCritical.critical)} · {benchmarks.topCritical.verifiedCount} مُتحقَّق منها
                </p>
              </div>

              <div className="p-4 rounded-2xl border border-slate-200 bg-slate-50/70 space-y-1">
                <div className="flex items-center justify-between text-[11px] font-bold text-slate-500">
                  <span>الفصل الأكثر حاجة للدعم المنهجي</span>
                  <TrendingUp className="w-4 h-4 text-amber-600 shrink-0" />
                </div>
                <p className="text-sm font-black text-slate-900 truncate">
                  {benchmarks.highestNeed.title}
                </p>
                <p className="text-xs font-mono font-bold text-amber-700">
                  خوف {fmtPct(benchmarks.highestNeed.fear)} · سطحي {fmtPct(benchmarks.highestNeed.shallow)}
                </p>
              </div>

              <div className="p-4 rounded-2xl border border-slate-200 bg-slate-50/70 space-y-1">
                <div className="flex items-center justify-between text-[11px] font-bold text-slate-500">
                  <span>متوسط المصداقية العام</span>
                  <ShieldCheck className="w-4 h-4 text-indigo-600 shrink-0" />
                </div>
                <p className="text-xl font-black font-mono text-slate-900">
                  {benchmarks.avgCredibility}%
                </p>
                <p className="text-xs text-slate-500 font-semibold">
                  عبر {benchmarks.activeClassesCount} فصول نشطة
                </p>
              </div>
            </div>
          )}
          {/* Bar Chart Comparison */}
          <div className="h-[260px] sm:h-[300px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={comparisonRows} margin={{ top: 10, right: 16, left: 0, bottom: 10 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" vertical={false} />
                <XAxis dataKey="label" tick={{ fill: '#475569', fontSize: 11, fontWeight: 700 }} />
                <YAxis domain={[0, 100]} tick={{ fill: '#64748b', fontSize: 11 }} />
                <Tooltip
                  contentStyle={{
                    borderRadius: '12px',
                    border: '1px solid #e2e8f0',
                    direction: 'rtl',
                    textAlign: 'right',
                    fontSize: '12px',
                  }}
                />
                <Legend wrapperStyle={{ fontSize: '11px', paddingTop: '8px' }} />
                <Bar dataKey="critical" name="التفكير النقدي (%)" fill="#10b981" radius={[6, 6, 0, 0]} />
                <Bar dataKey="curiosity" name="الفضول المعرفي (%)" fill="#3b82f6" radius={[6, 6, 0, 0]} />
                <Bar dataKey="fear" name="الخوف المعرفي (%)" fill="#ef4444" radius={[6, 6, 0, 0]} />
                <Bar dataKey="credibility" name="المصداقية (%)" fill="#6366f1" radius={[6, 6, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>

          {/* Desktop Comparison Table */}
          <div className="hidden md:block overflow-x-auto border border-slate-200 rounded-2xl">
            <table className="w-full text-right text-xs">
              <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="p-3 font-black">الجلسة / الفصل</th>
                  <th className="p-3 font-black text-center">المشاركون</th>
                  <th className="p-3 font-black text-center">النقدي</th>
                  <th className="p-3 font-black text-center">الفضول</th>
                  <th className="p-3 font-black text-center">الخوف</th>
                  <th className="p-3 font-black text-center">المصداقية</th>
                  <th className="p-3 font-black text-center">تناقضات</th>
                  <th className="p-3 font-black">العائق الأبرز</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 tabular-nums">
                {comparisonRows.map((row) => (
                  <tr
                    key={row.sessionId}
                    onClick={() => onSelectSession?.(row.sessionId)}
                    className="hover:bg-slate-50 transition cursor-pointer"
                  >
                    <td className="p-3">
                      <span className="font-black text-slate-900 block">{row.title}</span>
                      <span className="text-[11px] text-slate-500">
                        {row.sessionId} · {row.levelStream}
                      </span>
                    </td>
                    <td className="p-3 text-center font-mono font-bold text-slate-800">
                      {row.verifiedCount}
                      <span className="text-[10px] text-slate-400 font-normal block">
                        من {row.receivedCount}
                      </span>
                    </td>
                    <td className="p-3 text-center font-mono font-bold text-emerald-700">{fmtPct(row.critical)}</td>
                    <td className="p-3 text-center font-mono font-bold text-blue-700">{fmtPct(row.curiosity)}</td>
                    <td className="p-3 text-center font-mono font-bold text-rose-700">{fmtPct(row.fear)}</td>
                    <td className="p-3 text-center font-mono font-bold text-indigo-700">{fmtPct(row.credibility)}</td>
                    <td className="p-3 text-center font-mono font-bold text-amber-700">{row.contradictionsCount}</td>
                    <td className="p-3 text-slate-600 max-w-[220px] truncate">{row.topObstacle}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile Stacked Cards */}
          <div className="grid grid-cols-1 gap-3 md:hidden tabular-nums">
            {comparisonRows.map((row) => (
              <button
                key={row.sessionId}
                type="button"
                onClick={() => onSelectSession?.(row.sessionId)}
                className="text-right p-4 rounded-2xl border border-slate-200 bg-slate-50/70 space-y-2.5 cursor-pointer"
              >
                <div className="flex justify-between items-start gap-2">
                  <div>
                    <h5 className="font-black text-sm text-slate-900">{row.title}</h5>
                    <p className="text-[11px] text-slate-500">{row.levelStream}</p>
                  </div>
                  <span className="text-xs font-mono font-black text-slate-700 bg-white px-2.5 py-1 rounded-lg border border-slate-200">
                    {row.verifiedCount}/{row.receivedCount} مُتحقَّق
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-2 text-center text-[11px]">
                  <div className="bg-white p-2 rounded-xl border border-slate-100">
                    <span className="text-slate-400 block">نقدي</span>
                    <strong className="text-emerald-700 font-mono">{fmtPct(row.critical)}</strong>
                  </div>
                  <div className="bg-white p-2 rounded-xl border border-slate-100">
                    <span className="text-slate-400 block">فضول</span>
                    <strong className="text-blue-700 font-mono">{fmtPct(row.curiosity)}</strong>
                  </div>
                  <div className="bg-white p-2 rounded-xl border border-slate-100">
                    <span className="text-slate-400 block">خوف</span>
                    <strong className="text-rose-700 font-mono">{fmtPct(row.fear)}</strong>
                  </div>
                  <div className="bg-white p-2 rounded-xl border border-slate-100">
                    <span className="text-slate-400 block">مصداقية</span>
                    <strong className="text-indigo-700 font-mono">{fmtPct(row.credibility)}</strong>
                  </div>
                </div>
                <p className="text-[11px] text-slate-600">
                  <strong>العائق السائد:</strong> {row.topObstacle}
                </p>
              </button>
            ))}
          </div>
        </>
      )}

      {/* Top Cognitive Obstacles across classes */}
      {globalTopObstacles.length > 0 && (
        <div className="pt-2 space-y-3">
          <h5 className="text-xs font-black text-slate-700 flex items-center gap-1.5">
            <AlertTriangle className="w-4 h-4 text-amber-600" />
            <span>خريطة العوائق المعرفية الأعلى تكراراً والتدخل الديدكتيكي الموصى به</span>
          </h5>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {globalTopObstacles.map((obs) => (
              <div
                key={obs.title}
                className="p-4 rounded-2xl border border-slate-200 bg-slate-50/50 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-black text-slate-900">{obs.title}</span>
                  <span className="text-[11px] font-mono font-black text-amber-700 tabular-nums shrink-0">
                    {obs.count} حالة
                  </span>
                </div>
                <p className="text-[11px] text-slate-600 leading-relaxed flex items-start gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                  <span>{obs.intervention}</span>
                </p>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export default ClassComparisonPanel;
