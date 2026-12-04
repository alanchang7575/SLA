'use strict';
/*
 * Stand-in for the server in the public HTML demo: answers the app's /api calls inside the
 * visitor's browser. Fictional data only, no sign-in, nothing sent anywhere.
 * SLA_CONFIG and slaState are supplied by build-html.js. Rules mirror lib/tickets.js.
 */
window.demoApi = (() => {
  const KEY = 'sla-public-demo-v1';
  const HOUR = 3600_000, MINUTE = 60_000;
  const config = SLA_CONFIG;
  const priorities = Object.keys(config.slaTargetHours);
  const users = [
    { id: 1, name: 'Service Manager', role: 'manager' },
    { id: 2, name: 'Coordinator One', role: 'coordinator' },
    { id: 3, name: 'Coordinator Two', role: 'coordinator' },
    { id: 4, name: 'Coordinator Three', role: 'coordinator' },
  ];
  const TRANSITIONS = { 'Open': ['In Progress'], 'In Progress': ['Resolved'], 'Resolved': ['Closed', 'In Progress'], 'Closed': [] };
  let data;
  let now = () => Date.now();

  class ApiError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }
  const fail = (status, message) => { throw new ApiError(status, message); };

  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(data)); } catch { /* storage blocked: keep in memory */ } };
  const ref = (id) => `RFQ-${String(id).padStart(5, '0')}`;
  const user = (id) => users.find((u) => u.id === Number(id));
  const me = () => user(data.userId);

  function text(value, field, { required = false, max = 200 } = {}) {
    const s = value == null ? '' : String(value).trim();
    if (required && !s) fail(400, `${field} is required`);
    if (s.length > max) fail(400, `${field} is longer than ${max} characters`);
    return s;
  }

  function log(ticketId, actor, action, from, to, note = '') {
    data.audit.push({ id: data.audit.length + 1, ticket_id: ticketId, at: now(), actor_name: actor.name, action, from_value: from, to_value: to, note });
  }

  function present(t) {
    const sla = slaState(t, config.atRiskFraction, now());
    return { ...t, ref: ref(t.id), assignee_name: user(t.assignee_id).name, sla: sla.state, remaining_ms: sla.remainingMs };
  }

  const find = (id) => data.tickets.find((t) => t.id === Number(id)) || fail(404, 'Ticket not found');
  const assertManager = () => { if (me().role !== 'manager') fail(403, 'Manager access required'); };

  function leastLoaded() {
    const load = (u) => data.tickets.filter((t) => t.assignee_id === u.id && t.resolved_at == null).length;
    return users.filter((u) => u.role === 'coordinator').sort((a, b) => load(a) - load(b) || a.id - b.id)[0];
  }

  function create(input, actor) {
    const subject = text(input.subject, 'subject', { required: true });
    const customer = text(input.customer, 'customer', { required: true });
    const priority = input.priority || 'P3';
    if (!priorities.includes(priority)) fail(400, `Unknown priority "${priority}"`);
    const received = input.receivedAt ? Number(input.receivedAt) : now();
    if (!Number.isFinite(received)) fail(400, 'receivedAt is not a valid date');
    if (received > now() + 5 * MINUTE) fail(400, 'receivedAt cannot be in the future');
    const assignee = input.assigneeId ? user(input.assigneeId) : leastLoaded();
    if (!assignee) fail(400, 'Assignee not found');
    const target = Math.round(config.slaTargetHours[priority] * 60);
    const t = {
      id: data.tickets.length + 1, source: input.source || 'email', external_id: input.externalId || null,
      subject, customer, vessel: text(input.vessel, 'vessel'), description: text(input.description, 'description', { max: 10000 }),
      priority, status: 'Open', assignee_id: assignee.id, received_at: received, target_minutes: target,
      due_at: received + target * MINUTE, first_response_at: null, resolved_at: null, closed_at: null,
    };
    data.tickets.push(t);
    log(t.id, actor, 'Created', null, 'Open', `${priority}, assigned to ${assignee.name}; received ${new Date(received).toISOString()}`);
    return present(t);
  }

  function changeStatus(id, to, note, actor) {
    const comment = text(note, 'note', { max: 2000 });
    const t = find(id);
    if (actor.role !== 'manager' && t.assignee_id !== actor.id) fail(403, 'Only the assigned coordinator or a manager can change this ticket');
    if (!TRANSITIONS[t.status].includes(to)) fail(409, `Cannot move from ${t.status} to ${to}`);
    const reopen = t.status === 'Resolved' && to === 'In Progress';
    if (reopen && !comment) fail(400, 'A reason is required to reopen a ticket');
    const from = t.status;
    if (to === 'In Progress') t.first_response_at ??= now();
    t.resolved_at = reopen ? null : to === 'Resolved' ? now() : t.resolved_at;
    t.closed_at = to === 'Closed' ? now() : null;
    t.status = to;
    log(t.id, actor, reopen ? 'Reopened' : 'Status change', from, to, comment);
    return present(t);
  }

  function reassign(id, assigneeId, note) {
    assertManager();
    const t = find(id);
    if (t.resolved_at != null) fail(409, 'Resolved tickets cannot be reassigned');
    const next = user(assigneeId) || fail(400, 'Assignee not found');
    if (next.id === t.assignee_id) fail(409, 'Ticket is already assigned to that person');
    const from = user(t.assignee_id).name;
    t.assignee_id = next.id;
    log(t.id, me(), 'Reassigned', from, next.name, text(note, 'note', { max: 2000 }));
    return present(t);
  }

  function changePriority(id, priority, note) {
    assertManager();
    if (!priorities.includes(priority)) fail(400, `Unknown priority "${priority}"`);
    const reason = text(note, 'A reason', { required: true, max: 2000 });
    const t = find(id);
    if (t.resolved_at != null) fail(409, 'Priority of a resolved ticket cannot be changed');
    if (priority === t.priority) fail(409, 'Ticket already has that priority');
    const from = t.priority;
    t.priority = priority;
    t.target_minutes = Math.round(config.slaTargetHours[priority] * 60);
    t.due_at = t.received_at + t.target_minutes * MINUTE;
    log(t.id, me(), 'Priority change', from, priority, reason);
    return present(t);
  }

  function report(days) {
    const since = now() - days * 24 * HOUR;
    const tickets = data.tickets.filter((t) => t.resolved_at == null || t.resolved_at >= since).map(present);
    const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
    function summarise(list) {
      const count = (s) => list.filter((t) => t.sla === s).length;
      const done = list.filter((t) => t.resolved_at != null);
      const met = count('met'), missed = count('missed'), breached = count('breached');
      const counted = met + missed + breached;
      return {
        open: list.length - done.length, atRisk: count('at_risk'), breached, resolved: done.length, met, missed,
        compliance: counted ? met / counted : null,
        avgResponseMs: mean(list.filter((t) => t.first_response_at != null).map((t) => t.first_response_at - t.received_at)),
        avgResolutionMs: mean(done.map((t) => t.resolved_at - t.received_at)),
      };
    }
    const staff = users.filter((u) => u.role === 'coordinator' || tickets.some((t) => t.assignee_id === u.id));
    return {
      days,
      overall: summarise(tickets),
      byStaff: staff.map((u) => ({ id: u.id, name: u.name, ...summarise(tickets.filter((t) => t.assignee_id === u.id)) })),
      byPriority: priorities.map((p) => ({ priority: p, ...summarise(tickets.filter((t) => t.priority === p)) })),
    };
  }

  const auditEntries = () => data.audit.map((a) => ({ ...a, ref: ref(a.ticket_id) })).reverse();

  function csv() {
    assertManager();
    const cell = (value) => {
      let s = value == null ? '' : String(value);
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheet formula injection
      return `"${s.replaceAll('"', '""')}"`;
    };
    const rows = auditEntries().reverse().map((a) => [a.ref, new Date(a.at).toISOString(), a.actor_name, a.action, a.from_value, a.to_value, a.note]);
    return `﻿${[['Ticket', 'Timestamp (UTC)', 'Agent', 'Action', 'From', 'To', 'Note'], ...rows].map((r) => r.map(cell).join(',')).join('\r\n')}`;
  }

  function seed() {
    data = { userId: 1, tickets: [], audit: [] };
    const real = Date.now();
    // [subject, vessel, priority, source, coordinator id, received h ago, response after h, resolved after h, closed]
    const rows = [
      ['Gyro compass failure - attendance at anchorage', 'MV Sample Aurora', 'P1', 'email', 2, 5.5, 0.5, null],
      ['X-band radar magnetron fault', 'MV Sample Borealis', 'P1', 'zendesk', 3, 3.4, 0.3, null],
      ['ECDIS will not boot before departure', 'MV Sample Cygnus', 'P1', 'zendesk', 4, 1, null, null],
      ['VDR annual performance test', 'MV Sample Draco', 'P2', 'd365', 2, 20, 2, null],
      ['AIS transponder inspection', 'MV Sample Eridanus', 'P2', 'email', 3, 6, null, null],
      ['Echo sounder transducer quotation', 'MV Sample Fornax', 'P3', 'd365', 4, 51, 6, null],
      ['GMDSS shore-based maintenance renewal', 'MV Sample Gemini', 'P3', 'email', 2, 10, null, null],
      ['Speed log calibration', 'MV Sample Hydra', 'P4', 'd365', 3, 58, 20, null],
      ['BNWAS spare parts quotation', 'MV Sample Indus', 'P4', 'email', 4, 8, null, null],
      ['Autopilot fault diagnosis', 'MV Sample Lyra', 'P1', 'zendesk', 2, 30, 0.4, 3, true],
      ['S-band radar annual service', 'MV Sample Mensa', 'P2', 'd365', 2, 100, 3, 18, true],
      ['EPIRB battery replacement', 'MV Sample Norma', 'P3', 'email', 2, 150, 5, 30, false],
      ['VHF radio repair', 'MV Sample Orion', 'P2', 'zendesk', 3, 90, 12, 31, true],
      ['LRIT conformance test', 'MV Sample Pavo', 'P3', 'd365', 3, 200, 8, 40, true],
      ['NAVTEX receiver replacement', 'MV Sample Pyxis', 'P4', 'email', 3, 170, 24, 60, true],
      ['SART replacement quotation', 'MV Sample Sagitta', 'P1', 'email', 4, 75, 2, 7, true],
      ['Anemometer sensor replacement', 'MV Sample Taurus', 'P4', 'd365', 4, 240, 40, 88, true],
      ['GPS antenna replacement', 'MV Sample Vela', 'P3', 'zendesk', 4, 120, 4, 22, false],
    ];
    rows.sort((a, b) => b[5] - a[5]);
    rows.forEach(([subject, vessel, priority, source, who, ago, respond, resolve, closed], i) => {
      const received = real - ago * HOUR;
      now = () => received;
      const { id } = create({ source, externalId: `DEMO-${i + 1}`, subject, vessel, priority, customer: `Demo Shipping ${'ABC'[i % 3]}`, assigneeId: who, receivedAt: received },
        { name: source === 'email' ? 'Email intake (demo)' : `${source} (demo)` });
      if (respond != null) { now = () => received + respond * HOUR; changeStatus(id, 'In Progress', '', user(who)); }
      if (resolve != null) {
        now = () => received + resolve * HOUR;
        changeStatus(id, 'Resolved', 'Quotation sent to customer', user(who));
        if (closed) { now = () => received + (resolve + 0.5) * HOUR; changeStatus(id, 'Closed', '', user(who)); }
      }
    });
    now = () => Date.now();
    save();
  }

  function route(method, path, body) {
    const url = new URL(path, 'http://demo.invalid');
    const key = `${method} ${url.pathname}`;
    if (key === 'GET /api/me') {
      return { user: me(), demo: true, transitions: TRANSITIONS, staff: [...users].sort((a, b) => a.name.localeCompare(b.name)), config };
    }
    if (key === 'GET /api/tickets') {
      const finished = url.searchParams.get('view') === 'finished';
      const list = data.tickets
        .filter((t) => (t.resolved_at != null) === finished && (url.searchParams.get('scope') !== 'mine' || t.assignee_id === me().id))
        .sort(finished ? (a, b) => b.resolved_at - a.resolved_at : (a, b) => a.due_at - b.due_at || a.id - b.id);
      return { tickets: list.map(present), serverNow: now() };
    }
    if (key === 'POST /api/tickets') {
      if (me().role !== 'manager' && body.assigneeId && Number(body.assigneeId) !== me().id) fail(403, 'Only a manager can assign to someone else');
      return { ticket: create({ ...body, source: 'email', externalId: null }, me()), created: true };
    }
    const m = /^\/api\/tickets\/(\d+)(?:\/(status|assign|priority))?$/.exec(url.pathname);
    if (m) {
      const id = Number(m[1]);
      if (method === 'GET' && !m[2]) return { ticket: present(find(id)), audit: data.audit.filter((a) => a.ticket_id === id) };
      if (method === 'POST' && m[2]) {
        return { ticket: m[2] === 'status' ? changeStatus(id, body.to, body.note, me())
          : m[2] === 'assign' ? reassign(id, body.assigneeId, body.note) : changePriority(id, body.priority, body.note) };
      }
    }
    if (key === 'GET /api/report') {
      assertManager();
      return report(Math.min(365, Math.max(1, Number(url.searchParams.get('days')) || 30)));
    }
    if (key === 'GET /api/audit') { assertManager(); return { entries: auditEntries().slice(0, 300) }; }
    return fail(404, 'Not found');
  }

  try { data = JSON.parse(localStorage.getItem(KEY)); } catch { data = null; }
  if (!data?.tickets) seed();

  window.fetch = async (path, options = {}) => {
    const method = options.method || 'GET';
    try {
      const result = route(method, path, options.body ? JSON.parse(options.body) : {});
      if (method === 'POST') save();
      return { ok: true, status: 200, json: async () => result };
    } catch (err) {
      if (!(err instanceof ApiError)) console.error(err);
      return { ok: false, status: err.status || 500, json: async () => ({ error: err.message }) };
    }
  };

  return {
    users,
    csv,
    viewAs(id) { data.userId = Number(id); save(); },
    reset() { seed(); },
  };
})();
