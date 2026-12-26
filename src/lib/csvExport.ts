/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { StudentSubmission } from '../types';
import {
  UNAVAILABLE_METRIC_LABEL_AR,
  getVerificationStatusLabelAr,
  resolveSubmissionVerificationStatus,
  type SubmissionVerificationMap,
} from './verifiedAnalytics';

export interface ClassComparisonCsvRow {
  sessionId: string;
  title: string;
  levelStream: string;
  count: number;
  receivedCount?: number;
  verifiedCount?: number;
  critical: number | null;
  curiosity: number | null;
  fear: number | null;
  shallow: number | null;
  credibility: number | null;
  contradictionsCount: number;
  topObstacle: string;
}

/**
 * Escapes a single CSV cell safely, neutralizing formula-injection prefixes
 * (=, +, -, @, tab, CR) so exported spreadsheets cannot execute unintended formulas.
 */
export function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const formulaSafe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  const escaped = formulaSafe.replace(/"/g, '""');
  return `"${escaped}"`;
}

/**
 * Builds a UTF-8 BOM-prefixed CSV document string for crisp Arabic support in Microsoft Excel.
 */
export function buildCsvContent(headers: string[], rows: unknown[][]): string {
  const lines = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((row) => row.map(escapeCsvCell).join(',')),
  ];
  return `\uFEFF${lines.join('\r\n')}`;
}

/**
 * Triggers a browser CSV download from headers and row values.
 */
export function downloadCsvFile(filename: string, headers: string[], rows: unknown[][]): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const csv = buildCsvContent(headers, rows);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename.endsWith('.csv') ? filename : `${filename}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Pure row builder for submission CSV exports (used by both browser downloads and unit tests).
 * Keeps every received submission visible with its explicit fail-closed server verification status.
 */
export function buildSubmissionsCsvData(
  submissions: StudentSubmission[],
  verificationMap?: SubmissionVerificationMap
): { headers: string[]; rows: unknown[][] } {
  const headers = [
    'اسم التلميذ',
    'الجلسة',
    'المستوى',
    'الشعبة',
    'القسم',
    'حالة التحقق من التوقيع',
    'محتسب في المؤشرات الموثوقة',
    'التصنيف المعتمد',
    'التفكير النقدي (%)',
    'الفضول المعرفي (%)',
    'الخوف المعرفي (%)',
    'التفكير السطحي (%)',
    'المصداقية (%)',
    'عدد التناقضات',
    'العائق المعرفي الأبرز',
    'ملاحظات الأستاذ',
    'تاريخ الإرسال',
  ];

  const rows = submissions.map((sub) => {
    const verificationStatus = resolveSubmissionVerificationStatus(sub, verificationMap);
    const isVerified = verificationStatus === 'verified';
    const m = sub.analysis?.metrics;
    const credibility = Math.round(
      sub.analysis?.credibilityAssessment?.overallScore ?? sub.reliabilityIndex ?? 100
    );
    const topObstacle = sub.analysis?.cognitiveObstacles?.[0]?.title || '—';
    return [
      sub.studentName || sub.student_name || 'غير محدد',
      sub.sessionId || sub.session_id || '—',
      sub.level || '—',
      sub.stream || '—',
      sub.classNumber || sub.class || '—',
      getVerificationStatusLabelAr(verificationStatus),
      isVerified ? 'نعم' : 'لا',
      sub.overriddenClassification || sub.analysis?.classification || '—',
      Math.round(m?.criticalThinking ?? 0),
      Math.round(m?.cognitiveCuriosity ?? 0),
      Math.round(m?.cognitiveFear ?? 0),
      Math.round(m?.shallowThinking ?? 0),
      credibility,
      sub.analysis?.contradictions?.length ?? 0,
      topObstacle,
      sub.teacherNotes || '',
      sub.submittedAt ? new Date(sub.submittedAt).toLocaleString('ar-MA') : '—',
    ];
  });

  return { headers, rows };
}

/**
 * Exports filtered/sorted student submissions to an Excel-compatible Arabic CSV file.
 */
export function exportSubmissionsToCsv(
  submissions: StudentSubmission[],
  filename = `philoscan_results_${new Date().toISOString().slice(0, 10)}.csv`,
  verificationMap?: SubmissionVerificationMap
): void {
  const { headers, rows } = buildSubmissionsCsvData(submissions, verificationMap);
  downloadCsvFile(filename, headers, rows);
}

/**
 * Pure row builder for cross-class comparison CSV exports.
 */
export function buildClassComparisonCsvData(
  rows: ClassComparisonCsvRow[]
): { headers: string[]; rows: unknown[][] } {
  const headers = [
    'رمز الجلسة',
    'عنوان الجلسة / الفصل',
    'المستوى والشعبة',
    'المشاركات المستلمة',
    'المشاركات المُتحقَّق منها',
    'متوسط التفكير النقدي (%)',
    'متوسط الفضول المعرفي (%)',
    'متوسط الخوف المعرفي (%)',
    'متوسط التفكير السطحي (%)',
    'متوسط المصداقية (%)',
    'إجمالي التناقضات',
    'العائق المعرفي الأبرز',
  ];

  const fmt = (val: number | null) => (val === null ? UNAVAILABLE_METRIC_LABEL_AR : val);

  const dataRows = rows.map((row) => [
    row.sessionId,
    row.title,
    row.levelStream,
    row.receivedCount ?? row.count,
    row.verifiedCount ?? row.count,
    fmt(row.critical),
    fmt(row.curiosity),
    fmt(row.fear),
    fmt(row.shallow),
    fmt(row.credibility),
    row.contradictionsCount,
    row.topObstacle,
  ]);

  return { headers, rows: dataRows };
}

/**
 * Exports cross-class comparison rows to an Excel-compatible Arabic CSV file.
 */
export function exportClassComparisonToCsv(
  rows: ClassComparisonCsvRow[],
  filename = `philoscan_classes_comparison_${new Date().toISOString().slice(0, 10)}.csv`
): void {
  const { headers, rows: dataRows } = buildClassComparisonCsvData(rows);
  downloadCsvFile(filename, headers, dataRows);
}
