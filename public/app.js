'use strict';
const root = document.getElementById('root');
const dialog = document.getElementById('dialog');
const state = { me: null, page: 'queue', scope: null, assignee: '', priority: '', days: 30, tickets: [], skew: 0 };

const SLA_LABEL = { on_track: 'On track', at_risk: 'At risk', breached: 'Breached', met: 'Met SLA', missed: 'Missed SLA' };
const SOURCE_LABEL = { email: 'Email', zendesk: 'Zendesk', d365: 'Dynamics 365' };

/** Build a DOM element. Text is always inserted as text, never as HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  if (tag === 'select' && props.value != null) el.value = props.value;
  return el;
}

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') { state.me = null; dialog.close(); showLogin(); }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function toast(message) {
  const el = h('div', {}, message);
  document.getElementById('toast').replaceChildren(el);
  setTimeout(() => el.remove(), 4000);
}

const when = (ms) => new Date(ms).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

function duration(ms) {
  if (ms == null) return '–';
  const mins = Math.floor(Math.abs(ms) / 60000);
  const d = Math.floor(mins / 1440), hr = Math.floor((mins % 1440) / 60), m = mins % 60;
  return d ? `${d}d ${hr}h` : hr ? `${hr}h ${m}m` : `${m}m`;
}

const percent = (x) => (x == null ? '–' : `${Math.round(x * 100)}%`);
const badge = (sla) => h('span', { class: `badge ${sla}` }, SLA_LABEL[sla]);
const tile = (value, label, cls = '') => h('div', { class: `tile ${cls}` }, h('b', {}, String(value)), h('span', {}, label));

function table(headers, rows, empty) {
  // On narrow screens each row becomes a card, and these labels replace the column headings.
  for (const row of rows) [...row.cells].forEach((cell, i) => cell.setAttribute('data-label', headers[i]));
  return h('div', { class: 'table-wrap' }, rows.length
    ? h('table', {}, h('thead', {}, h('tr', {}, headers.map((x) => h('th', {}, x)))), h('tbody', {}, rows))
    : h('div', { class: 'empty' }, empty));
}

/* ---------- live SLA clock ---------- */
function liveSla(t) {
  if (t.resolved_at != null) return { sla: t.sla, remaining: t.remaining_ms };
  const remaining = t.due_at - (Date.now() + state.skew);
  const sla = remaining < 0 ? 'breached'
    : remaining <= t.target_minutes * 60000 * state.me.config.atRiskFraction ? 'at_risk' : 'on_track';
  return { sla, remaining };
}

function remainingText(t) {
  const { remaining } = liveSla(t);
  if (t.resolved_at != null) return remaining >= 0 ? `${duration(remaining)} to spare` : `${duration(remaining)} late`;
  return remaining < 0 ? `Overdue by ${duration(remaining)}` : `${duration(remaining)} left`;
}

/* ---------- screens ---------- */
function showLogin() {
  const error = h('div', { class: 'error', role: 'alert' });
  const username = h('input', { id: 'u', autocomplete: 'username', required: true });
  const password = h('input', { id: 'p', type: 'password', autocomplete: 'current-password', required: true });
  root.replaceChildren(h('form', {
    class: 'login',
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        await api('/api/login', { username: username.value, password: password.value });
        await start();
      } catch (err) { error.textContent = err.message; }
    },
  },
  h('h1', {}, 'RFQ SLA Monitor'),
  h('label', { for: 'u' }, 'Username'), username,
  h('label', { for: 'p' }, 'Password'), password,
  error,
  h('div', { class: 'actions' }, h('button', { class: 'primary' }, 'Sign in'))));
}

async function start() {
  state.me = await api('/api/me');
  const isManager = state.me.user.role === 'manager';
  state.scope = isManager ? 'all' : 'mine';
  state.page = 'queue';
  state.assignee = '';
  state.priority = '';
  await render();
}

function shell(content) {
  const { user, demo } = state.me;
  const pages = [['queue', 'SLA queue'], ['finished', 'Resolved & closed']];
  if (user.role === 'manager') pages.push(['report', 'Service level'], ['audit', 'Audit log']);
  root.replaceChildren(
    h('header', {},
      h('h1', {}, 'RFQ SLA Monitor'),
      h('nav', {}, pages.map(([key, label]) => h('button', {
        'aria-current': state.page === key ? 'page' : null,
        onclick: () => { state.page = key; render(); },
      }, label))),
      h('span', { class: 'spacer' }),
      h('span', {}, `${user.name} (${user.role})`),
      h('button', { onclick: passwordDialog }, 'Password'),
      h('button', { onclick: async () => { await api('/api/logout', {}); state.me = null; showLogin(); } }, 'Sign out')),
    demo ? h('div', { class: 'banner' }, 'Demo mode: all tickets shown are fictional sample data') : '',
    h('main', {}, content));
}

let renderCount = 0;
async function render() {
  const mine = ++renderCount;
  try {
    const views = { queue: ticketsView, finished: ticketsView, report: reportView, audit: auditView };
    const content = await views[state.page]();
    if (mine === renderCount && state.me) shell(content);
  } catch (err) { if (state.me) toast(err.message); }
}

async function ticketsView() {
  const finished = state.page === 'finished';
  const data = await api(`/api/tickets?scope=${state.scope}&view=${finished ? 'finished' : 'queue'}`);
  state.skew = data.serverNow - Date.now();
  const { staff, config, user } = state.me;
  const list = data.tickets.filter((t) =>
    (!state.assignee || String(t.assignee_id) === state.assignee) && (!state.priority || t.priority === state.priority));
  const count = (s) => list.filter((t) => liveSla(t).sla === s).length;

  const select = (value, options, onchange, label) => h('select', {
    value, 'aria-label': label, onchange: (e) => { onchange(e.target.value); render(); },
  }, options.map(([v, text]) => h('option', { value: v }, text)));

  const toolbar = h('div', { class: 'toolbar' },
    select(state.scope, [['mine', 'My tickets'], ['all', 'All tickets']], (v) => { state.scope = v; state.assignee = ''; }, 'Ticket scope'),
    state.scope === 'all' ? select(state.assignee, [['', 'All staff'], ...staff.map((s) => [String(s.id), s.name])], (v) => { state.assignee = v; }, 'Staff member') : '',
    select(state.priority, [['', 'All priorities'], ...Object.keys(config.slaTargetHours).map((p) => [p, `${p} ${config.priorityLabels[p] || ''}`])], (v) => { state.priority = v; }, 'Priority'),
    h('span', { class: 'muted' }, `Targets: ${Object.entries(config.slaTargetHours).map(([p, hrs]) => `${p} ${hrs}h`).join(' · ')}`),
    h('span', { class: 'spacer' }),
    h('button', { class: 'primary', onclick: newTicketDialog }, 'Log email RFQ'));

  const tiles = finished
    ? h('div', { class: 'tiles' }, tile(list.length, 'Finished tickets shown'), tile(count('met'), 'Met SLA', 'on_track'), tile(count('missed'), 'Missed SLA', 'breached'))
    : h('div', { class: 'tiles' }, tile(list.length, user.role === 'manager' || state.scope === 'all' ? 'Unresolved tickets' : 'My unresolved tickets'),
      tile(count('breached'), 'Breached', 'breached'), tile(count('at_risk'), 'At risk', 'at_risk'), tile(count('on_track'), 'On track', 'on_track'));

  const rows = list.map((t) => {
    const { sla } = liveSla(t);
    return h('tr', { class: `clickable ${sla}`, onclick: () => ticketDialog(t.id) },
      h('td', {}, h('button', { class: 'link' }, t.ref), h('div', { class: 'muted' }, SOURCE_LABEL[t.source])),
      h('td', {}, t.subject, h('div', { class: 'muted' }, [t.customer, t.vessel].filter(Boolean).join(' · '))),
      h('td', {}, t.priority),
      h('td', {}, t.assignee_name),
      h('td', {}, t.status),
      h('td', {}, badge(sla), h('div', {}, remainingText(t))),
      h('td', {}, when(finished ? t.resolved_at : t.due_at)));
  });

  return [toolbar, tiles, table(
    ['Ticket', 'RFQ', 'Priority', 'Assigned to', 'Status', finished ? 'SLA result' : 'Time to breach', finished ? 'Resolved at' : 'SLA deadline'],
    rows, finished ? 'No resolved tickets yet.' : 'Nothing waiting. The queue is clear.')];
}

async function reportView() {
  const r = await api(`/api/report?days=${state.days}`);
  const o = r.overall;
  const columns = ['Unresolved', 'At risk', 'Breached (open)', 'Resolved', 'Met', 'Missed', 'SLA compliance', 'Avg response', 'Avg resolution'];
  const cells = (x) => [
    ...[x.open, x.atRisk, x.breached, x.resolved, x.met, x.missed].map((v) => h('td', {}, String(v))),
    h('td', {}, h('b', {}, percent(x.compliance)), x.compliance == null ? '' : meter(x.compliance)),
    h('td', {}, duration(x.avgResponseMs)),
    h('td', {}, duration(x.avgResolutionMs)),
  ];
  const meter = (value) => {
    const bar = h('i');
    bar.style.width = `${Math.round(value * 100)}%`;
    return h('div', { class: 'meter' }, bar);
  };
  return [
    h('div', { class: 'toolbar' },
      h('select', { value: String(state.days), 'aria-label': 'Period', onchange: (e) => { state.days = Number(e.target.value); render(); } },
        [7, 30, 90, 365].map((d) => h('option', { value: String(d) }, `Last ${d} days`)))),
    h('div', { class: 'tiles' },
      tile(percent(o.compliance), 'SLA compliance'),
      tile(o.breached, 'Breached and still open', 'breached'),
      tile(o.atRisk, 'At risk now', 'at_risk'),
      tile(duration(o.avgResponseMs), 'Average first response'),
      tile(duration(o.avgResolutionMs), 'Average resolution')),
    h('h2', {}, 'By staff member'),
    table(['Staff', ...columns], r.byStaff.map((s) => h('tr', {}, h('td', {}, s.name), cells(s))), 'No staff.'),
    h('h2', {}, 'By priority'),
    table(['Priority', ...columns], r.byPriority.map((p) => h('tr', {}, h('td', {}, p.priority), cells(p))), 'No data.'),
    h('p', { class: 'muted' }, 'Compliance = tickets resolved within target ÷ (tickets resolved in the period + open tickets already breached). Each ticket counts for its current assignee. Response = time until first moved to In Progress. Open, at-risk and breached counts are as of now.'),
  ];
}

const change = (a) => (a.from_value ? `${a.from_value} → ${a.to_value}` : a.to_value);

async function auditView() {
  const { entries } = await api('/api/audit');
  return [
    h('div', { class: 'toolbar' },
      h('span', { class: 'muted' }, 'Latest 300 entries, newest first. The CSV holds the full log.'),
      h('span', { class: 'spacer' }),
      h('button', { onclick: () => downloadCsv() }, 'Download CSV')),
    table(['Timestamp', 'Ticket', 'Agent', 'Action', 'Change', 'Note'], entries.map((a) =>
      h('tr', { class: 'clickable', onclick: () => ticketDialog(a.ticket_id) },
        h('td', {}, when(a.at)), h('td', {}, h('button', { class: 'link' }, a.ref)), h('td', {}, a.actor_name),
        h('td', {}, a.action), h('td', {}, change(a)), h('td', {}, a.note))), 'No activity yet.'),
  ];
}

function downloadCsv() { location.href = '/api/audit.csv'; }

/* ---------- dialogs ---------- */
function openDialog(...content) {
  dialog.replaceChildren(...content.flat().filter(Boolean));
  if (!dialog.open) dialog.showModal();
}

// autofocus keeps the keyboard off the reassign/priority dropdowns, which apply as soon as they change.
const closeButton = () => h('button', { type: 'button', autofocus: true, onclick: () => dialog.close() }, 'Back');

async function ticketDialog(id) {
  let data;
  try { data = await api(`/api/tickets/${id}`); } catch (err) { return toast(err.message); }
  const { ticket: t, audit } = data;
  const { user, staff, config, transitions } = state.me;
  const isManager = user.role === 'manager';
  const canWork = isManager || t.assignee_id === user.id;
  const error = h('div', { class: 'error', role: 'alert' });
  const note = h('textarea', { id: 'note', rows: '2', maxlength: '2000' });

  const act = async (path, body) => {
    error.textContent = '';
    try {
      await api(`/api/tickets/${id}/${path}`, { ...body, note: note.value });
      await ticketDialog(id);
      render();
    } catch (err) { error.textContent = err.message; }
  };

  const editable = isManager && t.resolved_at == null;
  const assignee = editable && h('select', { id: 'assignee', value: String(t.assignee_id), onchange: (e) => act('assign', { assigneeId: Number(e.target.value) }) },
    staff.map((s) => h('option', { value: String(s.id) }, s.name)));
  const priority = editable && h('select', { id: 'priority', value: t.priority, onchange: async (e) => { await act('priority', { priority: e.target.value }); e.target.value = t.priority; } },
    Object.keys(config.slaTargetHours).map((p) => h('option', { value: p }, `${p} (${config.slaTargetHours[p]}h)`)));

  openDialog(
    h('h2', {}, `${t.ref} · ${t.subject}`),
    h('div', { class: 'muted' }, [t.customer, t.vessel, SOURCE_LABEL[t.source], t.external_id].filter(Boolean).join(' · ')),
    h('p', {}, badge(liveSla(t).sla), ` ${remainingText(t)} · ${t.priority} · ${t.status} · ${t.assignee_name}`),
    h('div', { class: 'muted' }, `Received ${when(t.received_at)} · Deadline ${when(t.due_at)}`),
    t.description && h('p', { class: 'description' }, t.description),
    editable && h('div', { class: 'grid2' },
      h('div', {}, h('label', { for: 'assignee' }, 'Reassign to'), assignee),
      h('div', {}, h('label', { for: 'priority' }, 'Priority (reason required)'), priority)),
    canWork && t.status !== 'Closed' && h('div', {}, h('label', { for: 'note' }, 'Note (e.g. quotation number, reason)'), note),
    error,
    h('div', { class: 'actions' },
      closeButton(),
      canWork && transitions[t.status].map((to) => {
        const reopen = t.status === 'Resolved' && to === 'In Progress';
        const label = reopen ? 'Reopen' : { 'In Progress': 'Start work', Resolved: 'Mark resolved', Closed: 'Close ticket' }[to];
        return h('button', { class: reopen ? '' : 'primary', onclick: () => act('status', { to }) }, label);
      })),
    h('h3', {}, 'Audit trail'),
    h('ol', { class: 'timeline' }, audit.map((a) => h('li', {},
      h('b', {}, `${a.action}: ${change(a)}`),
      h('div', { class: 'muted' }, `${when(a.at)} · ${a.actor_name}`),
      a.note && h('div', {}, a.note)))));
}

function field(id, label, control) {
  control.id = id;
  control.name = id;
  return h('div', {}, h('label', { for: id }, label), control);
}

function formDialog(title, fields, submitLabel, submit) {
  const error = h('div', { class: 'error', role: 'alert' });
  openDialog(h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      try { await submit(Object.fromEntries(new FormData(e.target))); }
      catch (err) { error.textContent = err.message; }
    },
  }, h('h2', {}, title), fields, error,
  h('div', { class: 'actions' }, closeButton(), h('button', { class: 'primary' }, submitLabel))));
}

function newTicketDialog() {
  const { user, staff, config } = state.me;
  const choices = user.role === 'manager' ? staff.filter((s) => s.role === 'coordinator') : [user];
  formDialog('Log an RFQ received by email', [
    field('subject', 'Subject', h('input', { required: true, maxlength: '200' })),
    h('div', { class: 'grid2' },
      field('customer', 'Customer', h('input', { required: true, maxlength: '200' })),
      field('vessel', 'Vessel', h('input', { maxlength: '200' })),
      field('priority', 'Priority', h('select', { value: 'P3' }, Object.entries(config.slaTargetHours).map(([p, hrs]) => h('option', { value: p }, `${p} ${config.priorityLabels[p] || ''} (${hrs}h)`)))),
      field('assigneeId', 'Assign to', h('select', {}, h('option', { value: '' }, 'Auto (lightest workload)'), choices.map((s) => h('option', { value: String(s.id) }, s.name)))),
      field('receivedAt', 'Email received (blank = now)', h('input', { type: 'datetime-local' }))),
    field('description', 'Details', h('textarea', { rows: '4', maxlength: '10000' })),
  ], 'Create ticket', async (values) => {
    if (values.receivedAt) values.receivedAt = new Date(values.receivedAt).getTime();
    const { ticket } = await api('/api/tickets', values);
    dialog.close();
    toast(`${ticket.ref} created and assigned to ${ticket.assignee_name}`);
    render();
  });
}

function passwordDialog() {
  formDialog('Change password', [
    field('current', 'Current password', h('input', { type: 'password', required: true, autocomplete: 'current-password' })),
    field('next', 'New password (8+ characters)', h('input', { type: 'password', required: true, minlength: '8', autocomplete: 'new-password' })),
  ], 'Change', async (values) => {
    await api('/api/password', values);
    dialog.close();
    toast('Password changed');
  });
}

// Refresh countdowns, colours and queue order; never while the user is in a dialog or a dropdown.
setInterval(() => {
  if (state.me && !dialog.open && document.activeElement?.tagName !== 'SELECT') render();
}, 30000);

start().catch(() => showLogin());
