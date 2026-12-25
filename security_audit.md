# وثيقة التدقيق الأمني لآليات التوقيع (HMAC) ومنع إعادة الاستخدام — PhiloScan

توثّق هذه المذكرة المعمارية كيفية حماية مسارات إرسال وتحليل إجابات التلاميذ في **PhiloScan** عبر توقيعات `HMAC-SHA256`، وحدود الثقة بين المتصفح والخادم وقواعد أمان Firestore، وآليات منع إعادة استخدام التوقيعات (`Replay Protection`) وإدارة الطابور المحلي دون أي كشف للمفاتيح السرية.

---

## 1. حدود الثقة وإدارة المفاتيح السرية (Trust Boundaries & Key Isolation)

1. **عزل المفاتيح في الخادم فقط**:
   - تُستمد مفاتيح التوقيع السرية حصرياً داخل بيئة الخادم عبر الدالة `getAnalysisHmacKey()` في `src/server/canonicalSigning.ts` (والتي تعتمد عليها كذلك `getTokenSigningKey()` في `server.ts`).
   - تُقرأ الإعدادات من متغيرات البيئة الخادمية فقط (`ANALYSIS_HMAC_SECRET` أو `AUTH_TOKEN_SECRET` بطول أدنى 16 محرفاً)، وفي غيابهما يُولَّد مفتاح مؤقت عشوائي في الذاكرة (`crypto.randomBytes(32)`) خاص بالعملية الجارية، دون الرجوع أبداً إلى مفتاح `GEMINI_API_KEY`.
   - **انعدام الأسرار في المتصفح**: لا يحتوي كود العميل (`src/lib/*`, `src/components/*`) على أي متغير `VITE_*` أو قيمة ثابتة لمفاتيح التوقيع؛ فالمتصفح يتعامل مع التواقيع كبيانات للقراءة والتمرير فقط دون القدرة على إنشائها أو التحقق منها تشفيرياً.

2. **الفصل بين التحقق البنيوي والتحقق التشفيري**:
   - **قواعد أمان Firestore (`firestore.rules` / `DRAFT_firestore.rules`)**: تفرض التحقق البنيوي والصيغي لأن القواعد لا تملك الوصول لمفتاح HMAC السري، وذلك يشمل:
     - إلزامية المعرّف الحتمي `${sessionId}_${studentAuthUid}`.
     - منع حقول الهوية الحساسة للأستاذ (`teacherId`, `teacherEmail`) وحقول الثقة الخادمية (`trustedAnalysis`, `analysisStatus`, `syncState`) عند الإنشاء من جهة التلميذ.
     - مطابقة `ownerRef` ونشاط الجلسة في `publicSessions/{sessionId}`.
     - فحص البنية السداسية (64 hex chars) لحقول `answersHash` و`analysisHash` و`hmac` وصلاحية `jti` و`analysisOrigin` عبر `isValidSignedEnvelope()` بالنسبة لوضع الضيف (`request.auth == null`).
   - **الخادم (`server.ts` + `src/server/canonicalSigning.ts`)**: يضطلع وحده بالتوقيع وإنشاء البصمات (`HMAC-SHA256`) والتحقق التشفيري الكامل ومنع إعادة التشغيل.

---

## 2. آلية التوقيع والتحقق في مسار `/api/submissions/analyze-public`

يمر الطلب الوارد إلى `POST /api/submissions/analyze-public` بسلسلة تحقق متدرجة قبل إصدار أي توقيع:

### أ. بوابة التحقق من العميل والهوية (`requireStudentAppCheckAndAuth`)
1. **فحص سلامة التطبيق (`App Check`)**: فحص ترويسة `X-Firebase-AppCheck` قبل قبول الطلب، ثم تطبيق محدّدات المعدل (`publicReadRateLimiter` و`aiRateLimiter`).
2. **التحقق من هوية التلميذ**:
   - **المسار القياسي (`Firebase Anonymous Auth`)**: التحقق من `Firebase ID Token` وتثبيت `studentActor.uid`.
   - **المسار الاحتياطي للضيف (`Signed Guest Session`)**: عند تعطّل المصادقة المجهولة، يحصل العميل أولاً على رمز مؤقت من `POST /api/student-session` بصيغة `ps_stu_<payload>.<sig>`. عند فحصه في `verifyStudentGuestToken()`:
     - يُفحص التوقيع `HMAC-SHA256` باستخدام `crypto.timingSafeEqual`.
     - يُتحقق من `role === 'student_guest'`، ومطابقة نمط المعرّف `GUEST_STUDENT_UID_RE` (`^stu_g_[a-f0-9]{16,40}$`)، ومطابقة `sessionId` مع الجلسة المطلوبة، وصلاحية `exp` (مدة الصلاحية 6 ساعات).
3. **التحقق من الجلسة النشطة**: قراءة `publicSessions/{targetSessionId}` للتحقق من وجود الجلسة، وعدم تجميدها (`isActive !== false` و`isFrozen !== true`)، واستخلاص `ownerRef`.

### ب. التسلسل المعياري وحساب البصمات والتوقيع (`signAnalysisEnvelope`)
بعد إتمام التحليل التشخيصي (عبر Gemini أو المحلل الحتمي الاحتياطي)، يقوم الخادم ببناء غلاف `SignedAnalysisEnvelope`:
1. **التسلسل المعياري الحتمي (`canonicalJson`)**: ترتيب مفاتيح الكائنات أبجدياً وإزالة `undefined` والدوال وتطبيع الأرقام والمصفوفات، لضمان إنتاج السلسلة النصية نفسها بغض النظر عن ترتيب المفاتيح أثناء النقل.
2. **بصمتا السلامة (`SHA-256`)**:
   - `answersHash = computeSha256Hex(answers)`
   - `analysisHash = computeSha256Hex(analysis)`
3. **بناء الحمولة القياسية (`buildCanonicalSignaturePayload`)**: تجميع الحقول الثمانية في كائن معياري موحد:
   `schemaVersion`, `submissionId` (`${sessionId}_${studentAuthUid}`), `sessionId`, `studentAuthUid`, `answersHash`, `analysisHash`, `signedAt` (ISO-8601), و`jti` (معرّف فريد بطول 16 بايت عشوائي عبر `crypto.randomBytes(16).toString('hex')`).
4. **إصدار التوقيع (`HMAC-SHA256`)**:
   - حساب `crypto.createHmac('sha256', secret).update(canonicalPayload, 'utf8').digest('hex')` وإعادته ضمن `signedEnvelope` مع `analysisOrigin` (`gemini` أو `heuristic`) وإخلاء المسؤولية `contentTruthDisclaimer`.

---

## 3. آلية التحقق والكتابة في `createStudentSubmissionInFirestore` وإدارة الطابور (`flushOfflineQueue`)

تعمل `createStudentSubmissionInFirestore` في `src/lib/firestoreSync.ts` كطبقة ربط صارمة بين الغلاف الموقّع من الخادم والكتابة في Firestore:

1. **ربط الهوية ومنع التلاعب قبل الكتابة**:
   - تتحقق من وجود `sessionId` صالح، ثم تحل هوية التلميذ النشطة (`resolveActiveStudentIdentity()`).
   - إذا كانت الهوية عبر `Firebase Anonymous Auth`، تشترط مطابقة `submission.signedEnvelope?.studentAuthUid === identity.uid` (وإلا يُرفض الطلب فوراً برمز `identity-mismatch`).
   - إذا كانت عبر مسار الضيف، تتحقق من صلاحية `isValidGuestStudentUid` ومطابقة `signedEnvelope.studentAuthUid`.
   - تثبّت معرّف الوثيقة الحتمي `deterministicId = ${cleanSessionId}_${studentUid}` لضمان أن كل هوية تلميذ لا يمكنها الكتابة إلا في مسارها الوحيد المقيّد بقواعد الأمان.
2. **التحقق المسبق من الجلسة وتطهير الحقول (Option A)**:
   - تقرأ `publicSessions/{cleanSessionId}` وتمنع الكتابة فوراً إذا كانت غير موجودة (`session-not-found`) أو مجمدة (`session-frozen`) أو تفتقد `ownerRef`.
   - تبني `cleanPayload` خالياً تماماً من `teacherId`, `teacherEmail`, `trustedAnalysis`, `analysisStatus`, و`syncState` لتطابق قواعد `Option A`.
3. **الصدق عند الفشل وآلية الإيصال الموثّق (`ConfirmedSubmissionReceipt`)**:
   - **عدم استنتاج الوجود من `permission-denied`**: لا يُعد خطأ `permission-denied` أبداً دليلاً على وجود الوثيقة مسبقاً.
   - **إيصال التأكيد المحلي**: عند نجاح `ops.setDoc(...)` فعلياً، تُسجل الدالة إيصالاً محلياً (`recordConfirmedSubmissionReceipt`) يربط `submissionId` و`sessionId` و`studentAuthUid` و`answersHash` و`deliveryReceiptId`.
   - عند إعادة المحاولة (`allowAlreadyExistsFallback: true`)، لا يُعاد `alreadyExists: true` إلا إذا وُجد إيصال مؤكد محلي يطابق نفس المعرفات ونفس `answersHash`. أما إذا فشل `setDoc` بـ `permission-denied` دون إيصال مسبق، فتعيد الدالة `{ ok: false, failureKind: 'verification_required', verificationRequired: true, errorCode: 'permission-denied' }`.
4. **حماية الطابور في `flushOfflineQueue` (`src/lib/firestoreSync.ts`)**:
   - لا تحذف الدالة أي عنصر من `localStore` إلا عند عودة `createStudentSubmissionInFirestore` بـ `ok: true`.
   - عند تلقي `permission-denied` أو `verification_required` أو `submission_failed` (أو رفض 4xx غير مؤقت من `/api/submissions/analyze-public`)، تبقي العنصر في الطابور بتحديث حالته إلى `status: 'verification_required'` وتعيد `recommendedStatus: 'submission_failed'` مع رسالة عربية واضحة، لتقوم واجهة `StudentForm` بتحديث الحالة إلى `submission_failed` وتنبيه التلميذ بأن مشاركته لم تُرسل وما زالت محفوظة محلياً.

---

## 4. آليات التحقق الخادمي ومنع إعادة استخدام التوقيعات (Replay Protection)

تُنفذ عملية التحقق التشفيري ومنع إعادة التشغيل في الخادم عبر `verifyAnalysisEnvelope()` (المستدعاة من `POST /api/submissions/:id/verify-analysis` بصلاحية الأستاذ المالك أو المشرف):

1. **اكتمال البنية ومطابقة المعرّفات**:
   - التأكد من `schemaVersion === 1` واكتمال الحقول الإلزامية، ومطابقة `submissionId`, `sessionId`, `studentAuthUid` مع الطلب ومع القاعدة الحتمية `${sessionId}_${studentAuthUid}`؛ وأي اختلاف يُصنَّف كـ `tampered`.
2. **التحقق من نافذة الصلاحية الزمنية (`signedAt`)**:
   - فحص الطابع الزمني `signedAt`؛ يُرفض الغلاف بحالة `expired` إذا تجاوز عمره 24 ساعة (`DEFAULT_MAX_ENVELOPE_AGE_MS`) أو إذا كان متقدماً بأكثر من 60 ثانية عن وقت الخادم.
3. **إعادة حساب بصمتي الإجابات والتحليل (`answersHash` و`analysisHash`)**:
   - يعيد الخادم حساب `computeSha256Hex(answers)` و`computeSha256Hex(analysis)` باستخدام `canonicalJson` ويقارنهما مع قيم الغلاف المرفق، لكشف أي تعديل لاحق على الإجابات أو نتائج التحليل (`tampered`).
4. **المقارنة الزمنية الثابتة للتوقيع (`Constant-Time HMAC Verification`)**:
   - يعيد الخادم بناء `canonicalPayload` وحساب `expectedHmac` ثم يقارن البايتات عبر `crypto.timingSafeEqual(actualBuf, expectedBuf)` بعد التأكد من تساوي الأطوال، ما يمنع هجمات الاستدلال الزمني (`Timing Side-Channel Attacks`).
5. **منع إعادة التشغيل عبر `jti` و`JtiReplayCache`**:
   - يحمل كل غلاف معرّفاً فريداً عشوائياً `jti` (128-bit hex)، ويحسب الخادم بصمة `payloadDigest = computeSha256Hex(\`${canonicalPayload}|${origin}\`)`.
   - يحتفظ `defaultJtiReplayCache` (بحد أقصى `10,000` مدخل مع تنظيف دوري للعناصر المنتهية صلاحيتها بعد `ttlMs`) بسجل لكل `jti` وفق نمطين:
     - **حماية إعادة التشغيل الصارمة (`consumeReplayNonce: true` -> `cache.consume`)**: يوسم `jti` بـ `strictlyConsumed: true`؛ وأي محاولة ثانية لتمرير نفس `jti` — حتى مع نفس الحمولة — تُرفض بحالة `replayed` (HTTP `409`).
     - **حماية تبديل الحمولة عند إعادة القراءة (`consumeReplayNonce: false` -> `cache.verifyOrRecordDigest`)**: يسمح للأستاذ بإعادة فحص نفس الغلاف لنفس `payloadDigest` قبل الاستهلاك النهائي، لكنه يرفض فوراً (`replayed` / `jti_payload_mismatch`) إذا أُعيد استخدام نفس `jti` مع حمولة مختلفة أو بعد استهلاكه سابقاً.
   - كما تحتوي رموز الضيف (`ps_stu_*`) على حقل `nonce` عشوائي (12 بايت) وفترة صلاحية قصيرة (`exp` = 6 ساعات) وربط حتمي بجلسة واحدة (`sessionId`) وبمعرّف الضيف (`stu_g_*`).

---

## 5. حدود التصميم الحالية وتوصيات التشغيل

- **نطاق ذاكرة `JtiReplayCache`**: تعمل ذاكرة `JtiReplayCache` حالياً داخل ذاكرة عملية Node.js (`in-memory volatile cache`). في بيئة خادم وحيد تمنع إعادة الاستخدام طوال مدة التشغيل وضمن نافذة `signedAt`، أما عند التوسع إلى عدة نسخ خادم (`horizontal scaling`) أو الحاجة للاستمرارية عبر إعادة التشغيل فيُوصى بإسناد حالة استهلاك `jti` إلى مخزن مشترك دائم (مثل Redis أو Firestore).
- **سلامة عدم التكرار عند التلميذ**: بما أن التلميذ لا يقرأ مجموعة `submissions/*`، فإن الفصل الصارم بين عدم توفر الإيصال المحلي (`verification_required` + `submission_failed` مع إبقاء الطابور) ووجود إيصال مؤكد يضمن عدم ضياع أي مشاركة وعدم افتراض الحفظ السحابي دون برهان.
