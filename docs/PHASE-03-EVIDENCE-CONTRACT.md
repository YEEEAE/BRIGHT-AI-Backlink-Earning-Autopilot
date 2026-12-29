# PHASE 03 — Evidence & Provenance Contract (P03-06)

- **Contract version:** `evidence/1.0.0`
- **Implementation:** `src/core/evidence.mjs`
- **Scope:** تعريف هندسي موحّد لكيفية حفظ مصدر المعلومة والدليل، وكيفية ارتباطه لاحقًا بتقييم فرص الروابط وسجل التحقق.
- **خارج النطاق في هذه المرحلة:** Outbox كامل، PostgreSQL Adapter، واجهة إدارة الأدلة. هذه للمراحل التالية (P04/P05/P10).

## 1. المبادئ

1. لا ادعاء بلا مصدر (Source URL + Canonical URL) ووقت التقاط (Captured At) وبصمة محتوى (Content Fingerprint).
2. كل دليل يحمل طريقة التحقق وإصدارها ونتيجتها والفاعل (Actor) والكيانات المرتبطة.
3. الفصل الإلزامي بين فئات الدليل الخمس؛ لا ترقية ضمنية من فئة أدنى إلى `FACT_VERIFIED`.
4. **المفقود ليس صفرًا:** الفئة `MISSING` لا تحمل قيمة رقمية، و`numericEvidenceValue` يعيد `null` لا `0`.
5. سلامة الدليل قابلة للفحص: digest من `sha256` على الحقول الأساسية؛ أي تعديل يكسر التحقق (`assertEvidenceIntegrity`).

## 2. الحقول الإلزامية

| الحقل | النوع | الوصف |
|---|---|---|
| `evidence_id` | string | معرّف الدليل (`ev_<uuid>` عند التوليد عبر `createEvidenceRecord`). |
| `tenant_id` | string \| null | المستأجر المالك عند التخزين متعدد المستأجرين. |
| `source_url` | https URL | الرابط الفعلي الذي أُخذ منه الدليل. |
| `canonical_url` | https URL | الرابط القانوني للصفحة/المصدر. |
| `captured_at` | ISO timestamp | وقت الالتقاط/التحقق الفعلي. |
| `content_fingerprint` | sha256 hex | بصمة محتوى المصدر أو المقتطف. |
| `evidence_type` | enum | نوع الدليل (انظر §3). |
| `exact_excerpt` | string \| null | الاقتباس الحرفي من المصدر (إلزامي لغير `MISSING`). |
| `evidence_class` | enum | فئة الدليل (انظر §4). |
| `extracted_value` | string \| number \| null | القيمة المستخرجة كما وردت. |
| `verified_value` | string \| number \| null | القيمة بعد التحقق. |
| `verification_method` | string | المنهج المستخدم (مثل `deterministic-verifier`, `html-anchor-parser`). |
| `verification_version` | string | إصدار المنهج (مثل `deterministic-verifier/1.0.0`). |
| `verification_result` | enum | `pass` \| `partial` \| `fail` \| `not_verified`. |
| `actor` | string | الفاعل الذي أنشأ/تحقق من الدليل. |
| `related_type` | enum | `statistic` \| `opportunity` \| `backlink` \| `backlink_check`. |
| `related_id` | string | معرّف الكيان المرتبط. |
| `evidence_integrity` | object | `{ algorithm: "sha256", digest }` محسوب على الحقول أعلاه. |

## 3. أنواع الأدلة (`evidence_type`)

`HTTP_RESPONSE`, `HTML_EXCERPT`, `ANCHOR_PRESENT`, `ANCHOR_ABSENT`, `CANONICAL_TAG`,
`TARGET_LINK_TOUCH`, `STATISTIC_SOURCE_EXCERPT`, `PROVIDER_REPORT`, `OPERATOR_NOTE`, `MODEL_EXTRACTION`.

## 4. فئات الدليل (`evidence_class`)

| الفئة | الدلالة | قواعد القبول |
|---|---|---|
| `FACT_VERIFIED` | حقيقة تم التحقق منها مباشرة من المصدر | يتطلب `verification_result` = `pass` أو `partial` و`verified_value` غير null واقتباسًا حرفيًا. |
| `PROVIDER_METRIC` | مقياس من مزود معتمد | يتطلب قيمة (مستخرجة أو متحققة) + هوية المزود في `verification_method`. |
| `OPERATOR_ESTIMATE` | تقدير المشغّل | يتطلب قيمة + لا يُعامل كحقيقة مؤكدة في التقييم. |
| `MODEL_INFERENCE` | استنتاج نموذج | يتطلب قيمة، ولا يجوز `verification_result = pass` قبل مراجعة بشرية. |
| `MISSING` | لا بيانات | لا يحمل قيمة (`extracted_value` و`verified_value` = null)، و`verification_result` = `not_verified`. |

## 5. العلاقات والتكامل المستقبلي

- **تقييم فرص الروابط (P07):** كل عامل تقييم يستند إلى دليل واحد أو أكثر عبر `related_type='opportunity'` و`related_id=<opportunity_id>`. فئة الدليل تحدّد الوزن والثقة؛ `MISSING` يخفض `coverage` ولا يُحسب صفرًا.
- **سجل التحقق (Verification Log):** يبقى `research_verification_logs` و`research_evidence` سجلًاappend-only. الدليل الكامل يضيف الحقول غير الموجودة حاليًا في `research_evidence` (`evidence_id`, `source_url`, `canonical_url`, `captured_at`, `content_fingerprint`, `exact_excerpt`, `actor`, `evidence_class`, `related_type`, `related_id`, `evidence_integrity`) عبر migration لاحقة في P04.
- **مراقبة الروابط (P10):** `backlink_check` يرتبط بدليل `ANCHOR_PRESENT` / `ANCHOR_ABSENT` / `CANONICAL_TAG` مع لقطة HTML وبصمة.
- **Mapping الحالي:** `research_evidence` الحالي يحمل `evidence_type`, `evidence_reference`, `extracted_value`, `verified_value`, `verification_result`, `verifier_version`؛ وهو متوافق جزئيًا مع العقد ويحتاج الحقول الإضافية أعلاه عند بناء PG Adapter.

## 6. قواعد التحقق المنفذة

- `validateEvidenceRecord(input)` يتحقق من كل الحقول والقواعد أعلاه.
- `createEvidenceRecord(input)` يولّد `evidence_id` عند غيابه ويحسب `evidence_integrity`.
- `assertEvidenceIntegrity(record)` يعيد الحساب ويرفض أي تعديل (`CONFLICT`).
- `numericEvidenceValue(record)` يعيد `null` لـ`MISSING` أو الفشل أو غياب القيمة، وليس `0`.
