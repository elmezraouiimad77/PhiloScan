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
  aggregateSessionRepresentations,
  isSessionActive,
} from '../src/lib/representationStats';

function makeSession(
  sessionId: string,
  title: string,
  opts?: Partial<DiagnosticSession>
): DiagnosticSession {
  return {
    sessionId,
    teacherId: 'tch_1',
    teacherEmail: 'teacher@example.ma',
    institution: 'ثانوية ابن رشد',
    level: 'الثانية باكالوريا',
    stream: 'العلوم الفيزيائية',
    classNumber: '1',
    title,
    province: 'فاس',
    createdAt: '2026-12-01T08:00:00.000Z',
    isActive: true,
    isFrozen: false,
    ...opts,
  };
}

function makeSub(
  id: string,
  sessionId: string,
  classification: ThinkingStyle,
  overriddenClassification?: ThinkingStyle
): StudentSubmission {
  return {
    id,
    studentName: `تلميذ ${id}`,
    sessionId,
    submittedAt: '2026-12-01T10:00:00.000Z',
    answers: {
      philosophyMeaning: 'تساؤل نقدي',
      sourceOfIdea: 'المدرسة',
      feelingWhenHearing: 'فضول',
      feelingJustification: 'رغبة في الفهم',
      reactionToFreedomQuestion: 'أفكر في أمثلة من الواقع',
      selectedPhilosophicalQuestions: ['لماذا نعيش؟'],
      valueRating: 4,
      philosophyPrimaryGoal: 'تعلم التفكير',
      debateReaction: 'أشارك برأيي',
      expectSuccess: 'نعم',
    },
    analysis: {
      metrics: {
        cognitiveFear: 20,
        cognitiveCuriosity: 60,
        shallowThinking: 25,
        criticalThinking: 75,
      },
      classification,
      explanation: 'ملخص',
      pedagogicalRecommendation: 'توصية',
    },
    ...(overriddenClassification ? { overriddenClassification } : {}),
  };
}

test('aggregateSessionRepresentations filters active sessions by default, respects overrides, and toggles to all sessions', () => {
  const sessions: DiagnosticSession[] = [
    makeSession('PS-ACT-1', 'تشخيص أولى علوم 1', { isActive: true, isFrozen: false, classNumber: '1' }),
    makeSession('PS-ACT-2', 'تشخيص أولى آداب 2', { isActive: true, isFrozen: false, classNumber: '2' }),
    makeSession('PS-FROZEN', 'جلسة مجمدة سابقة', { isActive: true, isFrozen: true, classNumber: '3' }),
    makeSession('PS-CLOSED', 'جلسة مغلقة', { isActive: false, isFrozen: false, classNumber: '4' }),
  ];

  assert.equal(isSessionActive(sessions[0]), true);
  assert.equal(isSessionActive(sessions[2]), false);
  assert.equal(isSessionActive(sessions[3]), false);

  const submissions: StudentSubmission[] = [
    makeSub('s1', 'PS-ACT-1', 'تفكير نقدي'),
    makeSub('s2', 'PS-ACT-1', 'فضول معرفي'),
    // Teacher override switches s3 from تفكير سطحي to تفكير نقدي
    makeSub('s3', 'PS-ACT-2', 'تفكير سطحي', 'تفكير نقدي'),
    makeSub('s4', 'PS-ACT-2', 'خوف معرفي'),
    // Submissions belonging to frozen / closed sessions (must be excluded in 'active' scope)
    makeSub('s5', 'PS-FROZEN', 'خوف معرفي'),
    makeSub('s6', 'PS-FROZEN', 'خوف معرفي'),
    makeSub('s7', 'PS-CLOSED', 'تفكير سطحي'),
  ];

  const verifiedMap = Object.fromEntries(
    submissions.map((s) => [s.id, { valid: true, signatureIntegrity: 'valid' as const }])
  );
  const activeStats = aggregateSessionRepresentations(sessions, submissions, 'active', 8, {
    verificationMap: verifiedMap,
  });
  assert.equal(activeStats.scope, 'active');
  assert.equal(activeStats.activeSessionsCount, 2);
  assert.equal(activeStats.closedSessionsCount, 2);
  assert.equal(activeStats.includedSessionsCount, 2);
  assert.equal(activeStats.totalSubmissionsCount, 4);
  assert.equal(activeStats.receivedSubmissionsCount, 4);
  assert.equal(activeStats.verifiedSubmissionsCount, 4);
  assert.equal(activeStats.unverifiedSubmissionsCount, 0);
  assert.equal(activeStats.allScopeTotalSubmissionsCount, 7);
  assert.equal(activeStats.dominantStyle, 'تفكير نقدي');
  assert.equal(activeStats.dominantPercentage, 50);

  const criticalSlice = activeStats.classificationSlices.find((s) => s.style === 'تفكير نقدي');
  const curiositySlice = activeStats.classificationSlices.find((s) => s.style === 'فضول معرفي');
  const shallowSlice = activeStats.classificationSlices.find((s) => s.style === 'تفكير سطحي');
  const fearSlice = activeStats.classificationSlices.find((s) => s.style === 'خوف معرفي');

  assert.equal(criticalSlice?.count, 2);
  assert.equal(criticalSlice?.percentage, 50);
  assert.equal(curiositySlice?.count, 1);
  assert.equal(shallowSlice?.count, 0);
  assert.equal(fearSlice?.count, 1);
  assert.equal(activeStats.nonZeroSlices.length, 3);
  assert.equal(activeStats.sessionBreakdown.length, 2);

  // Toggle to 'all' includes frozen & closed sessions cleanly
  const allStats = aggregateSessionRepresentations(sessions, submissions, 'all', 8, {
    verificationMap: verifiedMap,
  });
  assert.equal(allStats.scope, 'all');
  assert.equal(allStats.includedSessionsCount, 4);
  assert.equal(allStats.totalSubmissionsCount, 7);
  assert.equal(allStats.sessionBreakdown.length, 4);
  assert.equal(allStats.dominantStyle, 'خوف معرفي');
});

test('aggregateSessionRepresentations reports empty active state while preserving allScopeTotalSubmissionsCount and bar cap', () => {
  const sessions: DiagnosticSession[] = [
    makeSession('PS-ACTIVE-EMPTY', 'جلسة نشطة بلا إجابات', { isActive: true, isFrozen: false }),
    makeSession('PS-OLD-1', 'أرشيف 1', { isActive: false }),
    makeSession('PS-OLD-2', 'أرشيف 2', { isActive: false }),
    makeSession('PS-OLD-3', 'أرشيف 3', { isActive: false }),
  ];
  const submissions: StudentSubmission[] = [
    makeSub('a1', 'PS-OLD-1', 'فضول معرفي'),
    makeSub('a2', 'PS-OLD-2', 'تفكير نقدي'),
    makeSub('a3', 'PS-OLD-3', 'تفكير سطحي'),
  ];
  const verifiedMap = Object.fromEntries(
    submissions.map((s) => [s.id, { valid: true, signatureIntegrity: 'valid' as const }])
  );

  const activeEmpty = aggregateSessionRepresentations(sessions, submissions, 'active', 2, {
    verificationMap: verifiedMap,
  });
  assert.equal(activeEmpty.totalSubmissionsCount, 0);
  assert.equal(activeEmpty.allScopeTotalSubmissionsCount, 3);
  assert.equal(activeEmpty.dominantStyle, null);
  assert.equal(activeEmpty.nonZeroSlices.length, 0);

  const cappedAll = aggregateSessionRepresentations(sessions, submissions, 'all', 2, {
    verificationMap: verifiedMap,
  });
  assert.equal(cappedAll.sessionBreakdown.length, 2);
  assert.equal(cappedAll.hiddenSessionsCount, 2);
});

test('TeacherDashboard integrates ActiveSessionsRepresentationsWidget using Recharts PieChart and BarChart', () => {
  const dashboardSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/TeacherDashboard.tsx'),
    'utf8'
  );
  const widgetSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/ActiveSessionsRepresentationsWidget.tsx'),
    'utf8'
  );

  assert.ok(dashboardSrc.includes('import ActiveSessionsRepresentationsWidget from'));
  assert.ok(dashboardSrc.includes('<ActiveSessionsRepresentationsWidget'));
  assert.ok(widgetSrc.includes("from 'recharts'"));
  assert.ok(widgetSrc.includes('<PieChart>'));
  assert.ok(widgetSrc.includes('<BarChart'));
  assert.ok(widgetSrc.includes('aggregateSessionRepresentations'));
});
