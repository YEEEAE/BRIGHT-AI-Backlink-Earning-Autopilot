// HTTP API. GET /api/health is public. Platform-admin routes (tenant/actor/API
// key provisioning) require AUTOPILOT_OPERATOR_TOKEN. Every tenant resource
// requires a tenant-bound actor API key; X-Tenant-Id must match the identity's
// tenant and each route enforces an RBAC permission. The actor recorded in
// audits/approvals is the authenticated human identity, never a hardcoded
// 'operator' string and never the system worker identity.
import { err } from '../core/errors.mjs';
import { tokenMatches } from '../core/security.mjs';
import { createRateLimiter } from '../core/rate-limit.mjs';
import { pagination, pageResult, validateTopic } from '../core/schema.mjs';
import { assertCan } from '../core/rbac.mjs';

function cleanApiRequestKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(value)) {
    throw err.validation('idempotency_key must be 8-128 safe characters');
  }
  return value;
}

export function createRouter(platform) {
  const { config } = platform;
  const limiter = createRateLimiter({
    adapter: platform.adapter,
    windowMs: 60_000,
    limits: {
      public: config.rateLimitPerMinute,
      tenant: config.rateLimitTenantPerMinute,
      actor: config.rateLimitActorPerMinute,
    },
    trustedProxies: config.trustedProxies || [],
  });

  function bearer(headers) {
    const value = headers.authorization || headers.Authorization || '';
    return String(value).replace(/^Bearer\s+/i, '').trim();
  }

  function requirePlatformAdmin(headers) {
    if (!config.operatorToken) throw err.disabled('AUTOPILOT_OPERATOR_TOKEN is not configured');
    const provided = bearer(headers);
    if (!tokenMatches(provided, config.operatorToken)) throw err.unauthorized();
  }

  async function requireActor(headers) {
    const token = bearer(headers);
    if (!token) throw err.unauthorized('tenant actor API key required');
    const identity = await platform.authenticateApiKey(token);
    if (!identity) throw err.unauthorized('invalid or revoked actor API key');
    return identity;
  }

  function requirePermission(identity, permission) {
    assertCan(identity.role, permission);
  }

  async function handle({
    method, path, query = {}, headers = {}, body = {}, rawBody = null, remoteAddress = null,
  }) {
    // Public limit uses the socket peer address unless it is an explicitly
    // trusted proxy; client-supplied X-Forwarded-For is never trusted directly.
    const clientIp = limiter.resolveClientIp({ headers, remoteAddress });
    await limiter.checkPublic({ ip: clientIp });
    const seg = path.split('/').filter(Boolean); // ['api', ...]
    if (seg[0] !== 'api') throw err.notFound('route');
    const rest = seg.slice(1);

    if (method === 'GET' && rest.join('/') === 'health') {
      return {
        status: 200,
        json: {
          status: 'ok',
          bright_ai_integration_enabled: platform.brightAi.isEnabled(),
          storage_adapter: platform.storageKind,
        },
      };
    }

    if (method === 'GET' && rest.join('/') === 'ready') {
      const snapshot = await platform.readiness();
      return { status: snapshot.ready ? 200 : 503, json: snapshot };
    }

    if (method === 'GET' && rest.join('/') === 'metrics') {
      requirePlatformAdmin(headers);
      return { status: 200, json: await platform.metrics() };
    }

    // ---- Platform-admin routes (protected provisioning, never public) ----
    if (rest[0] === 'tenants') {
      requirePlatformAdmin(headers);
      const tenantId = rest[1];
      if (method === 'POST' && rest.length === 1) {
        return { status: 201, json: await platform.createTenant(body) };
      }
      if (method === 'GET' && rest.length === 1) {
        return { status: 200, json: await platform.listTenants() };
      }
      if (rest[2] === 'actors' && rest.length === 3) {
        if (method === 'POST') return { status: 201, json: await platform.createActor(tenantId, body) };
        if (method === 'GET') return { status: 200, json: await platform.listActors(tenantId) };
      }
      if (rest[2] === 'actors' && rest[4] === 'keys' && rest.length === 5 && method === 'POST') {
        return { status: 201, json: await platform.issueApiKey(tenantId, rest[3], body) };
      }
      if (rest[2] === 'actors' && rest[4] === 'keys' && rest[6] === 'revoke' && rest.length === 7 && method === 'POST') {
        return { status: 200, json: await platform.revokeApiKey(tenantId, rest[3], rest[5]) };
      }
      throw err.notFound('route');
    }

    if (rest[0] === 'bright-ai' && method === 'GET' && rest[1] === 'health' && rest.length === 2) {
      requirePlatformAdmin(headers);
      return { status: 200, json: await platform.brightAi.health() };
    }

    // ---- P09 public signed unsubscribe link and provider webhooks ----
    if (rest[0] === 'outreach' && rest[1] === 'unsubscribe' && rest.length === 2
      && ['GET', 'POST'].includes(method)) {
      const token = method === 'GET' ? query.token : body.token;
      return { status: 200, json: await platform.handleOutreachUnsubscribe(token) };
    }
    if (rest[0] === 'outreach' && rest[1] === 'webhooks' && rest[2] && rest.length === 3
      && method === 'POST') {
      const signature = headers['x-outreach-signature'] || headers['x-webhook-signature']
        || headers['x-signature'] || null;
      return {
        status: 200,
        json: await platform.handleOutreachWebhook({
          provider: rest[2], payload: body, signature, rawBody,
        }),
      };
    }

    // ---- Actor-authenticated tenant routes ----
    const identity = await requireActor(headers);
    const headerTenant = headers['x-tenant-id'];
    if (!headerTenant) throw err.validation('X-Tenant-Id header is required');
    if (headerTenant !== identity.tenant_id) {
      throw err.forbidden('API key is not authorized for the requested tenant');
    }
    // Tenant and actor limits are keyed by authenticated, database-backed
    // identifiers (not client-supplied headers), so they cannot be spoofed by
    // rotating X-Tenant-Id or creating fake actors.
    await limiter.checkTenant({ tenantId: identity.tenant_id });
    await limiter.checkActor({ actorId: identity.actor_id });
    const ctx = await platform.tenant(identity.tenant_id);
    const actor = identity.actor_name;
    const [resource, id, action] = rest;

    // ---- P06 trusted sources ----
    if (resource === 'trusted-sources') {
      if (method === 'POST' && !id) {
        requirePermission(identity, 'sources:register');
        return { status: 201, json: await ctx.sources.register(body, actor) };
      }
      if (method === 'GET' && !id) {
        requirePermission(identity, 'sources:read');
        const rows = query.approved === 'true' ? await ctx.sources.approved() : await ctx.sources.list();
        return { status: 200, json: rows };
      }
      if (method === 'POST' && id && action === 'review') {
        requirePermission(identity, 'sources:review');
        return { status: 200, json: await ctx.sources.review(id, body.decision, actor, body.reason) };
      }
      if (method === 'POST' && id && action === 'revalidate') {
        requirePermission(identity, 'sources:register');
        const queued = await ctx.jobs.enqueue('trusted_source_revalidate', { schema_version: 1, source_id: id, actor }, {
          idempotencyKey: `trusted-source-revalidate:${id}:${new Date().toISOString().slice(0,10)}`,
          actor,
        });
        return { status: 202, json: queued };
      }
      throw err.notFound('route');
    }

    // ---- P06 analytics imports; preview is side-effect free ----
    if (resource === 'analytics') {
      if (method === 'POST' && id === 'preview') {
        requirePermission(identity, 'analytics:import');
        return { status: 200, json: ctx.analytics.preview(body) };
      }
      if (method === 'POST' && id === 'import') {
        requirePermission(identity, 'analytics:import');
        return ctx.transaction(async (tx) => {
          const batch = await tx.analytics.stageImport(body, actor);
          const queued = await tx.jobs.enqueue('analytics_import', { schema_version: 1, actor, batch_id: batch.id }, {
            idempotencyKey: `analytics-import:${batch.id}`, actor,
          });
          return { status: 202, json: { batch, job: queued.job, deduplicated: queued.deduplicated } };
        });
      }
      if (method === 'GET' && id === 'batches') {
        requirePermission(identity, 'analytics:read');
        return { status: 200, json: await ctx.analytics.listBatches() };
      }
      if (method === 'GET' && id === 'metrics') {
        requirePermission(identity, 'analytics:read');
        return { status: 200, json: await ctx.analytics.listMetrics(query) };
      }
      throw err.notFound('route');
    }

    // ---- P06 provider registry; all non-manual providers default disabled ----
    if (resource === 'discovery-providers') {
      if (method === 'GET' && !id) {
        requirePermission(identity, 'providers:read');
        return { status: 200, json: await ctx.providers.list() };
      }
      if (method === 'POST' && !id) {
        requirePermission(identity, 'providers:manage');
        return { status: 201, json: await ctx.providers.register(body, actor) };
      }
      if (method === 'POST' && id && action === 'query') {
        requirePermission(identity, 'discovery:create');
        const requestId = cleanApiRequestKey(body.idempotency_key);
        const queued = await ctx.jobs.enqueue('provider_query', { schema_version: 1, provider_id: id, request: body.request || {}, actor }, {
          idempotencyKey: `provider-query:${id}:${requestId}`,
          actor,
        });
        return { status: 202, json: queued };
      }
      if (method === 'POST' && id && ['enable','disable'].includes(action)) {
        requirePermission(identity, 'providers:manage');
        return { status: 200, json: await ctx.providers.setStatus(id, action === 'enable' ? 'enabled' : 'disabled', actor) };
      }
      throw err.notFound('route');
    }

    // ---- P06 discovery candidates and human review ----
    if (resource === 'candidates') {
      if (method === 'POST' && !id) {
        requirePermission(identity, 'discovery:create');
        return ctx.transaction(async (tx) => {
          const result = await tx.candidates.create(body, actor, body.evidence || null);
          if (result.deduplicated) return { status: 200, json: result };
          const job = await tx.jobs.enqueue('candidate_normalize', { schema_version: 1, candidate_id: result.candidate.id, actor }, {
            idempotencyKey: `candidate-normalize:${result.candidate.id}`, actor,
          });
          return { status: 202, json: { ...result, job: job.job } };
        });
      }
      if (method === 'GET' && !id) {
        requirePermission(identity, 'discovery:read');
        return { status: 200, json: await ctx.candidates.list(query) };
      }
      if (method === 'POST' && id && action === 'review') {
        requirePermission(identity, 'discovery:review');
        return { status: 200, json: await ctx.candidates.review(id, body.status, actor, body.reason) };
      }
      if (method === 'POST' && id && action === 'promote') {
        requirePermission(identity, 'opportunity:create');
        return ctx.transaction(async (tx) => {
          const result = await tx.candidates.promote(id, actor);
          if (result.promoted && !result.deduplicated) {
            result.scoring = await tx.opportunities.scoring.score(result.opportunity.id, {}, { actor });
            result.opportunity = await tx.opportunities.byId(result.opportunity.id);
          }
          return { status: 200, json: result };
        });
      }
      throw err.notFound('route');
    }

    // ---- P06 manually captured AEO/GEO observations ----
    if (resource === 'aeo') {
      if (method === 'POST' && id === 'observations') {
        requirePermission(identity, 'aeo:create');
        return { status: 201, json: await ctx.aeo.create(body, actor) };
      }
      if (method === 'GET' && id === 'observations') {
        requirePermission(identity, 'aeo:read');
        return { status: 200, json: await ctx.aeo.list(query) };
      }
      throw err.notFound('route');
    }

    // ---- P08 content intelligence: briefs, claim maps, validation, approvals ----
    if (resource === 'content') {
      const kind = rest[1];
      if (kind === 'briefs') {
        if (method === 'POST' && rest.length === 2) {
          requirePermission(identity, 'content_brief:create');
          return { status: 201, json: await ctx.briefs.create(body, { actor, role: identity.role }) };
        }
        if (method === 'GET' && rest.length === 2) {
          requirePermission(identity, 'content_brief:read');
          return { status: 200, json: await ctx.briefs.list(query) };
        }
        const briefId = rest[2];
        if (method === 'GET' && briefId && rest.length === 3) {
          requirePermission(identity, 'content_brief:read');
          return { status: 200, json: await ctx.briefs.byId(briefId) };
        }
        if (method === 'POST' && briefId && rest[3] === 'transition' && rest.length === 4) {
          const decision = body.decision;
          if (!['submit_review', 'approved', 'rejected'].includes(decision)) {
            throw err.validation('decision must be submit_review, approved or rejected');
          }
          requirePermission(identity,
            decision === 'submit_review' ? 'content_brief:submit_review' : 'content_brief:review');
          return {
            status: 200,
            json: await ctx.briefs.transition(briefId, {
              decision, actor, role: identity.role, reason: body.reason ?? null,
            }),
          };
        }
        if (method === 'POST' && briefId && rest[3] === 'generate' && rest.length === 4) {
          requirePermission(identity, 'article:generate_from_brief');
          return {
            status: 201,
            json: await ctx.generation.generateFromBrief(briefId, { actor, role: identity.role }),
          };
        }
        throw err.notFound('route');
      }
      if (kind === 'articles' && rest.length >= 4) {
        const articleId = rest[2];
        const section = rest[3];
        if (section === 'claims' && rest.length === 4 && method === 'GET') {
          requirePermission(identity, 'claim:read');
          return {
            status: 200,
            json: await ctx.claims.claimsOfArticle(articleId, {
              version: query.version ? Number(query.version) : null,
            }),
          };
        }
        if (section === 'claims' && rest.length === 6 && rest[5] === 'review' && method === 'POST') {
          const decision = body.decision;
          if (!['approve', 'reject', 'request_evidence'].includes(decision)) {
            throw err.validation('decision must be approve, reject or request_evidence');
          }
          requirePermission(identity, decision === 'request_evidence' ? 'claim:request_evidence' : 'claim:review');
          return {
            status: 200,
            json: await ctx.claims.review(articleId, rest[4], {
              decision, actor, role: identity.role, note: body.note ?? null,
              evidence_id: body.evidence_id ?? null, provider_metric: body.provider_metric ?? null,
            }),
          };
        }
        if (section === 'validate' && rest.length === 4 && method === 'POST') {
          requirePermission(identity, 'editorial:validate');
          return { status: 201, json: await ctx.validation.validate(articleId, { actor, role: identity.role }) };
        }
        if (section === 'validations' && rest.length === 4 && method === 'GET') {
          requirePermission(identity, 'editorial:read');
          return { status: 200, json: await ctx.validation.history(articleId, query) };
        }
        if (section === 'validations' && rest.length === 5 && rest[4] === 'latest' && method === 'GET') {
          requirePermission(identity, 'editorial:read');
          const run = await ctx.validation.latest(articleId, {
            version: query.version ? Number(query.version) : null,
          });
          if (!run) throw err.notFound('editorial validation run');
          return { status: 200, json: run };
        }
        if (section === 'approval' && rest.length === 4 && method === 'POST') {
          const decision = body.decision;
          if (!['APPROVED', 'REJECTED'].includes(decision)) {
            throw err.validation('decision must be APPROVED or REJECTED');
          }
          requirePermission(identity,
            decision === 'APPROVED' ? 'article:approve_publication' : 'article:reject_publication');
          return {
            status: 201,
            json: await ctx.approvals.decide(articleId, {
              decision, actor, role: identity.role, notes: body.notes ?? null,
            }),
          };
        }
        if (section === 'approval' && rest.length === 5 && rest[4] === 'current' && method === 'GET') {
          requirePermission(identity, 'article_approval:read');
          return { status: 200, json: await ctx.approvals.currentApproval(articleId) };
        }
        if (section === 'approvals' && rest.length === 4 && method === 'GET') {
          requirePermission(identity, 'article_approval:read');
          return { status: 200, json: await ctx.approvals.listApprovals(articleId, query) };
        }
        throw err.notFound('route');
      }
      throw err.notFound('route');
    }

    // ---- Research discovery / verification / articles ----
    if (resource === 'research') {
      if (method === 'GET' && id === 'health') {
        requirePermission(identity, 'research:read');
        return { status: 200, json: await ctx.health() };
      }
      if (method === 'POST' && id === 'topics') {
        requirePermission(identity, 'research:write');
        return { status: 201, json: await ctx.repos.topics.create(validateTopic(body)) };
      }
      if (method === 'GET' && id === 'topics') {
        requirePermission(identity, 'research:read');
        return { status: 200, json: await ctx.repos.topics.list() };
      }
      if (method === 'POST' && id === 'registry') {
        requirePermission(identity, 'research:write');
        return { status: 201, json: await ctx.discovery.registerDomain(body, actor) };
      }
      if (method === 'POST' && id === 'sources') {
        requirePermission(identity, 'research:write');
        return { status: 201, json: await ctx.discovery.registerSource(body, actor) };
      }
      if (method === 'POST' && id === 'ingest') {
        requirePermission(identity, 'research:ingest');
        return { status: 200, json: await ctx.discovery.ingestSource(body.source_id, { topicId: body.topic_id, actor }) };
      }
      if (method === 'POST' && id === 'verify') {
        requirePermission(identity, 'research:verify');
        return { status: 200, json: await ctx.verification.verifyStatistic(body.statistic_id, { actor }) };
      }
      if (method === 'POST' && id === 'approve') {
        requirePermission(identity, 'research:approve_statistic');
        return { status: 200, json: await ctx.verification.approveStatistic(body.statistic_id, { actor }) };
      }
      if (method === 'POST' && id === 'reject') {
        requirePermission(identity, 'research:reject_statistic');
        return { status: 200, json: await ctx.verification.rejectStatistic(body.statistic_id, { actor, reason: body.reason }) };
      }
      if (method === 'POST' && id === 'generate-article') {
        requirePermission(identity, 'research:generate_article');
        return { status: 201, json: await ctx.articles.generateArticle(body.topic_id, { actor, slug: body.slug || null }) };
      }
      if (method === 'POST' && id === 'publish-article') {
        requirePermission(identity, 'article:approve_publication');
        // Publish and (optionally) the external publication intent are written
        // in one transaction; no network call is performed here (outbox only).
        return ctx.transaction(async (tx) => {
          const article = await tx.articles.publishArticle(body.article_id, { actor, role: identity.role });
          let brightAi = { attempted: false };
          if (body.push_to_bright_ai) {
            const { event } = await tx.outbox.enqueue({
              event_type: 'brightai.research_article.publish',
              aggregate_type: 'research_article',
              aggregate_id: article.id,
              idempotency_key: `article_publish:${article.id}:v${article.article_version}`,
              payload: {
                article_id: article.id, slug: article.slug,
                canonical_url: article.canonical_url, language: article.language,
                article_version: article.article_version,
              },
              actor,
            });
            brightAi = {
              queued: true, outbox_event_id: event.id,
              idempotency_key: event.idempotency_key,
            };
          }
          return { status: 200, json: { article, bright_ai: brightAi } };
        });
      }
      if (method === 'GET' && id === 'statistics') {
        requirePermission(identity, 'research:read');
        const rows = await ctx.repos.statistics.list();
        const p = pagination(query);
        return { status: 200, json: pageResult(rows.slice(p.offset, p.offset + p.perPage), rows.length, p) };
      }
      throw err.notFound('route');
    }

    // ---- Evidence contract records ----
    if (resource === 'evidence') {
      if (method === 'POST' && !id) {
        requirePermission(identity, 'evidence:create');
        return { status: 201, json: await ctx.repos.evidenceRecords.save(body) };
      }
      if (method === 'GET' && !id) {
        requirePermission(identity, 'evidence:read');
        if (query.related_type || query.related_id) {
          if (!query.related_type || !query.related_id) {
            throw err.validation('related_type and related_id are both required together');
          }
          return {
            status: 200,
            json: await ctx.repos.evidenceRecords.byRelated(query.related_type, query.related_id),
          };
        }
        return { status: 200, json: await ctx.repos.evidenceRecords.list() };
      }
      if (method === 'GET' && id && !action) {
        requirePermission(identity, 'evidence:read');
        const record = await ctx.repos.evidenceRecords.byEvidenceId(id);
        if (!record) throw err.notFound('evidence');
        return { status: 200, json: record };
      }
      throw err.notFound('route');
    }

    // ---- Backlink earning opportunities ----
    if (resource === 'opportunities') {
      if (method === 'POST' && !id) {
        requirePermission(identity, 'opportunity:create');
        return ctx.transaction(async (tx) => {
          const opportunity = await tx.opportunities.create(body, { actor });
          const scoring = await tx.opportunities.scoring.latest(opportunity.id);
          return { status: 201, json: { ...(await tx.opportunities.byId(opportunity.id)), scoring } };
        });
      }
      if (method === 'POST' && id && action === 'score') {
        requirePermission(identity, 'opportunity:score');
        return { status: 200, json: await ctx.opportunities.scoring.score(id, body, { actor }) };
      }
      if (method === 'GET' && id && action === 'scores' && !seg[4]) {
        requirePermission(identity, 'opportunity:scores:read');
        return { status: 200, json: await ctx.opportunities.scoring.history(id, query) };
      }
      if (method === 'GET' && id && action === 'scores' && seg[4] === 'latest') {
        requirePermission(identity, 'opportunity:scores:read');
        return { status: 200, json: await ctx.opportunities.scoring.latest(id) };
      }
      if (method === 'GET' && !id) {
        requirePermission(identity, 'opportunity:read');
        return {
          status: 200,
          json: await ctx.opportunities.list({
            status: query.status || null, type: query.type || null,
            minScore: query.min_score ? Number(query.min_score) : null,
          }),
        };
      }
      if (method === 'POST' && id && action === 'transition') {
        const to = body.to;
        const permission = to === 'approved' ? 'opportunity:approve'
          : to === 'rejected' ? 'opportunity:reject'
            : 'opportunity:update';
        requirePermission(identity, permission);
        return { status: 200, json: await ctx.opportunities.transition(id, to, { actor, reason: body.reason || null }) };
      }
      throw err.notFound('route');
    }

    // ---- Outreach (P09 governed contacts, campaigns, templates, messages) ----
    if (resource === 'outreach') {
      const kind = rest[1];
      const itemId = rest[2];
      const verb = rest[3];

      if (kind === 'readiness' && method === 'GET' && rest.length === 2) {
        requirePermission(identity, 'outreach:read');
        return { status: 200, json: await ctx.outreach.readiness() };
      }

      // Contacts: encrypted at rest; responses carry masked addresses only.
      if (kind === 'contacts') {
        if (method === 'POST' && rest.length === 2) {
          requirePermission(identity, 'outreach:contact:create');
          return { status: 201, json: await ctx.outreach.createContact(body, { actor }) };
        }
        if (method === 'GET' && rest.length === 2) {
          requirePermission(identity, 'outreach:contact:read');
          return {
            status: 200,
            json: await ctx.outreach.listContacts({
              status: query.status || null, domain: query.domain || null,
            }),
          };
        }
        if (method === 'GET' && rest.length === 3) {
          requirePermission(identity, 'outreach:contact:read');
          return { status: 200, json: await ctx.outreach.getContact(itemId) };
        }
        if (['POST', 'PATCH'].includes(method) && rest.length === 4 && verb === 'update') {
          requirePermission(identity, 'outreach:contact:update');
          return { status: 200, json: await ctx.outreach.updateContact(itemId, body, { actor }) };
        }
        throw err.notFound('route');
      }

      if (kind === 'suppressions') {
        if (method === 'POST' && rest.length === 2) {
          requirePermission(identity, 'outreach:suppression:create');
          return { status: 201, json: await ctx.outreach.createSuppression(body, { actor }) };
        }
        if (method === 'GET' && rest.length === 2) {
          requirePermission(identity, 'outreach:suppression:read');
          return {
            status: 200,
            json: await ctx.outreach.listSuppressions({
              scope: query.scope || null, reason: query.reason || null,
            }),
          };
        }
        if (method === 'POST' && rest.length === 3 && itemId === 'check') {
          requirePermission(identity, 'outreach:suppression:read');
          return { status: 200, json: await ctx.outreach.checkSuppression(body) };
        }
        throw err.notFound('route');
      }

      if (kind === 'campaigns') {
        if (method === 'POST' && rest.length === 2) {
          requirePermission(identity, 'outreach:campaign:create');
          return { status: 201, json: await ctx.outreach.createCampaign(body, { actor }) };
        }
        if (method === 'GET' && rest.length === 2) {
          requirePermission(identity, 'outreach:campaign:read');
          return { status: 200, json: await ctx.outreach.listCampaigns() };
        }
        if (method === 'GET' && rest.length === 3) {
          requirePermission(identity, 'outreach:campaign:read');
          const campaign = await ctx.outreach.getCampaign(itemId);
          if (!campaign) throw err.notFound('campaign');
          return { status: 200, json: campaign };
        }
        if (method === 'POST' && rest.length === 4 && ['update', 'status'].includes(verb)) {
          requirePermission(identity, 'outreach:campaign:update');
          const patch = verb === 'status' ? { status: body.status } : body;
          return { status: 200, json: await ctx.outreach.updateCampaign(itemId, patch, { actor }) };
        }
        throw err.notFound('route');
      }

      if (kind === 'templates') {
        if (method === 'POST' && rest.length === 2) {
          requirePermission(identity, 'outreach:template:create');
          return { status: 201, json: await ctx.outreach.createTemplate(body, { actor }) };
        }
        if (method === 'GET' && rest.length === 2) {
          requirePermission(identity, 'outreach:template:read');
          return { status: 200, json: await ctx.outreach.listTemplates() };
        }
        if (method === 'GET' && rest.length === 3) {
          requirePermission(identity, 'outreach:template:read');
          return { status: 200, json: await ctx.outreach.getTemplate(itemId) };
        }
        if (method === 'GET' && rest.length === 4 && verb === 'versions') {
          requirePermission(identity, 'outreach:template:read');
          return { status: 200, json: await ctx.outreach.listTemplateVersions(itemId) };
        }
        if (method === 'POST' && rest.length === 4 && verb === 'versions') {
          requirePermission(identity, 'outreach:template:update');
          return {
            status: 201,
            json: await ctx.outreach.createTemplateVersion(itemId, body, { actor, role: identity.role }),
          };
        }
        if (method === 'POST' && rest.length === 4 && verb === 'status') {
          const permission = body.status === 'approved' ? 'outreach:template:approve' : 'outreach:template:update';
          requirePermission(identity, permission);
          return {
            status: 200,
            json: await ctx.outreach.setTemplateStatus(itemId, body.status, {
              actor, role: identity.role, notes: body.notes || null,
            }),
          };
        }
        throw err.notFound('route');
      }

      if (kind === 'analytics' && method === 'GET' && rest.length === 2) {
        requirePermission(identity, 'outreach:analytics:read');
        return { status: 200, json: await ctx.outreach.analytics() };
      }

      if (kind === 'relationships' && method === 'GET') {
        requirePermission(identity, 'outreach:relationship:read');
        const filters = {
          contactId: query.contact_id || null,
          opportunityId: query.opportunity_id || null,
          campaignId: query.campaign_id || null,
          messageId: query.message_id || null,
          eventType: query.event_type || null,
          limit: query.limit ? Number(query.limit) : 100,
        };
        if (rest.length === 3 && itemId === 'summary') {
          return { status: 200, json: await ctx.outreach.relationshipSummary(filters) };
        }
        if (rest.length === 2) {
          return { status: 200, json: await ctx.outreach.timeline(filters) };
        }
        throw err.notFound('route');
      }

      if (kind === 'messages') {
        if (method === 'POST' && rest.length === 2) {
          requirePermission(identity, 'outreach:draft');
          return {
            status: 201,
            json: await ctx.outreach.draftMessage({
              campaignId: body.campaign_id, opportunityId: body.opportunity_id,
              templateId: body.template_id, templateVersionId: body.template_version_id,
              contactId: body.contact_id, variables: body.variables || {}, to: body.to,
              subject: body.subject, body: body.body, provenance: body.provenance,
              source_type: body.source_type, source_url: body.source_url,
              article_id: body.article_id, metadata: body.metadata,
            }, { actor }),
          };
        }
        if (method === 'GET' && rest.length === 2) {
          requirePermission(identity, 'outreach:read');
          return {
            status: 200,
            json: await ctx.outreach.listMessages({
              status: query.status || null,
              campaignId: query.campaign_id || null,
              contactId: query.contact_id || null,
              opportunityId: query.opportunity_id || null,
            }),
          };
        }
        if (method === 'GET' && rest.length === 3) {
          requirePermission(identity, 'outreach:read');
          const message = await ctx.outreach.byId(itemId);
          if (!message) throw err.notFound('outreach message');
          return { status: 200, json: message };
        }
        if (method === 'GET' && rest.length === 4) {
          if (verb === 'revisions' || verb === 'approvals' || verb === 'invalidations'
            || verb === 'events') {
            requirePermission(identity, verb === 'approvals' || verb === 'invalidations'
              ? 'outreach:approval:read' : 'outreach:delivery:read');
            const message = await ctx.outreach.byId(itemId);
            if (!message) throw err.notFound('outreach message');
            if (verb === 'revisions') return { status: 200, json: await ctx.outreach.revisions(itemId) };
            if (verb === 'approvals') return { status: 200, json: await ctx.outreach.approvals(itemId) };
            if (verb === 'invalidations') {
              return { status: 200, json: await ctx.outreach.approvalInvalidations(itemId) };
            }
            return { status: 200, json: await ctx.outreach.deliveryEvents(itemId) };
          }
          if (verb === 'timeline') {
            requirePermission(identity, 'outreach:relationship:read');
            return { status: 200, json: await ctx.outreach.timeline({ messageId: itemId }) };
          }
          throw err.notFound('route');
        }
        if (method === 'GET' && rest.length === 5 && verb === 'approval' && rest[4] === 'current') {
          requirePermission(identity, 'outreach:approval:read');
          const message = await ctx.outreach.byId(itemId);
          if (!message) throw err.notFound('outreach message');
          const validity = await ctx.outreach.approvalValidity(message, { actor });
          return { status: 200, json: validity };
        }
        if (method === 'POST' && rest.length === 4) {
          if (verb === 'edit') {
            requirePermission(identity, 'outreach:update');
            return { status: 200, json: await ctx.outreach.editMessage(itemId, body, { actor }) };
          }
          if (verb === 'recipient') {
            requirePermission(identity, 'outreach:update');
            return {
              status: 200,
              json: await ctx.outreach.changeRecipient(itemId, body, { actor }),
            };
          }
          if (verb === 'submit') {
            requirePermission(identity, 'outreach:submit');
            return { status: 200, json: await ctx.outreach.submitForApproval(itemId, { actor }) };
          }
          if (verb === 'approve') {
            requirePermission(identity, 'outreach:approve');
            return {
              status: 200,
              json: await ctx.outreach.approveMessage(itemId, {
                actor, role: identity.role, notes: body.notes ?? null,
              }),
            };
          }
          if (verb === 'reject') {
            requirePermission(identity, 'outreach:reject');
            return {
              status: 200,
              json: await ctx.outreach.rejectMessage(itemId, {
                actor, role: identity.role, reason: body.reason ?? null, notes: body.notes ?? null,
              }),
            };
          }
          if (verb === 'invalidate') {
            requirePermission(identity, 'outreach:invalidate');
            return {
              status: 200,
              json: await ctx.outreach.invalidateApproval(itemId, {
                actor, reason: body.reason || 'approval revoked',
                reasonCode: body.reason_code || 'manual_invalidation',
              }),
            };
          }
          if (verb === 'send' || verb === 'queue') {
            requirePermission(identity, 'outreach:send');
            return { status: 202, json: await ctx.outreach.sendMessage(itemId, { actor }) };
          }
          if (verb === 'cancel') {
            requirePermission(identity, 'outreach:update');
            return {
              status: 200,
              json: await ctx.outreach.cancelMessage(itemId, { actor, reason: body.reason || null }),
            };
          }
          if (verb === 'replied') {
            requirePermission(identity, 'outreach:update');
            return { status: 200, json: await ctx.outreach.markReplied(itemId, { actor }) };
          }
          throw err.notFound('route');
        }
        throw err.notFound('route');
      }
      throw err.notFound('route');
    }

    // ---- Backlink monitoring ----
    if (resource === 'backlinks') {
      if (method === 'POST' && !id) {
        requirePermission(identity, 'backlink:register');
        return { status: 201, json: await ctx.monitoring.register(body, { actor }) };
      }
      if (method === 'GET' && !id) {
        requirePermission(identity, 'backlink:read');
        return { status: 200, json: await ctx.monitoring.list({ status: query.status || null }) };
      }
      if (method === 'GET' && id === 'summary') {
        requirePermission(identity, 'backlink:read');
        return { status: 200, json: await ctx.monitoring.summary() };
      }
      if (method === 'POST' && id && action === 'check') {
        requirePermission(identity, 'backlink:check');
        return { status: 200, json: await ctx.monitoring.check(id, { actor }) };
      }
      if (method === 'GET' && id && action === 'history') {
        requirePermission(identity, 'backlink:read');
        return { status: 200, json: await ctx.monitoring.history(id) };
      }
      throw err.notFound('route');
    }

    // ---- Jobs ----
    if (resource === 'jobs') {
      if (method === 'POST' && id === 'enqueue') {
        requirePermission(identity, 'jobs:manage');
        return {
          status: 201,
          json: await ctx.jobs.enqueue(body.type, body.payload || {},
            { idempotencyKey: body.idempotency_key, actor }),
        };
      }
      if (method === 'POST' && id === 'drain') {
        requirePermission(identity, 'jobs:manage');
        const results = await ctx.jobs.drain(ctx.jobHandlers);
        return { status: 200, json: { processed: results.length } };
      }
      if (method === 'GET' && !id) {
        requirePermission(identity, 'jobs:read');
        return { status: 200, json: await ctx.repos.jobs.list() };
      }
      throw err.notFound('route');
    }

    // ---- Transactional outbox (no worker/sending in PHASE 04) ----
    if (resource === 'outbox') {
      if (method === 'POST' && rest[1] === 'events' && rest.length === 2) {
        requirePermission(identity, 'outbox:enqueue');
        const result = await ctx.outbox.enqueue({ ...body, actor });
        return { status: 201, json: result };
      }
      if (method === 'GET' && rest[1] === 'events' && rest.length === 2) {
        requirePermission(identity, 'outbox:read');
        return { status: 200, json: await ctx.outbox.list({ status: query.status || null }) };
      }
      if (method === 'GET' && rest[1] === 'events' && rest[2] && !rest[3]) {
        requirePermission(identity, 'outbox:read');
        const event = await ctx.outbox.byId(rest[2]);
        if (!event) throw err.notFound('outbox event');
        return { status: 200, json: event };
      }
      if (method === 'GET' && rest[1] === 'events' && rest[2] && rest[3] === 'history' && rest.length === 4) {
        requirePermission(identity, 'outbox:read');
        const event = await ctx.outbox.byId(rest[2]);
        if (!event) throw err.notFound('outbox event');
        return { status: 200, json: await ctx.outbox.history(rest[2]) };
      }
      throw err.notFound('route');
    }

    throw err.notFound('route');
  }

  return { handle };
}
