'use strict';
const { transaction } = require('./db');
const { slaState, MINUTE, HOUR } = require('./sla');

const TRANSITIONS = {
  'Open': ['In Progress'],
  'In Progress': ['Resolved'],
  'Resolved': ['Closed', 'In Progress'], // back to In Progress = reopen
  'Closed': [],
};

const PRIORITY_ALIASES = { urgent: 'P1', critical: 'P1', high: 'P2', normal: 'P3', medium: 'P3', low: 'P4' };

class AppError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function text(value, field, { required = false, max = 200 } = {}) {
  const s = value == null ? '' : String(value).trim();
  if (required && !s) throw new AppError(400, `${field} is required`);
  if (s.length > max) throw new AppError(400, `${field} is longer than ${max} characters`);
  return s;
}

function createService(db, config, clock = Date.now) {
  const priorities = Object.keys(config.slaTargetHours);

  function normalisePriority(value) {
    const raw = String(value ?? '').trim();
    const p = PRIORITY_ALIASES[raw.toLowerCase()] ?? raw.toUpperCase();
    if (!priorities.includes(p)) throw new AppError(400, `Unknown priority "${raw}"`);
    return p;
  }

  function log(ticketId, at, actor, action, from, to, note = '') {
    db.prepare(`INSERT INTO audit (ticket_id, at, actor_id, actor_name, action, from_value, to_value, note)
                VALUES (?,?,?,?,?,?,?,?)`)
      .run(ticketId, at, actor.id ?? null, actor.name, action, from, to, note);
  }

  function activeUser(id) {
    return db.prepare('SELECT id, username, name, role FROM users WHERE id = ? AND active = 1').get(id);
  }

  function leastLoadedCoordinator() {
    return db.prepare(`
      SELECT u.id, u.username, u.name, u.role FROM users u
      LEFT JOIN tickets t ON t.assignee_id = u.id AND t.resolved_at IS NULL
      WHERE u.role = 'coordinator' AND u.active = 1
      GROUP BY u.id ORDER BY COUNT(t.id), u.id LIMIT 1`).get();
  }

  const SELECT = `SELECT t.*, u.name AS assignee_name FROM tickets t JOIN users u ON u.id = t.assignee_id`;

  function present(row) {
    const sla = slaState(row, config.atRiskFraction, clock());
    return { ...row, ref: `RFQ-${String(row.id).padStart(5, '0')}`, sla: sla.state, remaining_ms: sla.remainingMs };
  }

  function find(id) {
    const row = db.prepare(`${SELECT} WHERE t.id = ?`).get(id);
    if (!row) throw new AppError(404, 'Ticket not found');
    return row;
  }

  function assertCanWork(ticket, actor) {
    if (actor.role !== 'manager' && ticket.assignee_id !== actor.id) {
      throw new AppError(403, 'Only the assigned coordinator or a manager can change this ticket');
    }
  }

  function assertManager(actor) {
    if (actor.role !== 'manager') throw new AppError(403, 'Manager access required');
  }

  /** Create a ticket. Repeating a (source, externalId) pair returns the existing ticket. */
  function create(input, actor) {
    const source = text(input.source || 'email', 'source').toLowerCase();
    if (!['email', 'zendesk', 'd365'].includes(source)) throw new AppError(400, 'source must be email, zendesk or d365');
    const externalId = text(input.externalId, 'externalId') || null;
    const subject = text(input.subject, 'subject', { required: true });
    const customer = text(input.customer, 'customer', { required: true });
    const vessel = text(input.vessel, 'vessel');
    const description = text(input.description, 'description', { max: 10000 });
    const priority = normalisePriority(input.priority || 'P3');
    const now = clock();

    let received = now;
    if (input.receivedAt) {
      received = typeof input.receivedAt === 'number' ? input.receivedAt : Date.parse(input.receivedAt);
      if (!Number.isFinite(received)) throw new AppError(400, 'receivedAt is not a valid date');
      if (received > now + 5 * MINUTE) throw new AppError(400, 'receivedAt cannot be in the future');
    }

    return transaction(db, () => {
      if (externalId) {
        const existing = db.prepare(`${SELECT} WHERE t.source = ? AND t.external_id = ?`).get(source, externalId);
        if (existing) return { ticket: present(existing), created: false };
      }
      let assignee;
      if (input.assigneeId) assignee = activeUser(Number(input.assigneeId));
      else if (input.assigneeUsername) {
        assignee = db.prepare('SELECT id, name FROM users WHERE username = ? AND active = 1').get(String(input.assigneeUsername));
      } else assignee = leastLoadedCoordinator();
      if (!assignee) throw new AppError(400, 'Assignee not found');

      const targetMinutes = Math.round(config.slaTargetHours[priority] * 60);
      const { lastInsertRowid } = db.prepare(`
        INSERT INTO tickets (source, external_id, subject, customer, vessel, description, priority, status,
                             assignee_id, received_at, target_minutes, due_at)
        VALUES (?,?,?,?,?,?,?,'Open',?,?,?,?)`)
        .run(source, externalId, subject, customer, vessel, description, priority,
          assignee.id, received, targetMinutes, received + targetMinutes * MINUTE);
      const id = Number(lastInsertRowid);
      const note = [`${priority}, assigned to ${assignee.name}`,
        input.priority ? '' : 'no priority supplied, defaulted to P3',
        `received ${new Date(received).toISOString()}`].filter(Boolean).join('; ');
      log(id, now, actor, 'Created', null, 'Open', note);
      return { ticket: present(find(id)), created: true };
    });
  }

  function changeStatus(id, to, note, actor) {
    const comment = text(note, 'note', { max: 2000 });
    return transaction(db, () => {
      const t = find(id);
      assertCanWork(t, actor);
      if (!TRANSITIONS[t.status].includes(to)) throw new AppError(409, `Cannot move from ${t.status} to ${to}`);
      const reopen = t.status === 'Resolved' && to === 'In Progress';
      if (reopen && !comment) throw new AppError(400, 'A reason is required to reopen a ticket');
      const now = clock();
      db.prepare('UPDATE tickets SET status = ?, first_response_at = ?, resolved_at = ?, closed_at = ? WHERE id = ?').run(
        to,
        t.first_response_at ?? (to === 'In Progress' ? now : null),
        reopen ? null : to === 'Resolved' ? now : t.resolved_at,
        to === 'Closed' ? now : null,
        id);
      log(id, now, actor, reopen ? 'Reopened' : 'Status change', t.status, to, comment);
      return present(find(id));
    });
  }

  function reassign(id, assigneeId, note, actor) {
    assertManager(actor);
    const comment = text(note, 'note', { max: 2000 });
    return transaction(db, () => {
      const t = find(id);
      if (t.resolved_at != null) throw new AppError(409, 'Resolved tickets cannot be reassigned');
      const next = activeUser(Number(assigneeId));
      if (!next) throw new AppError(400, 'Assignee not found');
      if (next.id === t.assignee_id) throw new AppError(409, 'Ticket is already assigned to that person');
      db.prepare('UPDATE tickets SET assignee_id = ? WHERE id = ?').run(next.id, id);
      log(id, clock(), actor, 'Reassigned', t.assignee_name, next.name, comment);
      return present(find(id));
    });
  }

  function changePriority(id, value, note, actor) {
    assertManager(actor);
    const priority = normalisePriority(value);
    const reason = text(note, 'A reason', { required: true, max: 2000 });
    return transaction(db, () => {
      const t = find(id);
      if (t.resolved_at != null) throw new AppError(409, 'Priority of a resolved ticket cannot be changed');
      if (priority === t.priority) throw new AppError(409, 'Ticket already has that priority');
      const minutes = Math.round(config.slaTargetHours[priority] * 60);
      db.prepare('UPDATE tickets SET priority = ?, target_minutes = ?, due_at = ? WHERE id = ?')
        .run(priority, minutes, t.received_at + minutes * MINUTE, id);
      log(id, clock(), actor, 'Priority change', t.priority, priority, reason);
      return present(find(id));
    });
  }

  /** Queue: unfinished tickets, least time remaining first (most overdue at the top). */
  function queue({ assigneeId } = {}) {
    const rows = assigneeId
      ? db.prepare(`${SELECT} WHERE t.resolved_at IS NULL AND t.assignee_id = ? ORDER BY t.due_at, t.id`).all(assigneeId)
      : db.prepare(`${SELECT} WHERE t.resolved_at IS NULL ORDER BY t.due_at, t.id`).all();
    return rows.map(present);
  }

  function finished({ assigneeId } = {}) {
    const rows = assigneeId
      ? db.prepare(`${SELECT} WHERE t.resolved_at IS NOT NULL AND t.assignee_id = ? ORDER BY t.resolved_at DESC LIMIT 200`).all(assigneeId)
      : db.prepare(`${SELECT} WHERE t.resolved_at IS NOT NULL ORDER BY t.resolved_at DESC LIMIT 200`).all();
    return rows.map(present);
  }

  function detail(id) {
    return {
      ticket: present(find(id)),
      audit: db.prepare('SELECT * FROM audit WHERE ticket_id = ? ORDER BY id').all(id),
    };
  }

  function auditLog(limit = -1) {
    return db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit)
      .map((a) => ({ ...a, ref: `RFQ-${String(a.ticket_id).padStart(5, '0')}` }));
  }

  /**
   * SLA service level over the last `days` days.
   * Counted: tickets resolved in the period, plus unfinished tickets already past due.
   * Compliance = met / counted. Each ticket counts for its current assignee.
   */
  function report(days) {
    const now = clock();
    const since = now - days * 24 * HOUR;
    const tickets = db.prepare(`${SELECT} WHERE t.resolved_at IS NULL OR t.resolved_at >= ?`).all(since).map(present);

    function summarise(list) {
      const count = (s) => list.filter((t) => t.sla === s).length;
      const done = list.filter((t) => t.resolved_at != null);
      const responded = list.filter((t) => t.first_response_at != null);
      const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
      const met = count('met'), missed = count('missed'), breached = count('breached');
      const counted = met + missed + breached;
      return {
        open: list.length - done.length,
        atRisk: count('at_risk'),
        breached,
        resolved: done.length,
        met,
        missed,
        compliance: counted ? met / counted : null,
        avgResponseMs: mean(responded.map((t) => t.first_response_at - t.received_at)),
        avgResolutionMs: mean(done.map((t) => t.resolved_at - t.received_at)),
      };
    }

    const staff = db.prepare("SELECT id, name, role FROM users WHERE active = 1 ORDER BY name").all()
      .filter((u) => u.role === 'coordinator' || tickets.some((t) => t.assignee_id === u.id));
    return {
      days,
      overall: summarise(tickets),
      byStaff: staff.map((u) => ({ id: u.id, name: u.name, ...summarise(tickets.filter((t) => t.assignee_id === u.id)) })),
      byPriority: priorities.map((p) => ({ priority: p, ...summarise(tickets.filter((t) => t.priority === p)) })),
    };
  }

  return { create, changeStatus, reassign, changePriority, queue, finished, detail, auditLog, report };
}

module.exports = { createService, AppError, TRANSITIONS };
