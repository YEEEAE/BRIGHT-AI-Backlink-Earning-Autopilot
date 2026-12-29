# PHASE 02 — STRATEGIC INTELLIGENCE & EXECUTION BLUEPRINT
## BRIGHT AI | Backlinks & Technical SEO

- **الحالة:** `CONDITIONAL`
- **تاريخ الإعداد:** 2026-12-29
- **الفرع:** `main` — مرجع الفحص: `d73a0cc3319beeba55dc41bd296cd060bf6535be`
- **وضع الإعداد:** `READ ONLY` وقت التحليل؛ لم يُعدَّل أي ملف تنفيذي أو ذاكرة، ولم يُنفَّذ Commit/Push، ولم تُجرَ أي عملية خارجية أو مدفوعة أو إرسال أو نشر.
- **المستودع المستهدف للنظام:** `YEEEAE/BRIGHT-AI-Backlink-Earning-Autopilot`
- **الموقع المستهدف:** `https://brightai.live` — المستودع المرجعي: `YEEEAE/BRIGHTAI`

> **النتيجة التنفيذية:** هندسة المنتج الحالية أساس جيد ومقروء ومنظم (37 اختبارًا اصطناعيًا ناجحًا محليًا)، لكنها ليست جاهزة للإنتاج. CI لا يعمل أصلًا بسبب عطل فوترة في حساب GitHub وليس بسبب الكود، ومخرجات PHASE 01 السبعة غير موجودة، وتكامل BRIGHT AI غير موجود في الطرف البعيد، والبنية الأمنية تحتاج إصلاحات حقيقية قبل أي تشغيل.

---

## 1. Executive Strategy

### 1.1 الرؤية
بناء **محرك مستقل لاكتشاف فرص الروابط والسلطة الموضوعية في مجال AIGAS**، يعمل وفق مبدأ:

`اكتشاف مُثبت بالأدلة → تصنيف قابل للتفسير → موافقة بشرية → تواصل محدود ومنضبط → تحقق مباشر من الرابط → مراقبة مستمرة`

النظام ليس "مولّد روابط" ولا "أداة إرسال جماعي"؛ قيمته في جودة الفرصة، وأثرها التحريري، وقابلية إثبات النتيجة، وفي أن يصبح BRIGHT AI مصدرًا قابلًا للاستشهاد في البحث التقليدي ومحركات الإجابات.

### 1.2 الفصل الحاسم بين النظامين

| العنصر | Autopilot (هذا المستودع) | BRIGHTAI (الموقع) |
|---|---|---|
| المستودع | `YEEEAE/BRIGHT-AI-Backlink-Earning-Autopilot` | `YEEEAE/BRIGHTAI` |
| المسؤولية | الاكتشاف، التقييم، الموافقة، التواصل، التحقق، المراقبة، التحليلات | الموقع، المنتجات، الصفحات، المحتوى المنشور، هوية العلامة |
| التكامل | عميل API واحد فقط (`src/modules/brightai-client.mjs`) عبر HTTPS | يجب أن يوفّر endpoints آمنة مستقلة |
| الحالة الفعلية للتكامل | العميل موجود ومعطّل افتراضيًا `FEATURE_DISABLED` | **الـ endpoints الأربعة غير موجودة** (تحقق 2026-12-29) |

**حقيقة مثبتة:** وجود `createBrightAiClient` لا يعني أن التكامل قائم. في `YEEEAE/BRIGHTAI` آخر commit هو `5327ad38` (2026-12-28): لا توجد مسارات `/health` أو `/products` أو `/research/articles` أو `/backlinks/won`؛ الموجود فعليًا: `/healthz`، `/readyz`، `/app/api/*` (مساحات محمية بجلسة)، و`/api/*` أخرى مختلفة. (`VERIFIED` عبر GitHub API وقراءة `src/server/api/routes.mjs`.)

### 1.3 المسارات الاستراتيجية الثلاثة

**A. Organic Search Authority**
- محور القيمة: تحويل BRIGHT AI إلى **مصدر بيانات وتحليل أصلي** في حوكمة الذكاء الاصطناعي وسلامته، وليس مجرد صفحة تسويقية.
- التكتيك: أصول قابلة للاستشهاد (جداول إحصائية موثقة، منهجيات، مؤشرات محلية بصياغة عربية سعودية)، ربط داخلي سياقي، تحديث دوري للمصادر، JSON-LD دقيق، صفحات موارد/معرفة تشبع نية البحث.
- ما يفعله Autopilot: إنتاج وتوثيق هذه الأصول من إحصاءات **مُتحقق منها** وربط كل رقم بمصدره؛ وتتبع الفجوات عبر GSC لاحقًا.

**B. Backlink Acquisition**
- الأولوية للروابط التحريرية الطبيعية وأنواعها: Resource Pages، مراجع حكومية/تنظيمية، أبحاث أكاديمية، منشورات تقنية، مجتمعات حوكمة، أدلة SaaS، Unlinked Mentions، Broken Links، مساهمات تحريرية، Digital PR، شراكات.
- القاعدة: `PROSPECT ≠ LINK`. لا يُسجَّل مكتسبًا إلا بعد `LIVE_VERIFIED` بفحص HTML فعلي.
- ممنوع منعًا مطلقًا: شراء روابط لغرض الترتيب، PBN، تبادل مصطنع، تعليقات/منتديات آلية، مراجعات مزيفة، إرسال جماعي عشوائي.

**C. AEO & GEO**
- المحاور التي يجب امتلاكها معرفيًا: حوكمة الذكاء الاصطناعي (ISO/IEC 42001، NIST AI RMF، أطر SDAIA)، أمن الذكاء الاصطناعي (OWASP LLM، Prompt Injection، Shadow AI)، تقييم المخاطر، سجلات التدقيق، خصوصية بيانات AI (PDPL)، سلامة النماذج، الرقابة البشرية.
- الأصول القابلة للاستشهاد: صفحات إحصاءات موثقة، جداول بيانات مع `Dataset` schema، أدلة منهجية، ملفات منتجات دقيقة ومربوطة بالكود لا بالتسويق.
- منهجية القياس: بروتوكول ثابت يسجّل (المحرك، السؤال، اللغة/البلد، التاريخ، حالة الدخول، الوصول: OK/BLOCKED_ACCESS، هل ظهر ذكر علامة؟ أم منتج؟ أم استشهاد بمصدر/رابط؟). الفصل إلزامي بين **ذكر العلامة** و**الاستشهاد**. نتيجة سؤال واحد لا تُعمَّم.

### 1.4 الموقف الاستراتيجي
- قيمة المنتج الحقيقية: **بنية عمل محترمة (policy enforcement + human gates + provenance)** وليست بعد منصة تشغيلية.
- الفجوة الكبرى: لا PostgreSQL adapter، لا RLS مُنفَّذ، لا عامل/مجدول، لا مصدر اكتشاف، لا تكاملات بيانات، لا محول إرسال، ولا صلاحيات أدوار.
- الأولوية القصوى: **إغلاق مخاطر الأمن (SSRF/DNS وحدود القراءة)، إصلاح CI وبوابات الاعتماد، ثم Persistence + تعدد المستأجرين، ثم الانطلاق المرحلي.**

---

## 2. Current State Assessment

### 2.1 بوابة استعادة المرحلة الأولى — النتائج الفعلية

| البند | النتيجة | التصنيف |
|---|---|---|
| قراءة AGENTS.md (العام + `.agents/AGENTS.md`) | تمت | `VERIFIED` |
| قراءة README.md وREPORT.md | تمت | `VERIFIED` |
| قراءة `.agents/mind/01-mind-latest.md` | تمت؛ **لكنه سجل مشروع BRIGHTAI SEO (SEO-34) وليس ذاكرة هذا التطبيق** | `VERIFIED` |
| بنية المستودع | فُحصت كاملة (505 ملفًا متتبعًا، معظمها مكتبات مهارات منسوخة وملفات BRIGHTAI) | `VERIFIED` |
| مخرجات PHASE 01 السبعة | **غير موجودة** في الشجرة ولا في `docs/` ولا في تاريخ Git؛ لا مجلد `Audit/` ولا أي ملف باسم phase/strategy | `UNVERIFIED` (مفقودة) |
| آخر Commit على main | `d73a0cc3319beeba55dc41bd296cd060bf6535be` — "update site" — 2026-12-29T11:04Z؛ `main == origin/main`؛ 11 commit؛ شجرة العمل نظيفة | `VERIFIED` |
| GitHub Actions | **9/9 تشغيلات فاشلة**؛ السبب الموثّق في run 52506898508: `The job was not started because your account is locked due to a billing issue.`؛ لم تُنفَّذ أي خطوة (steps=[]) | `VERIFIED` |
| بدائل CI محليًا | فحص الصياغة `EXIT=0`؛ `npm test` **37/37 PASS**؛ فحص أنماط الأسرار `0` | `VERIFIED` |
| حالة المستودع | **عام (public)**، لا حماية فرع (Branch not protected)، لا أسرار في أنماط الفحص على التاريخ | `VERIFIED` (الفحص الأنماطي ليس تدقيق أسرار شاملًا) |

**استنتاج CI:** فشل Actions **بيئي/حسابي** وليس عيب كود. رغم ذلك، بقاء الـ workflow غير المنفّذ يعني أن **بوابة الجودة الرسمية غائبة**، ولا يمكن الاعتماد على "التحقق المحلي" وحده في مراحل الإنتاج.

**فجوات بوابة PHASE 01 (سجل الاعتماديات):**

| # | الفجوة | الأثر |
|---|---|---|
| D-01 | مخرجات PHASE 01 السبعة غير موجودة/غير محددة الهوية | `UNVERIFIED`: لا يمكن بناء افتراضات عليها؛ لا تُختلق نتائجها |
| D-02 | ملف العقل `.agents/mind/01-mind-latest.md` يخص موقع BRIGHTAI (SEO-34) | خطر خلط سياق؛ لا يُستند إليه كمصدر لحالة التطبيق |
| D-03 | `REPORT.md` قديم: يقول "لم يُنشأ مستودع GitHub" بينما المستودع منشور | تضارب وثائقي يجب تصحيحه لاحقًا بصلاحية |
| D-04 | `render.yaml` فارغ (0 بايت)، لا نشر/بنية تحتية | لا بيئة إنتاج مُعرّفة |
| D-05 | `README.md` ينتهي بتكرار جملة `# BACKLINK-EARNING-AUTOPILOT` أربع مرات | جودة وثائق |

### 2.2 مراجعة الوحدة الحالية (الحقيقة لا يغني عنها وجود الدوال)

| الوحدة | ما هو موجود فعلًا | يعمل محليًا؟ | غير مُختبر | يحتاج إعادة تصميم / إصلاح | الاعتماديات الخارجية | المخاطر الأمنية | مانع الإنتاج | اختبارات القبول المطلوبة |
|---|---|---|---|---|---|---|---|---|
| **Research Algorithm/Discovery** (`src/research/discovery.mjs`) | سجل نطاقات، تسجيل مصادر، كشف حتمي للنسب المئوية فقط، إزالة تكرار بالبصمة | نعم (اختبارات اصطناعية) | جلب مواقع حقيقية، عينات عربية/معقدة | لا اكتشاف آلي (لا feeds/sitemaps/search)، الكشف نسب % فقط ولا يشمل أعداد SAR، لا استخدام لـ`feed_url` | لا شيء حاليًا | يعتمد على Fetcher (انظر أدناه) | لا مصدر اكتشاف، لا جدولة | اختبارات مصادر حقيقية معتمدة + fixtures عربية + سقف حجم |
| **Fact Verification** (`verification.mjs`, `reliability.mjs`) | تحقق ثلاثي حتمي (مصدر/رقم/سياق)، سجل أدلة append-only، مراجعات، موافقة/رفض، موثوقية نوعية | نعم | مصادر حقيقية، نماذج لغوية، تعدد اللغات | نافذة السياق تأخذ أول ظهور فقط؛ `UNIT_HINTS` محدود؛ لا تحقق متقاطع من مصدر ثانٍ | لا شيء | تزوير "تحقق" أضعف من الواقع؛ الاعتماد على `actor` نصي | لا مصادر مُعتمدة حقيقية | اختبارات ذهبية لأشكال أرقام (١٢٫٥٪، 1,200، ريال) + سيناريوهات تلاعب |
| **Article Generation** (`articles.mjs`, `seo.mjs`) | توليد من المعتمد فقط، اقتباس لكل رقم، canonical، OpenGraph، JSON-LD (Article/Dataset/Breadcrumb)، إعادة توليد بنسخة ومراجعة | نعم | نشر فعلي، SEO على محتوى حقيقي | **خلل مؤكد:** ترقيم المراجع في قسم المنهجية يستخدم فهرس القائمة المفلترة لا الفهرس الأصلي (`articles.mjs:37-39`)؛ `productLinksFor` يختار آخر رابط داخلي تعسفيًا؛ **لا بوابة موافقة بشرية مستقلة على نشر المقال** (route publish ينشر مباشرة)؛ لا مُصدِّر sitemap | BRIGHT AI API غير موجود | HTML مُهرب جيدًا؛ JSON-LD يحتاج اختبار حقن | لا نشر حقيقي ولا موافقة محتوى صريحة | اختبارات ترقيم مراجع + منع النشر بلا موافقة + Schema validation |
| **Backlink Earning** (`opportunities.mjs`) | 8 أنواع فرص، دورة حياة، رفض سياسي قاطع (مدفوع/تبادل/PBN/سبام)، تقييم 5 عوامل بمجموع 100 | نعم | فرص حقيقية، عينات مستقبلية | التقييم لا يفصل المعلومة المفقودة عن القيمة صفر (يفرض 0 عند غياب الإشارة)؛ لا Publisher Trust حقيقي، لا Real Audience، لا Placement Context، لا Spam Risk، لا Provenance؛ إدخال يدوي فقط | لا مزود بيانات (authority يملأه المشغّل) | لا حقن خطير؛ لكن احتيال إداري ممكن | لا اكتشاف، لا بيانات خارجية | اختبارات تفرق `UNKNOWN` عن `0`؛ اختبار policy؛ معايرة على عينة |
| **Outreach** (`outreach.mjs`) | حملات، قوالب متغيرات صارمة، مسودات، موافقة لكل رسالة، شرط 4 عوامل للإرسال | نعم (بمحول وهمي) | إرسال حقيقي، ردود، ارتدادات | لا محول إرسال؛ لا suppression/opt-out؛ لا حدود لكل نطاق؛ لا تتبع ردود؛ `failed` حالة نهائية بلا إعادة؛ لا هوية مرسل/امتثال | مزود بريد (غير محدد) | انتحال/إساءة استخدام بريد؛ تسريب بيانات | لا محول ولا إعدادات | اختبار محاكاة مزود + منع الإرسال بلا موافقة/إلغاء اشتراك + audit |
| **Backlink Monitoring** (`monitoring.mjs`) | تسجيل رابط، فحص حيوية، تصنيف rel، نص الرابط، كشف تغيّر، سجل append-only، ملخص | نعم (fetch اصطناعي) | مواقع حقيقية | **لا لقطة HTML/دليل**، لا تحقق HTTP للهدف، لا canonical، لا سياق فقرة، `lost_at` لا يُمسح عند العودة، parses regex هش، الملخص يغفل sponsored/ugc، **`check` يجلب `source_url` بأي نطاق عام** | لا مزود | SSRF/DNS rebinding (Fetcher) + استهلاك موارد | لا جدولة، لا أدلة | اختبار spiders HTML متنوعة + إعادة عودة الرابط + تحقق هدف + حفظ دليل |
| **Job Processing** (`jobs.mjs`) | Idempotency key، lease، retry/backoff، dead-letter، drain | نعم محليًا (اختبار واحد) | تعدد عمال، تزامن PG | **تعارض مخطط:** الكود يستخدم `succeeded`/`failed` بينما migration يقيد `queued/running/done/dead`؛ claim غير ذري لـPG؛ لا عامل ولا مجدول | لا Redis (جيد) | تنفيذ مكرر عند التوسع | لا تشغيل مستمر | اختبارات تزامن + إعادة تشغيل + تطابق migration |
| **Multi-tenancy** (`store.mjs`, migrations) | `tenant_id` في كل جدول، scopedStore يمنع العبور، RLS في migration | نعم بالذاكرة (اختبار) | PostgreSQL حقيقي، RLS، تزامن | **لا PG adapter**؛ RLS لم يُنفّذ؛ FK لا يمنع عبور tenant في DB؛ `current_setting` بدون NULLIF قد يفشل؛ لا tenant-scoped auth (أي مشغّل يختار أي `X-Tenant-Id`) | PostgreSQL | عزل مستأجرين غير مثبت | لا قاعدة بيانات | اختبارات PG integration + محاولات عبور + RLS كدور غير owner |
| **BRIGHT AI Integration** (`brightai-client.mjs`) | عميل مستقل، Bearer، idempotency header، timeout، fail-closed | نعم مع fetch وهمي | اتصال حقيقي | **idempotency key يتولد جديدًا كل طلب** (لا يعمل عبر retry)؛ لا retry؛ لا outbox؛ لا تحقق schema/استجابة؛ base URL غير مُتحقق؛ الطرف البعيد لا يملك endpoints | BRIGHTAI | تسريب/إساءة استخدام، فقدان نشر | **الطرف البعيد غير موجود** | Contract tests على staging + canary + outbox |
| **API/Server** (`api/`, `platform.mjs`) | خادم Node صفري التبعيات، localhost، توكن مشغّل، rate limit | نعم جزئيًا | حمل، أخطاء غير متوقعة | `actor` دائمًا `'operator'`؛ لا RBAC؛ rate limit بـ`x-forwarded-for` قابل للتزييف وغير محدود الذاكرة؛ لا request id/logs مهيكلة؛ لا readiness | لا شيء | تجاوز صلاحيات/تزييف IP | لا مصادقة أدوار | اختبارات authz + rate limit + فشل |

### 2.3 مرجع الاختبارات الحالي
`VERIFIED (محلي فقط)`: 37/37 اختبارًا ناجحًا في 5 ملفات (`test/*.test.mjs`)، كلها على **بيانات اصطناعية ونطاقات example**؛ أي أنها تثبت الاتساق الداخلي والقيود المنطقية، **ولا تثبت** سلوكًا واقعيًا على الويب أو PostgreSQL أو BRIGHT AI أو مزود بريد.

---

## 3. Product Scope & Boundaries

### 3.1 داخل النطاق (MVP → الإنتاج)
1. **Research Intelligence**: سجل مصادر مُعتمد، إدخال/جلب مصادر، كشف مرشحي إحصاءات، تحقق حتمي، موافقة بشرية، أصول بحثية قابلة للاستشهاد.
2. **Web Discovery**: اقتراح فرص (Resource Pages، Unlinked Mentions، Broken Links، أدلة، مجتمعات، جهات تنظيمية/أكاديمية) عبر مزودات معتمدة أو إدخال يدوي موثق.
3. **Opportunity Intelligence**: تقييم قابل للتفسير يفصل الحقائق عن التقديرات عن المفقود، مع سياسة رفض قاطعة.
4. **Outreach Orchestrator**: مسودات وموافقات فردية وإرسال محدود، مع suppression وحماية سمعة.
5. **Backlink Verification & Monitoring**: إثبات الرابط عبر HTML فعلي + rel + anchor + context + canonical + evidence hash، ومراقبة الفقدان/التغيّر.
6. **Scheduler & Jobs**: مهام مستمرة على PostgreSQL، idempotent، قابلة لإعادة المحاولة، مع Dead-letter.
7. **SEO & AEO Analytics**: استيراد GSC/GA4/Bing عند الاعتماد؛ تسجيل قياس محركات الإجابات وفق بروتوكول.
8. **BRIGHT AI Integration**: نشر أصول معتمدة وإشعار روابط مؤكدة عبر عقد API مؤمَّن + Outbox.
9. **Admin/Operator Workspace**: طوابير مراجعة، موافقات، تدقيق، صلاحيات.

### 3.2 خارج النطاق صراحةً
- شراء روابط/أرصدة/مقالات مدفوعة لغرض الترتيب، PBN، Link Exchange، تعليقات آلية، حملات بريد جماعي عشوائي.
- تعديل `YEEEAE/BRIGHTAI` من داخل هذا النظام أو قراءة قاعدته الداخلية.
- أنظمة فوترة/اشتراكات، مصادقة مستخدمين نهائية للجمهور، تطبيق جوال.
- إزالة noindex عن الأسطح المحمية (مثل `/app/secure-chat/`) أو أي تغيير على إعدادات الموقع.
- ادعاءات امتثال/شهادات/SLA غير موثقة.
- أتمتة طلب الفهرسة/IndexNow أو scraping محركات البحث (يبقى توصية فقط ما لم يُفوَّض).

### 3.3 حدود المسؤولية والسلطة
- **المشغّل (Operator)**: تنفيذ، إدخال، تجهيز، صيانة، تشغيل مهام.
- **المراجع/المالك (Reviewer/Owner)**: اعتماد الفرص، الرسائل، المحتوى، النشر، تفعيل التكاملات.
- النظام **لا ينفذ إرسالًا خارجيًا أو نشرًا أو تغييرًا على الموقع أو تكاملًا مدفوعًا دون إعداد صريح + مفتاح + بوابة موافقة + سجل تدقيق**.

---

## 4. Target Architecture

### 4.1 القرار المعماري
**Modular Monolith + Process Boundaries (لا Microservices).**
- حزمة Node 22 واحدة، ESM، بحد أدنى من التبعيات (مقترح جائز: `pg` فقط للـPostgreSQL؛ يُقرّره المالك).
- **عمليتان (Processes) لنفس الكود:** `api` (HTTP + webhooks + admin) و`worker` (jobs + scheduler + outbox).
- **PostgreSQL** كمصدر حقيقة وحيد، مع RLS و`SET LOCAL app.tenant_id` لكل معاملة.
- **Outbox** لجميع الآثار الخارجية (BRIGHT AI، البريد) لضمان idempotency والفصل بين المحاولة والنتيجة.
- تخزين الأدلة: جداول JSONB/نص في PG أو Object Storage اختياري (لقطات HTML) — لا تُخزَّن صفحات كاملة بلا سقف.

### 4.2 الوحدات المستهدفة

| # | الوحدة | المسؤولية | التكوين/الموقع | علاقات |
|---|---|---|---|---|
| 1 | Research Intelligence Engine | Topics, Source Registry, Ingest, deterministic candidates, evidence, claims | نفس التطبيق، استكمال الموجود | يغذي Content و Opportunity |
| 2 | Web Discovery Engine | مزودات اكتشاف قابلة للاستبدال (يدوي/feed/sitemap/API)، لا تشغيل افتراضي | وحدة جديدة، provider interface | يستدعي Source Reliability و Candidate Store |
| 3 | Opportunity Intelligence & Scoring | Fact/estimate/model/missing، سياسة، تقييم تفسيري، dedupe، lifecycle | تطوير `opportunities.mjs` + جداول signals/provenance | يقرأ Discovery + Data Providers |
| 4 | Source Reliability Engine | تقييم نوعي متعدد العوامل، لا رقم سلطة وحيد | تطوير `reliability.mjs` | يخدم Discovery + Opportunity + Verification |
| 5 | Content Intelligence | Briefs، أصول قابلة للاستشهاد، Claim Map، Article + Approval | تطوير `articles.mjs`/`seo.mjs` | يعتمد على Verification المعتمد |
| 6 | Outreach Orchestrator | حملات، قوالب، تسلسل محدود، مزود بريد، ردود، suppression | تطوير `outreach.mjs` | يعتمد Opportunity المعتمدة + Approval |
| 7 | Human Approval Gate | هوية فاعل مصادق، أدوار، موافقات غير قابلة للتجاوز، إبطال عند التغيير | وحدة cross-cutting (auth/roles + approvals) | تستدعيها كل الوحدات الحساسة |
| 8 | Backlink Verification Engine | فحص فعلي، HTML evidence، canonical، rel، anchor، context، target، history | تطوير `monitoring.mjs` | يستخدم Fetcher المحصّن، يغذي Monitoring/KPI |
| 9 | Monitoring & Scheduler | Cron/jobs، leases، retries، outbox، digest | Worker + جداول PG | يشغل كل المهام الدورية |
| 10 | SEO & AEO Analytics | GSC/GA4/Bing import، AEO capture registry، تقارير | وحدة جديدة + تخزين | يغذي KPIs |
| 11 | BRIGHT AI Integration | Outbox publisher، contract validation، retries، audit | تطوير `brightai-client.mjs` | يستهلك Article/Backlink دون عكس التبعية |
| 12 | Admin & Operator Workspace | طوابير مراجعة، تفاصيل فرصة، موافقات، حالة التكاملات، audit | واجهة خفيفة داخل `src/` | يستخدم API مع RBAC |

### 4.3 تدفق البيانات المستهدف (مبسّط)
```
Discovery Providers (معتمدة/يدوي) ─┐
GSC / GA4 / Bing (قراءة) ───────────┤→ Candidate/Evidence Store (PG)
BRIGHTAI (قراءة منتجات/صحة) ───────┘        │
                                             ▼
Source Reliability ─→ Opportunity Scoring v2 ─→ Review Queue
                                             │ human APPROVE
                                             ▼
Outreach (مُعطّل حتى إعداد) ─→ Reply/Outcome ─→ Placement
                                             ▼
Backlink Verification (HTML evidence) ─→ LIVE_VERIFIED / LOST ─→ Monitor loop
                                             │
                                             └→ BRIGHT AI outbox (idempotent)
Research: Source → Ingest → Stats → Verify → Approve → Article → Content Approve → Outbox/Published
```

**قاعدة الاتجاه:** لا وحدة خارجية تكتب مباشرة في جداول وحدة أخرى؛ التواصل عبر الواجهات (services/repos) + Outbox/Events المنطقية.

### 4.4 علاقة متعدد المستأجرين
- `tenants` → كل الجداول بمفتاح `tenant_id` + RLS.
- طبقة `repositories/pg` تحدد `SET LOCAL app.tenant_id = $1` داخل كل transaction؛ تجمع الاتصالات يجب ألا يسرّب الإعداد.
- Worker: يقرأ مهمة (tenant_id معلوم) ثم يفتح transaction للمستأجر، ولا يشغّل استعلامات عبر المستأجرين.
- Authorization: لا يكفي `X-Tenant-Id` وحدَهُ؛ يجب أن يكون التوكن/المستخدم مرتبطًا بمستأجر أو أدوار محددة.

---

## 5. Data Source Strategy

| المصدر | الغرض | الحالة الحالية (`VERIFIED` إلا ما وُسم) | الحاجة/الاعتماد | البديل ودقته | ملاحظات |
|---|---|---|---|---|---|
| مستودع BRIGHTAI (قراءة) | التحقق من العقد ومواصفات المنتجات | `Available` (عام؛ آخر commit `5327ad38`) | لا شيء للقراءة | — | لا تعديل |
| Google Search Console | Query/Page، clicks/impressions/CTR/position، بدء الفهرسة | `Not connected` في التطبيق؛ `Requires approval` | OAuth/Service أو تصدير مصرّح | تصدير CSV يدوي بعنوان فترة/نطاق | أرقام SEO-34 في العقل (94 استعلامًا/7 نقرات/1,515 ظهور) `REPORTED` ولا تُستخدم كخط أساس |
| Google Analytics 4 | زيارات/تحويلات عضوية | `Not connected` / `Requires approval` | OAuth/Property ID | بدون بيانات أو تصدير | لا خلط مع GSC |
| Bing Webmaster Tools | فهرسة/روابط | `Not connected` / `Requires approval` | API key/OAuth | تقرير يدوي | آخر سجل: عائق موثّق `REPORTED` |
| Ahrefs | Backlinks/Referring domains/rank | `Not connected` / `Paid dependency` | خطة واشتراك وموافقة | لا بديل دقيق؛ `DATA_UNAVAILABLE` | `REPORTED` سابقًا: خطة غير كافية |
| Semrush | Backlinks/Keywords | `Not connected` / `Paid dependency` | اشتراك وموافقة | — | لا خلط مع Ahrefs |
| DataForSEO | SERP/Backlinks/Keywords | `Not connected` / `Paid dependency` | رصيد وتفويض | — | لا استدعاءات مدفوعة الآن |
| OpenSEO (MCP) | Research/Backlinks | `Requires approval` (لم يُختبر؛ يستهلك أرصدة) | موافقة مالك + رصيد | إدخال يدوي موثق | لم يُستدعَ في هذه المرحلة |
| Firecrawl (MCP) | Scrape/Search/Map | `Requires approval` (لم يُختبر) | موافقة/رصيد | جلب محدود عبر Fetcher | لا يُستدعى الآن |
| مزود SERP (Google/بديل) | Discovery/SERP | `Not connected` / `Requires approval` | API رسمي/تجاري | يدوي/مصادر تنظيمية | ممنوع scraping Google الآلي |
| الجهات الحكومية/التنظيمية والأكاديمية | مصادر موثوقة للتحقق والاقتباس | `Available` (روابط عامة) لكن السجل غير مُعبأ | اعتماد قائمة نطاقات | — | تُدرج في Source Registry |
| محركات إجابات AI | AEO/GEO | `Not connected` / `Requires approval` | بروتوكول قياس + وصول | إدخال يدوي موثق لكل (محرك/سؤال/تاريخ/بلوك) | ممنوع التعميم |
| مزود Backlinks الخارجي | إجمالي الروابط/نطاقات | `DATA_UNAVAILABLE` | مزود معتمد | — | الإجمالي `UNKNOWN` |
| PostgreSQL | الحالة الدائمة | `Not connected` (لا إعداد/نشر، `render.yaml` فارغ) | قرار استضافة واتصال | مخزن الذاكرة للاختبار فقط | لا إنتاج |
| مزود البريد | إرسال outreach | `Not connected` / `Requires approval` | مزود + نطاق SPF/DKIM/DMARC | Drafts فقط | الإرسال معطّل |
| نموذج AI للاستخراج | Extraction | `Disabled` (إعدادات معطّلة عمدًا) | اعتماد نموذج + مفاتيح | كشف حتمي | `Requires approval` |

**قاعدة:** كل رقم يُعرض يجب أن يحمل (المصدر، تاريخ الاستخراج، النطاق، الوحدة، الفترة). الأرقام هنا تصنيف حالة لا إحصاء سوق.

---

## 6. Opportunity Scoring Model

### 6.1 مبادئ
1. **الأدلة أولًا:** لا عامل بلا مصدر وتاريخ؛ `Unknown ≠ 0`.
2. **لا مقياس منفرد:** Domain Authority/Authority estimate وزنها منخفض ولا تتجاوز 10% من السقف.
3. **الرفض القاطع** يتقدم على الدرجة (Policy/Spam/Reputation).
4. **قابلية التفسير:** كل نقطة تحمل (factor, raw value, class, weight, points, source, captured_at).
5. **قابلية المعايرة:** العتبات مؤقتة إلى أن تُختبر على عينة فرص حقيقية.

### 6.2 طبقات البيانات

| الفئة | مثال | الاستخدام |
|---|---|---|
| `FACT_VERIFIED` | الصفحة حية، النطاق تنظيمي رسمي، تم التحقق من HTML | تقييم مباشر بثقة عالية |
| `PROVIDER_METRIC` | RD/DA من مزود معتمد (عند توفره) | عامل محدود الوزن + تاريخ/مزود |
| `OPERATOR_ESTIMATE` | relevance=90 من المشغّل | عامل بوزن وثقة أدنى + requires review |
| `MODEL_INFERENCE` | تصنيف صلة آلي | اقتراح فقط حتى مراجعة بشرية |
| `MISSING` | لا بيانات | **لا يُحسب صفرًا**؛ يخفض coverage |

### 6.3 البوابات القاطعة (Veto)
- العرض مدفوع/يشترط نقل ترتيب، PBN/link farm/spam، تبادل روابط إلزامي، حظر نطاق/سمعة مؤكدة، محتوى غير قانوني/مخادع، لا مسار تحريري، عدم أهلية الجمهور.
- أي Veto ⇒ `REJECTED` مع سبب صريح.

### 6.4 المعادلة المقترحة
لكل عامل `i`: قيمة معيارية `v_i ∈ [0,1]` (تُشتق من صيغة معلنة لكل عامل)، وزن `w_i`، الحالة `known/unknown`.

```
known_weight = Σ w_i للعوامل المعروفة فقط
coverage     = known_weight / Σ w_i
score        = 100 × (Σ w_i · v_i لأقل من w_i المعروفة) / known_weight
```

الدرجة النهائية مشروطة بـ `coverage ≥ 0.60` وإلا `INSUFFICIENT_DATA` (لا تُخفى كدرجة منخفضة).

**الأوزان المقترحة (قابلة للمعايرة):**

| العامل | الوزن | كيف يُقاس (مصدر) |
|---|---|---|
| Topical Relevance | 20 | تطابق موضوع الصفحة مع محاور AIGAS (فحص محتوى + كلمات + سياق) |
| Publisher Trustworthiness | 15 | هوية الناشر، نوع الجهة، شفافية التحرير، صفحات about/contact، سجل التحرير |
| Real Audience | 10 | إشارات جمهور قابلة للتحقق (تفاعل/نشرات/مؤسسات متابعة) — لا أخبار مضللة |
| Editorial Quality | 10 | عمق المحتوى، أصالة، مراجع، عدم وجود spam/إعلانات مقنعة |
| Placement Context | 10 | موضع الرابط المتوقع (فقرة/مورد/قائمة) عند النشر؛ تقييم لاحق |
| Target Page Relevance | 10 | ملاءمة صفحة BRIGHT AI المستهدفة وسياق الـanchor |
| Contactability | 5 | جهة اتصال تحريرية حقيقية (بريد/نموذج) مع تاريخ |
| Link Acquisition Probability | 10 | احتمالية واقعية بناءً على نوع الفرصة وتاريخها (تقدير المشغّل/النموذج بثقة منخفضة) |
| Spam & Reputation Risk (عكسي) | 10 | فحص أنماط spam/نطاقات ميتة/شبكات؛ يُخصم أو يُرفض |

**الدرجات:** `A ≥ 75 و coverage ≥ 0.80`، `B ≥ 60 و coverage ≥ 0.70`، `C ≥ 45 و coverage ≥ 0.60`، وإلا `D أو INSUFFICIENT_DATA`.
**المعايرة:** أول 50–100 فرصة ذات نتائج فعلية؛ تُعاد معايرة الأوزان والعتبات مرة واحدة موثقة، مع حفظ نسخة من النموذج (`scoring_model_version`).

### 6.5 الفروق عن الحالي

| الحالي (`opportunities.mjs`) | المستهدف |
|---|---|
| 5 عوامل فقط؛ `authority_estimate` بوزن 30% | 9 عوامل؛ Authority ≤ 10% |
| المفقود = 0 | المفقود = unknown + coverage |
| لا provenance | لكل إشارة مصدر/تاريخ/فئة |
| لا تدقيق نتيجة (فقط total) | نتيجة كاملة + سبب لكل عامل + سجل نسخ |
| لا dedupe حسب الصفحة/النوع المتقدم | توحيد URL/نطاق + merge history |

---

## 7. Automated Workflow Design

### 7.1 المراحل والبوابات

| المرحلة | المدخلات | الإجراء (نظام) | شروط الانتقال (Exit) | البوابة البشرية | الفشل/الرجوع |
|---|---|---|---|---|---|
| `DISCOVER` | إدخال يدوي/مزود معتمد | إنشاء Prospect ناقص + حفظ المصدر/الرابط/طريقة الاكتشاف | payload صالح + مصدر مسجّل + ليس تكرارًا | لا | `REJECTED` |
| `ENRICH` | Prospect | جمع حقائق الصفحة (HTML، editor info، contact) عبر Fetcher المحصّن | حقائق إلزامية أو وسم `UNKNOWN` | لا | فشل جلب → `NEEDS_MANUAL` |
| `QUALIFY` | حقائق + عناصر معروفة | حساب Coverage + Score v2 + Veto | Score محسوب مع coverage؛ Veto يرفض | لا | `INSUFFICIENT_DATA` يرجع |
| `REVIEW` | نتيجة التقييم + الأدلة | عرض تفسير كامل وطابور | يوجد قرار بشري | **مراجعة فرصة** | طلب معلومات |
| `APPROVE` | REVIEW ناجح | تثبيت الموافقة بهوية الفاعل + وقت + سبب + نموذج تقييم | موافقة صريحة (Reviewer) | **نعم** | رفض/إرجاع |
| `OUTREACH` | فرصة معتمدة + قالب + متغيرات | مسودة → Submission → Approval → Send (معطّل افتراضيًا) | رسالة معتمدة + suppression فحص + مزود مفعّل | **موافقة لكل رسالة** | `failed` قابل للإعادة بإذن |
| `RESPONSE` | رد/ارتداد فيدي/يدوي | تسجيل النوع، إيقاف التسلسل عند الرفض، احترام Opt-out | حالة نهائية/متابعة | لا | — |
| `PLACEMENT` | موافقة ناشر/رابط منشور | إنشاء Backlink سجل `PUBLISHED_UNVERIFIED` | رابط مُدخل بمعرّف | تحقق بشري عند غياب وصول | `LOST`/`REJECTED` |
| `VERIFY` | رابط منشور | جلب الصفحة بـFetcher، استخراج HTML، rel/anchor/context/canonical/http الهدف | `LIVE_VERIFIED` مع دليل محفوظ | لا (آلي) لكن قابل للمراجعة | `NOT_FOUND`/`SOURCE_UNAVAILABLE` |
| `MONITOR` | رابط محقق | فحص دوري مجدول، كشف فقدان/تغيّر، تنبيه | سجل تغيّر + تحديث الحالة | لا | تنبيه للمالك |

### 7.2 قواعد انتقال صريحة
- `APPROVED` الفرصة **تُبطل** تلقائيًا عند تغيّر الجوهر (target URL، نوع الفرصة، حقائق حاسمة) أو انتهاء صلاحية موافقة (مثلًا افتراضي 30 يومًا — قرار مالك).
- لا إرسال رسالة إذا: الفرصة ليست معتمدة، أو الرسالة ليست معتمدة، أو المستقبل في Suppression، أو تجاوز حد النطاق، أو المحتوى تغيّر بعد الموافقة.
- لا نشر مقال إذا: أي إحصاء غير `APPROVED_FOR_PUBLICATION`، أو لا موافقة محتوى بشرية، أو فشل `validate(seo)`.
- **Outbox**: لا حالة `published_on_remote` إلا بجواب 2xx من BRIGHT AI مع idempotency key ثابت.
- لا يوجد bulk send / auto follow-up بلا مراجعة.

### 7.3 الحالات المستهدفة (توحيد)
`prospect → enriched → qualified → review → approved/rejected → outreach_queued → contacted → responded(positive/negative) → placement_confirmed → verified_live / lost / disqualified`

مع حفظ الحالة التاريخية (`status_history` + actor + timestamp + reason) وسجل التدقيق.

---

## 8. BRIGHT AI Integration Blueprint

### 8.1 الحالة المثبتة

| البند | النتيجة | الدليل |
|---|---|---|
| العميل المحلي موجود | نعم | `src/modules/brightai-client.mjs` |
| معطل افتراضيًا | نعم Fail-closed `FEATURE_DISABLED` | `enabled()` يشترط baseUrl+key |
| المفتاح محمي من التسريب | جزئيًا: لا تسجيل للمفتاح؛ خطأ الشبكة يعيد `e.message` | `request()` |
| endpoints البعيدة | **غير موجودة** | فحص مستودع BRIGHTAI: `/health`/`/products`/`/research/articles`/`/backlinks/won` غير معرفة؛ الموجود `/healthz`، `/readyz`، `/app/api/*` |
| Idempotency فعالة | **لا**: UUID جديد لكل POST | `randomUUID()` داخل `request` |
| Retry | **لا** | لا منطق إعادة |
| Outbox | **لا** | نشر مباشر داخل طلب HTTP |

### 8.2 العقد المستهدف

| المسار | الطريقة | الاستخدام | الحالة المطلوبة |
|---|---|---|---|
| `/health` (أو ما يعادله) | GET | فحص صحة/إصدار العقد | 200 بمخطط ثابت: `{schema_version, status, service, time}`؛ لا أسرار |
| `/products` | GET | قائمة المنتجات الرسمية (id، name، url، وصف، ادعاءات مسموحة) | 200 بمصفوفة قابلة للتحقق؛ يُستخدم لربط المحتوى دون اختلاق |
| `/research/articles` | POST | نشر مقال معتمد | 201/200 مع `{id, canonical_url, status, version}`؛ يرفض التعارض/غير المعتمد |
| `/backlinks/won` | POST | إشعار رابط محقق | 201/200 مع `{id, received_at}`؛ يتحقق من الحقول |

> **قرار مطلوب من المالك:** إما (أ) تنفيذ مسارات شريك جديدة داخل `YEEEAE/BRIGHTAI` بعمل منفصل مصرّح به، أو (ب) تعديل العقد للاعتماد على مسارات قائمة مع مصادقة خدمة. لا يُنفَّذ أي منهما ضمن PHASE 02.

### 8.3 تفاصيل العقد

| البعد | المواصفة |
|---|---|
| Authentication | `Authorization: Bearer <service-key>` عبر HTTPS إلزاميًا؛ مفتاح منفصل لكل بيئة؛ قابل للتدوير؛ رفض غير HTTPS |
| Authorization | Scopes: `research:write`، `backlinks:write`، `catalog:read` (لا صلاحيات إدارية) |
| Payload Validation | JSON Schema صارم على الطرفين؛ حد حجم (مثل 512KB)؛ رفض الحقول الزائدة أو الناقصة؛ HTML مُنقّى/مُهرب؛ canonical https |
| Idempotency | `Idempotency-Key` **ثابت من الـOutbox**؛ خادم BRIGHTAI يحفظ (key, request_hash, response) ≥ 24 ساعة؛ نفس المفتاح يعيد نفس النتيجة؛ اختلاف الـpayload مع نفس المفتاح ⇒ 409 |
| Retry Policy | شبكة/5xx/429 فقط، Backoff أُسّي + jitter، حد 5 محاولات، احترام `Retry-After`؛ لا إعادة على 4xx |
| Failure Handling | حالة محلية `pending → sent → confirmed / failed(dead)`؛ لا `published` محليًا كدليل نشر بعيد؛ فشل دائم ⇒ تنبيه + تدخل بشري؛ عدم فقدان البيانات |
| Audit Trail | جدول `outbox` + `integration_audit` (request_id, method, path, status, latency, payload_hash, idempotency_key, response_hash)؛ لا أسرار ولا رؤوس حساسة |
| Data Mapping | Article: `slug,title,description,content_html,canonical_url,language,seo,source_ids` → مطابقة صريحة؛ Backlink: `source_url,target_url,anchor_text,rel_type,verified_at,evidence_hash,backlink_id` |
| Rate Limiting | على الطرفين لكل مفتاح/مستأجر (مقترح 60 طلب/دقيقة — يُعتمد بالاختبار)؛ 429 مع Retry-After |
| Timeouts | طلب ≤ 15s (قابل للضبط)؛ جسم الاستجابة ≤ حد صريح |
| Security | لا SSRF داخلي (تحقق من base URL https + نطاق مسموح)، لا تسجيل للتوكن، منع رؤوس المستخدم الممررة |

### 8.4 إصلاحات العميل الحالية المطلوبة
1. استقبال `idempotencyKey` من المستدعي (Outbox) بدل توليده داخليًا.
2. إضافة retry/backoff مع تصنيف الأخطاء.
3. فرض https والتحقق من نطاق base URL.
4. حد حجم/محتوى استجابة + timeout شامل.
5. فصل نتيجة النشر عن النشر المحلي (outbox).
6. اختبارات عقدية (contract tests) ضد staging.

---

## 9. Phases 03–10 Roadmap

> كل المراحل تفترض: **الكتابة على الكود تتطلب تفويضًا صريحًا منفصلًا من المالك.** الأوامر النهائية لا تُنفذ ضمن إعداد هذه الوثيقة.

### PHASE 03 — تثبيت الأساس، CI، وتحصين الأمن (P0)
**هدف المرحلة:** إزالة الموانع القاتلة قبل بناء أي ميزة جديدة.

| ID | المهمة | الهدف | المكونات | الاعتماديات | المخاطر | الأولوية | معايير القبول | الاختبار | دليل النجاح |
|---|---|---|---|---|---|---|---|---|---|
| P03-01 | إصلاح CI وتفعيل حماية الفرع | جعل Actions يعمل ويمنع الدمج الفاشل | `.github/workflows/ci.yml`, GitHub Settings | قرار/دفع المالك | فاتورة/حساب | P0 | تشغيل أخضر + Branch protection يطلب CI | Push تجريبي على فرع | Run أخضر + لقطة حماية الفرع |
| P03-02 | استعادة/تأكيد مخرجات PHASE 01 السبعة | إغلاق فجوة السياق | مستندات خارجية | المالك | ادعاء غير مثبت | P0 | 7 مخرجات موثقة أو إعفاء مكتوب | مراجعة مستندية | ملف/قرار موقّع |
| P03-03 | تحديث الوثائق وفصل سياق المشروع | إزالة التضارب | README، REPORT، mind | المالك (كتابة) | خلط حقائق | P1 | README بلا تكرار، REPORT مطابق، mind المشروع لا يُستبدل بSEO | مراجعة diff | Commit وثائقي |
| P03-04 | Fetcher Hardening v2 | إغلاق SSRF/DoS | `fetcher.mjs`, `security.mjs` | تفويض كتابة | أمني مرتفع | P0 | ربط DNS المحلول بالاتصال (pin/lookup)، رفض IPv4/IPv6 mapped وكل الأشكال، deny-all عند allowlist فارغ، حد حجم أثناء الستريم، timeout لقراءة الجسم، عدم قراءة فوق الحد | اختبارات DNS rebinding + IPv6 mapped + بث بطيء + حجم | مجموعة اختبارات أمنية خضراء |
| P03-05 | مواءمة المخططات وRLS | إزالة تعارض حالة المهام وثغرات العزل | `migrations/*`, `jobs.mjs` | P03-04 تصميم | بيانات | P0 | `research_jobs` check يطابق الكود؛ RLS مع NULLIF ودور غير owner واختبار bypass | Migration من صفر على PG اختباري | تقرير اختبارات |
| P03-06 | نموذج الحقيقة والأدلة | تثبيت Provenance | Schema تصميم | المالك | تعقيد | P0 | مخطط Evidence/Signals/Outbox documented + mapping | مراجعة | وثيقة schema + اختبارات |

**Exit Phase 03:** CI أخضر + حماية فرع + اختبارات أمن Fetcher + Migration متسقة + قرار PHASE 01.

### PHASE 04 — الاستمرارية وتعدد المستأجرين (P1)

| ID | المهمة | الهدف | المكونات | الاعتماديات | المخاطر | الأولوية | معايير القبول | الاختبار | دليل النجاح |
|---|---|---|---|---|---|---|---|---|---|
| P04-01 | PostgreSQL Adapter | استبدال الذاكرة بواجهات المستودعات | `repositories.mjs`, `store.mjs`, `pg` | P03-05, قرار تبعية | بيانات/معاملات | P1 | كل الخدمات تعمل على PG بلا تغيير منطقي | تكامل مع PG حقيقي | Test suite على PG |
| P04-02 | RLS والمعاملات | عزل مستأجرين مُثبت | `0001-0003`, طبقة transaction | P04-01 | تسريب | P1 | محاولات قراءة/كتابة عبر المستأجر تُرفض من DB وليس التطبيق فقط | اختبارات محاولات عبور | تقرير RLS |
| P04-03 | اختبارات الترحيل والقيود | صحة المخطط | Migrations + اختبار | P04-01 | ترحيل | P1 | Migration من صفر + الفهارس + append-only مفروض بالصلاحيات | CI على PG مؤقت | تقرير اختبار |
| P04-04 | RBAC وهوية الفاعل | إزالة `actor='operator'` | routes/auth/audit | المالك يحدد الأدوار | صلاحيات | P1 | كل عملية لها فاعل مصادق + دور؛ لا وصول مستأجر غير مصرح | اختبارات مصفوفة أدوار | تقرير authz |
| P04-05 | Outbox | ضمان الآثار الخارجية | Outbox tables/worker | P04-01 | فقدان نشر | P1 | تسجيل ذري قبل الإرسال + محاولات + idempotency | اختبار فشل/إعادة | اختبار تكامل |

**Exit Phase 04:** كل الاختبارات (وحدة + PG + RLS + RBAC) خضراء في CI.

### PHASE 05 — المهام الخلفية والجدولة (P1)

| ID | المهمة | الهدف | المكونات | الاعتماديات | المخاطر | الأولوية | معايير القبول | الاختبار | دليل النجاح |
|---|---|---|---|---|---|---|---|---|---|
| P05-01 | عامل jobs مستقل | معالجة مستمرة | `jobs.mjs`, worker | P04 | تزامن | P1 | claim ذري `FOR UPDATE SKIP LOCKED`، lease reaper، لا تنفيذ مزدوج | اختبارات تزامن عاملين + انقطاع | نتائج اختبار |
| P05-02 | scheduler | مهام دورية | worker/cron | P05-01 | تشغيل مكرر | P1 | مفاتيح idempotency لكل فترة؛ فشل ⇒ dead-letter | اختبار عقارب زمن | لوج اختباري |
| P05-03 | schemas للـpayloads | منع رسائل فاسدة | schema | P05-01 | أخطاء | P1 | رفض payload غير صالح + retry غير عبثي | اختبارات | تغطية |
| P05-04 | Observability | تشغيل قابل للتشخيص | logs/metrics/health | P05-01 | تسريب أسرار | P1 | request/job ids، readiness، لا توكنات في logs | اختبار تسريب نمط | تقرير |
| P05-05 | Rate limiting مستقر | حماية API | security/routes | P04-04 | DoS | P1 | مفتاح غير قابل للتزييف/tenant + eviction + persisted | اختبار ضغط | تقرير |

### PHASE 06 — الاكتشاف ومصادر البيانات (P1/P2)

| ID | المهمة | الهدف | المكونات | الاعتماديات | المخاطر | الأولوية | معايير القبول | الاختبار | دليل النجاح |
|---|---|---|---|---|---|---|---|---|---|
| P06-01 | تعبئة Source Registry | مصادر موثوقة | registry + seed | P04 | مصادر رديئة | P1 | 100% نطاقات معتمدة مع source_type ومالك | مراجعة قائمة | قائمة معتمدة |
| P06-02 | استيراد GSC/GA4/Bing | خط أساس | adapter/import | المالك/توثيق | بيانات خاطئة | P1 | كل صف يحمل فترة/نطاق/تاريخ استخراج؛ لا خلط GSC/GA4 | اختبار CSV مقابل API | تقرير baseline |
| P06-03 | Discovery Provider abstraction | اكتشاف آمن | module جديد | P06-01 | scraping | P1 | مزودات خلف واجهة، معطلة افتراضيًا، سجل مصدر/تاريخ | اختبار mock | تقرير |
| P06-04 | اكتشاف Mentions/Broken/Resource | فرص ذات دليل | discovery | P06-03 | ضجيج | P2 | كل مرشح له evidence URL + طريقة | اختبار عينات | تقرير جودة |
| P06-05 | تقييم مزودي الطرف الثالث | قرار شراء | doc فقط | المالك | تكلفة | P2 | مقارنة (دقة/سعر/شروط/API) بلا أي استدعاء | مراجعة | قرار مالك |
| P06-06 | بروتوكول AEO/GEO | قياس قابل للمقارنة | capture schema | المالك | تعميم | P2 | سجل (محرك/سؤال/بلد/لغة/دخول/وصول/ذكر/استشهاد) | إدخال عينات مضبوطة | أول تقرير |

### PHASE 07 — تقييم الفرص v2 (P1)

| ID | المهمة | الهدف | المكونات | الاعتماديات | المخاطر | الأولوية | معايير القبول | الاختبار | دليل النجاح |
|---|---|---|---|---|---|---|---|---|---|
| P07-01 | نموذج provenance | فصل فئات البيانات | opportunities, schema | P03-06 | تعقيد | P1 | كل إشارة (فئة/مصدر/تاريخ/ثقة) | اختبارات | تقرير |
| P07-02 | محرك Score v2 | تقييم عادل | opportunities | P07-01 | تحيز | P1 | Coverage + veto + explainable + authority ≤10% | اختبارات حالات + golden | مقارنة قبل/بعد |
| P07-03 | Dedupe/Merge | منع التكرار | opportunities | P07-02 | فقدان | P1 | توحيد URL/نطاق/نوع + سجل merge | اختبارات | تقرير |
| P07-04 | Adapter مع الحالات | ربط بالـworkflow | transitions | P07-02 | حالات مسموحة خاطئة | P1 | إبطال موافقة عند التغيير + transitions صارمة | اختبار حالات | تقرير |
| P07-05 | هجرة فرص قديمة | عدم فقدان | migration | P07-01 | بيانات | P2 | تقرير تحويل + Unknown محفوظ | اختبار ترحيل | تقرير |

### PHASE 08 — ذكاء المحتوى والتحقق (P1/P2)

| ID | المهمة | الهدف | المكونات | الاعتماديات | المخاطر | الأولوية | معايير القبول | الاختبار | دليل النجاح |
|---|---|---|---|---|---|---|---|---|---|
| P08-01 | إصلاح عيوب المقال | صحة مراجع/روابط | `articles.mjs` | — | محتوى خاطئ | P1 | ترقيم منهجية مطابق؛ لا اختيار رابط تعسفي | اختبارات انحدار | اختبار أخضر |
| P08-02 | بوابة موافقة المحتوى | منع النشر غير المعتمد | articles/routes/rbac | P04-04 | تجاوز | P1 | لا publish إلا من `approved_for_publish` بفاعل مراجع | اختبار محاولات | تقرير |
| P08-03 | Briefs وأصول قابلة للاستشهاد | قيمة AEO | content module | P08-01 | جودة/ادعاءات | P2 | كل ادعاء مربوط بدليل؛ لا أرقام بلا مصدر | مراجعة عينة + schema | تقرير جودة |
| P08-04 | Verification v2 | دقة أعلى | verification/extraction | P08-01 | false pass | P2 | صيغ أرقام/وحدات/سياق متعدد الظهور مع اختبارات | golden set | تقرير اختبار |
| P08-05 | SEO hardening | بيانات منظمة صحيحة | seo.mjs | P08-01 | Schema خاطئ | P2 | JSON-LD يجتاز التحقق؛ sitemap لا يشمل غير المنشور | Validator + اختبار | تقرير |
| P08-06 | Reliability v2 | تفسير أعمق | reliability.mjs | P07-01 | تحيز | P2 | عوامل متعددة بلا رقم سلطة وحيد | اختبارات عينات | تقرير |

### PHASE 09 — التواصل وبوابة الموافقة (P2)

| ID | المهمة | الهدف | المكونات | الاعتماديات | المخاطر | الأولوية | معايير القبول | الاختبار | دليل النجاح |
|---|---|---|---|---|---|---|---|---|---|
| P09-01 | Sender Adapter معتمد | إرسال مسؤول | outreach | المالك/مزود/نطاق | سمعة | P2 | مزود واحد معتمد، معطّل افتراضيًا، SPF/DKIM/DMARC موثقة | sandbox | تقرير إرسال اختباري |
| P09-02 | Suppression/Opt-out/حدود | حماية سمعة | outreach | P09-01 | إساءة | P2 | opt-out يمنع مستقبلًا؛ حد لكل نطاق؛ لا إرسال بلا موافقة | اختبارات سلبية | تقرير |
| P09-03 | تسلسل/ردود/إعادة محاولة | تشغيل منظم | outreach + jobs | P09-02,P05 | تكرار | P2 | send idempotent + webhook/رد موثق + failed قابل للإعادة بإذن | اختبار محاكاة | تقرير |
| P09-04 | Admin/Operator Workspace | مراجعة بشرية | frontend/API | P04-04 | تجاوز UI | P2 | طوابير مراجعة واعتماد وسجل تدقيق وRBAC | Playwright + a11y | لقطات/نتائج |
| P09-05 | حماية UX والامتثال | التزام بالسياسات | docs/policy | P09-02 | قانوني | P2 | نصوص هوية المرسل/الإلغاء/الغرض + تصنيف sponsored عند الحاجة | مراجعة مالك | مستند معتمد |

### PHASE 10 — المراقبة والتكامل والإطلاق (P2/P3)

| ID | المهمة | الهدف | المكونات | الاعتماديات | المخاطر | الأولوية | معايير القبول | الاختبار | دليل النجاح |
|---|---|---|---|---|---|---|---|---|---|
| P10-01 | Backlink Verification v2 | دليل قابل للتدقيق | `monitoring.mjs` | P03-04 | تحقق خاطئ | P2 | لقطة HTML/hash + context + canonical + HTTP هدف + عودة الرابط | اختبارات HTML متعددة | تقرير |
| P10-02 | جدولة مراقبة + تقارير | اكتشاف فقدان | scheduler | P05-02,P10-01 | ضجيج | P2 | جدولة دورية + سجل تغيّر + تنبيه | اختبار زمن | تقرير |
| P10-03 | BRIGHT AI endpoints + outbox publisher | تكامل فعلي | BRIGHTAI (مصرح)، outbox | المالك، P04-05 | فقدان/تكرار | P2 | endpoints موثقة + عقد اختبار + تشغيل canary | Contract tests | Run canary |
| P10-04 | E2E على staging | إثبات طرفين | تكامل | P10-03 | فشل جزئي | P2 | 1 مقال + 1 رابط إشعار يظهران؛ إعادة محاولة آمنة | E2E | تقرير |
| P10-05 | KPI pipeline | قياس | analytics | P06-02,P06-06 | أرقام مضللة | P3 | تقرير GSC/GA4/AEO بفواتير نطاق وتاريخ | مقارنة يدوية | تقرير شهري |
| P10-06 | بوابة الإطلاق | تشغيل مسؤول | كل النظام | كل ما سبق | إطلاق مبكر | P2 | استيفاء معايير الإنتاج (§14) + تشغيل تجريبي + rollback | DR/حمولة/أمن | قرار إطلاق |

**قابلية التغيير:** يجوز دمج/إعادة ترتيب ضمن نفس أولوية P0/P1 مع سبب مكتوب؛ لا يُتجاوز P0 أو P1 لإطلاق P2.

---

## 10. Priority and Dependency Matrix

### 10.1 المحور الحرج (Critical Path)
```
P03-01 (CI/Billing) ─┐
P03-04 (Fetcher) ────┤
P03-05 (Schema/RLS) ─┼→ P04-01 (PG) → P04-02 (RLS tests) → P04-04 (RBAC) → P05-01 (Worker)
P03-06 (Evidence) ───┘                                                     │
                                                                           ├→ P06 (Data/Discovery)
                                                                           ├→ P07 (Scoring v2)
                                                                           └→ P10-03 (BRIGHT AI) → P10-04 → P10-06
```
P09 (Outreach) و P10-03 (BRIGHT AI) **لا يبدآن فعليًا خارجيًا** قبل موافقة المالك وتهيئة الاعتماديات.

### 10.2 حسب الأولوية

| الأولوية | المهام | معيار الخروج |
|---|---|---|
| **P0** | P03-01، P03-02، P03-04، P03-05، P03-06 | لا كود إنتاجي قبل إغلاق أمن Fetcher وCI وسلامة المخطط |
| **P1** | P03-03، P04-01..05، P05-01..05، P06-01..03، P07-01..04، P08-01..02 | MVP بيانات + مهام + تقييم + محتوى قابل للثقة |
| **P2** | P06-04..06، P07-05، P08-03..06، P09-01..05، P10-01..04، P10-06 | تكاملات وتشغيل متكامل مع بوابات |
| **P3** | P10-05 وما يتفرع من تحسينات/تحليلات متقدمة ومقارنة تنافسية ومراقبة مستمرة لمحركات الإجابات | تحسين بعد إطلاق مستقر |

---

## 11. KPI Framework

> **قاعدة النزاهة:** لا توجد خطوط أساس حالية معتمدة لهذا التطبيق. القيم أدناه إما `0`/`DATA_UNAVAILABLE` بناءً على حالة الكود، أو أرقام `REPORTED` من سجل SEO-34 للموقع **لا تُنقل كخط أساس للتطبيق**. كل مستهدف نمو `PROPOSED` يحتاج خط أساس مُستخرج حديثًا + اعتماد المالك.

### 11.1 Backlinks

| المؤشر | تعريف/صيغة | مصدر القياس | خط الأساس الحالي | مستهدف مقترح (بعد اعتماد) |
|---|---|---|---|---|
| Qualified Prospects | عدد فرص `qualified+` مع coverage صالح | PG opportunities | 0 (لا بيانات حقيقية) | ≥30/شهر بعد تشغيل الاكتشاف — `PROPOSED` |
| Approved Prospects | فرص بموافقة بشرية مسجلة | approvals | 0 | 100% بموافقة صريحة؛ لا هدف عددي قبل التشغيل |
| Published Links | فرص `placement_confirmed` | opportunities/monitoring | 0 | يبدأ بعد P09/P10 |
| Live Verified Links | `backlinks.status=live` بدليل HTML | monitoring checks | 0 | 100% منها بدليل محفوظ |
| Lost Links | تحول `live→lost` | checks | 0 | يُكتشف خلال ≤ دورة الجدولة؛ تنبيه ≤24س |
| Link Retention Rate | live / (live+lost) آخر 90 يومًا | checks | `DATA_UNAVAILABLE` | ≥85% — `PROPOSED` |
| Referring Domains | نطاقات مصدر فريدة مؤكدة | backlinks | `DATA_UNAVAILABLE` | لا هدف قبل مزود/بيانات 90 يومًا |

### 11.2 SEO

| المؤشر | تعريف | مصدر | خط الأساس | المستهدف |
|---|---|---|---|---|
| Organic Clicks | مجموع نقرات GSC مع نطاق/فترة | GSC | `DATA_UNAVAILABLE` (آخر `REPORTED` من SEO-34: 7 نقرات/1,515 ظهور/94 استعلامًا — غير مُعاد استخراجه) | يعتمد بعد خط أساس 90 يومًا؛ `PROPOSED` +20% ربعيًا |
| Impressions | مجموع ظهور GSC | GSC | نفسه | حسب الخطة بعد الأساس |
| CTR | clicks/impressions | GSC | محسوب من أعلاه | تحسين بعد تحسين العناوين/الأسئلة |
| Average Position | من GSC بنفس نطاق الفلترة | GSC | `DATA_UNAVAILABLE` | تحسين الموقع لاستعلامات P1/P2 |
| Non-Branded Query Growth | عدد/نقرات استعلامات غير علامة | GSC (قائمة علامة معتمدة) | `DATA_UNAVAILABLE` | + مقارنة أساس 90 يومًا |
| Indexed Eligible Pages | صفحات مؤهلة مفهرسة | GSC URL Inspection/API | `DATA_UNAVAILABLE` | ≥95% من الصفحات المنشورة المؤهلة |

### 11.3 AEO/GEO

| المؤشر | تعريف | مصدر | خط الأساس | المستهدف |
|---|---|---|---|---|
| Citation Coverage | (أسئلة ظهر فيها استشهاد لـBRIGHT AI أو أصوله)/(إجمالي أسئلة البروتوكول القابلة للرصد) | سجل القياس اليدوي/الآلي | 0 (NOT RUN) | تغطية بروتوكول 100%؛ النسبة تُقاس بحسب المحرك |
| Brand Mention Coverage | ذكر العلامة دون استشهاد / الإجمالي | سجل القياس | 0 | يُفصل عن الاستشهاد؛ لا خلط |
| Product Mention Coverage | ذكر منتج محدد (5 منتجات) | سجل القياس | 0 | لكل منتج/سؤال |
| Source Citation Quality | نوع ورابط المصدر المستشهد به (أصلي/ثانوي/مفقود) | سجل القياس | `DATA_UNAVAILABLE` | 100% مصادر أصلية قابلة للتتبع |
| Measurement Consistency | نسبة القياسات المطابقة للبروتوكول (سجل كامل الحقول) | سجل القياس | 0 | ≥95% |

### 11.4 Outreach

| المؤشر | تعريف | مصدر | خط الأساس | المستهدف |
|---|---|---|---|---|
| Approved Campaigns | حملات بحالة نشطة معتمدة | outreach | 0 | 100% موثقة |
| Sent Messages | رسائل `sent` بحالة موافقة + سجل | outreach | 0 (لا مزود) | يبدأ بعد P09 + موافقة المالك |
| Response Rate | ردود / رسائل مُرسلة | outreach | `N/A` | يُحدد بعد أول 20–30 إرسالًا — لا رقم قبل العينة |
| Positive Response Rate | ردود إيجابية / رسائل مُرسلة | outreach | `N/A` | بعد العينة؛ دقة تصنيف الرد |
| Placement Conversion Rate | مواضع منشورة / حملات أو رسائل مؤهلة | outreach+opportunities | `N/A` | بعد العينة؛ يُفصل عن المتفاوض عليه |

**مؤشرات تشغيلية إلزامية (جودة/امتثال):** 0 رسالة بلا موافقة؛ 0 نشر بلا موافقة؛ 100% آثار خارجية مع idempotency/سجل؛ 100% روابط `live_verified` بدليل؛ 0 ادعاء بيانات بلا مصدر.

---

## 12. Security & Risk Register

### 12.1 مراجعة أمنية إلزامية

| # | البند | النتيجة | الدليل/السبب | التصنيف | الإصلاح المطلوب |
|---|---|---|---|---|---|
| S-01 | DNS Rebinding / SSRF (TOCTOU) | **ثغرة مؤكدة** | `fetcher.mjs:25-38,43`: يتحقق عبر `dns.lookup` ثم `fetchImpl(url.href)` يحل الاسم مرة أخرى؛ يمكن تغيير الإجابة | مؤكد | تثبيت IP المحلول على مستوى الاتصال أو hook `lookup` في الـAgent، وإعادة التحقق على socket remoteAddress |
| S-02 | أشكال IP غير المغطاة | **ثغرة مؤكدة (تحتاج اختبار إثبات)** | `security.mjs:24-36`: IPv6 mapped مثل `::ffff:127.0.0.1` والأشكال المهجنّة لا تُرفض؛ IPv6 private coverage ناقص | مؤكد بالفحص | تطبيع IP بشكل كامل + رفض ALL غير العام بعد التحليل |
| S-03 | allowlist الفارغ يفتح الباب | **ثغرة مؤكدة** | `security.mjs:49` يشترط `allowedDomains.size > 0`؛ إذا عُطّلت كل سجلات الـregistry أو مررت مجموعة Empty تراجعت الحماية إلى "غير مقيّد" | مؤكد | Empty Set = رفض كامل؛ null فقط عندما تكون حرية النطاق مقصودة وموثقة |
| S-04 | قراءة الجسم بلا حد قبل التحميل | **ثغرة مؤكدة** | `fetcher.mjs:71-74`: `await res.text()` ثم قياس الحجم؛ تحميل كامل للذاكرة | مؤكد | قراءة Stream مع عداد وإلغاء فور تجاوز الحد + فحص Content-Length كإشارة أولى |
| S-05 | لا timeout لقراءة الجسم | **ثغرة مؤكدة** | `fetcher.mjs:45,55,71`: `clearTimeout(timer)` في finally قبل قراءة `res.text()` | مؤكد | مؤقت شامل حتى نهاية قراءة الجسم أو AbortSignal مرتبط بقراءة stream |
| S-06 | Monitoring يجلب أي نطاق | **خطر تصميمي مؤكد** | `monitoring.mjs:62` يستدعي fetchText بلا allowlist لرابط يدخله المشغّل | مؤكد (مع S-01) | Fetcher v2 مع منع خاص/ميتاداتا + حدود موارد + اختياري allowlist لنطاقات المصادر المعروفة |
| S-07 | توثيق/مصادقة | **خطر مؤكد** | `tokenMatches` جيد constant-time؛ لكن `actor` دائمًا `'operator'`؛ لا أدوار؛ أي حامل توكن + `X-Tenant-Id` يصل لأي مستأجر | مؤكد | RBAC + هوية فاعل من التوكن + ربط مستأجر + فصل أدوار (منشئ/مراجع/مرسل) |
| S-08 | عزل المستأجرين في PostgreSQL | **غير مُثبت** | RLS مكتوب في migration لكن لا PG adapter ولا تنفيذ؛ FK لا يمنع عبور tenant؛ policy `current_setting(...)::uuid` قد يفشل/يعتمد على owner bypass | غير مُثبت/خطر مرتفع | PG adapter + `SET LOCAL` لكل transaction + اختبارات RLS كدور غير owner + NULLIF + composite FKs أو triggers |
| S-09 | Idempotency للآثار الخارجية | **ناقصة** | `brightai-client.mjs:28`: UUID جديد لكل POST؛ لا outbox؛ النشر المحلي قد ينجح والبعدي يفشل | مؤكد | Outbox + مفتاح ثابت + حفظ استجابة + retry مصنف + حالة pending/confirmed |
| S-10 | Prompt Injection | **مخفف جزئيًا** | fencing + grounding رقم/مقتطف في `extraction.mjs:10-22,80-81`، اختبار يمنع رقم مخترع؛ لكن حقول مثل metric_name/definition غير مؤسسة وقد تمرر نصًا (يُهرب عند العرض)، النموذج غير مختبر | جزئي | توسيع grounding لكل حقل نصي + حد طول + تقييم خصومة + نموذج معتمد + حدود استهلاك |
| S-11 | Rate limit | **خطر مؤكد** | `routes.mjs:24` مفتاح من `x-forwarded-for` القابل للتزييف؛ `security.mjs:56-70` Map ينمو بلا تنظيف؛ لا حد لكل tenant | مؤكد | مفتاح موثوق/tenant + eviction + تخزين مشترك عند تعدد العمال |
| S-12 | مفاتيح API | جيد (محمية) مع تحسينات | من env فقط؛ لا تسجيل مفتاح؛ `.env` غير متتبع (تم التحقق)؛ المستودع **عام** | جزئي | إضافة تحقق https للـbase URL + تدوير + عدم إعادة رسائل خطأ قد تحتوي URL/ردود خام + تقليل صلاحيات المستودع/إخفاؤه إن قرر المالك |
| S-13 | سجل التدقيق | جزئي | append-only في الذاكرة، ليس فعليًا في DB (RLS/revoke فقط)، actor غير موثوق، لا request id | جزئي | جدول موحد + كتابة داخل transaction + عدم تعديل + ربط بالفاعل |
| S-14 | نشر مقال بلا موافقة محتوى | **خطر حوكمة مؤكد** | `articles.mjs:113-134`: publish من draft مباشرة بلا حالة موافقة محتوى | مؤكد | حالة `approved_for_publish` + فاعل مراجع + إبطال عند التغيير |
| S-15 | تعارض الأخطاء في المهام/المخطط | **عيب مؤكد** | `jobs.mjs` يستخدم `succeeded/failed`; migration `CHECK` يقبل `queued/running/done/dead` | مؤكد | مواءمة enum + اختبار PG |
| S-16 | عيوب مراقبة/محتوى | مؤكد | `monitoring` لا يمسح `lost_at` عند العودة؛ parses HTML regex؛ Methodology ترقيم خاطئ في `articles.mjs:37-39` | مؤكد | إصلاحات + اختبارات انحدار |

### 12.2 أكبر خمس مخاطر
1. **SSRF/DNS Rebinding وحدود القراءة (S-01..S-06):** تهديد مباشر لبيئة التشغيل والشبكة الداخلية والذاكرة — الأثر مرتفع والاحتمال متوسط.
2. **فشل عزل المستأجرين/BRIGHT AI في الإنتاج (S-07..S-09):** يهدد بيانات واستقلالية ونشر مكرر — يتطلب PG+RLS+RBAC+Outbox قبل الإنتاج.
3. **ادعاءات محتوى/تحقق غير موثوق (S-10, S-14, S-16):** يضر هوية BRIGHT AI وسمعتها في مجال حوكمة/أمان AI — أخطر من عطل تقني.
4. **CI معطل وحماية فرع غائبة:** أي خطأ يمر دون بوابة، والفحص الأمني حاليًا محلي فقط.
5. **الاعتماد على مصادر بيانات/إرسال غير معتمدة:** تأخير MVP أو انحراف تطوير بلا أساس.

### 12.3 أكبر خمس اعتماديات
1. **المالك — GitHub Billing** لإصلاح مساحة العمل وتفعيل Actions وحماية main.
2. **المالك — مخرجات PHASE 01 السبعة واعتماد وثيقة الحقيقة.**
3. **المالك — قرار عقد BRIGHT AI وتنفيذ المسارات في مستودع الموقع (بعمل/تفويض منفصل).**
4. **الاعتماد القانوني/السياسات:** GSC/GA4/Bing/مزودو البيانات ومزود البريد ونموذج AI — صلاحيات ورخص وميزانيات.
5. **PostgreSQL واستضافتها** (قرار Render/Neon/غيرها) وبيئة staging مستقلة.

### 12.4 أكبر خمس فرص
1. محرك أصول إحصائية موثقة عربيًا في AIGAS — تميز حقيقي في AEO/GEO وليس سباق صفحات عامة.
2. بروتوكول Backlink Verification بدليل HTML — نادر وقابل للبيع كأصل ثقة.
3. بوابات بشرية وسجل تدقيق يجعلان النظام قابلًا للاستخدام في قطاعات حساسة (مع الالتزامات الأمنية).
4. إعادة استخدام المعرفة التراكمية لبرنامج SEO (حتى لو لم تكن جزءًا من هذا التطبيق) عبر تصدير قوائم مصادر/فرص موثقة لاحقًا دون نسخ ذوائق.
5. كل الروابط مكتسبة تحريريًا عبر أصول عالية الجودة بدل شراء روابط — اتساق مع سياسات Google وسمعة BRIGHT AI.

### 12.5 قرارات تحتاج موافقة المالك

| القرار | الخيارات/الأثر | مطلوب في مرحلة |
|---|---|---|
| إصلاح CI/Billing | ضروري للنشر؛ لا بديل تقني | قبل PHASE 03 |
| تحديد مخرجات PHASE 01 | تسليمها أو إعفاء مكتوب | قبل PHASE 03 |
| تفويض الكتابة على الكود | حالته الآن قراءة فقط؛ أي تنفيذ PHASE 03 يحتاج تفويضًا | PHASE 03 |
| تصنيف المستودع (عام/خاص) | حاليًا عام؛ يُنصح بمراجعة | PHASE 03 |
| عقد BRIGHT AI | مسارات شريك جديدة vs تعديل العقد | قبل PHASE 10 |
| مزودو البيانات | GSC/GA4/Bing (أولوية)؛ هل نشتري/نستخدم مزودًا مدفوعًا؟ | قبل PHASE 06 |
| مزود البريد | لا إرسال بدونه؛ يتطلب نطاق SPF/DKIM/DMARC | قبل PHASE 09 |
| نموذج AI واستخدامه | اعتماد النموذج + الميزانية | قبل P08-04/extraction |
| استضافة PG/Staging | قرار مزود + نسخ احتياطي | قبل PHASE 04 |
| عتبات/مستهدفات KPI | اعتماد بعد خط أساس 90 يومًا | قبل PHASE 10 |

### 12.6 تقدير التقدم نحو MVP
**(ESTIMATE — ليس قياس أعمال؛ منهجية موزونة معلنة)**

| المحور | الوزن | التقييم | النقاط | المبرر الموجز |
|---|---:|---:|---:|---|
| منطق المجال (بحث/تحقق/مقال/فرص) | 20 | 70% | 14.0 | منطق موجود ومختبر اصطناعيًا، مع عيوب |
| الاستمرارية وقاعدة البيانات | 15 | 0% | 0 | لا PG adapter |
| أمن التطبيق والتحقق من المدخلات | 15 | 35% | 5.3 | أساس جيد لكن ثغرات S-01..S-06 |
| المهام والجدولة | 10 | 30% | 3.0 | منطق ذاكرة فقط بلا عامل/توافق PG |
| مصادر البيانات والتكاملات | 10 | 0% | 0 | لا مزودات، BRIGHT AI غير موجود |
| جودة المحتوى والتحقق | 10 | 65% | 6.5 | مسار واضح، يحتاج v2 |
| التواصل والمراقبة | 10 | 55% | 5.5 | آمن افتراضيًا، ناقص adapter/أدلة |
| حوكمة/أدوار/تجربة تشغيل | 5 | 10% | 0.5 | لا RBAC/UI |
| تكامل BRIGHT AI | 5 | 15% | 0.75 | عميل فقط، بلا endpoints |
| **الإجمالي** | **100** |  | **≈35.6% → ~36%** |  |

**الثقة في التقدير:** متوسطة (فحص كود مباشر + اختبارات محلية؛ لكن لا اختبار PG/واقعي).

### 12.7 حالة الجاهزية حسب المكوّن

| المكون | Current Maturity | MVP Readiness | Production Readiness | Confidence |
|---|---|---|---|---|
| Research Discovery | `PARTIAL` | `PARTIAL` | `FAIL` | عالية |
| Fact Verification | `PARTIAL` | `PASS` (منطقي) / `PARTIAL` (واقعي) | `FAIL` | متوسطة |
| Article Generation | `PARTIAL` | `PARTIAL` | `FAIL` | عالية |
| Backlink Earning | `PARTIAL` | `PARTIAL` | `FAIL` | عالية |
| Outreach | `PARTIAL` | `PARTIAL` | `FAIL/BLOCKED` | عالية |
| Backlink Monitoring | `PARTIAL` | `PARTIAL` | `FAIL` | عالية |
| Jobs | `PARTIAL` | `PARTIAL` | `BLOCKED` | عالية |
| Multi-tenancy | `PARTIAL` | `PARTIAL` | `NOT VERIFIED` | عالية |
| BRIGHT AI Integration | `FAIL/BLOCKED` | `BLOCKED` | `BLOCKED` | عالية |
| CI | `BLOCKED` | `BLOCKED` | `BLOCKED` | عالية |
| Tests (local) | `PASS` اصطناعي | `PASS` جزئي | `NOT VERIFIED` | عالية |
| PHASE 01 | `UNVERIFIED` | `UNVERIFIED` | `UNVERIFIED` | عالية |

---

## 13. MVP Definition

### 13.1 نطاق MVP (أول إصدار قابل للاستخدام الداخلي)
**الهدف:** تشغيل داخلي مسؤول لـBRIGHT AI (مستأجر واحد فعّال) على PostgreSQL + Worker، ينتج أصولًا موثقة وقرارات فرص قابلة للتفسير، بلا أي إرسال تلقائي غير معتمد.

**داخل MVP:**
1. PostgreSQL adapter + Migrations + RLS مُثبتة باختبارات.
2. Worker + Scheduler + Idempotent jobs (ingest، verify، refresh، backlink_check).
3. Source Registry مُعبأ بمصادر معتمدة (حكومية/تنظيمية/أكاديمية) + Ingest + Deterministic Candidates + Verification + Human Approval.
4. Article generation للمعتمد فقط + **بوابة موافقة محتوى** + SEO outputs (canonical/JSON-LD) + إصلاح ترقيم المراجع.
5. Opportunity v2: إدخال/استيراد فرص (يدوي/مزود معتمد) + Evidence Classes + Coverage + Veto + تفسير + Review/Approve.
6. Backlink Verification: register + live check بدليل HTML/hash + rel/anchor/context + change history.
7. RBAC أساسي (Operator/Reviewer) وهوية فاعل وسجل تدقيق.
8. Fetcher v2 المحصّن + اختبارات أمنية.
9. دليل تشغيل + Runbook + نسخ احتياطي/استعادة.
10. Admin/Operator طوابير قراءة/موافقة أساسية (يمكن أن تكون API + صفحة بسيطة).

**خارج MVP (صريح):**
- الإرسال الجماعي/التسلسل الآلي للبريد (يبقى Drafts معتمدة فقط).
- أتمتة كاملة لمحركات الإجابات ومقارنة تنافسية متقدمة.
- تعدد مستأجرين عام بمصادقة ذاتية/فوترة.
- نشر تلقائي داخل موقع BRIGHT AI قبل تنفيذ العقد واعتماده (يمكن اعتماد "Export Artifact" كبديل مؤقت).
- أي مزود مدفوع بلا اعتماد ميزانية.
- الاستخراج بالذكاء الاصطناعي (يبقى معطلًا حتى اعتماد النموذج واختباره أمنيًا).

### 13.2 معيار اكتمال MVP
`CI أخضر + اختبارات PG/RLS/RBAC/أمن Fetcher خضراء + مسار بحث→اعتماد→مقال يعمل على بيانات مصدر معتمدة حقيقية + مسار فرصة→اعتماد→تقييم يعمل + مسار رابط→تحقق بدليل يعمل + worker/جدولة يعملان بعد إعادة تشغيل + 0 آثار خارجية بلا Outbox/معرّف + تقرير KPI أولي من GSC مُستخرج حديثًا.`

---

## 14. Production Acceptance Criteria

يُعد النظام **جاهزًا للإنتاج فقط** عند استيفاء كل ما يلي بدليل قابل للفتح وتاريخ:
1. **CI أخضر فعليًا** على `main` مع حماية فرع تمنع الدمج الفاشل (وليس مجرد اختبار محلي).
2. نجاح `npm test` واختبارات **PostgreSQL** و**RLS** (كأدوار غير owner) و**RBAC** في CI.
3. نجاح مجموعة **SSRF/DoS** الجديدة: DNS rebinding، IPv4/IPv6-mapped، allowlist فارغ=رفض، ستريم يتجاوز الحد، body بطيء/بلا نهاية.
4. **0 ثغرات حرجة مفتوحة** في مراجعة أمنية مستقلة (أو موثقة مع قبول مالك صريح وخطة).
5. **Outbox** يعمل: إعادة المحاولة لا تُنتج أثرًا مكررًا عند BRIGHT AI؛ إعادة تشغيل worker آمنة.
6. عقد BRIGHT AI: endpoints موثقة + contract tests + canary ناجح (نشر مقال وربطه، إشعار backlink) + سلوك 4xx/5xx/429 صحيح.
7. لا إرسال Outreach في الإنتاج إلا بعد P09-01..02 وبموافقة المالك ومزود بريد ومصادقة نطاق SPF/DKIM/DMARC وSuppression/opt-out يعملان.
8. كل نشر مقال يتطلب **موافقة محتوى بشرية** مسجلة؛ كل رسالة تتطلب موافقة فردية؛ كل حالة `live_verified` تحمل دليل HTML/hash.
9. GSC (ومصادر معتمدة) تعمل بقراءة فقط، مع أرقام تحمل الفترة/النطاق/تاريخ الاستخراج؛ AEO يعمل ببروتوكول موثق.
10. نسخ احتياطي مُختبر بالاستعادة (RPO/RTO معتمدان) + Runbook + مراقبة/تنبيه (health/readiness/jobs dead-letter/فشل تكامل).
11. لا أسرار في المستودع (فحص تاريخ كامل + قواعد صرامة)، وإدارة مفاتيح قابلة للتدوير، ومستودع/حماية مناسبة لقرار المالك.
12. KPI Baseline معتمد (خط أساس 90 يومًا من GSC/GA4/قياس AEO) قبل أي هدف نمو.
13. مراجعة توافق AGENTS.md النهائية: لا تعديل على BRIGHTAI، لا عمليات خارجية غير مصرح بها، لا ادعاءات غير مثبتة.
14. قرار إطلاق مكتوب من المالك مع Rollback Plan مُختبر.

---

## 15. Final Strategic Recommendation

### 15.1 الحكم
**`CONDITIONAL` — الاستراتيجية جاهزة للاعتماد، لكن التنفيذ مشروط بإزالة موانع محددة.**
- ليست `READY` للانتقال الفوري لأن: CI معطل (فوترة)، PHASE 01 مفقودة، والتنفيذ يحتاج تفويض كتابة.
- ليست `BLOCKED` كليًا لأن: الخطة كاملة، والكود الحالي يسمح بالبدء فور رفع الموانع، ولا توجد ثغرة معمارية مستعصية.

### 15.2 الخطوات الخمس التالية (للمالك)
1. **إصلاح Billing في GitHub** لتفعيل Actions، ثم حماية `main` وإلزام CI.
2. **تسليم مخرجات PHASE 01 السبعة أو إعفاء مكتوب**، وتحديد ملف عقل خاص بهذا المشروع (بلا خلط مع ذاكرة BRIGHTAI SEO).
3. **تفويض تنفيذ PHASE 03** (P0 فقط: CI + Fetcher Hardening + مواءمة Migration/RLS + نموذج الأدلة) — قراءة فقط الآن.
4. **قرار عقد BRIGHT AI**: مسارات شريك جديدة في `YEEEAE/BRIGHTAI` (بعمل مصرّح منفصل) أو تعديل العقد للاعتماد على مسارات قائمة.
5. **قرارات الاعتماد:** PG/Staging، GSC/GA4/Bing، مزود مدفوع (إن رغبتم)، مزود بريد، نموذج AI، وسياسة المستودع العام.

### 15.3 التزام المرحلة
- لم يُعدَّل أي ملف تنفيذي أو ذاكرة، ولم يُنشأ Commit/Push/Branch، ولم يُجرَ أي outreach/نشر/فهرسة/شراء/استدعاء مدفوع وقت إعداد الاستراتيجية.
- الفحص تم بالقراءة فقط عبر الأدوات المحلية وGitHub API للقراءة، و`npm test` كان محليًا بلا كتابة.
- **لم تبدأ PHASE 03**، والتوقف الآن بانتظار قرار المالك.

**المبدأ الحاكم للتنفيذ القادم:** لا نبني نظامًا يبدو ذكيًا؛ نبني نظامًا يكتشف فرصًا حقيقية، يتخذ قرارات قابلة للتفسير، وينتج نتائج قابلة للتحقق والقياس — أو لا يُشغَّل في الإنتاج.
