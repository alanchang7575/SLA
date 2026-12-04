'use strict';
const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const config = require('../config.json');
const { build } = require('../build-html');

test('public HTML demo is self-contained, leaks no sign-in settings and runs the ticket flow', async () => {
  const html = build();
  assert.ok(!html.includes(config.initialPassword), 'starting password must not be published');
  assert.ok(!/src="\/|href="\//.test(html), 'no references to server files');

  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.strictEqual(scripts.length, 2);
  scripts.forEach((code) => new vm.Script(code)); // both parse

  const store = new Map();
  const context = { URL, console, localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) } };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(scripts[0], context);

  const call = async (path, body) => {
    const res = await context.fetch(path, body ? { method: 'POST', body: JSON.stringify(body) } : {});
    return { status: res.status, data: await res.json() };
  };
  const { data: created } = await call('/api/tickets', { subject: 'Radar fault', customer: 'Demo', priority: 'P1' });
  const url = `/api/tickets/${created.ticket.id}`;
  assert.strictEqual(created.ticket.sla, 'on_track');
  assert.strictEqual((await call(`${url}/status`, { to: 'Closed' })).status, 409);
  for (const to of ['In Progress', 'Resolved', 'Closed']) assert.strictEqual((await call(`${url}/status`, { to })).status, 200);
  assert.strictEqual((await call(url)).data.audit.length, 4);
  assert.strictEqual((await call('/api/report?days=30')).status, 200);

  context.demoApi.viewAs(2);
  assert.strictEqual((await call('/api/audit')).status, 403);
});
