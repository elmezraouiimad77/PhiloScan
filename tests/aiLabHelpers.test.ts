import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DOCUMENT_BYTES,
  clusterSimilarItems,
  cosineSimilarity,
  estimateBase64ByteLength,
  extractSafeSubmissionSummaryText,
  extractUrlCitationsFromInteraction,
  rankSemanticResults,
  validateDocumentUpload,
} from '../src/lib/aiLabHelpers';
import type { StudentSubmission } from '../src/types';

describe('aiLabHelpers', () => {
  it('validates allowed PDF/Office uploads and rejects unsafe or oversized files', () => {
    const okPdf = validateDocumentUpload({
      fileName: 'lesson-plan.pdf',
      mimeType: 'application/pdf',
      byteLength: 1024 * 50,
    });
    assert.equal(okPdf.ok, true);
    assert.equal(okPdf.normalizedMimeType, 'application/pdf');

    const okDocx = validateDocumentUpload({
      fileName: 'guide.DOCX',
      mimeType: '',
      byteLength: 2048,
    });
    assert.equal(okDocx.ok, true);
    assert.equal(
      okDocx.normalizedMimeType,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );

    const badExt = validateDocumentUpload({
      fileName: 'script.html',
      mimeType: 'text/html',
      byteLength: 100,
    });
    assert.equal(badExt.ok, false);

    const mismatch = validateDocumentUpload({
      fileName: 'notes.pdf',
      mimeType: 'image/png',
      byteLength: 100,
    });
    assert.equal(mismatch.ok, false);

    const tooLarge = validateDocumentUpload({
      fileName: 'big.pdf',
      mimeType: 'application/pdf',
      byteLength: MAX_DOCUMENT_BYTES + 1,
    });
    assert.equal(tooLarge.ok, false);
  });

  it('estimates base64 byte length accurately', () => {
    const sample = Buffer.from('PhiloScan AI Lab test', 'utf-8').toString('base64');
    assert.equal(estimateBase64ByteLength(sample), Buffer.byteLength('PhiloScan AI Lab test', 'utf-8'));
    assert.equal(estimateBase64ByteLength(''), 0);
  });

  it('computes cosine similarity safely and ranks semantic hits descending', () => {
    assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
    assert.equal(cosineSimilarity([0, 0], [1, 0]), 0);
    assert.equal(cosineSimilarity([1, 2], [1]), 0);

    const hits = rankSemanticResults(
      [1, 0, 0],
      [
        {
          item: { id: 'a', sourceType: 'resource', title: 'Resource A', text: 'text a' },
          vector: [0.9, 0.1, 0],
        },
        {
          item: { id: 'b', sourceType: 'question', title: 'Question B', text: 'text b' },
          vector: [0.2, 0.98, 0],
        },
        {
          item: { id: 'c', sourceType: 'submission', title: 'Sub C', text: 'text c' },
          vector: [1, 0, 0],
        },
      ],
      10,
      0.5
    );
    assert.deepEqual(hits.map((h) => h.id), ['c', 'a']);
    assert.equal(hits[0].similarityPercent, 100);
  });

  it('clusters conceptually similar responses and excludes isolated items', () => {
    const clusters = clusterSimilarItems(
      [
        { id: '1', label: 'مشاركة #1', excerpt: 'A1', vector: [1, 0, 0] },
        { id: '2', label: 'مشاركة #2', excerpt: 'A2', vector: [0.96, 0.28, 0] },
        { id: '3', label: 'مشاركة #3', excerpt: 'B1', vector: [0, 1, 0] },
      ],
      0.8
    );
    assert.equal(clusters.length, 1);
    assert.deepEqual(
      clusters[0].items.map((i) => i.id),
      ['1', '2']
    );
  });

  it('extracts safe deduplicated url_citation links and blocks non-http schemes', () => {
    const sources = extractUrlCitationsFromInteraction({
      steps: [
        {
          type: 'model_output',
          content: [
            {
              type: 'text',
              text: 'Sample',
              annotations: [
                { type: 'url_citation', url: 'https://example.edu/philo', title: 'مرجع فلسفي' },
                { type: 'url_citation', url: 'https://example.edu/philo', title: 'مكرر' },
                { type: 'url_citation', url: 'javascript:alert(1)', title: 'unsafe' },
                { type: 'url_citation', url: 'https://example.org/didactics' },
              ],
            },
          ],
        },
      ],
    });
    assert.deepEqual(sources, [
      { url: 'https://example.edu/philo', title: 'مرجع فلسفي' },
      { url: 'https://example.org/didactics', title: undefined },
    ]);
  });

  it('builds anonymized submission summary text without leaking student name', () => {
    const mockSub: StudentSubmission = {
      id: 'sub-1',
      studentName: 'أحمد العلي',
      submittedAt: new Date().toISOString(),
      answers: {
        philosophyMeaning: 'طرح الأسئلة حول الوجود والحقيقة',
        sourceOfIdea: 'المدرسة',
        feelingWhenHearing: 'فضول',
        feelingJustification: 'لأنها تفتح آفاقاً جديدة',
        reactionToFreedomQuestion: 'أفكر في أمثلة من الواقع',
        selectedPhilosophicalQuestions: ['ما معنى الحرية؟'],
        valueRating: 4,
        philosophyPrimaryGoal: 'تعلم التفكير',
        debateReaction: 'أشارك برأيي',
        expectSuccess: 'نعم بالاجتهاد',
      },
      analysis: {
        metrics: {
          cognitiveFear: 10,
          cognitiveCuriosity: 80,
          shallowThinking: 20,
          criticalThinking: 75,
        },
        classification: 'فضول معرفي',
        explanation: 'x',
        pedagogicalRecommendation: 'y',
      },
    };
    const summary = extractSafeSubmissionSummaryText(mockSub);
    assert.equal(summary.includes('أحمد العلي'), false);
    assert.equal(summary.includes('طرح الأسئلة حول الوجود والحقيقة'), true);
  });
});
