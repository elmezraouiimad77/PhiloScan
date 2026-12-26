import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildClassComparisonRows,
  buildDepartmentSummaryTextAr,
  buildRepresentationGroups,
  compareClassesOnSameForm,
  scrubProjectorSummary,
} from '../src/lib/classroomInsights.ts';
import type { DiagnosticSession, StudentSubmission } from '../src/types.ts';

const BASE_ANSWERS = {
  philosophyMeaning: 'بحث عن الحقيقة والشك المنهجي',
  sourceOfIdea: 'المدرسة',
  feelingWhenHearing: 'فضول',
  feelingJustification: 'لأنها تفتح باب التساؤل',
  reactionToFreedomQuestion: 'أفكر قبل الحكم',
  selectedPhilosophicalQuestions: ['هل الإنسان حر؟'],
  valueRating: 4,
  philosophyPrimaryGoal: 'بناء التفكير النقدي',
  debateReaction: 'أستمع وأناقش بالحجة',
  expectSuccess: 'نعم',
};

function makeSubmission(overrides: Partial<StudentSubmission> = {}): StudentSubmission {
  return {
    id: 'PS-A_stu1',
    studentName: 'يوسف العلمي',
    sessionId: 'PS-A',
    answers: BASE_ANSWERS,
    analysis: {
      metrics: {
        criticalThinking: 80,
        cognitiveCuriosity: 70,
        shallowThinking: 20,
        cognitiveFear: 15,
      },
      classification: 'تفكير نقدي',
      explanation: 'قدرة جيدة على المساءلة النقدية.',
      pedagogicalRecommendation: 'تعزيز الحجاج الفلسفي.',
      cognitiveObstacles: [
        {
          title: 'الخلط بين الرأي والحجة',
          category: 'ابستمولوجي',
          severity: 'متوسط',
          evidence: 'مؤشر نصي',
          intervention: 'التمييز بين الحكم الجاهز والدليل.',
        },
      ],
    },
    reliabilityIndex: 96,
    submittedAt: '2026-12-25T10:00:00.000Z',
    ...overrides,
  };
}

function makeSession(overrides: Partial<DiagnosticSession> = {}): DiagnosticSession {
  return {
    sessionId: 'PS-A',
    teacherId: 'tch-1',
    teacherEmail: 'teacher@philoscan.edu',
    institution: 'ثانوية ابن رشد',
    province: 'الرباط',
    level: 'ثانية باك',
    stream: 'الآداب',
    classNumber: '1',
    title: 'تشخيص الفوج 1',
    createdAt: '2026-12-25T09:00:00.000Z',
    formId: 'form-person',
    formTitle: 'استمارة الشخص',
    isActive: true,
    isFrozen: false,
    supervisedMode: true,
    ...overrides,
  };
}

test('buildRepresentationGroups clusters students accurately and handles empty input', () => {
  const empty = buildRepresentationGroups([]);
  assert.equal(empty.length, 4);
  assert.ok(empty.every((g) => g.count === 0 && g.percentage === 0));

  const subs = [
    makeSubmission({ id: '1', studentName: 'سلمى' }),
    makeSubmission({
      id: '2',
      studentName: 'أمين',
      analysis: {
        ...makeSubmission().analysis,
        classification: 'فضول معرفي',
      },
    }),
    makeSubmission({
      id: '3',
      studentName: 'ندى',
      analysis: {
        ...makeSubmission().analysis,
        classification: 'خوف معرفي',
      },
    }),
    makeSubmission({
      id: '4',
      studentName: 'كريم',
      analysis: {
        ...makeSubmission().analysis,
        classification: 'تفكير نقدي',
      },
    }),
  ];

  const groups = buildRepresentationGroups(subs, {
    verificationMap: Object.fromEntries(
      subs.map((s) => [s.id, { valid: true, signatureIntegrity: 'valid' as const }])
    ),
  });
  const critical = groups.find((g) => g.style === 'تفكير نقدي')!;
  const curiosity = groups.find((g) => g.style === 'فضول معرفي')!;
  const fear = groups.find((g) => g.style === 'خوف معرفي')!;
  const shallow = groups.find((g) => g.style === 'تفكير سطحي')!;

  assert.equal(critical.count, 2);
  assert.equal(critical.percentage, 50);
  assert.equal(curiosity.count, 1);
  assert.equal(fear.count, 1);
  assert.equal(shallow.count, 0);
  assert.deepEqual(
    critical.members.map((m) => m.name),
    ['سلمى', 'كريم']
  );
});

test('scrubProjectorSummary strictly omits all student names, emails, IDs, and raw answers', () => {
  const secretName = 'فاطمة الزهراء السري';
  const secretEmail = 'private@example.com';
  const secretAnswer = 'نص خاص سري للغاية';
  const subs = [
    makeSubmission({
      id: 'PS-A_secret_uid_999',
      studentName: secretName,
      studentAuthUid: 'secret_uid_999',
      answers: { ...BASE_ANSWERS, philosophyMeaning: secretAnswer },
    }),
  ];
  const sess = makeSession({ teacherEmail: secretEmail });

  const scrubbed = scrubProjectorSummary(subs, sess, {
    verificationMap: {
      PS_A_dummy: undefined,
      PS_A_unused: undefined,
      [subs[0].id]: { valid: true, signatureIntegrity: 'valid' },
    },
  });
  const serialized = JSON.stringify(scrubbed);

  assert.equal(scrubbed.totalCount, 1);
  assert.equal(scrubbed.dominantStyle, 'تفكير نقدي');
  assert.equal(serialized.includes(secretName), false);
  assert.equal(serialized.includes(secretEmail), false);
  assert.equal(serialized.includes('secret_uid_999'), false);
  assert.equal(serialized.includes(secretAnswer), false);
});

test('compareClassesOnSameForm computes exact A vs B deltas and blocks mismatched forms', () => {
  const sessions = [
    makeSession({ sessionId: 'PS-A', formId: 'form-person', classNumber: '1' }),
    makeSession({ sessionId: 'PS-B', formId: 'form-person', classNumber: '2' }),
    makeSession({ sessionId: 'PS-C', formId: 'form-other', classNumber: '3' }),
  ];
  const submissions = [
    makeSubmission({
      id: '1',
      sessionId: 'PS-A',
      reliabilityIndex: 95,
      analysis: {
        ...makeSubmission().analysis,
        metrics: { criticalThinking: 80, cognitiveCuriosity: 75, shallowThinking: 15, cognitiveFear: 10 },
      },
    }),
    makeSubmission({
      id: '2',
      sessionId: 'PS-B',
      reliabilityIndex: 85,
      analysis: {
        ...makeSubmission().analysis,
        metrics: { criticalThinking: 60, cognitiveCuriosity: 65, shallowThinking: 30, cognitiveFear: 25 },
      },
    }),
  ];

  const rows = buildClassComparisonRows(sessions, submissions, {
    verificationMap: Object.fromEntries(
      submissions.map((s) => [s.id, { valid: true, signatureIntegrity: 'valid' as const }])
    ),
  });
  const sameForm = compareClassesOnSameForm(rows, 'PS-A', 'PS-B');
  assert.ok(sameForm);
  assert.equal(sameForm.deltas.critical, 20);
  assert.equal(sameForm.deltas.curiosity, 10);
  assert.equal(sameForm.deltas.fear, -15);
  assert.equal(sameForm.deltas.credibility, 10);

  // Comparing across different forms must return null
  assert.equal(compareClassesOnSameForm(rows, 'PS-A', 'PS-C'), null);
});

test('buildDepartmentSummaryTextAr creates Arabic meeting summary without leaking student names', () => {
  const verifiedSub = makeSubmission({ studentName: 'اسم تلميذ خاص' });
  const summary = buildDepartmentSummaryTextAr(
    makeSession(),
    [verifiedSub],
    'الأستاذ عماد',
    {
      verificationMap: {
        [verifiedSub.id]: { valid: true, signatureIntegrity: 'valid' },
      },
    }
  );
  assert.match(summary, /ملخص تنفيذي لاجتماع الشعبة/);
  assert.match(summary, /التفكير النقدي: 80%/);
  assert.match(summary, /سؤال الانطلاق المقترح/);
  assert.equal(summary.includes('اسم تلميذ خاص'), false);
});
