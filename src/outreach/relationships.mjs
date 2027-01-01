// P09 relationship history: tenant-scoped append-only timeline spanning
// contacts, opportunities, campaigns, messages and verified backlinks.
import { err } from '../core/errors.mjs';

export function createRelationshipService({
  store, now = () => new Date(), audit = async () => {},
}) {
  async function record(input, { actor = 'system' } = {}) {
    const refs = {
      contact_id: input?.contact_id || null,
      opportunity_id: input?.opportunity_id || null,
      campaign_id: input?.campaign_id || null,
      message_id: input?.message_id || null,
      backlink_id: input?.backlink_id || null,
    };
    if (!Object.values(refs).some(Boolean)) {
      throw err.validation('relationship event requires at least one entity reference');
    }
    const eventType = typeof input?.event_type === 'string' ? input.event_type.trim() : '';
    if (!eventType || eventType.length > 120) {
      throw err.validation('relationship event_type is required');
    }
    const occurredAt = input?.occurred_at && Number.isFinite(Date.parse(input.occurred_at))
      ? new Date(input.occurred_at).toISOString() : now().toISOString();
    const row = await store.insert('outreach_relationship_events', {
      ...refs,
      event_type: eventType,
      actor: typeof actor === 'string' && actor.trim() ? actor.trim().slice(0, 200) : 'system',
      occurred_at: occurredAt,
      metadata: input?.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
        ? input.metadata : {},
    });
    await audit('outreach_relationship', row.id, eventType, actor, 'ok', {
      contact_id: refs.contact_id,
      opportunity_id: refs.opportunity_id,
      message_id: refs.message_id,
    });
    return row;
  }

  function filters(input = {}) {
    const where = [];
    if (input.contactId || input.contact_id) where.push(['contact_id', 'eq', input.contactId || input.contact_id]);
    if (input.opportunityId || input.opportunity_id) {
      where.push(['opportunity_id', 'eq', input.opportunityId || input.opportunity_id]);
    }
    if (input.campaignId || input.campaign_id) where.push(['campaign_id', 'eq', input.campaignId || input.campaign_id]);
    if (input.messageId || input.message_id) where.push(['message_id', 'eq', input.messageId || input.message_id]);
    if (input.backlinkId || input.backlink_id) where.push(['backlink_id', 'eq', input.backlinkId || input.backlink_id]);
    if (input.eventType || input.event_type) where.push(['event_type', 'eq', input.eventType || input.event_type]);
    return where;
  }

  async function timeline(input = {}) {
    const limit = Math.min(500, Math.max(1, Number(input.limit) || 100));
    return store.select('outreach_relationship_events', {
      where: filters(input),
      orderBy: [['occurred_at', 'desc'], ['created_at', 'desc']],
      limit,
    });
  }

  async function summary(input = {}) {
    const events = await timeline({ ...input, limit: 500 });
    const counts = {};
    for (const event of events) counts[event.event_type] = (counts[event.event_type] || 0) + 1;
    const last = events[0] || null;
    return {
      ...(input.contactId || input.contact_id ? { contact_id: input.contactId || input.contact_id } : {}),
      ...(input.opportunityId || input.opportunity_id ? { opportunity_id: input.opportunityId || input.opportunity_id } : {}),
      event_count: events.length,
      events_by_type: counts,
      last_event_at: last?.occurred_at || null,
      last_event: last,
      replied: (counts.replied || 0) > 0,
      unsubscribed: (counts.unsubscribed || 0) > 0,
    };
  }

  return { record, timeline, summary };
}
