// P09 outreach analytics derived from durable tenant-scoped records. No
// fabricated benchmarks or external provider metrics are included.
function groupMap(groups, key) {
  const out = {};
  for (const row of groups) {
    const name = row[key] ?? 'unknown';
    out[name] = (out[name] || 0) + row.count;
  }
  return out;
}

function rate(numerator, denominator) {
  if (!denominator) return null;
  return Number((numerator / denominator).toFixed(6));
}

export function createOutreachAnalytics({ store }) {
  async function snapshot() {
    const [
      contactGroups, suppressionGroups, suppressionReasonGroups, campaignGroups,
      messageGroups, deliveryGroups, approvalInvalidations, outboxGroups,
    ] = await Promise.all([
      store.countGroups('outreach_contacts', { columns: ['status'] }),
      store.countGroups('outreach_suppressions', { columns: ['scope'] }),
      store.countGroups('outreach_suppressions', { columns: ['reason'] }),
      store.countGroups('outreach_campaigns', { columns: ['status'] }),
      store.countGroups('outreach_messages', { columns: ['status'] }),
      store.countGroups('outreach_delivery_events', { columns: ['event_type'] }),
      store.count('outreach_message_approval_invalidations'),
      store.countGroups('outbox_events', {
        columns: ['status'], where: [['event_type', 'eq', 'outreach.email.send']],
      }),
    ]);
    const messagesByStatus = groupMap(messageGroups, 'status');
    const deliveryByType = groupMap(deliveryGroups, 'event_type');
    const sentStatuses = ['sent', 'delivered', 'replied', 'bounced', 'complained', 'unsubscribed'];
    const sent = sentStatuses.reduce((sum, key) => sum + (messagesByStatus[key] || 0), 0);
    const delivered = (messagesByStatus.delivered || 0) + (messagesByStatus.replied || 0);
    const replied = messagesByStatus.replied || 0;
    const bounced = messagesByStatus.bounced || 0;
    const complained = messagesByStatus.complained || 0;
    const unsubscribed = messagesByStatus.unsubscribed || 0;
    const suppressionsByScope = groupMap(suppressionGroups, 'scope');
    const contactsByStatus = groupMap(contactGroups, 'status');
    const contactsTotal = Object.values(contactsByStatus).reduce((a, b) => a + b, 0);
    const suppressionsTotal = Object.values(suppressionsByScope).reduce((a, b) => a + b, 0);
    return {
      generated_at: new Date().toISOString(),
      contacts: {
        total: contactsTotal,
        by_status: contactsByStatus,
        active: contactsByStatus.active || 0,
        unsubscribed: contactsByStatus.unsubscribed || 0,
        bounced: contactsByStatus.bounced || 0,
      },
      suppressions: {
        total: suppressionsTotal,
        by_scope: suppressionsByScope,
        by_reason: groupMap(suppressionReasonGroups, 'reason'),
      },
      campaigns: {
        total: campaignGroups.reduce((sum, g) => sum + g.count, 0),
        by_status: groupMap(campaignGroups, 'status'),
      },
      messages: {
        total: messageGroups.reduce((sum, g) => sum + g.count, 0),
        by_status: messagesByStatus,
        sent,
        delivered,
        replied,
        bounced,
        complained,
        unsubscribed,
        failed: messagesByStatus.failed || 0,
        delivery_unknown: messagesByStatus.delivery_unknown || 0,
        suppressed: messagesByStatus.suppressed || 0,
        approval_invalidated: messagesByStatus.approval_invalidated || 0,
      },
      delivery_events: {
        total: deliveryGroups.reduce((sum, g) => sum + g.count, 0),
        by_type: deliveryByType,
      },
      approvals: {
        invalidations: approvalInvalidations,
      },
      outbox: {
        by_status: groupMap(outboxGroups, 'status'),
      },
      rates: {
        reply_rate: rate(replied, sent),
        bounce_rate: rate(bounced, sent),
        complaint_rate: rate(complained, sent),
        unsubscribe_rate: rate(unsubscribed, sent),
        delivery_unknown_rate: rate(messagesByStatus.delivery_unknown || 0, sent + (messagesByStatus.delivery_unknown || 0)),
      },
    };
  }
  return { snapshot };
}
