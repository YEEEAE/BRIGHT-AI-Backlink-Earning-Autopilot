// SEO generators (spec §14): canonical, metadata, JSON-LD, sitemap entries.
// Output is data the repo page-registry can consume; nothing here invents
// ratings, reviews, or authorship.

export function articleCanonical(siteOrigin, slug) {
  return `${siteOrigin.replace(/\/$/, '')}/research/${slug}/`;
}

export function buildSeo({ siteOrigin, brandName = 'Research', article, topic, statistics }) {
  const canonical = article.canonical_url || articleCanonical(siteOrigin, article.slug);
  const description = article.description
    || `${article.title}: إحصائيات موثقة بالمصادر الأصلية مع المنهجية وحجم العينة وسنة القياس.`;
  return {
    canonical,
    title: article.title,
    description: description.slice(0, 300),
    open_graph: {
      'og:type': 'article',
      'og:title': article.title,
      'og:description': description.slice(0, 300),
      'og:url': canonical,
      'og:locale': article.language === 'ar' ? 'ar_SA' : 'en_US',
      'article:published_time': article.published_at,
      'article:modified_time': article.updated_at,
    },
    twitter: { 'twitter:card': 'summary', 'twitter:title': article.title, 'twitter:description': description.slice(0, 200) },
    json_ld: [
      {
        '@context': 'https://schema.org',
        '@type': 'Article',
        headline: article.title,
        description: description.slice(0, 300),
        inLanguage: article.language,
        mainEntityOfPage: canonical,
        datePublished: article.published_at,
        dateModified: article.updated_at,
        author: { '@type': 'Organization', name: brandName, url: siteOrigin },
        publisher: { '@type': 'Organization', name: brandName, url: siteOrigin },
        about: topic ? { '@type': 'Thing', name: topic.title } : undefined,
        citation: statistics.map((s) => s.source_url),
      },
      {
        '@context': 'https://schema.org',
        '@type': 'Dataset',
        name: `${article.title} — بيانات موثقة`,
        description: 'مجموعة إحصائيات مرتبطة بمصادرها الأصلية مع سياق القياس والمنهجية.',
        url: canonical,
        inLanguage: article.language,
        creator: { '@type': 'Organization', name: brandName, url: siteOrigin },
        variableMeasured: statistics.map((s) => ({
          '@type': 'PropertyValue', name: s.metric_name, value: s.metric_value, unitText: s.metric_unit,
        })),
      },
      {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: brandName, item: `${siteOrigin}/` },
          { '@type': 'ListItem', position: 2, name: 'الأبحاث', item: `${siteOrigin}/research/` },
          { '@type': 'ListItem', position: 3, name: article.title, item: canonical },
        ],
      },
    ],
  };
}

// Sitemap integration data: only published articles, stable canonicals.
export function sitemapEntries(articles) {
  return articles
    .filter((a) => a.publication_status === 'published')
    .map((a) => ({
      loc: a.canonical_url,
      lastmod: (a.last_reviewed_at || a.updated_at || '').slice(0, 10),
      changefreq: 'monthly',
    }));
}
