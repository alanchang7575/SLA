'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../config.json');
const { openDb } = require('../lib/db');
const { createService } = require('../lib/tickets');
const { createApp } = require('../lib/app');
const { seedDemo } = require('../lib/demo');
const { HOUR } = require('../lib/sla');

function setup() {
  const db = openDb(':memory:', config);
  let now = Date.parse('2026-12-01T00:00:00Z');
  const service = createService(db, config, () => now);
  const user = (n) => db.prepare('SELECT id, name, role FROM users WHERE username = ?').get(n);
  const make = (extra = {}) => service.create(
    { subject: 'Radar fault', customer: 'Test', priority: 'P1', assigneeUsername: 'coord1', ...extra },
    user('manager')).ticket;
  return { db, service, user, make, advance: (hours) => { now += hours * HOUR; } };
}

test('SLA moves from on track to at risk to breached', () => {
  const { service, make, advance } = setup();
  const t = make();
  assert.equal(t.due_at - t.received_at, 4 * HOUR);
  const sla = () => service.detail(t.id).ticket.sla;
  assert.equal(sla(), 'on_track');
  advance(3);
  assert.equal(sla(), 'at_risk');
  advance(1);
  assert.equal(sla(), 'at_risk'); // exactly at the deadline is not yet a breach
  advance(0.01);
  assert.equal(sla(), 'breached');
});

test('queue is sorted by time remaining before breach', () => {
  const { service, make, advance } = setup();
  const low = make({ priority: 'P4' });
  const critical = make({ priority: 'P1' });
  const normal = make({ priority: 'P3' });
  assert.deepEqual(service.queue().map((t) => t.id), [critical.id, normal.id, low.id]);
  advance(100);
  assert.deepEqual(service.queue().map((t) => t.id), [critical.id, normal.id, low.id]);
});

test('every status change is audited with time and agent', () => {
  const { service, user, make, advance } = setup();
  const t = make();
  const agent = user('coord1');
  advance(1); service.changeStatus(t.id, 'In Progress', '', agent);
  advance(1); service.changeStatus(t.id, 'Resolved', 'Q-100 sent', agent);
  advance(1); service.changeStatus(t.id, 'Closed', '', agent);
  const { ticket, audit } = service.detail(t.id);
  assert.equal(ticket.sla, 'met');
  assert.deepEqual(audit.map((a) => a.to_value), ['Open', 'In Progress', 'Resolved', 'Closed']);
  assert.deepEqual(audit.map((a) => a.actor_name), ['Service Manager', agent.name, agent.name, agent.name]);
  assert.deepEqual(audit.map((a) => (a.at - t.received_at) / HOUR), [0, 1, 2, 3]);
});

test('audit rows cannot be edited or deleted', () => {
  const { db, make } = setup();
  make();
  assert.throws(() => db.exec("UPDATE audit SET actor_name = 'x'"), /append-only/);
  assert.throws(() => db.exec('DELETE FROM audit'), /append-only/);
});

test('invalid transitions and permissions are rejected', () => {
  const { service, user, make } = setup();
  const t = make();
  assert.throws(() => service.changeStatus(t.id, 'Closed', '', user('coord1')), /Cannot move/);
  assert.throws(() => service.changeStatus(t.id, 'In Progress', '', user('coord2')), /assigned coordinator/);
  assert.throws(() => service.reassign(t.id, user('coord2').id, '', user('coord1')), /Manager/);
  assert.throws(() => service.changePriority(t.id, 'P4', '', user('manager')), /reason/);
});

test('reopening needs a reason and cannot erase a breach', () => {
  const { service, user, make, advance } = setup();
  const t = make();
  const agent = user('coord1');
  service.changeStatus(t.id, 'In Progress', '', agent);
  advance(5);
  service.changeStatus(t.id, 'Resolved', '', agent);
  assert.throws(() => service.changeStatus(t.id, 'In Progress', '', agent), /reason/);
  service.changeStatus(t.id, 'In Progress', 'Customer queried quote', agent);
  assert.equal(service.detail(t.id).ticket.sla, 'breached');
  service.changeStatus(t.id, 'Resolved', '', agent);
  assert.equal(service.detail(t.id).ticket.sla, 'missed');
});

test('report measures compliance per staff member', () => {
  const { service, user, make, advance } = setup();
  const agent = user('coord1');
  const good = make();
  make(); // left to breach
  service.changeStatus(good.id, 'In Progress', '', agent);
  advance(1);
  service.changeStatus(good.id, 'Resolved', '', agent);
  advance(10);
  const row = service.report(30).byStaff.find((s) => s.id === agent.id);
  assert.equal(row.met, 1);
  assert.equal(row.breached, 1);
  assert.equal(row.compliance, 0.5);
});

test('tickets are auto-assigned to the lightest workload and not duplicated', () => {
  const { service, user } = setup();
  const input = { source: 'zendesk', externalId: 'Z-1', subject: 's', customer: 'c', priority: 'urgent' };
  const first = service.create(input, { name: 'zendesk integration' });
  const again = service.create(input, { name: 'zendesk integration' });
  assert.equal(first.ticket.priority, 'P1');
  assert.equal(again.created, false);
  assert.equal(again.ticket.id, first.ticket.id);
  const second = service.create({ ...input, externalId: 'Z-2' }, { name: 'zendesk integration' });
  assert.notEqual(second.ticket.assignee_id, first.ticket.assignee_id);
  assert.equal(first.ticket.assignee_id, user('coord1').id);
});

test('HTTP: sign-in, intake key, manager-only report, CSV safety', async (t) => {
  const db = openDb(':memory:', config);
  seedDemo(db, config);
  const server = createApp({ db, config, intakeKey: 'test-key' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, headers = {}) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const signIn = async (username) => {
    const res = await post('/api/login', { username, password: config.initialPassword });
    assert.equal(res.status, 200);
    return res.headers.get('set-cookie').split(';')[0];
  };

  assert.equal((await fetch(`${base}/api/tickets`)).status, 401);
  const rfq = { source: 'd365', externalId: 'CASE-9', subject: '=HYPERLINK("x")', customer: 'c', priority: 'P2' };
  assert.equal((await post('/api/intake', rfq)).status, 401);
  assert.equal((await post('/api/intake', rfq, { 'X-API-Key': 'test-key' })).status, 201);
  assert.equal((await post('/api/intake', rfq, { 'X-API-Key': 'test-key' })).status, 200);

  const coord = await signIn('coord1');
  assert.equal((await fetch(`${base}/api/report`, { headers: { cookie: coord } })).status, 403);
  const boss = await signIn('manager');
  const report = await (await fetch(`${base}/api/report?days=30`, { headers: { cookie: boss } })).json();
  assert.equal(report.byStaff.length, 3);

  const created = await (await post('/api/tickets', { subject: '=1+1', customer: 'c' }, { cookie: boss })).json();
  await post(`/api/tickets/${created.ticket.id}/status`, { to: 'In Progress', note: '=cmd' }, { cookie: boss });
  const csv = await (await fetch(`${base}/api/audit.csv`, { headers: { cookie: boss } })).text();
  assert.match(csv, /"'=cmd"/);
});
