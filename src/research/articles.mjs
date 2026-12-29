// Article generation: APPROVED statistics only, every number cited to its
// original source. Internal links and branding come from tenant config —
// this product has no hardcoded dependency on any host site's routes.
import { escapeHtml } from '../core/security.mjs';
import { articleCanonical, buildSeo } from './seo.mjs';
import { err } from '../core/errors.mjs';

// config.internalLinks: [{ keywords: [...], label, path }] supplied per tenant.
export function productLinksFor(topic, statistics, internalLinks = []) {
  const haystack = `${topic.title} ${topic.slug} ${statistics.map((s) => s.metric_name).join(' ')}`.toLowerCase();
  const links = internalLinks.filter((p) =>
    (p.keywords || []).some((k) => haystack.includes(String(k).toLowerCase())));
  return links.length ? links : internalLinks.slice(-1);
}

function renderArticle({ topic, statistics, sourcesById, productLinks, siteOrigin, brandName }) {
  const rows = statistics.map((s, i) => {
    const source = sourcesById.get(s.source_id);
    return `<tr><td>${escapeHtml(s.metric_name)}</td>`
      + `<td>${escapeHtml(s.metric_value)} ${escapeHtml(s.metric_unit)}</td>`
      + `<td>${escapeHtml(s.geography || '—')}</td>`
      + `<td>${escapeHtml((s.publication_date || '').slice(0, 4) || '—')}</td>`
      + `<td>${escapeHtml(s.sample_size ?? 'غير مذكور')}</td>`
      + `<td><a href="${escapeHtml(s.source_url)}" rel="noopener">[${i + 1}] ${escapeHtml(source?.publisher || 'المصدر')}</a></td></tr>`;
  }).join('\n');

  const findings = statistics.map((s, i) => {
    const source = sourcesById.get(s.source_id);
    return `<li><strong>${escapeHtml(s.metric_value)} ${escapeHtml(s.metric_unit)}</strong> — `
      + `${escapeHtml(s.metric_name)}`
      + (s.population ? ` (${escapeHtml(s.population)}${s.geography ? `، ${escapeHtml(s.geography)}` : ''})` : '')
      + ` <a href="${escapeHtml(s.source_url)}" rel="noopener">[${i + 1}]</a>`
      + (source ? ` — ${escapeHtml(source.publisher)}` : '')
      + `</li>`;
  }).join('\n');

  const methodology = statistics
    .filter((s) => s.methodology)
    .map((s, i) => `<li>[${i + 1}] ${escapeHtml(s.methodology)}</li>`).join('\n');

  const productHtml = productLinks.map((p) =>
    `<li><a href="${siteOrigin}${p.path}">${escapeHtml(p.label)}</a></li>`).join('\n');

  return [
    `<article lang="ar" dir="rtl">`,
    `<h1>${escapeHtml(topic.title)}: إحصائيات موثقة بالمصادر</h1>`,
    `<p>تجمع هذه الصفحة إحصائيات منشورة من جهاتها الأصلية حول ${escapeHtml(topic.title)}، `
      + `مع ربط كل رقم بمصدره وسياق قياسه. ${escapeHtml(brandName)} ليست الجهة التي أجرت هذه الدراسات؛ `
      + `دورها هنا التوثيق والربط والتحقق من تطابق الرقم مع مصدره.</p>`,
    `<h2>أهم النتائج</h2><ul>${findings}</ul>`,
    `<h2>جدول الإحصائيات</h2>`,
    `<table><thead><tr><th>المؤشر</th><th>القيمة</th><th>النطاق الجغرافي</th>`
      + `<th>سنة النشر</th><th>حجم العينة</th><th>المصدر الأصلي</th></tr></thead>`
      + `<tbody>${rows}</tbody></table>`,
    methodology ? `<h2>المنهجية والقيود</h2><ul>${methodology}</ul>`
      + `<p>تختلف تعريفات المؤشرات ومجتمعات الدراسة بين المصادر؛ لا تُقارن الأرقام مباشرة دون قراءة منهجية كل دراسة.</p>` : '',
    productHtml ? `<h2>روابط ذات علاقة</h2><ul>${productHtml}</ul>` : '',
    `</article>`,
  ].filter(Boolean).join('\n');
}

export function createArticleService({ repos, config }) {
  async function approvedStatistics(topicId) {
    return (await repos.statistics.byTopic(topicId))
      .filter((s) => s.verification_status === 'APPROVED_FOR_PUBLICATION');
  }

  async function generateArticle(topicId, { actor, slug = null }) {
    const topic = await repos.topics.byId(topicId);
    if (!topic) throw err.notFound('topic');
    const statistics = await approvedStatistics(topicId);
    if (!statistics.length) {
      throw err.conflict('no APPROVED_FOR_PUBLICATION statistics for this topic; article not generated');
    }
    const articleSlug = slug || `${topic.slug}-statistics`;
    const sourcesById = new Map((await repos.sources.list()).map((s) => [s.id, s]));
    const productLinks = productLinksFor(topic, statistics, config.internalLinks || []);
    const content = renderArticle({
      topic, statistics, sourcesById, productLinks, siteOrigin: config.siteOrigin, brandName: config.brandName,
    });

    const existing = await repos.articles.bySlug(articleSlug, topic.language);
    let article;
    if (existing) {
      // Refresh path: new version, same slug + canonical (spec §11).
      await repos.articles.addRevision(existing, 'regenerated from approved statistics', actor);
      article = await repos.articles.update(existing.id, {
        content_html: content,
        article_version: existing.article_version + 1,
        publication_status: existing.publication_status === 'published' ? 'in_review' : existing.publication_status,
        last_reviewed_at: new Date().toISOString(),
      });
      await repos.articles.unlinkAll(article.id);
    } else {
      article = await repos.articles.create({
        topic_id: topicId,
        title: `${topic.title}: إحصائيات موثقة بالمصادر`,
        slug: articleSlug,
        description: `إحصائيات ${topic.title} من مصادرها الأصلية مع المنهجية وحجم العينة وسنة القياس، محدثة وموثقة.`,
        content_html: content,
        language: topic.language,
        canonical_url: articleCanonical(config.siteOrigin, articleSlug),
      });
    }
    for (let i = 0; i < statistics.length; i += 1) {
      await repos.articles.linkStatistic(article.id, statistics[i].id, i + 1);
    }
    const seo = buildSeo({ siteOrigin: config.siteOrigin, brandName: config.brandName, article, topic, statistics });
    article = await repos.articles.update(article.id, { seo });
    await repos.log('article', article.id, 'generate', actor, 'ok',
      { version: article.article_version, statistics: statistics.length });
    return article;
  }

  async function publishArticle(articleId, { actor }) {
    const article = await repos.articles.byId(articleId);
    if (!article) throw err.notFound('article');
    // Re-check at publish time: every cited statistic must still be approved.
    const links = await repos.articles.statisticsOf(articleId);
    if (!links.length) throw err.conflict('article cites no statistics');
    for (const link of links) {
      const s = await repos.statistics.byId(link.statistic_id);
      if (!s || s.verification_status !== 'APPROVED_FOR_PUBLICATION') {
        throw err.conflict(`statistic ${link.statistic_id} is not approved; publish refused`);
      }
    }
    const now = new Date();
    const published = await repos.articles.update(articleId, {
      publication_status: 'published',
      published_at: article.published_at || now.toISOString(),
      last_reviewed_at: now.toISOString(),
      next_review_at: new Date(now.getTime() + 30 * 24 * 3600 * 1000).toISOString(),
    });
    await repos.log('article', articleId, 'publish', actor, 'ok', { canonical: published.canonical_url });
    return published;
  }

  return { generateArticle, publishArticle, approvedStatistics };
}
