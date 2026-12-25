/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { StudentSubmission } from '../types';

export type AiLabSubTab = 'decisions' | 'semantic' | 'documents' | 'webSearch';

export type StandardChatModelId = 'gemini-helium' | 'gemini-3.5-flash-lite';

export interface GroundedSource {
  url: string;
  title?: string;
}

export interface DecisionNoulResult {
  probability: number;
  confidence: number;
}

export interface DecisionChoiceResult {
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface DecisionScoreResult {
  score: number;
  maxIndex: number;
  normalizedPercent: number;
  confidence: number;
  topLabel?: string;
  probabilities: Record<string, number>;
  legend: Record<string, string>;
}

export interface RubricEvaluationItem {
  id: string;
  label: string;
  excerpt: string;
  problemClarity: DecisionScoreResult;
  argumentDepth: DecisionScoreResult;
  representationProfile: DecisionChoiceResult;
  interventionPriority: DecisionChoiceResult;
  needsImmediateSupport: DecisionNoulResult;
  showsCriticalQuestioning: DecisionNoulResult;
  compositeScore: number;
}

export interface QuestionQualityItem {
  id: string;
  label: string;
  dimension: string;
  isClear: DecisionNoulResult;
  isNeutral: DecisionNoulResult;
  cognitiveDepth: DecisionScoreResult;
  primaryDimension: DecisionChoiceResult;
  suggestions: string[];
}

export type SemanticSourceType = 'resource' | 'question' | 'submission';

export interface SemanticSearchCorpusItem {
  id: string;
  sourceType: SemanticSourceType;
  title: string;
  text: string;
  meta?: string;
}

export interface SemanticSearchHit {
  id: string;
  sourceType: SemanticSourceType;
  title: string;
  text: string;
  meta?: string;
  similarity: number;
  similarityPercent: number;
}

export interface ConceptualCluster {
  clusterId: string;
  items: Array<{
    id: string;
    label: string;
    excerpt: string;
    similarityToAnchor: number;
  }>;
  averageSimilarityPercent: number;
}

export interface DocumentAnalysisResult {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  taskLabel: string;
  analysisText: string;
  analyzedAt: string;
}

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024; // 10 MB session-only limit

export const ALLOWED_DOCUMENT_TYPES: Record<string, string[]> = {
  'application/pdf': ['.pdf'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['.pptx'],
};

const EXTENSION_TO_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export interface DocumentValidationResult {
  ok: boolean;
  error?: string;
  normalizedMimeType?: string;
  safeFileName?: string;
}

export function getSafeExtension(fileName: string): string {
  const base = String(fileName || '').trim().toLowerCase();
  const lastDot = base.lastIndexOf('.');
  if (lastDot < 0) return '';
  return base.slice(lastDot);
}

export function sanitizeUploadFileName(fileName: string): string {
  const cleaned = String(fileName || 'document')
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, '_')
    .trim();
  return cleaned.slice(0, 140) || 'document';
}

export function estimateBase64ByteLength(base64Data: string): number {
  const clean = String(base64Data || '').replace(/\s+/g, '');
  if (!clean) return 0;
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

export function validateDocumentUpload(params: {
  fileName: string;
  mimeType?: string;
  byteLength: number;
}): DocumentValidationResult {
  const safeFileName = sanitizeUploadFileName(params.fileName);
  const ext = getSafeExtension(safeFileName);
  const rawMime = String(params.mimeType || '').trim().toLowerCase();

  if (!ext || !EXTENSION_TO_MIME[ext]) {
    return {
      ok: false,
      error: 'صيغة الملف غير مدعومة. الصيغ المسموح بها هي: PDF و DOCX و XLSX و PPTX فقط.',
    };
  }

  const expectedMime = EXTENSION_TO_MIME[ext];
  if (rawMime && rawMime !== 'application/octet-stream') {
    const allowedExts = ALLOWED_DOCUMENT_TYPES[rawMime];
    if (!allowedExts || !allowedExts.includes(ext)) {
      return {
        ok: false,
        error: 'نوع الملف لا يتطابق مع امتداده. يرجى اختيار ملف PDF أو Office أصلي.',
      };
    }
  }

  if (!Number.isFinite(params.byteLength) || params.byteLength <= 0) {
    return {
      ok: false,
      error: 'الملف فارغ أو غير صالح للتحليل.',
    };
  }

  if (params.byteLength > MAX_DOCUMENT_BYTES) {
    return {
      ok: false,
      error: 'حجم الملف يتجاوز الحد الأقصى المسموح به للتحليل الفوري (10 ميغابايت).',
    };
  }

  return {
    ok: true,
    normalizedMimeType: expectedMime,
    safeFileName,
  };
}

export function cosineSimilarity(vecA: number[], vecB: number[]): number {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    const a = Number(vecA[i]);
    const b = Number(vecB[i]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA <= 0 || normB <= 0) return 0;
  const raw = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(-1, Math.min(1, raw));
}

export function rankSemanticResults<T extends SemanticSearchCorpusItem>(
  queryVector: number[],
  items: Array<{ item: T; vector: number[] }>,
  limit = 12,
  minSimilarity = 0.2
): SemanticSearchHit[] {
  const scored: SemanticSearchHit[] = [];
  for (const entry of items) {
    const similarity = cosineSimilarity(queryVector, entry.vector);
    if (similarity < minSimilarity) continue;
    scored.push({
      id: entry.item.id,
      sourceType: entry.item.sourceType,
      title: entry.item.title,
      text: entry.item.text,
      meta: entry.item.meta,
      similarity,
      similarityPercent: Math.round(Math.max(0, similarity) * 100),
    });
  }
  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.slice(0, Math.max(1, limit));
}

export function clusterSimilarItems(
  items: Array<{ id: string; label: string; excerpt: string; vector: number[] }>,
  threshold = 0.78
): ConceptualCluster[] {
  const valid = items.filter((item) => Array.isArray(item.vector) && item.vector.length > 0);
  const visited = new Set<number>();
  const clusters: ConceptualCluster[] = [];

  for (let i = 0; i < valid.length; i++) {
    if (visited.has(i)) continue;
    const anchor = valid[i];
    const members: Array<{ id: string; label: string; excerpt: string; similarityToAnchor: number }> = [
      { id: anchor.id, label: anchor.label, excerpt: anchor.excerpt, similarityToAnchor: 1 },
    ];
    let simSum = 0;
    let pairCount = 0;
    visited.add(i);

    for (let j = i + 1; j < valid.length; j++) {
      if (visited.has(j)) continue;
      const sim = cosineSimilarity(anchor.vector, valid[j].vector);
      if (sim >= threshold) {
        visited.add(j);
        members.push({
          id: valid[j].id,
          label: valid[j].label,
          excerpt: valid[j].excerpt,
          similarityToAnchor: Math.round(Math.max(0, sim) * 100),
        });
        simSum += Math.max(0, sim);
        pairCount++;
      }
    }

    if (members.length >= 2) {
      clusters.push({
        clusterId: `cluster-${clusters.length + 1}`,
        items: members,
        averageSimilarityPercent: pairCount > 0 ? Math.round((simSum / pairCount) * 100) : 100,
      });
    }
  }

  clusters.sort((a, b) => b.items.length - a.items.length || b.averageSimilarityPercent - a.averageSimilarityPercent);
  return clusters;
}

export function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function extractUrlCitationsFromInteraction(interaction: any): GroundedSource[] {
  const byUrl = new Map<string, GroundedSource>();
  const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
  for (const step of steps) {
    if (step?.type !== 'model_output') continue;
    const content = Array.isArray(step?.content) ? step.content : [];
    for (const block of content) {
      if (block?.type !== 'text') continue;
      const annotations = Array.isArray(block?.annotations) ? block.annotations : [];
      for (const ann of annotations) {
        if (ann?.type === 'url_citation' && typeof ann?.url === 'string' && isSafeHttpUrl(ann.url)) {
          const cleanUrl = ann.url.trim();
          if (!byUrl.has(cleanUrl)) {
            byUrl.set(cleanUrl, {
              url: cleanUrl,
              title: typeof ann?.title === 'string' && ann.title.trim() ? ann.title.trim() : undefined,
            });
          }
        }
      }
    }
  }
  return Array.from(byUrl.values());
}

export function extractSafeSubmissionSummaryText(sub: StudentSubmission): string {
  const answers = sub?.answers || ({} as StudentSubmission['answers']);
  const parts: string[] = [];
  if (answers?.philosophyMeaning) parts.push(`تصور الفلسفة: ${String(answers.philosophyMeaning).trim()}`);
  if (answers?.feelingWhenHearing) parts.push(`الشعور الأولي: ${String(answers.feelingWhenHearing).trim()}`);
  if (answers?.feelingJustification) parts.push(`تعليل الشعور: ${String(answers.feelingJustification).trim()}`);
  if (answers?.reactionToFreedomQuestion) parts.push(`التعامل مع سؤال الحرية: ${String(answers.reactionToFreedomQuestion).trim()}`);
  if (Array.isArray(answers?.selectedPhilosophicalQuestions) && answers.selectedPhilosophicalQuestions.length > 0) {
    parts.push(`أسئلة مختارة: ${answers.selectedPhilosophicalQuestions.join('، ')}`);
  }
  if (answers?.philosophyPrimaryGoal) parts.push(`الغاية من الفلسفة: ${String(answers.philosophyPrimaryGoal).trim()}`);
  if (answers?.debateReaction) parts.push(`موقف النقاش: ${String(answers.debateReaction).trim()}`);
  if (answers?.expectSuccess) parts.push(`توقع النجاح والتعليل: ${String(answers.expectSuccess).trim()}`);
  return parts.join(' | ').slice(0, 1200);
}
