/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { BarChart3, Clock, PieChart as PieChartIcon, Plus, RefreshCw, RotateCcw, WifiOff } from 'lucide-react';
import type { DiagnosticSession, StudentSubmission, ThinkingStyle } from '../types';
import {
  aggregateSessionRepresentations,
  PHILOSOPHICAL_STYLE_META,
  PHILOSOPHICAL_STYLES_ORDER,
  type RepresentationScopeMode,
  type SessionComparisonPoint,
} from '../lib/representationStats';
import { formatLastUpdatedTimeAr, type LiveConnectionView } from '../lib/sessionBinding';
import {
  type SubmissionVerificationMap,
} from '../lib/verifiedAnalytics';

export interface ActiveSessionsRepresentationsWidgetProps {
  sessions: DiagnosticSession[];
  submissions: StudentSubmission[];
  selectedSessionId: string;
  onSelectSession: (sessionId: string) => void;
  onCreateSession?: () => void;
  isLoading?: boolean;
  liveStatus?: LiveConnectionView;
  lastUpdatedAt?: string | null;
  isSyncing?: boolean;
  onManualSync?: () => void;
  verificationMap?: SubmissionVerificationMap;
  isSimulationData?: boolean;
}

export default function ActiveSessionsRepresentationsWidget({
  sessions,
  submissions,
  selectedSessionId,
  onSelectSession,
  onCreateSession,
  isLoading = false,
  liveStatus,
  lastUpdatedAt,
  isSyncing = false,
  onManualSync,
  verificationMap,
  isSimulationData = false,
}: ActiveSessionsRepresentationsWidgetProps) {
  const formattedUpdatedTime = formatLastUpdatedTimeAr(lastUpdatedAt);
  const [scope, setScope] = useState<RepresentationScopeMode>('active');
  const [focusedStyle, setFocusedStyle] = useState<ThinkingStyle | null>(null);

  const stats = useMemo(
    () =>
      aggregateSessionRepresentations(sessions, submissions, scope, 8, {
        verificationMap,
        isSimulationData,
      }),
    [sessions, submissions, scope, verificationMap, isSimulationData]
  );

  const toggleFocusedStyle = (style: ThinkingStyle) => {
    setFocusedStyle((prev) => (prev === style ? null : style));
  };

  const handleBarClick = (barEntry: any) => {
    const sid = String(barEntry?.payload?.sessionId || barEntry?.sessionId || '').trim();
    if (!sid || sid === 'UNASSIGNED') return;
    onSelectSession(selectedSessionId === sid ? 'all' : sid);
  };

  const scopeSessionLabel =
    scope === 'active'
      ? `${stats.activeSessionsCount} ${stats.activeSessionsCount === 1 ? 'جلسة نشطة' : 'جلسات نشطة'}`
      : `${stats.includedSessionsCount} ${stats.includedSessionsCount === 1 ? 'جلسة إجمالاً' : 'جلسات إجمالاً'}`;

  return (
    <section
      aria-label="توزيع التمثلات الفلسفية عبر الجلسات"
      dir="rtl"
      className="bg-white rounded-3xl border border-slate-200 p-5 sm:p-6 text-right font-sans"
    >
      {/* Header Row */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="min-w-0 space-y-1.5">
          <h3 className="text-base sm:text-lg font-extrabold text-slate-900 tracking-tight">
            توزيع التمثلات الفلسفية المجمعة
          </h3>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 font-medium">
            <span className="font-mono tabular-nums text-slate-700">{scopeSessionLabel}</span>
            <span aria-hidden="true">·</span>
            <span>
              <span className="font-mono tabular-nums font-bold text-slate-700">
                {stats.verifiedSubmissionsCount}
              </span>{' '}
              مُتحقَّق منها
              {!isSimulationData && (
                <span className="text-slate-400">
                  {' '}
                  (من أصل {stats.receivedSubmissionsCount} مستلمة)
                </span>
              )}
            </span>
            {stats.dominantStyle && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  النمط المهيمن:{' '}
                  <span
                    className={`font-bold ${PHILOSOPHICAL_STYLE_META[stats.dominantStyle].textClass}`}
                  >
                    {stats.dominantStyle}
                  </span>{' '}
                  <span className="font-mono tabular-nums text-slate-600">
                    ({stats.dominantPercentage}%)
                  </span>
                </span>
              </>
            )}
            {liveStatus && (
              <>
                <span aria-hidden="true">·</span>
                <span
                  aria-live="polite"
                  className={`inline-flex items-center gap-1.5 font-bold ${
                    liveStatus.state === 'live'
                      ? 'text-emerald-700'
                      : liveStatus.state === 'offline'
                      ? 'text-rose-700'
                      : 'text-amber-700'
                  }`}
                >
                  {liveStatus.state === 'live' ? (
                    <span className="relative flex h-2 w-2 shrink-0" aria-hidden="true">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                      <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-600" />
                    </span>
                  ) : liveStatus.state === 'offline' ? (
                    <WifiOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  ) : liveStatus.state === 'syncing' ? (
                    <RefreshCw className="w-3.5 h-3.5 shrink-0 animate-spin" aria-hidden="true" />
                  ) : (
                    <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  )}
                  <span>{liveStatus.label}</span>
                </span>
              </>
            )}
            {formattedUpdatedTime && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums text-slate-500 inline-flex items-center gap-1">
                  <span>آخر تحديث</span>
                  <span>{formattedUpdatedTime}</span>
                </span>
              </>
            )}
          </div>
        </div>

        {/* Scope Segmented Toggle & Manual Resync (Single-Line Controls) */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {onManualSync && (
            <button
              type="button"
              onClick={onManualSync}
              disabled={isSyncing}
              className="min-h-[40px] px-3 py-1.5 rounded-xl border border-slate-200 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-60 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              title="تحديث بيانات الرسوم البيانية يدوياً"
            >
              <RefreshCw className={`w-3.5 h-3.5 text-slate-500 ${isSyncing ? 'animate-spin' : ''}`} />
              <span>{isSyncing ? 'جاري التزامن' : 'إعادة تزامن'}</span>
            </button>
          )}
          {focusedStyle && (
            <button
              type="button"
              onClick={() => setFocusedStyle(null)}
              className="min-h-[40px] px-3 py-1.5 rounded-xl border border-slate-200 text-xs font-bold text-slate-700 hover:bg-slate-50 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5 text-slate-500" />
              <span>إظهار الكل</span>
            </button>
          )}

          <div
            role="group"
            aria-label="نطاق الجلسات المحتسبة"
            className="inline-flex items-center bg-slate-100 p-1 rounded-xl border border-slate-200/80 gap-1"
          >
            <button
              type="button"
              onClick={() => setScope('active')}
              aria-pressed={scope === 'active'}
              className={`min-h-[38px] px-3.5 py-1.5 rounded-lg text-xs transition-all whitespace-nowrap shrink-0 cursor-pointer ${
                scope === 'active'
                  ? 'bg-white text-slate-900 font-extrabold shadow-sm'
                  : 'text-slate-600 font-semibold hover:text-slate-900'
              }`}
            >
              الجلسات النشطة (
              <span className="font-mono tabular-nums">{stats.activeSessionsCount}</span>)
            </button>
            <button
              type="button"
              onClick={() => setScope('all')}
              aria-pressed={scope === 'all'}
              className={`min-h-[38px] px-3.5 py-1.5 rounded-lg text-xs transition-all whitespace-nowrap shrink-0 cursor-pointer ${
                scope === 'all'
                  ? 'bg-white text-slate-900 font-extrabold shadow-sm'
                  : 'text-slate-600 font-semibold hover:text-slate-900'
              }`}
            >
              كافة الجلسات (
              <span className="font-mono tabular-nums">{stats.totalSessionsCount}</span>)
            </button>
          </div>
        </div>
      </div>

      {/* Body Area */}
      <div className="border-t border-slate-100 mt-5 pt-5">
        {isLoading ? (
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-6" aria-busy="true">
            <div className="xl:col-span-5 h-[280px] rounded-2xl bg-slate-100/80" />
            <div className="xl:col-span-7 h-[280px] rounded-2xl bg-slate-100/80" />
          </div>
        ) : stats.totalSubmissionsCount === 0 ? (
          <div className="py-10 px-4 text-center space-y-3">
            <div className="w-11 h-11 rounded-2xl bg-slate-100 text-slate-500 flex items-center justify-center mx-auto">
              <PieChartIcon className="w-5 h-5" />
            </div>
            <div className="space-y-1 max-w-md mx-auto">
              <p className="text-sm font-extrabold text-slate-800">
                {stats.receivedSubmissionsCount > 0 && !isSimulationData
                  ? `تم استلام ${stats.receivedSubmissionsCount} مشاركة — غير متاح للتحليل الموثوق بعد`
                  : scope === 'active'
                  ? 'لا توجد استجابات محللة في الجلسات النشطة حالياً'
                  : 'لم تُسجَّل أي استجابات تشخيصية بعد'}
              </p>
              <p className="text-xs text-slate-500 leading-relaxed">
                {stats.receivedSubmissionsCount > 0 && !isSimulationData
                  ? 'المشاركات المستلمة تبقى محفوظة للأستاذ، لكنها لا تدخل في التوزيع والنسب إلا بعد التحقق التشفيري من توقيع الخادم.'
                  : scope === 'active' && stats.allScopeTotalSubmissionsCount > 0
                  ? `تتوفر ${stats.allScopeTotalSubmissionsCount} استجابة مُتحقَّق منها ضمن الجلسات المغلقة أو المجمدة؛ يمكنك التبديل لعرضها الآن.`
                  : 'بمجرد استقبال أول مشاركة تلميذ مُتحقَّق منها في جلسة تشخيصية، سيظهر هنا التوزيع التفاعلي للتصنيفات الفلسفية.'}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
              {scope === 'active' && stats.allScopeTotalSubmissionsCount > 0 && (
                <button
                  type="button"
                  onClick={() => setScope('all')}
                  className="min-h-[40px] px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  عرض كافة الجلسات (
                  <span className="font-mono tabular-nums">
                    {stats.allScopeTotalSubmissionsCount}
                  </span>
                  )
                </button>
              )}
              {onCreateSession && (
                <button
                  type="button"
                  onClick={onCreateSession}
                  className="min-h-[40px] px-4 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-800 text-xs font-bold transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>إنشاء جلسة جديدة</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-stretch">
            {/* Right Column: Recharts Donut Distribution */}
            <div className="xl:col-span-5 flex flex-col justify-between min-w-0">
              <div className="flex items-center justify-between gap-2 mb-3">
                <h4 className="text-xs font-extrabold text-slate-700 inline-flex items-center gap-1.5">
                  <PieChartIcon className="w-4 h-4 text-slate-500 shrink-0" />
                  <span>النسب الإجمالية للتصنيفات الفلسفية</span>
                </h4>
                <span className="text-[11px] text-slate-400">انقر للتركيز</span>
              </div>

              <div className="relative h-[220px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={stats.nonZeroSlices}
                      cx="50%"
                      cy="50%"
                      innerRadius={60}
                      outerRadius={88}
                      paddingAngle={stats.nonZeroSlices.length > 1 ? 3 : 0}
                      dataKey="count"
                      nameKey="label"
                      stroke="none"
                      onClick={(_, idx) => {
                        const target = stats.nonZeroSlices[idx];
                        if (target) toggleFocusedStyle(target.style);
                      }}
                      className="cursor-pointer outline-none"
                    >
                      {stats.nonZeroSlices.map((entry) => {
                        const isDimmed = Boolean(focusedStyle && focusedStyle !== entry.style);
                        return (
                          <Cell
                            key={`donut-slice-${entry.style}`}
                            fill={entry.color}
                            fillOpacity={isDimmed ? 0.28 : 1}
                          />
                        );
                      })}
                    </Pie>
                    <Tooltip
                      content={({ active, payload }) => {
                        if (!active || !payload || !payload.length) return null;
                        const slice = payload[0].payload;
                        return (
                          <div
                            dir="rtl"
                            className="bg-slate-900 border border-slate-800 text-white rounded-xl px-3.5 py-2.5 shadow-lg text-right text-xs space-y-1"
                          >
                            <p className="font-extrabold" style={{ color: slice.color }}>
                              {slice.label}
                            </p>
                            <p className="text-slate-200 font-mono tabular-nums">
                              العدد: <span className="font-bold text-white">{slice.count}</span>{' '}
                              تلميذ(ة)
                            </p>
                            <p className="text-slate-300 font-mono tabular-nums">
                              الحصة: <span className="font-bold text-white">{slice.percentage}%</span>
                            </p>
                          </div>
                        );
                      }}
                    />
                  </PieChart>
                </ResponsiveContainer>

                {/* Center Tabular Total */}
                <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
                  <span className="text-2xl font-black text-slate-900 font-mono tabular-nums leading-none">
                    {focusedStyle
                      ? stats.classificationSlices.find((s) => s.style === focusedStyle)?.count ?? 0
                      : stats.totalSubmissionsCount}
                  </span>
                  <span className="text-[11px] font-bold text-slate-500 mt-1">
                    {focusedStyle ? PHILOSOPHICAL_STYLE_META[focusedStyle].shortLabel : 'استجابة'}
                  </span>
                </div>
              </div>

              {/* Clean Interactive 4-Row Legend (Zero-Pill) */}
              <div className="mt-3 border-t border-slate-100 divide-y divide-slate-100">
                {stats.classificationSlices.map((slice) => {
                  const isFocused = focusedStyle === slice.style;
                  const isDimmed = Boolean(focusedStyle && !isFocused);
                  return (
                    <button
                      key={slice.style}
                      type="button"
                      onClick={() => toggleFocusedStyle(slice.style)}
                      aria-pressed={isFocused}
                      className={`w-full py-2.5 px-2 flex items-center justify-between gap-3 text-right transition-opacity cursor-pointer hover:bg-slate-50 rounded-lg ${
                        isFocused ? 'bg-slate-50 font-extrabold' : ''
                      } ${isDimmed ? 'opacity-45' : 'opacity-100'}`}
                    >
                      <span className="inline-flex items-center gap-2 min-w-0">
                        <span
                          className="w-2.5 h-2.5 rounded-sm shrink-0"
                          style={{ backgroundColor: slice.color }}
                        />
                        <span className="text-xs font-bold text-slate-800 truncate">
                          {slice.label}
                        </span>
                      </span>
                      <span className="text-xs font-mono tabular-nums text-slate-700 shrink-0">
                        <span className="font-bold">{slice.count}</span>{' '}
                        <span className="text-slate-400">({slice.percentage}%)</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Left Column: Recharts Stacked Bar Comparison Across Sessions */}
            <div className="xl:col-span-7 xl:border-r xl:border-slate-100 xl:pr-6 flex flex-col justify-between min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <h4 className="text-xs font-extrabold text-slate-700 inline-flex items-center gap-1.5">
                  <BarChart3 className="w-4 h-4 text-slate-500 shrink-0" />
                  <span>مقارنة التصنيفات حسب الجلسات</span>
                </h4>

                <div className="flex items-center gap-2 text-[11px] text-slate-500">
                  {stats.hiddenSessionsCount > 0 && (
                    <span className="font-mono tabular-nums">
                      أعلى {stats.sessionBreakdown.length} من {stats.includedSessionsCount} جلسة
                    </span>
                  )}
                  {selectedSessionId !== 'all' && (
                    <button
                      type="button"
                      onClick={() => onSelectSession('all')}
                      className="text-sky-700 hover:text-sky-900 font-bold underline underline-offset-2 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      عرض كل الجلسات
                    </button>
                  )}
                </div>
              </div>

              {stats.sessionBreakdown.length === 0 ? (
                <div className="flex-1 min-h-[260px] flex items-center justify-center text-xs text-slate-400">
                  لا توجد جلسات مطابقة لعرض المقارنة.
                </div>
              ) : (
                <div className="h-[310px] w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={stats.sessionBreakdown}
                      margin={{ top: 10, right: 8, left: -18, bottom: 20 }}
                      barCategoryGap="24%"
                    >
                      <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" />
                      <XAxis
                        dataKey="shortLabel"
                        tick={{ fill: '#475569', fontSize: 11, fontWeight: 600 }}
                        axisLine={{ stroke: '#e2e8f0' }}
                        tickLine={false}
                        interval={0}
                        angle={stats.sessionBreakdown.length > 4 ? -15 : 0}
                        textAnchor={stats.sessionBreakdown.length > 4 ? 'end' : 'middle'}
                        height={stats.sessionBreakdown.length > 4 ? 52 : 34}
                      />
                      <YAxis
                        allowDecimals={false}
                        tick={{ fill: '#64748b', fontSize: 11 }}
                        axisLine={false}
                        tickLine={false}
                      />
                      <Tooltip
                        cursor={{ fill: 'rgba(15, 23, 42, 0.04)' }}
                        content={({ active, payload }) => {
                          if (!active || !payload || !payload.length) return null;
                          const row = payload[0].payload as SessionComparisonPoint;
                          return (
                            <div
                              dir="rtl"
                              className="bg-slate-900 border border-slate-800 text-white rounded-xl p-3.5 shadow-xl text-right text-xs min-w-[210px] space-y-2"
                            >
                              <div className="border-b border-slate-800 pb-1.5">
                                <p className="font-extrabold text-white">{row.title}</p>
                                <p className="text-[11px] text-slate-400 mt-0.5">
                                  {row.classLabel ? `${row.classLabel} · ` : ''}
                                  <span className="font-mono">{row.sessionId}</span> ·{' '}
                                  {row.isActive ? 'نشطة' : 'مغلقة'}
                                </p>
                              </div>
                              <div className="space-y-1">
                                {PHILOSOPHICAL_STYLES_ORDER.map((style) => {
                                  const meta = PHILOSOPHICAL_STYLE_META[style];
                                  const count = row[style];
                                  return (
                                    <div
                                      key={style}
                                      className="flex items-center justify-between gap-4"
                                    >
                                      <span className="inline-flex items-center gap-1.5 text-slate-200">
                                        <span
                                          className="w-2 h-2 rounded-sm shrink-0"
                                          style={{ backgroundColor: meta.color }}
                                        />
                                        <span>{meta.label}</span>
                                      </span>
                                      <span className="font-mono tabular-nums font-bold text-white">
                                        {count}
                                      </span>
                                    </div>
                                  );
                                })}
                              </div>
                              <div className="border-t border-slate-800 pt-1.5 flex items-center justify-between text-[11px] text-slate-300">
                                <span>إجمالي الاستجابات</span>
                                <span className="font-mono tabular-nums font-bold text-white">
                                  {row.total}
                                </span>
                              </div>
                            </div>
                          );
                        }}
                      />

                      {PHILOSOPHICAL_STYLES_ORDER.map((style, idx) => {
                        const meta = PHILOSOPHICAL_STYLE_META[style];
                        const isTopSeries = idx === PHILOSOPHICAL_STYLES_ORDER.length - 1;
                        const dimmed = Boolean(focusedStyle && focusedStyle !== style);
                        return (
                          <Bar
                            key={style}
                            dataKey={style}
                            name={meta.label}
                            stackId="styles"
                            fill={meta.color}
                            fillOpacity={dimmed ? 0.22 : 1}
                            maxBarSize={44}
                            radius={isTopSeries ? [6, 6, 0, 0] : [0, 0, 0, 0]}
                            className="cursor-pointer"
                            onClick={handleBarClick}
                          />
                        );
                      })}
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}

              <p className="text-[11px] text-slate-400 mt-2">
                انقر على عمود أي جلسة لتصفية قائمة التلاميذ أدناه مباشرةً حسب تلك الجلسة.
              </p>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
