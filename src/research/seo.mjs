// SEO generators (spec §14): canonical, metadata, JSON-LD, sitemap entries.
// Output is data the repo page-registry can consume; nothing here invents
// ratings, reviews, or authorship. JSON-LD is serialized script-safe and only
// approved statistics are exposed as Dataset measurements.

export function articleCanonical(siteOrigin, slug) {
  return `${String(siteOrigin).replace(/\/$/, '')}/research/${slug}/`;
}

function isSafeHttpsUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function cleanOrigin(siteOrigin) {
  try {
    const url = new URL(String(siteOrigin));
    if (url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

// Script-safe JSON-LD: escaping '<', '>', '&' and line separators prevents
// a value such as "</script><script>..." from breaking out of the tag.
export function serializeJsonLd(jsonLd) {
  const json = JSON.stringify(jsonLd);
  if (json === undefined) throw new TypeError('JSON-LD value is not serializable');
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function buildSeo({ siteOrigin, brandName = 'Research', article, topic, statistics }) {
  const origin = cleanOrigin(siteOrigin) || String(siteOrigin).replace(/\/$/, '');
  const canonical = isSafeHttpsUrl(article.canonical_url)
    ? article.canonical_url
    : articleCanonical(origin, article.slug);
  const description = article.description
    || `${article.title}: إحصائيات موثقة بالمصادر الأصلية مع المنهجية وحجم العينة وسنة القياس.`;
  const published = Boolean(article.published_at);
  const approvedStats = (Array.isArray(statistics) ? statistics : [])
    .filter((s) => s.verification_status === 'APPROVED_FOR_PUBLICATION'
      && isSafeHttpsUrl(s.source_url));
  const openGraph = {
    'og:type': 'article',
    'og:title': article.title,
    'og:description': description.slice(0, 300),
    'og:url': canonical,
    'og:locale': article.language === 'ar' ? 'ar_SA' : 'en_US',
  };
  if (published) openGraph['article:published_time'] = article.published_at;
  if (article.updated_at) openGraph['article:modified_time'] = article.updated_at;

  const articleNode = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: article.title,
    description: description.slice(0, 300),
    inLanguage: article.language,
    mainEntityOfPage: canonical,
    dateModified: article.updated_at || undefined,
    author: { '@type': 'Organization', name: brandName, url: `${origin}/` },
    publisher: { '@type': 'Organization', name: brandName, url: `${origin}/` },
    about: topic ? { '@type': 'Thing', name: topic.title } : undefined,
    citation: approvedStats.map((s) => s.source_url),
  };
  if (published) articleNode.datePublished = article.published_at;

  const jsonLd = [articleNode];
  if (approvedStats.length) {
    jsonLd.push({
      '@context': 'https://schema.org',
      '@type': 'Dataset',
      name: `${article.title} — بيانات موثقة`,
      description: 'مجموعة إحصائيات مرتبطة بمصادرها الأصلية مع سياق القياس والمنهجية.',
      url: canonical,
      inLanguage: article.language,
      creator: { '@type': 'Organization', name: brandName, url: `${origin}/` },
      variableMeasured: approvedStats.map((s) => ({
        '@type': 'PropertyValue', name: s.metric_name, value: s.metric_value, unitText: s.metric_unit,
      })),
    });
  }
  jsonLd.push({
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: brandName, item: `${origin}/` },
      { '@type': 'ListItem', position: 2, name: 'الأبحاث', item: `${origin}/research/` },
      { '@type': 'ListItem', position: 3, name: article.title, item: canonical },
    ],
  });

  return {
    canonical,
    title: article.title,
    description: description.slice(0, 300),
    open_graph: openGraph,
    twitter: {
      'twitter:card': 'summary',
      'twitter:title': article.title,
      'twitter:description': description.slice(0, 200),
    },
    json_ld: jsonLd,
  };
}

// Sitemap integration data: only published articles with an active editorial
// approval for the current version may be listed. `approvedArticleIds` is the
// set computed by the approval service; when omitted nothing is approved.
export function sitemapEntries(articles, { approvedArticleIds = new Set() } = {}) {
  const approved = approvedArticleIds instanceof Set
    ? approvedArticleIds
    : new Set(Array.isArray(approvedArticleIds) ? approvedArticleIds : []);
  return (Array.isArray(articles) ? articles : [])
    .filter((a) => a && a.publication_status === 'published')
    .filter((a) => Boolean(a.published_at))
    .filter((a) => typeof a.content_html === 'string' && a.content_html.trim().length > 0)
    .filter((a) => isSafeHttpsUrl(a.canonical_url))
    .filter((a) => approved.has(a.id))
    .map((a) => ({
      loc: a.canonical_url,
      lastmod: (a.last_reviewed_at || a.updated_at || '').slice(0, 10),
      changefreq: 'monthly',
    }));
}
