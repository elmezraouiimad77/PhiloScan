/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DiagnosticSession, StudentSubmission, ThinkingStyle } from '../src/types';
import {
  UNAVAILABLE_METRIC_LABEL_AR,
  formatVerifiedMetric,
  getVerificationStatusLabelAr,
  isSubmissionVerified,
  partitionSubmissionsByVerification,
  resolveSubmissionVerificationStatus,
  selectSubmissionsForAggregation,
  type SubmissionVerificationMap,
} from '../src/lib/verifiedAnalytics';
import { aggregateSessionRepresentations } from '../src/lib/representationStats';
import {
  buildClassComparisonRows,
  buildDepartmentSummaryTextAr,
  buildRepresentationGroups,
  compareClassesOnSameForm,
  scrubProjectorSummary,
} from '../src/lib/classroomInsights';
import {
  buildClassComparisonCsvData,
  buildSubmissionsCsvData,
} from '../src/lib/csvExport';
import {
  signAnalysisEnvelope,
  verifyAnalysisEnvelope,
} from '../src/server/canonicalSigning';

const BASE_ANSWERS = {
  philosophyMeaning: 'تساؤل نقدي وبناء حجة',
  sourceOfIdea: 'المدرسة',
  feelingWhenHearing: 'فضول',
  feelingJustification: 'رغبة في الفهم',
  reactionToFreedomQuestion: 'أفكر بأمثلة واقعية',
  selectedPhilosophicalQuestions: ['هل الإنسان حر؟'],
  valueRating: 4,
  philosophyPrimaryGoal: 'التفكير النقدي',
  debateReaction: 'أناقش بالحجة',
  expectSuccess: 'نعم',
};

function makeSub(
  id: string,
  sessionId: string,
  critical: number,
  classification: ThinkingStyle,
  extra?: Partial<StudentSubmission> & Record<string, unknown>
): StudentSubmission {
  return {
    id,
    studentName: `تلميذ ${id}`,
    sessionId,
    submittedAt: '2026-12-26T08:00:00.000Z',
    answers: BASE_ANSWERS,
    analysis: {
      metrics: {
        criticalThinking: critical,
        cognitiveCuriosity: 60,
        shallowThinking: 20,
        cognitiveFear: 15,
      },
      classification,
      explanation: 'ملخص تشخيصي',
      pedagogicalRecommendation: 'توجيه بيداغوجي',
      cognitiveObstacles: [
        {
          title: `عائق-${id}`,
          category: 'ابستمولوجي',
          severity: 'متوسط',
          evidence: 'دليل نصي',
          intervention: 'تدخل ديدكتيكي',
        },
      ],
    },
    reliabilityIndex: 90,
    ...(extra as Partial<StudentSubmission>),
  };
}

function makeSession(sessionId: string, formId = 'form-1', classNumber = '1'): DiagnosticSession {
  return {
    sessionId,
    teacherId: 'tch-1',
    teacherEmail: 'teacher@philoscan.edu',
    institution: 'ثانوية ابن رشد',
    province: 'الرباط',
    level: 'ثانية باك',
    stream: 'الآداب',
    classNumber,
    title: `تشخيص ${sessionId}`,
    createdAt: '2026-12-26T07:00:00.000Z',
    formId,
    formTitle: 'استمارة التشخيص',
    isActive: true,
    isFrozen: false,
    supervisedMode: true,
  };
}

test('C1.3.2 (1-8,10): separates received vs verified submissions strictly fail-closed and ignores client-written trust fields', () => {
  const validSub = makeSub('sub-valid', 'PS-1', 80, 'تفكير نقدي');
  const forgedSub = makeSub('sub-forged', 'PS-1', 0, 'خوف معرفي', {
    signatureIntegrity: 'valid',
    trustedAnalysis: true,
    analysisStatus: 'verified',
  });
  const tamperedSub = makeSub('sub-tampered', 'PS-1', 100, 'تفكير نقدي', {
    signatureIntegrity: 'valid',
    trustedAnalysis: true,
  });
  const replayedSub = makeSub('sub-replayed', 'PS-1', 10, 'تفكير سطحي');
  const expiredSub = makeSub('sub-expired', 'PS-1', 15, 'تفكير سطحي');
  const unsignedSub = makeSub('sub-unsigned', 'PS-1', 5, 'خوف معرفي');
  const pendingSub = makeSub('sub-pending', 'PS-1', 99, 'تفكير نقدي', {
    signatureIntegrity: 'valid',
    trustedAnalysis: true,
  });
  const unavailableSub = makeSub('sub-unavailable', 'PS-1', 95, 'فضول معرفي', {
    signatureIntegrity: 'valid',
    trustedAnalysis: true,
  });

  const allSubs = [
    validSub,
    forgedSub,
    tamperedSub,
    replayedSub,
    expiredSub,
    unsignedSub,
    pendingSub,
    unavailableSub,
  ];

  const verificationMap: SubmissionVerificationMap = {
    'sub-valid': { valid: true, signatureIntegrity: 'valid' },
    'sub-forged': { valid: false, signatureIntegrity: 'invalid' },
    'sub-tampered': { valid: false, signatureIntegrity: 'tampered' },
    'sub-replayed': { valid: false, signatureIntegrity: 'replayed' },
    'sub-expired': { valid: false, signatureIntegrity: 'expired' },
    'sub-unsigned': { valid: false, signatureIntegrity: 'unsigned' },
    // sub-pending intentionally omitted (missing entry -> pending / excluded)
    'sub-unavailable': { valid: false, signatureIntegrity: 'unavailable' },
  };

  const part = partitionSubmissionsByVerification(allSubs, verificationMap);

  // All 8 remain visible to teacher in received list
  assert.equal(part.received.length, 8);
  assert.equal(part.counts.received, 8);

  // ONLY the single server-verified submission enters verified pool
  assert.equal(part.verified.length, 1);
  assert.equal(part.counts.verified, 1);
  assert.equal(part.verified[0].id, 'sub-valid');
  assert.equal(part.counts.unverified, 7);

  // Individual status mapping
  assert.equal(resolveSubmissionVerificationStatus(validSub, verificationMap), 'verified');
  assert.equal(resolveSubmissionVerificationStatus(forgedSub, verificationMap), 'invalid');
  assert.equal(resolveSubmissionVerificationStatus(tamperedSub, verificationMap), 'tampered');
  assert.equal(resolveSubmissionVerificationStatus(replayedSub, verificationMap), 'replayed');
  assert.equal(resolveSubmissionVerificationStatus(expiredSub, verificationMap), 'expired');
  assert.equal(resolveSubmissionVerificationStatus(unsignedSub, verificationMap), 'unsigned');
  assert.equal(resolveSubmissionVerificationStatus(pendingSub, verificationMap), 'pending');
  assert.equal(resolveSubmissionVerificationStatus(unavailableSub, verificationMap), 'unavailable');

  // Arabic labels exist for every status
  assert.equal(getVerificationStatusLabelAr('verified'), 'مُتحقَّق منه');
  assert.equal(getVerificationStatusLabelAr('pending'), 'بانتظار التحقق');
  assert.equal(getVerificationStatusLabelAr('unavailable'), 'التحقق غير متاح');

  // Missing verificationMap entirely is strictly Fail-Closed even with client-forged flags
  assert.equal(isSubmissionVerified(forgedSub, undefined), false);
  assert.equal(isSubmissionVerified(pendingSub, undefined), false);
  assert.equal(selectSubmissionsForAggregation(allSubs, undefined).eligible.length, 0);

  // Valid flag true WITHOUT signatureIntegrity === 'valid' must NOT be trusted
  assert.equal(
    isSubmissionVerified(validSub, {
      'sub-valid': { valid: true, signatureIntegrity: 'invalid' },
    }),
    false
  );
  // signatureIntegrity === 'valid' WITHOUT valid === true must NOT be trusted
  assert.equal(
    isSubmissionVerified(validSub, {
      'sub-valid': { valid: false, signatureIntegrity: 'valid' },
    }),
    false
  );
});

test('C1.3.2 (9): unverified submissions never inflate or deflate averages, classifications, or obstacles across all helpers', () => {
  const sessions = [makeSession('PS-1', 'form-1', '1'), makeSession('PS-2', 'form-1', '2')];
  const verified1 = makeSub('v1', 'PS-1', 80, 'تفكير نقدي');
  const verified2 = makeSub('v2', 'PS-1', 60, 'فضول معرفي');
  const verified3 = makeSub('v3', 'PS-2', 50, 'تفكير سطحي');
  // Unverified outliers trying to skew PS-1 down to ~35 or up to ~95
  const tamperedHigh = makeSub('t1', 'PS-1', 100, 'خوف معرفي');
  const forgedLow = makeSub('f1', 'PS-1', 0, 'خوف معرفي');
  const unavailableOutlier = makeSub('u1', 'PS-1', 0, 'خوف معرفي');

  const allSubs = [verified1, verified2, verified3, tamperedHigh, forgedLow, unavailableOutlier];
  const verificationMap: SubmissionVerificationMap = {
    v1: { valid: true, signatureIntegrity: 'valid' },
    v2: { valid: true, signatureIntegrity: 'valid' },
    v3: { valid: true, signatureIntegrity: 'valid' },
    t1: { valid: false, signatureIntegrity: 'tampered' },
    f1: { valid: false, signatureIntegrity: 'invalid' },
    u1: { valid: false, signatureIntegrity: 'unavailable' },
  };

  // 1) representationStats
  const repStats = aggregateSessionRepresentations(sessions, allSubs, 'active', 8, {
    verificationMap,
  });
  assert.equal(repStats.receivedSubmissionsCount, 6);
  assert.equal(repStats.verifiedSubmissionsCount, 3);
  assert.equal(repStats.unverifiedSubmissionsCount, 3);
  // If unverified 'خوف معرفي' entered, fear would dominate at 50%!
  const fearSlice = repStats.classificationSlices.find((s) => s.style === 'خوف معرفي');
  assert.equal(fearSlice?.count, 0);
  assert.equal(fearSlice?.percentage, 0);

  // 2) buildRepresentationGroups
  const groups = buildRepresentationGroups(allSubs, { verificationMap });
  assert.equal(groups.reduce((sum, g) => sum + g.count, 0), 3);
  assert.equal(groups.find((g) => g.style === 'خوف معرفي')?.count, 0);

  // 3) scrubProjectorSummary on PS-1 (only v1=80 and v2=60 -> avg 70)
  const ps1Subs = allSubs.filter((s) => s.sessionId === 'PS-1');
  const proj = scrubProjectorSummary(ps1Subs, sessions[0], { verificationMap });
  assert.equal(proj.receivedCount, 5);
  assert.equal(proj.verifiedCount, 2);
  assert.equal(proj.unverifiedCount, 3);
  assert.equal(proj.avgCritical, 70);
  assert.ok(proj.topObstacles.every((o) => o.title === 'عائق-v1' || o.title === 'عائق-v2'));

  // 4) buildClassComparisonRows & compareClassesOnSameForm
  const rows = buildClassComparisonRows(sessions, allSubs, { verificationMap });
  const row1 = rows.find((r) => r.sessionId === 'PS-1')!;
  const row2 = rows.find((r) => r.sessionId === 'PS-2')!;
  assert.equal(row1.receivedCount, 5);
  assert.equal(row1.verifiedCount, 2);
  assert.equal(row1.critical, 70);
  assert.equal(row2.receivedCount, 1);
  assert.equal(row2.verifiedCount, 1);
  assert.equal(row2.critical, 50);
  const cmp = compareClassesOnSameForm(rows, 'PS-1', 'PS-2');
  assert.equal(cmp?.deltas.critical, 20);

  // 5) buildDepartmentSummaryTextAr
  const summary = buildDepartmentSummaryTextAr(sessions[0], ps1Subs, 'أ. اختبار', {
    verificationMap,
  });
  assert.match(summary, /المشاركات المستلمة: 5/);
  assert.match(summary, /المشاركات المُتحقَّق منها \(الداخلة في المؤشرات\): 2/);
  assert.match(summary, /التفكير النقدي: 70%/);
});

test('C1.3.2: when zero submissions are verified, metrics return null / غير متاح instead of misleading 0%', () => {
  const sessions = [makeSession('PS-ZERO')];
  const unverifiedSubs = [
    makeSub('u1', 'PS-ZERO', 85, 'تفكير نقدي', { signatureIntegrity: 'valid' }),
    makeSub('u2', 'PS-ZERO', 90, 'فضول معرفي'),
  ];

  // Empty map (server unreachable or not checked yet)
  assert.equal(formatVerifiedMetric(0, 0), UNAVAILABLE_METRIC_LABEL_AR);
  assert.equal(formatVerifiedMetric(85, 0), UNAVAILABLE_METRIC_LABEL_AR);
  assert.equal(formatVerifiedMetric(85, 1), '85%');

  const rep = aggregateSessionRepresentations(sessions, unverifiedSubs, 'active', 8, {
    verificationMap: {},
  });
  assert.equal(rep.receivedSubmissionsCount, 2);
  assert.equal(rep.verifiedSubmissionsCount, 0);
  assert.equal(rep.dominantStyle, null);
  assert.equal(rep.dominantPercentage, null);

  const proj = scrubProjectorSummary(unverifiedSubs, sessions[0], { verificationMap: {} });
  assert.equal(proj.hasVerifiedData, false);
  assert.equal(proj.receivedCount, 2);
  assert.equal(proj.verifiedCount, 0);
  assert.equal(proj.avgCritical, null);
  assert.equal(proj.dominantStyle, null);

  const rows = buildClassComparisonRows(sessions, unverifiedSubs, { verificationMap: {} });
  assert.equal(rows[0].receivedCount, 2);
  assert.equal(rows[0].verifiedCount, 0);
  assert.equal(rows[0].critical, null);
  assert.equal(rows[0].topObstacle, UNAVAILABLE_METRIC_LABEL_AR);

  const summary = buildDepartmentSummaryTextAr(sessions[0], unverifiedSubs, 'أ. اختبار', {
    verificationMap: {},
  });
  assert.match(summary, /التفكير النقدي: غير متاح/);
  assert.match(summary, /النمط المهيمن: غير متاح/);

  const cmpCsv = buildClassComparisonCsvData(rows);
  assert.ok(cmpCsv.rows[0].includes(UNAVAILABLE_METRIC_LABEL_AR));
});

test('C1.3.2: CSV export keeps all received submissions visible with explicit server verification status column', () => {
  const subs = [
    makeSub('s-ok', 'PS-1', 80, 'تفكير نقدي'),
    makeSub('s-bad', 'PS-1', 10, 'خوف معرفي'),
    makeSub('s-unavail', 'PS-1', 20, 'تفكير سطحي'),
  ];
  const verificationMap: SubmissionVerificationMap = {
    's-ok': { valid: true, signatureIntegrity: 'valid' },
    's-bad': { valid: false, signatureIntegrity: 'tampered' },
    's-unavail': { valid: false, signatureIntegrity: 'unavailable' },
  };
  const { headers, rows } = buildSubmissionsCsvData(subs, verificationMap);
  const statusIdx = headers.indexOf('حالة التحقق من التوقيع');
  const includedIdx = headers.indexOf('محتسب في المؤشرات الموثوقة');
  assert.ok(statusIdx >= 0);
  assert.ok(includedIdx >= 0);
  assert.equal(rows.length, 3);
  assert.equal(rows[0][statusIdx], 'مُتحقَّق منه');
  assert.equal(rows[0][includedIdx], 'نعم');
  assert.equal(rows[1][statusIdx], 'تم التلاعب');
  assert.equal(rows[1][includedIdx], 'لا');
  assert.equal(rows[2][statusIdx], 'التحقق غير متاح');
  assert.equal(rows[2][includedIdx], 'لا');
});

test('C1.3.2: real HMAC sign/verify distinguishes valid vs tampered vs unsigned envelopes for server cohort filtering', () => {
  const sub = makeSub('PS-1_uid1', 'PS-1', 75, 'تفكير نقدي', { studentAuthUid: 'uid1' });
  const envelope = signAnalysisEnvelope({
    submissionId: sub.id,
    sessionId: sub.sessionId!,
    studentAuthUid: 'uid1',
    answers: sub.answers,
    analysis: sub.analysis,
    analysisOrigin: 'heuristic',
  });

  const okRes = verifyAnalysisEnvelope({
    envelope,
    submissionId: sub.id,
    sessionId: sub.sessionId!,
    studentAuthUid: 'uid1',
    answers: sub.answers,
    analysis: sub.analysis,
    consumeReplayNonce: false,
  });
  assert.equal(okRes.valid, true);
  assert.equal(okRes.signatureIntegrity, 'valid');

  const tamperedAnalysis = {
    ...sub.analysis,
    metrics: { ...sub.analysis.metrics, criticalThinking: 99 },
  };
  const tamperedRes = verifyAnalysisEnvelope({
    envelope,
    submissionId: sub.id,
    sessionId: sub.sessionId!,
    studentAuthUid: 'uid1',
    answers: sub.answers,
    analysis: tamperedAnalysis,
    consumeReplayNonce: false,
  });
  assert.equal(tamperedRes.valid, false);
  assert.equal(tamperedRes.signatureIntegrity, 'tampered');

  const unsignedRes = verifyAnalysisEnvelope({
    envelope: undefined,
    submissionId: sub.id,
    sessionId: sub.sessionId!,
    studentAuthUid: 'uid1',
    answers: sub.answers,
    analysis: sub.analysis,
    consumeReplayNonce: false,
  });
  assert.equal(unsignedRes.valid, false);
  assert.equal(unsignedRes.signatureIntegrity, 'unsigned');
});

test('C1.3.2 static wiring: AnalyticalReport, TeacherDashboard, widgets, PrintReportPortal, and server evaluate-session enforce fail-closed verification', () => {
  const reportSrc = fs.readFileSync(path.resolve('src/components/AnalyticalReport.tsx'), 'utf8');
  const dashboardSrc = fs.readFileSync(path.resolve('src/components/TeacherDashboard.tsx'), 'utf8');
  const widgetSrc = fs.readFileSync(
    path.resolve('src/components/ActiveSessionsRepresentationsWidget.tsx'),
    'utf8'
  );
  const comparisonSrc = fs.readFileSync(
    path.resolve('src/components/ClassComparisonPanel.tsx'),
    'utf8'
  );
  const groupsSrc = fs.readFileSync(
    path.resolve('src/components/ProfileGroupsPanel.tsx'),
    'utf8'
  );
  const statsSrc = fs.readFileSync(path.resolve('src/components/StudentStatistics.tsx'), 'utf8');
  const printSrc = fs.readFileSync(path.resolve('src/components/PrintReportPortal.tsx'), 'utf8');
  const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf8');

  assert.ok(reportSrc.includes('selectSubmissionsForAggregation'));
  assert.ok(reportSrc.includes('partitionSubmissionsByVerification'));
  assert.ok(reportSrc.includes("signatureIntegrity: 'unavailable'"));
  assert.ok(reportSrc.includes('formatVerifiedMetric'));
  assert.ok(reportSrc.includes('effectiveVerificationMap'));

  assert.ok(dashboardSrc.includes('verifiedSubmissionsForSelectedSession'));
  assert.ok(dashboardSrc.includes('verificationMap={studentVerificationMap}'));
  assert.ok(dashboardSrc.includes('onVerificationMapChange='));

  assert.ok(widgetSrc.includes('verificationMap'));
  assert.ok(comparisonSrc.includes('verificationOptions'));
  assert.ok(groupsSrc.includes('verificationOptions'));
  assert.ok(statsSrc.includes('selectSubmissionsForAggregation'));
  assert.ok(printSrc.includes('selectSubmissionsForAggregation'));

  assert.ok(serverSrc.includes('filterVerifiedSubmissionsForCohort'));
  assert.ok(serverSrc.includes('excludedUnverifiedCount'));
});
