/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { StudentSubmission } from '../types';

export interface ClassComparisonCsvRow {
  sessionId: string;
  title: string;
  levelStream: string;
  count: number;
  critical: number;
  curiosity: number;
  fear: number;
  shallow: number;
  credibility: number;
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
 * Exports filtered/sorted student submissions to an Excel-compatible Arabic CSV file.
 */
export function exportSubmissionsToCsv(
  submissions: StudentSubmission[],
  filename = `philoscan_results_${new Date().toISOString().slice(0, 10)}.csv`
): void {
  const headers = [
    'اسم التلميذ',
    'الجلسة',
    'المستوى',
    'الشعبة',
    'القسم',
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

  downloadCsvFile(filename, headers, rows);
}

/**
 * Exports cross-class comparison rows to an Excel-compatible Arabic CSV file.
 */
export function exportClassComparisonToCsv(
  rows: ClassComparisonCsvRow[],
  filename = `philoscan_classes_comparison_${new Date().toISOString().slice(0, 10)}.csv`
): void {
  const headers = [
    'رمز الجلسة',
    'عنوان الجلسة / الفصل',
    'المستوى والشعبة',
    'عدد المشاركين',
    'متوسط التفكير النقدي (%)',
    'متوسط الفضول المعرفي (%)',
    'متوسط الخوف المعرفي (%)',
    'متوسط التفكير السطحي (%)',
    'متوسط المصداقية (%)',
    'إجمالي التناقضات',
    'العائق المعرفي الأبرز',
  ];

  const dataRows = rows.map((row) => [
    row.sessionId,
    row.title,
    row.levelStream,
    row.count,
    row.critical,
    row.curiosity,
    row.fear,
    row.shallow,
    row.credibility,
    row.contradictionsCount,
    row.topObstacle,
  ]);

  downloadCsvFile(filename, headers, dataRows);
}
