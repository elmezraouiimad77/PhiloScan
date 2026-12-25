/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type ThinkingStyle = 'خوف معرفي' | 'فضول معرفي' | 'تفكير سطحي' | 'تفكير نقدي';
export type ThinkingStyleDisplayLabel = 'تخوف' | 'فضول معرفي' | 'تفكير سطحي' | 'تفكير نقدي';
export type SyncState = 'synced' | 'local_pending' | 'cloud_pending' | 'sync_failed';
export type SessionLifecycleState = 'active' | 'frozen' | 'closed';

export interface StudentAnswers {
  // المحور 1: التصور الأولي للفلسفة
  philosophyMeaning: string;
  sourceOfIdea: 'المدرسة' | 'الإنترنت' | 'المحيط الاجتماعي' | 'لا فكرة مسبقة' | string;

  // المحور 2: البعد الوجداني
  feelingWhenHearing: 'فضول' | 'خوف' | 'صعوبة' | 'حياد' | 'إعجاب' | string;
  feelingJustification: string;

  // المحور 3: نمط التفكير
  reactionToFreedomQuestion: 'أفكر في أمثلة من الواقع' | 'أبحث عن جواب جاهز' | 'أعتبره صعباً' | 'أطلب المساعدة' | string;
  selectedPhilosophicalQuestions: string[]; // e.g. ["لماذا نعيش؟", "هل الخير موجود؟"]

  // المحور 4: القيمة المعرفية
  valueRating: number; // 1 to 5
  philosophyPrimaryGoal: 'النجاح الدراسي' | 'تعلم التفكير' | 'حفظ المعلومات' | 'النقاش' | string;

  // المحور 5: الاستعداد الحجاجي
  debateReaction: 'أشارك برأيي' | 'أستمع فقط' | 'أتوتر' | 'أرفض المشاركة' | string;
  expectSuccess: string; // "نعم" أو "لا" مع التعليل
}

export interface DiagnosticMetrics {
  cognitiveFear: number;      // مؤشر الخوف المعرفي (0 - 100)
  cognitiveCuriosity: number;   // مؤشر الفضول المعرفي (0 - 100)
  shallowThinking: number;      // مؤشر التفكير السطحي (0 - 100)
  criticalThinking: number;     // مؤشر التفكير النقدى (0 - 100)
  learningReadiness?: number;   // مؤشر الاستعداد للتعلم (0 - 100) - مضاف للأثر الشامل
}

export interface QuestionBreakdownItem {
  questionId: string;
  questionLabel: string;
  answerText: string;
  dimension: string;
  depthScore: number; // 0 - 100
  semanticNote: string;
}

export interface CredibilityAssessment {
  overallScore: number; // 0 - 100
  verdict: 'موثوقة جداً' | 'موثوقة نسبياً' | 'تحتاج مراجعة';
  textualEffortScore: number;
  consistencyScore: number;
  proctoringScore: number;
  signals: string[];
}

export interface ContradictionItem {
  pairLabel: string;
  questionA: string;
  questionB: string;
  description: string;
  severity: 'منخفض' | 'متوسط' | 'مرتفع';
}

export interface CognitiveObstacleItem {
  title: string;
  category: string;
  severity: 'منخفض' | 'متوسط' | 'مرتفع';
  evidence: string;
  intervention: string;
}

export interface RemedialStep {
  phase: string;
  action: string;
  objective: string;
}

export interface AIDiagnosisResult {
  metrics: DiagnosticMetrics;
  classification: ThinkingStyle;
  explanation: string;              // تفسير مختصر (سطران)
  pedagogicalRecommendation: string; // توصية تربوية للأستاذ (إجراء عملي واحد)
  pedagogicalRecommendationsList?: string[]; // Exactly 3 custom recommendations
  analysisSource?: 'gemini' | 'heuristic';
  questionBreakdown?: QuestionBreakdownItem[];
  credibilityAssessment?: CredibilityAssessment;
  contradictions?: ContradictionItem[];
  cognitiveObstacles?: CognitiveObstacleItem[];
  remedialPlan?: RemedialStep[];
}

export type ViolationCategory = 'paste' | 'focus' | 'environment' | 'shortcut';

export type ViolationStatus = 'blocked' | 'observed' | 'needs_review';

export type ViolationOutcome = 'prevented' | 'logged' | 'flagged_for_review';

export type ViolationEventType =
  | 'paste_attempt'
  | 'paste_shortcut'
  | 'paste_context_menu'
  | 'drag_drop_attempt'
  | 'tab_switch'
  | 'window_blur'
  | 'focus_lost'
  | 'fullscreen_exit'
  | 'copy_attempt'
  | 'copy_paste'
  | 'devtools_suspect'
  | 'idle_timeout'
  | 'multi_tab'
  | 'page_reload'
  | 'other';

export interface ViolationRecord {
  type: string;
  eventType?: ViolationEventType;
  category?: ViolationCategory;
  status?: ViolationStatus;
  outcome?: ViolationOutcome;
  eventId?: string;
  fieldHint?: string;
  time: string;
  duration?: number; // duration in seconds
  count: number;
}

export interface SignedAnalysisEnvelope {
  schemaVersion: number;
  submissionId: string;
  sessionId: string;
  studentAuthUid: string;
  answersHash: string;
  analysisHash: string;
  signedAt: string;
  jti: string;
  hmac: string;
  analysisOrigin: 'gemini' | 'heuristic';
  contentTruthDisclaimer?: string;
}

export interface AnalysisVerificationResponse {
  valid: boolean;
  signatureIntegrity: 'valid' | 'invalid' | 'tampered' | 'replayed' | 'expired' | 'unsigned';
  analysisOrigin: 'gemini' | 'heuristic' | 'unknown';
  reason?: string;
  contentTruthNote: string;
  checkedAt: string;
  submissionId?: string;
  sessionId?: string;
  studentAuthUid?: string;
  answersHashMatch?: boolean;
  analysisHashMatch?: boolean;
  replayed?: boolean;
}

export interface PublicSessionRecord {
  sessionId: string;
  ownerRef: string;
  title?: string;
  institution?: string;
  level?: string;
  stream?: string;
  class: string;
  classNumber?: string;
  province?: string;
  isActive: boolean;
  supervisedMode?: boolean;
  formId?: string;
  formTitle?: string;
  questions?: FormQuestion[];
  createdAt?: string;
  updatedAt?: string;
}

export interface OwnerLinkRecord {
  ownerRef: string;
  teacherId: string;
  sessionId: string;
  createdAt?: string;
}

export interface ViolationEventRecord {
  eventId?: string;
  seq: number;
  studentAuthUid: string;
  sessionId: string;
  submissionId?: string;
  type: ViolationEventType;
  category?: ViolationCategory;
  status?: ViolationStatus;
  outcome?: ViolationOutcome;
  summary?: string;
  fieldHint?: string;
  details?: string;
  advisoryOnly: true;
  clientOccurredAt?: string;
  occurredAt?: string;
}

export interface IntegrityTimelineEntry {
  eventId: string;
  seq?: number;
  type: ViolationEventType;
  category: ViolationCategory;
  status: ViolationStatus;
  outcome: ViolationOutcome;
  summary: string;
  fieldHint?: string;
  clientOccurredAt: string;
  count?: number;
}

export interface IntegritySummary {
  totalEvents: number;
  blockedPasteCount: number;
  observedFocusCount: number;
  needsReviewCount: number;
  reviewStatus: 'clean' | 'observed' | 'needs_review';
  byType: Record<string, number>;
  byCategory: Record<ViolationCategory, number>;
  timeline: IntegrityTimelineEntry[];
}

export interface StudentSubmission {
  id: string;
  studentAuthUid?: string;
  ownerRef?: string;
  studentName: string;
  student_name?: string; // snake_case compatibility
  answers: StudentAnswers;
  responses?: StudentAnswers; // alias for snake_case compatibility
  analysis: AIDiagnosisResult;
  signedEnvelope?: SignedAnalysisEnvelope;
  signatureIntegrity?: AnalysisVerificationResponse['signatureIntegrity'];
  teacherNotes?: string;            // ملاحظات إضافية للأستاذ
  overriddenClassification?: ThinkingStyle; // تعديل التصنيف من طرف الأستاذ
  submittedAt: string;

  // Direct delivery receipt metadata
  deliveryReceiptId?: string;
  deliveredAt?: string;
  deliveryChannel?: 'realtime_direct' | 'offline_requeued' | 'standard_api';

  // Local / Cloud synchronization metadata
  syncState?: SyncState;
  localUpdatedAt?: string;
  cloudSyncedAt?: string;

  // Supervision mode & answer integrity data (strictly advisory, non-punitive)
  violations?: ViolationRecord[];
  integritySummary?: IntegritySummary;
  reliabilityIndex?: number;
  proctoringAdvisory?: boolean;

  // Multi-Teacher multi-tenant properties
  teacher_id?: string;
  teacherId?: string;
  teacher_email?: string;
  teacherEmail?: string;
  session_id?: string;
  sessionId?: string;
  sessionTitle?: string;
  institution?: string;
  level?: string;
  stream?: string;
  class?: string;
  classNumber?: string;
}

export interface GoogleSheetExportRecord {
  spreadsheetId: string;
  spreadsheetUrl: string;
  title: string;
  sessionId: string;
  lastExportedAt: string;
  rowCount: number;
}

export interface Teacher {
  id: string; // e.g. TCH-001 or Firebase UID
  uid?: string;
  fullName: string;
  email: string;
  school: string;
  regionalAcademy: string;
  province: string;
  createdAt: string;
  updatedAt?: string;
  role?: 'teacher' | 'admin';
  isDisabled?: boolean;
  specialty?: string;
  avatar?: string;
  yearsOfExperience?: string;
}

export interface DiagnosticSession {
  sessionId: string; // e.g. PS-8KX4Q2
  ownerRef?: string;
  teacherId: string;
  teacherEmail: string;
  institution: string;
  level: string; // e.g. جذع مشترك
  stream: string; // e.g. العلوم
  classNumber: string; // e.g. 1
  title: string; // e.g. تشخيص بداية السنة
  province: string; // e.g. العمالة أو الإقليم
  createdAt: string;
  updatedAt?: string;
  isActive?: boolean;
  supervisedMode?: boolean; // الوضع التشخيصي المراقب (استرشادي فقط)
  isFrozen?: boolean; // تجميد الجلسة لمنع التلاميذ من إرسال إجابات جديدة
  lifecycleState?: SessionLifecycleState; // active = مفتوحة، frozen = مجمدة مؤقتاً، closed = منتهية
  closedAt?: string;
  formId?: string; // معرف استمارة التشخيص المتبعة
  formTitle?: string; // عنوان الاستمارة المربوطة بالجلسة
  questions?: any[]; // الأسئلة المخصصة المربوطة بالجلسة
  syncState?: SyncState;
  localUpdatedAt?: string;
  cloudSyncedAt?: string;
  customWeights?: {
    tabLeave?: number;
    fullscreen?: number;
    copyPaste?: number;
    devTools?: number;
    inactivity?: number;
    browserResize?: number;
    mouseLeave?: number;
    prohibitedKeys?: number;
    multiTab?: number;
  };
}

export interface TeacherSession {
  email: string;
  fullName: string;
  school: string;
  regionalAcademy: string;
  province: string;
  loggedInAt: string;
  teacherId?: string; // TCH ID
  role?: 'teacher' | 'admin';
  specialty?: string;
  avatar?: string;
  yearsOfExperience?: string;
  token?: string;
}

export interface UserReport {
  id: string; // e.g. "REP-1001"
  timestamp: string;
  senderName?: string;
  email: string;
  reportType: 'tech_error' | 'form_error' | 'analytics_error' | 'dev_suggestion' | 'new_feature' | 'general_comment';
  title: string;
  description: string;
  imageUrl?: string;
  status: 'new' | 'review' | 'resolved' | 'closed';
}

export type QuestionType =
  | 'short'
  | 'long'
  | 'single'
  | 'multi'
  | 'scale'
  | 'boolean'
  | 'order'
  | 'grid'
  | 'file'
  | 'open';

export type PhilosophicalDimension =
  | 'التصور الأولي'
  | 'البعد الوجداني'
  | 'التفكير النقدي'
  | 'الاستدلال والحجاج'
  | 'الاستعداد للمناقشة'
  | 'تقييم عام';

export interface FormQuestion {
  id: string;
  type: QuestionType;
  label: string;
  options?: string[];
  required?: boolean;
  dimension?: PhilosophicalDimension;
  weight?: number; // 1 to 5
  hint?: string;
  gridColumns?: string[];
  acceptedFileTypes?: string;
}

export interface FileAnswerPayload {
  fileName: string;
  fileSizeKb: number;
  mimeType: string;
  dataUrl?: string;
}

export interface FormDocument {
  formId: string;
  title: string;
  description: string;
  teacherId: string;
  teacherEmail: string;
  questions: FormQuestion[];
  status: 'saved' | 'published' | 'ready';
  isTemplate: boolean;
  createdAt?: string;
  updatedAt?: string;
  level?: string;
  stream?: string;
  classNumber?: string;
  lessonTopic?: string;
  pedagogicalGoal?: string;
  aim?: string;
  measuredIndicators?: string[];
  syncState?: SyncState;
  localUpdatedAt?: string;
  cloudSyncedAt?: string;
}

export type NotificationPriority = 'عادي' | 'مهم' | 'مرتفع';

export type NotificationCategory =
  | 'class_alert'
  | 'student_alert'
  | 'ai_recommendation';

export type PedagogicalIndicatorType =
  | 'critical_thinking_difficulty'
  | 'argumentation_weakness'
  | 'cognitive_fear_elevation'
  | 'low_curiosity_readiness'
  | 'class_level_disparity'
  | 'individual_follow_up';

export interface TeacherNotificationSettings {
  teacherId: string;
  teacherEmail: string;
  consentAccepted: boolean;
  consentTimestamp?: string | null;
  disableAllExternal: boolean;
  channels: {
    inApp: boolean;
    email: boolean;
    whatsapp: boolean;
  };
  emailConfig: {
    address: string;
    verified: boolean;
    lastTestAt?: string | null;
  };
  whatsappConfig: {
    countryCode: string;
    phoneNumber: string;
    e164Phone: string;
    consentAccepted: boolean;
    consentTimestamp?: string | null;
    verified: boolean;
    lastTestAt?: string | null;
  };
  messageTypes: {
    classAlerts: boolean;
    studentAlerts: boolean;
    aiRecommendations: boolean;
    sessionSummaries: boolean;
  };
  updatedAt: string;
}

export interface PedagogicalNotification {
  id: string;
  teacherId: string;
  teacherEmail: string;
  title: string;
  indicatorType: PedagogicalIndicatorType;
  indicatorLabel: string;
  category: NotificationCategory;
  sessionId: string;
  sessionTitle: string;
  classNameLabel: string;
  gradeLevel: string;
  summary: string;
  priority: NotificationPriority;
  recommendation: string;
  reportPath: string;
  studentRefId?: string;
  submissionCountAtTrigger?: number;
  isRead: boolean;
  readAt?: string | null;
  deliveryLog?: {
    inApp: boolean;
    emailStatus?: 'sent' | 'skipped' | 'not_configured' | 'failed';
    whatsappStatus?: 'sent' | 'skipped' | 'not_configured' | 'failed';
  };
  createdAt: string;
}

export interface NotificationProviderStatus {
  email: {
    configured: boolean;
    activeProvider: 'resend' | 'smtp' | 'none';
    resendConfigured: boolean;
    smtpConfigured: boolean;
    renderSmtpBlockedNote?: string;
    statusLabel: string;
  };
  whatsapp: {
    configured: boolean;
    apiVersion: string;
    statusLabel: string;
  };
}

export interface PedagogicalResource {
  id: string;
  kind: 'resource' | 'article';
  title: string;
  description: string;
  targetLevel: string;
  url: string;
  contentBody: string;
  status: 'published' | 'archived';
  createdByUid: string;
  createdByEmail?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ContactMessage {
  id: string;
  name: string;
  email: string;
  subject: string;
  message: string;
  status: 'new' | 'read' | 'archived';
  createdAt: string;
}


