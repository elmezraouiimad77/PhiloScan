/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { GoogleGenAI } from '@google/genai';
import {
  clusterSimilarItems,
  extractUrlCitationsFromInteraction,
  rankSemanticResults,
  type DecisionChoiceResult,
  type DecisionNoulResult,
  type DecisionScoreResult,
  type QuestionQualityItem,
  type RubricEvaluationItem,
  type SemanticSearchCorpusItem,
} from '../lib/aiLabHelpers';
import { redactStudentPiiFromText } from './piiGuard';

/**
 * Pure Web Standards AI / AI Lab route handlers for Cloudflare Workers.
 * Uses `@google/genai` main entry (NOT `/node`), zero Express/fs/nodemailer/dotenv,
 * and strict PII redaction before every outbound model call.
 *
 * NOTE: Runtime execution inside `workerd` (`wrangler dev`) must still be verified
 * outside AI Studio when `wrangler` is available.
 */

export const ALLOWED_WORKER_CHAT_MODELS = new Set(['gemini-helium', 'gemini-3.5-flash-lite']);

export type WorkerGeminiClientFactory = (apiKey: string) => any;

export interface WorkerAiContext {
  apiKey?: string;
  createGeminiClient?: WorkerGeminiClientFactory;
}

export interface WorkerRouteResult {
  status: number;
  body: Record<string, unknown>;
}

function getClient(ctx: WorkerAiContext): any | null {
  const key = String(ctx.apiKey || '').trim();
  if (!key) return null;
  if (ctx.createGeminiClient) return ctx.createGeminiClient(key);
  return new GoogleGenAI({ apiKey: key });
}

function mapGeminiError(error: any, fallbackMessage: string): { httpStatus: number; error: string } {
  const raw = String(error?.message || error || '');
  const status = Number(error?.status || error?.statusCode || 0);
  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(raw)) {
    return {
      httpStatus: 429,
      error: 'تم بلوغ حد الاستخدام المؤقت لخدمة Gemini API. يرجى المحاولة بعد قليل.',
    };
  }
  if (status === 503 || /UNAVAILABLE|overloaded|high demand/i.test(raw)) {
    return {
      httpStatus: 503,
      error: 'خدمة Gemini تشهد ضغطاً مؤقتاً حالياً. يرجى إعادة المحاولة لاحقاً.',
    };
  }
  if (status === 401 || status === 403 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(raw)) {
    return {
      httpStatus: 502,
      error: 'مفتاح Gemini API غير صالح أو لا يملك الصلاحية المطلوبة.',
    };
  }
  return { httpStatus: 502, error: fallbackMessage };
}

function toDecisionScoreResult(raw: any, criteria: string[]): DecisionScoreResult | null {
  if (!raw || raw.type !== 'score' || typeof raw.score !== 'number') return null;
  const maxIndex = Math.max(1, criteria.length - 1);
  const probs: Record<string, number> =
    raw.probabilities && typeof raw.probabilities === 'object' ? raw.probabilities : {};
  const legend: Record<string, string> =
    raw.legend && typeof raw.legend === 'object' ? raw.legend : {};
  const sortedProbs = Object.entries(probs).sort(([, a], [, b]) => Number(b) - Number(a));
  const topKey = sortedProbs[0]?.[0];
  return {
    score: Number(raw.score.toFixed(2)),
    maxIndex,
    normalizedPercent: Math.round(Math.max(0, Math.min(1, raw.score / maxIndex)) * 100),
    confidence: Number(Number(raw.confidence ?? 0).toFixed(2)),
    topLabel: topKey ? legend[topKey] || criteria[Number(topKey)] : undefined,
    probabilities: probs,
    legend,
  };
}

function toDecisionChoiceResult(raw: any): DecisionChoiceResult | null {
  if (!raw || raw.type !== 'choice' || typeof raw.choice !== 'string') return null;
  return {
    choice: raw.choice,
    confidence: Number(Number(raw.confidence ?? 0).toFixed(2)),
    probabilities:
      raw.probabilities && typeof raw.probabilities === 'object' ? raw.probabilities : {},
  };
}

function toDecisionNoulResult(raw: any): DecisionNoulResult | null {
  if (!raw || raw.type !== 'noul' || typeof raw.noul !== 'number') return null;
  return {
    probability: Number(raw.noul.toFixed(2)),
    confidence: Number(Number(raw.confidence ?? Math.max(raw.noul, 1 - raw.noul)).toFixed(2)),
  };
}

export async function handleWorkerTeacherChat(
  body: any,
  ctx: WorkerAiContext
): Promise<WorkerRouteResult> {
  try {
    const { messages, sessionInfo, model: requestedModel, useWebSearch } = body || {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return { status: 400, body: { error: 'حقل المحادثة مطلوب' } };
    }
    const client = getClient(ctx);
    if (!client) {
      return {
        status: 400,
        body: {
          error:
            'عذراً، محرك الذكاء الاصطناعي (Gemini API Key) غير مهيأ حالياً بالخادم. يرجى مراجعة إعدادات الأسرار.',
        },
      };
    }

    const chosenModel =
      typeof requestedModel === 'string' && ALLOWED_WORKER_CHAT_MODELS.has(requestedModel.trim())
        ? requestedModel.trim()
        : 'gemini-helium';

    let systemInstruction = `أنت بصفة خبير تربوي ومرشد ديدكتيكي ومفتش ممتاز متخصص في ديدكتيك مادة الفلسفة بالمنظومة التعليمية المغربية.
مهمتك مساعدة الأساتذة في قراءة وتفسير نتائج التشخيص الفلسفية لأقسامهم بشكل دقيق، وتوفير نصائح وتطبيقات بيداغوجية، مع اقتراح سيناريوهات ملموسة للتدخل العلاجي وتفريق التدريس.`;

    if (sessionInfo) {
      systemInstruction += `\n\nمعطيات القسم:
- عنوان الجلسة: ${redactStudentPiiFromText(String(sessionInfo.title || 'غير محدد'))}
- المستوى: ${redactStudentPiiFromText(String(sessionInfo.level || 'غير محدد'))}
- الشعبة: ${redactStudentPiiFromText(String(sessionInfo.stream || 'غير محدد'))}
- عدد التلاميذ: ${Number(sessionInfo.totalStudents || 0)}`;
    }

    const recentMessages = messages.slice(-16).map((m: any) => ({
      role: m?.sender === 'user' ? 'الأستاذ' : 'المساعد',
      text: redactStudentPiiFromText(String(m?.text || '')).slice(0, 2000),
    }));
    const latestMessage = recentMessages[recentMessages.length - 1];
    const priorHistory = recentMessages.slice(0, -1);
    const promptInput =
      priorHistory.length > 0
        ? `سياق المحادثة السابقة:\n${priorHistory.map((m) => `- ${m.role}: ${m.text}`).join('\n')}\n\nسؤال الأستاذ الحالي:\n${latestMessage.text}`
        : latestMessage.text;

    const enableSearch = Boolean(useWebSearch) && chosenModel === 'gemini-helium';
    const interaction: any = await client.interactions.create({
      model: chosenModel,
      input: promptInput,
      system_instruction: systemInstruction,
      ...(enableSearch ? { tools: [{ type: 'google_search' }] } : {}),
      generation_config: {
        thinking_level: chosenModel === 'gemini-3.5-flash-lite' ? 'minimal' : 'low',
      },
      store: false,
    });

    const replyText = String(interaction?.output_text || '').trim();
    if (!replyText) {
      return { status: 502, body: { error: 'لم يرجع المحرك الذكي رداً نصياً صالحاً.' } };
    }
    const sources = enableSearch ? extractUrlCitationsFromInteraction(interaction) : [];
    return { status: 200, body: { response: replyText, model: chosenModel, sources } };
  } catch (error: any) {
    const mapped = mapGeminiError(error, 'عذراً، حدث خطأ أثناء معالجة المحادثة الموجهة.');
    return { status: mapped.httpStatus, body: { error: mapped.error } };
  }
}

export async function handleWorkerScoreSubmissions(
  body: any,
  ctx: WorkerAiContext
): Promise<WorkerRouteResult> {
  try {
    const items = Array.isArray(body?.items) ? body.items : [];
    if (items.length === 0) {
      return { status: 400, body: { error: 'يرجى توفير إجابة واحدة على الأقل للتقييم.' } };
    }
    if (items.length > 15) {
      return {
        status: 400,
        body: { error: 'الحد الأقصى للدفعة الواحدة هو 15 إجابة لضمان سرعة واستقرار التقييم.' },
      };
    }
    const decisionsAi = getClient(ctx);
    if (!decisionsAi) {
      return {
        status: 400,
        body: { error: 'مفتاح Gemini API غير مهيأ على الخادم. لا يمكن تنفيذ التقييم المعياري.' },
      };
    }

    const problemClarityCriteria = [
      'غياب التصور أو إجابة غير ذات صلة بالموضوع الفلسفي',
      'تصور أولي غامض أو عامي يفتقر للتحديد المفاهيمي',
      'تصور واضح نسبياً لكنه يحتاج ربطاً بإشكال فلسفي أدق',
      'تصور فلسفي واضح ودقيق يستحضر الإشكال أو المفارقة',
    ];
    const argumentDepthCriteria = [
      'انعدام التعليل أو الاكتفاء بحكم قيمة مباشر',
      'تعليل انطباعي بسيط مستمد من الرأي العام',
      'تعليل منطقي جزئي بأمثلة من الواقع أو التجربة',
      'بناء حجاجي متماسك يوازن بين المواقف أو يبرر أطروحته',
    ];

    const evaluations: RubricEvaluationItem[] = [];
    for (const rawItem of items) {
      const id = String(rawItem?.id || '').trim();
      const label = redactStudentPiiFromText(String(rawItem?.label || 'مشاركة بدون اسم')).slice(0, 80);
      const text = redactStudentPiiFromText(String(rawItem?.text || '')).trim().slice(0, 2200);
      if (!id || !text) continue;

      const decisionRes: any = await decisionsAi.decisions.create({
        model: 'gemini-decision-2',
        input: [{ type: 'text', text: JSON.stringify({ student_response: text }) }],
        questions: {
          problem_clarity: {
            type: 'score',
            instructions: 'قيّم درجة وضوح التصور الفلسفي والإشكال في إجابة التلميذ داخل `student_response`.',
            criteria: problemClarityCriteria,
          },
          argument_depth: {
            type: 'score',
            instructions: 'قيّم عمق التعليل والحجاج في إجابة التلميذ داخل `student_response`.',
            criteria: argumentDepthCriteria,
          },
          representation_profile: {
            type: 'choice',
            instructions: 'اختر نمط التمثل الفلسفي الغالب في `student_response`.',
            criteria: {
              critical_thinking: 'تفكير نقدي وتساؤل إشكالي وحجاج واضح.',
              cognitive_curiosity: 'فضول معرفي ورغبة إيجابية في الاكتشاف والفهم.',
              shallow_thinking: 'تفكير سطحي يكتفي بأحكام جاهزة أو تعميمات عامة.',
              cognitive_fear: 'تخوف أو قلق من الفلسفة أو شعور بصعوبتها.',
              other: 'غير واضح أو خارج الأنماط السابقة.',
            },
          },
          intervention_priority: {
            type: 'choice',
            instructions: 'حدد أولوية التدخل البيداغوجي لهذه المشاركة.',
            criteria: {
              urgent_support: 'تحتاج دعماً وجدانياً ومنهجياً فورياً.',
              guided_scaffolding: 'تحتاج مرافقة لبناء الإشكال وتطوير الحجاج.',
              enrichment: 'مشاركة متقدمة مناسبة لأنشطة التعميق وقيادة النقاش.',
              standard: 'تحتاج متابعة عادية ضمن مسار الدرس.',
            },
          },
          needs_immediate_support: {
            type: 'noul',
            instructions: 'هل تُظهر إجابة التلميذ حاجة مباشرة إلى دعم بيداغوجي؟',
          },
          shows_critical_questioning: {
            type: 'noul',
            instructions: 'هل تتضمن الإجابة مؤشراً واضحاً على التساؤل النقدي؟',
          },
        },
      });

      const answers = decisionRes?.answers;
      if (!answers) {
        return {
          status: 400,
          body: { error: 'تعذر إرجاع قرارات التقييم لإحدى الإجابات بسبب سياسات السلامة أو مدخلات غير مقبولة.' },
        };
      }

      const problemClarity = toDecisionScoreResult(answers.problem_clarity, problemClarityCriteria);
      const argumentDepth = toDecisionScoreResult(answers.argument_depth, argumentDepthCriteria);
      const representationProfile = toDecisionChoiceResult(answers.representation_profile);
      const interventionPriority = toDecisionChoiceResult(answers.intervention_priority);
      const needsImmediateSupport = toDecisionNoulResult(answers.needs_immediate_support);
      const showsCriticalQuestioning = toDecisionNoulResult(answers.shows_critical_questioning);

      if (
        !problemClarity ||
        !argumentDepth ||
        !representationProfile ||
        !interventionPriority ||
        !needsImmediateSupport ||
        !showsCriticalQuestioning
      ) {
        return {
          status: 502,
          body: { error: 'استجابة خدمة القرارات غير مكتملة. لم يتم توليد نتائج افتراضية.' },
        };
      }

      evaluations.push({
        id,
        label,
        excerpt: text.slice(0, 180),
        problemClarity,
        argumentDepth,
        representationProfile,
        interventionPriority,
        needsImmediateSupport,
        showsCriticalQuestioning,
        compositeScore: Math.round((problemClarity.normalizedPercent + argumentDepth.normalizedPercent) / 2),
      });
    }

    evaluations.sort((a, b) => a.compositeScore - b.compositeScore);
    return { status: 200, body: { model: 'gemini-decision-2', evaluations } };
  } catch (error: any) {
    const mapped = mapGeminiError(error, 'فشل تنفيذ التقييم المعياري عبر خدمة القرارات.');
    return { status: mapped.httpStatus, body: { error: mapped.error } };
  }
}

export async function handleWorkerAuditQuestions(
  body: any,
  ctx: WorkerAiContext
): Promise<WorkerRouteResult> {
  try {
    const questions = Array.isArray(body?.questions) ? body.questions : [];
    if (questions.length === 0) {
      return { status: 400, body: { error: 'يرجى تحديد سؤال واحد على الأقل للفحص.' } };
    }
    if (questions.length > 20) {
      return { status: 400, body: { error: 'الحد الأقصى للفحص في المرة الواحدة هو 20 سؤالاً.' } };
    }
    const decisionsAi = getClient(ctx);
    if (!decisionsAi) {
      return {
        status: 400,
        body: { error: 'مفتاح Gemini API غير مهيأ على الخادم. لا يمكن فحص جودة الأسئلة.' },
      };
    }

    const cognitiveDepthCriteria = [
      'سؤال بسيط لجمع معلومة سطحية أو مغلقة جداً',
      'سؤال فهم أو استيعاب أولي لموقف الطالب',
      'سؤال تحليلي يستدعي المقارنة أو التعليل',
      'سؤال إشكالي نقدي يحفز بناء الأطروحة والمحاججة',
    ];

    const results: QuestionQualityItem[] = [];
    for (const rawQ of questions) {
      const id = String(rawQ?.id || '').trim() || `q-${results.length + 1}`;
      const label = redactStudentPiiFromText(String(rawQ?.label || '')).trim().slice(0, 600);
      const dimension = String(rawQ?.dimension || 'تقييم عام').trim().slice(0, 80);
      if (!label) continue;

      const optionsText =
        Array.isArray(rawQ?.options) && rawQ.options.length > 0
          ? rawQ.options.map((o: any) => String(o)).join(' | ')
          : 'بدون اختيارات (مفتوح)';

      const decisionRes: any = await decisionsAi.decisions.create({
        model: 'gemini-decision-2',
        input: [
          {
            type: 'text',
            text: JSON.stringify({ question_text: label, dimension, options: optionsText }),
          },
        ],
        questions: {
          is_clear: {
            type: 'noul',
            instructions: 'هل صياغة السؤال في `question_text` واضحة ومفهومة لغوياً؟',
          },
          is_neutral: {
            type: 'noul',
            instructions: 'هل السؤال محايد وخالٍ من الإيحاء بجواب محدد؟',
          },
          cognitive_depth: {
            type: 'score',
            instructions: 'قيّم المستوى المعرفي والتفلسفي الذي يستدعيه السؤال.',
            criteria: cognitiveDepthCriteria,
          },
          primary_dimension: {
            type: 'choice',
            instructions: 'أي بُعد بيداغوجي يناسب هذا السؤال بشكل أدق؟',
            criteria: {
              initial_conception: 'التصور الأولي للمفهوم أو المادة',
              affective: 'البعد الوجداني والشعوري',
              critical_thinking: 'التفكير النقدي والتساؤل الإشكالي',
              argumentation: 'الاستدلال والحجاج',
              discussion_readiness: 'الاستعداد للنقاش والتفاعل',
              other: 'بُعد عام آخر',
            },
          },
        },
      });

      const answers = decisionRes?.answers;
      if (!answers) {
        return {
          status: 400,
          body: { error: 'تعذر فحص أحد الأسئلة بسبب مدخلات غير مقبولة أو سياسة المحتوى.' },
        };
      }

      const isClear = toDecisionNoulResult(answers.is_clear);
      const isNeutral = toDecisionNoulResult(answers.is_neutral);
      const cognitiveDepth = toDecisionScoreResult(answers.cognitive_depth, cognitiveDepthCriteria);
      const primaryDimension = toDecisionChoiceResult(answers.primary_dimension);

      if (!isClear || !isNeutral || !cognitiveDepth || !primaryDimension) {
        return { status: 502, body: { error: 'استجابة فحص جودة الأسئلة غير مكتملة.' } };
      }

      const suggestions: string[] = [];
      if (isClear.probability < 0.7) {
        suggestions.push('يُستحسن تبسيط صياغة السؤال وتوضيح المقصود بالمفهوم الأساسي.');
      }
      if (isNeutral.probability < 0.7) {
        suggestions.push('راجع العبارة لإزالة أي لفظ موحٍ بإجابة مفضلة وجعلها محايدة.');
      }
      if (cognitiveDepth.score < 1.2) {
        suggestions.push('أضف سؤالاً فرعياً أو طلب تعليل (لماذا؟) لرفع العمق الفلسفي.');
      }
      if (suggestions.length === 0) {
        suggestions.push('صياغة جيدة ومتوازنة وجاهزة للتطبيق التشخيصي.');
      }

      results.push({
        id,
        label,
        dimension,
        isClear,
        isNeutral,
        cognitiveDepth,
        primaryDimension,
        suggestions,
      });
    }

    return { status: 200, body: { model: 'gemini-decision-2', results } };
  } catch (error: any) {
    const mapped = mapGeminiError(error, 'تعذر فحص جودة الأسئلة عبر خدمة القرارات.');
    return { status: mapped.httpStatus, body: { error: mapped.error } };
  }
}

export async function handleWorkerSemanticSearch(
  body: any,
  ctx: WorkerAiContext
): Promise<WorkerRouteResult> {
  try {
    const mode = body?.mode === 'cluster' ? 'cluster' : 'search';
    const rawItems = Array.isArray(body?.items) ? body.items : [];
    const queryText = redactStudentPiiFromText(String(body?.query || '')).trim().slice(0, 600);
    const threshold = Math.max(0.5, Math.min(0.95, Number(body?.threshold ?? 0.76)));

    if (mode === 'search' && !queryText) {
      return { status: 400, body: { error: 'يرجى كتابة عبارة البحث الدلالي أولاً.' } };
    }
    if (rawItems.length === 0) {
      return { status: 400, body: { error: 'لا توجد عناصر متاحة للبحث أو المطابقة حالياً.' } };
    }
    const client = getClient(ctx);
    if (!client) {
      return {
        status: 400,
        body: { error: 'مفتاح Gemini API غير مهيأ على الخادم. لا يمكن تنفيذ البحث الدلالي.' },
      };
    }

    const sanitizedItems: SemanticSearchCorpusItem[] = rawItems
      .slice(0, 60)
      .map((item: any, idx: number) => ({
        id: String(item?.id || `item-${idx}`).trim(),
        sourceType:
          item?.sourceType === 'resource' || item?.sourceType === 'question' || item?.sourceType === 'submission'
            ? item.sourceType
            : 'submission',
        title: redactStudentPiiFromText(String(item?.title || 'عنصر')).trim().slice(0, 140),
        text: redactStudentPiiFromText(String(item?.text || '')).trim().slice(0, 1000),
        meta: item?.meta ? redactStudentPiiFromText(String(item.meta)).trim().slice(0, 120) : undefined,
      }))
      .filter((item: SemanticSearchCorpusItem) => item.text.length > 0);

    if (sanitizedItems.length === 0) {
      return { status: 400, body: { error: 'لا توجد نصوص صالحة للتمثيل الدلالي.' } };
    }

    const contentsToEmbed =
      mode === 'search'
        ? [queryText, ...sanitizedItems.map((i) => `${i.title}: ${i.text}`)]
        : sanitizedItems.map((i) => i.text);

    const embedResult: any = await client.models.embedContent({
      model: 'gemini-embedding-2',
      contents: contentsToEmbed,
    });

    const embeddings: Array<{ values?: number[] }> = Array.isArray(embedResult?.embeddings)
      ? embedResult.embeddings
      : [];
    if (embeddings.length !== contentsToEmbed.length) {
      return { status: 502, body: { error: 'استجابة خدمة التمثيل الدلالي غير مكتملة.' } };
    }

    if (mode === 'search') {
      const queryVec = embeddings[0]?.values || [];
      const corpusVectors = sanitizedItems.map((item, idx) => ({
        item,
        vector: embeddings[idx + 1]?.values || [],
      }));
      return {
        status: 200,
        body: {
          model: 'gemini-embedding-2',
          mode: 'search',
          totalIndexed: sanitizedItems.length,
          hits: rankSemanticResults(queryVec, corpusVectors, 16, 0.25),
        },
      };
    }

    const clusterInput = sanitizedItems.map((item, idx) => ({
      id: item.id,
      label: item.title,
      excerpt: item.text.slice(0, 200),
      vector: embeddings[idx]?.values || [],
    }));
    return {
      status: 200,
      body: {
        model: 'gemini-embedding-2',
        mode: 'cluster',
        totalIndexed: sanitizedItems.length,
        thresholdPercent: Math.round(threshold * 100),
        clusters: clusterSimilarItems(clusterInput, threshold),
      },
    };
  } catch (error: any) {
    const mapped = mapGeminiError(error, 'فشل تنفيذ البحث الدلالي أو المطابقة المفاهيمية.');
    return { status: mapped.httpStatus, body: { error: mapped.error } };
  }
}

export async function handleWorkerWebSearch(
  body: any,
  ctx: WorkerAiContext
): Promise<WorkerRouteResult> {
  try {
    const query = redactStudentPiiFromText(String(body?.query || '')).trim().slice(0, 800);
    if (!query) {
      return { status: 400, body: { error: 'يرجى كتابة سؤال أو موضوع البحث أولاً.' } };
    }
    const client = getClient(ctx);
    if (!client) {
      return {
        status: 400,
        body: { error: 'مفتاح Gemini API غير مهيأ على الخادم. لا يمكن تنفيذ البحث بالويب.' },
      };
    }

    const interaction: any = await client.interactions.create({
      model: 'gemini-helium',
      system_instruction:
        'أنت باحث بيداغوجي متخصص في مادة الفلسفة والديدكتيك. أجب باللغة العربية الفصحى بدقة وبشكل منظم وموجز، واستند إلى مصادر الويب الموثقة المتاحة من البحث.',
      input: query,
      tools: [{ type: 'google_search' }],
      store: false,
    });

    const answerText = String(interaction?.output_text || '').trim();
    if (!answerText) {
      return { status: 502, body: { error: 'لم يتم إرجاع نتيجة صالحة من البحث المدعوم بالويب.' } };
    }
    return {
      status: 200,
      body: {
        model: 'gemini-helium',
        answerText,
        sources: extractUrlCitationsFromInteraction(interaction),
        searchedAt: new Date().toISOString(),
      },
    };
  } catch (error: any) {
    const mapped = mapGeminiError(error, 'فشل تنفيذ البحث التربوي المدعوم بالويب.');
    return { status: mapped.httpStatus, body: { error: mapped.error } };
  }
}
