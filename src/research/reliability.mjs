// Source reliability with explained factors, never a misleading numeric
// score (spec §7). Domain authority alone is explicitly not a factor.

const TYPE_BASE = {
  government: ['high', 'جهة حكومية رسمية'],
  peer_reviewed: ['high', 'بحث محكّم'],
  university: ['high', 'جامعة'],
  research_institute: ['high', 'معهد أبحاث رسمي'],
  academic: ['medium', 'مصدر أكاديمي'],
  industry_association: ['medium', 'جمعية/اتحاد صناعي'],
  primary_survey: ['medium', 'مسح أولي'],
  technical_benchmark: ['medium', 'قياس تقني'],
  corporate_report: ['low', 'تقرير شركة؛ يُعامل بحذر ما لم ينشر منهجيته'],
};

export function assessReliability(source, { statistics = [], now = new Date() } = {}) {
  const factors = [];
  const [base, baseReason] = TYPE_BASE[source.source_type] || ['low', 'نوع مصدر غير مصنف'];
  factors.push({ factor: 'publisher_nature', assessment: base, reason: baseReason });

  const isOriginal = source.metadata?.is_original_publisher !== false;
  factors.push({
    factor: 'original_publisher',
    assessment: isOriginal ? 'positive' : 'negative',
    reason: isOriginal ? 'المصدر هو الجهة التي أجرت الدراسة أو نشرتها أصلاً'
      : 'المصدر ناقل وليس الجهة الأصلية؛ يجب تتبع الدراسة الأصلية',
  });

  const withMethodology = statistics.filter((s) => s.methodology);
  factors.push({
    factor: 'methodology_transparency',
    assessment: withMethodology.length ? 'positive' : 'unknown',
    reason: withMethodology.length
      ? `المنهجية موثقة في ${withMethodology.length} إحصائية`
      : 'لا منهجية موثقة بعد',
  });

  const withSample = statistics.filter((s) => s.sample_size);
  factors.push({
    factor: 'sample_size_clarity',
    assessment: withSample.length ? 'positive' : 'unknown',
    reason: withSample.length ? 'حجم العينة مذكور' : 'حجم العينة غير مذكور',
  });

  let recency = 'unknown';
  let recencyReason = 'تاريخ النشر غير معروف';
  if (source.publication_date) {
    const ageYears = (now - new Date(source.publication_date)) / (365.25 * 24 * 3600 * 1000);
    recency = ageYears <= 2 ? 'positive' : ageYears <= 5 ? 'neutral' : 'negative';
    recencyReason = `نُشر قبل ${ageYears.toFixed(1)} سنة تقريباً`;
  }
  factors.push({ factor: 'recency', assessment: recency, reason: recencyReason });

  factors.push({
    factor: 'original_accessible',
    assessment: source.verification_status === 'verified' ? 'positive'
      : source.verification_status === 'unavailable' ? 'negative' : 'unknown',
    reason: source.verification_status === 'verified' ? 'الدراسة الأصلية متاحة وتم فتحها'
      : source.verification_status === 'unavailable' ? 'المصدر غير متاح حالياً'
        : 'لم يُتحقق من إتاحة المصدر بعد',
  });

  // Qualitative roll-up: start from publisher nature, downgrade on hard negatives.
  let level = base;
  const negatives = factors.filter((f) => f.assessment === 'negative').length;
  if (!isOriginal) level = 'low';
  else if (negatives >= 2) level = 'low';
  else if (negatives === 1 && level === 'high') level = 'medium';

  return { level, factors };
}
