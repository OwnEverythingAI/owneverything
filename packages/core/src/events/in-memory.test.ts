import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryEventBus } from './in-memory.ts';

test('delivers published events to subscribers of exact and wildcard patterns', async () => {
  const bus = new InMemoryEventBus();
  const seen: string[] = [];
  const wild: string[] = [];
  const prefix: string[] = [];
  bus.subscribe('crm.deal.won', async (e) => void seen.push(e.id));
  bus.subscribe('crm.deal.lost', async (e) => void seen.push('lost:' + e.id));
  const subAll = bus.subscribe('*', async (e) => void wild.push(e.type));
  bus.subscribe('crm.*', async (e) => void prefix.push(e.id));

  await bus.publish({
    id: 'evt-1',
    type: 'crm.deal.won',
    organizationId: 'org-1',
    occurredAt: new Date().toISOString(),
    actor: { kind: 'user', id: 'u-1' },
    aggregateId: 'deal-1',
    payload: { dealId: 'deal-1' },
  });
  await bus.publish({
    id: 'evt-2',
    type: 'support.ticket.created',
    organizationId: 'org-1',
    occurredAt: new Date().toISOString(),
    actor: { kind: 'user', id: 'u-1' },
    aggregateId: 'ticket-1',
    payload: {},
  });
  subAll.unsubscribe();
  await bus.publish({
    id: 'evt-3',
    type: 'crm.contact.created',
    organizationId: 'org-1',
    occurredAt: new Date().toISOString(),
    actor: { kind: 'user', id: 'u-1' },
    aggregateId: 'contact-1',
    payload: {},
  });

  assert.deepEqual(seen, ['evt-1']);
  assert.deepEqual(wild, ['crm.deal.won', 'support.ticket.created']);
  assert.deepEqual(prefix, ['evt-1', 'evt-3']);
});
