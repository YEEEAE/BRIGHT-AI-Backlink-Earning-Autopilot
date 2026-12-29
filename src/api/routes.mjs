// HTTP API. Operator token required for everything except GET /health.
// Tenant scope via X-Tenant-Id header; unknown tenant -> 404, and services
// are tenant-scoped so ids from another tenant simply do not resolve.
import { err } from '../core/errors.mjs';
import { RateLimiter, tokenMatches } from '../core/security.mjs';
import { pagination, pageResult, validateTopic } from '../core/schema.mjs';

export function createRouter(platform) {
  const { config } = platform;
  const limiter = new RateLimiter({ perMinute: config.rateLimitPerMinute });

  function requireOperator(headers) {
    if (!config.operatorToken) throw err.disabled('AUTOPILOT_OPERATOR_TOKEN is not configured');
    const provided = (headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!tokenMatches(provided, config.operatorToken)) throw err.unauthorized();
  }
  function requireTenant(headers) {
    const tenantId = headers['x-tenant-id'];
    if (!tenantId) throw err.validation('X-Tenant-Id header is required');
    return platform.tenant(tenantId);
  }

  async function handle({ method, path, query = {}, headers = {}, body = {}, actor = 'operator' }) {
    limiter.check(headers['x-forwarded-for'] || 'local');
    const seg = path.split('/').filter(Boolean); // ['api', ...]
    if (seg[0] !== 'api') throw err.notFound('route');
    const rest = seg.slice(1);

    if (method === 'GET' && rest.join('/') === 'health') {
      return { status: 200, json: { status: 'ok', bright_ai_integration_enabled: platform.brightAi.isEnabled() } };
    }
    requireOperator(headers);

    if (rest[0] === 'tenants') {
      if (method === 'POST' && rest.length === 1) {
        return { status: 201, json: platform.createTenant(body) };
      }
      if (method === 'GET' && rest.length === 1) return { status: 200, json: platform.listTenants() };
      throw err.notFound('route');
    }
    if (rest[0] === 'bright-ai' && method === 'GET' && rest[1] === 'health') {
      return { status: 200, json: await platform.brightAi.health() };
    }

    const ctx = requireTenant(headers);
    const [resource, id, action] = rest;

    // ---- Research discovery / verification / articles ----
    if (resource === 'research') {
      if (method === 'GET' && id === 'health') return { status: 200, json: ctx.health() };
      if (method === 'POST' && id === 'topics') {
        return { status: 201, json: ctx.repos.topics.create(validateTopic(body)) };
      }
      if (method === 'GET' && id === 'topics') return { status: 200, json: ctx.repos.topics.list() };
      if (method === 'POST' && id === 'registry') {
        return { status: 201, json: ctx.discovery.registerDomain(body, actor) };
      }
      if (method === 'POST' && id === 'sources') {
        return { status: 201, json: ctx.discovery.registerSource(body, actor) };
      }
      if (method === 'POST' && id === 'ingest') {
        return { status: 200, json: await ctx.discovery.ingestSource(body.source_id, { topicId: body.topic_id, actor }) };
      }
      if (method === 'POST' && id === 'verify') {
        return { status: 200, json: await ctx.verification.verifyStatistic(body.statistic_id, { actor }) };
      }
      if (method === 'POST' && id === 'approve') {
        return { status: 200, json: ctx.verification.approveStatistic(body.statistic_id, { actor }) };
      }
      if (method === 'POST' && id === 'reject') {
        return { status: 200, json: ctx.verification.rejectStatistic(body.statistic_id, { actor, reason: body.reason }) };
      }
      if (method === 'POST' && id === 'generate-article') {
        return { status: 201, json: ctx.articles.generateArticle(body.topic_id, { actor, slug: body.slug || null }) };
      }
      if (method === 'POST' && id === 'publish-article') {
        const article = ctx.articles.publishArticle(body.article_id, { actor });
        let brightAi = { attempted: false };
        if (body.push_to_bright_ai) {
          brightAi = { attempted: true, result: await platform.brightAi.publishResearchArticle(article) };
        }
        return { status: 200, json: { article, bright_ai: brightAi } };
      }
      if (method === 'GET' && id === 'statistics') {
        const rows = ctx.repos.statistics.list();
        const p = pagination(query);
        return { status: 200, json: pageResult(rows.slice(p.offset, p.offset + p.perPage), rows.length, p) };
      }
      throw err.notFound('route');
    }

    // ---- Backlink earning opportunities ----
    if (resource === 'opportunities') {
      if (method === 'POST' && !id) return { status: 201, json: ctx.opportunities.create(body, { actor }) };
      if (method === 'GET' && !id) {
        return { status: 200, json: ctx.opportunities.list({
          status: query.status || null, type: query.type || null,
          minScore: query.min_score ? Number(query.min_score) : null }) };
      }
      if (method === 'POST' && id && action === 'transition') {
        return { status: 200, json: ctx.opportunities.transition(id, body.to, { actor }) };
      }
      throw err.notFound('route');
    }

    // ---- Outreach ----
    if (resource === 'outreach') {
      if (method === 'POST' && id === 'campaigns') return { status: 201, json: ctx.outreach.createCampaign(body, { actor }) };
      if (method === 'POST' && id === 'templates') return { status: 201, json: ctx.outreach.createTemplate(body, { actor }) };
      if (method === 'POST' && id === 'messages') {
        return { status: 201, json: ctx.outreach.draftMessage({
          campaignId: body.campaign_id, opportunityId: body.opportunity_id,
          templateId: body.template_id, variables: body.variables || {}, to: body.to }, { actor }) };
      }
      if (method === 'GET' && id === 'messages') {
        return { status: 200, json: ctx.outreach.listMessages({ status: query.status || null }) };
      }
      if (method === 'POST' && rest[1] === 'messages' && rest[2] && rest[3]) {
        const messageId = rest[2]; const verb = rest[3];
        if (verb === 'submit') return { status: 200, json: ctx.outreach.submitForApproval(messageId, { actor }) };
        if (verb === 'approve') return { status: 200, json: ctx.outreach.approveMessage(messageId, { actor }) };
        if (verb === 'reject') return { status: 200, json: ctx.outreach.rejectMessage(messageId, { actor }) };
        if (verb === 'send') return { status: 200, json: await ctx.outreach.sendMessage(messageId, { actor }) };
        if (verb === 'replied') return { status: 200, json: ctx.outreach.markReplied(messageId, { actor }) };
      }
      throw err.notFound('route');
    }

    // ---- Backlink monitoring ----
    if (resource === 'backlinks') {
      if (method === 'POST' && !id) return { status: 201, json: ctx.monitoring.register(body, { actor }) };
      if (method === 'GET' && !id) return { status: 200, json: ctx.monitoring.list({ status: query.status || null }) };
      if (method === 'GET' && id === 'summary') return { status: 200, json: ctx.monitoring.summary() };
      if (method === 'POST' && id && action === 'check') {
        return { status: 200, json: await ctx.monitoring.check(id, { actor }) };
      }
      if (method === 'GET' && id && action === 'history') {
        return { status: 200, json: ctx.monitoring.history(id) };
      }
      throw err.notFound('route');
    }

    // ---- Jobs ----
    if (resource === 'jobs') {
      if (method === 'POST' && id === 'enqueue') {
        return { status: 201, json: ctx.jobs.enqueue(body.type, body.payload || {},
          { idempotencyKey: body.idempotency_key, actor }) };
      }
      if (method === 'POST' && id === 'drain') {
        const results = await ctx.jobs.drain(ctx.jobHandlers);
        return { status: 200, json: { processed: results.length } };
      }
      if (method === 'GET' && !id) return { status: 200, json: ctx.repos.jobs.list() };
      throw err.notFound('route');
    }

    throw err.notFound('route');
  }

  return { handle };
}
