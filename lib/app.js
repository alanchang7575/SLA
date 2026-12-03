'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createService, AppError, TRANSITIONS } = require('./tickets');
const { hashPassword } = require('./db');

const PUBLIC = path.join(__dirname, '..', 'public');
const STATIC = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/styles.css': ['styles.css', 'text/css'],
};
const SESSION_MS = 12 * 3600_000;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const same = (a, b) => crypto.timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));

function csvCell(value) {
  let s = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheet formula injection
  return `"${s.replaceAll('"', '""')}"`;
}

async function readJson(req) {
  if (!String(req.headers['content-type']).startsWith('application/json')) {
    throw new AppError(415, 'Content-Type must be application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 100_000) throw new AppError(413, 'Request too large');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* fall through */ }
  throw new AppError(400, 'Body must be a JSON object');
}

function createApp({ db, config, intakeKey, demo = false }) {
  const service = createService(db, config);
  const failures = new Map(); // username -> { count, until }

  function send(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  }

  function sessionToken(req) {
    return /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];
  }

  function currentUser(req) {
    const token = sessionToken(req);
    const user = token && db.prepare(`
      SELECT u.id, u.username, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`).get(sha(token), Date.now());
    if (!user) throw new AppError(401, 'Please sign in');
    return user;
  }

  function passwordMatches(userId, password) {
    const row = db.prepare('SELECT salt, pass_hash FROM users WHERE id = ?').get(userId);
    return same(hashPassword(String(password ?? ''), row.salt).hash, row.pass_hash);
  }

  async function login(req, res) {
    const { username, password } = await readJson(req);
    const key = String(username ?? '').toLowerCase();
    const f = failures.get(key);
    if (f && f.count >= 5 && f.until > Date.now()) throw new AppError(429, 'Too many attempts. Wait a minute.');
    const user = db.prepare('SELECT id, username, name, role FROM users WHERE username = ? AND active = 1').get(key);
    if (!user || !passwordMatches(user.id, password)) {
      failures.set(key, { count: (f && f.until > Date.now() ? f.count : 0) + 1, until: Date.now() + 60_000 });
      throw new AppError(401, 'Wrong username or password');
    }
    failures.delete(key);
    const token = crypto.randomBytes(32).toString('hex');
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(sha(token), user.id, Date.now() + SESSION_MS);
    send(res, 200, { user }, { 'Set-Cookie': `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}` });
  }

  async function api(req, res, url) {
    const route = `${req.method} ${url.pathname}`;

    // Machine intake for Zendesk / Dynamics 365 (API key, no browser session).
    if (route === 'POST /api/intake') {
      if (!intakeKey || !same(String(req.headers['x-api-key'] ?? ''), intakeKey)) throw new AppError(401, 'Invalid API key');
      const body = await readJson(req);
      if (!['zendesk', 'd365'].includes(String(body.source).toLowerCase())) throw new AppError(400, 'source must be zendesk or d365');
      if (!body.externalId) throw new AppError(400, 'externalId is required');
      const result = service.create(body, { name: `${String(body.source).toLowerCase()} integration` });
      return send(res, result.created ? 201 : 200, result);
    }

    if (route === 'POST /api/login') return login(req, res);

    const user = currentUser(req);
    const manager = () => { if (user.role !== 'manager') throw new AppError(403, 'Manager access required'); };

    if (route === 'GET /api/me') {
      return send(res, 200, {
        user, demo,
        config: { slaTargetHours: config.slaTargetHours, priorityLabels: config.priorityLabels, atRiskFraction: config.atRiskFraction },
        transitions: TRANSITIONS,
        staff: db.prepare('SELECT id, name, role FROM users WHERE active = 1 ORDER BY name').all(),
      });
    }
    if (route === 'POST /api/logout') {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(sessionToken(req)));
      return send(res, 200, {}, { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
    }
    if (route === 'POST /api/password') {
      const body = await readJson(req);
      if (!passwordMatches(user.id, body.current)) throw new AppError(400, 'Current password is wrong');
      if (String(body.next ?? '').length < 8) throw new AppError(400, 'New password needs at least 8 characters');
      const { salt, hash } = hashPassword(String(body.next));
      db.prepare('UPDATE users SET salt = ?, pass_hash = ? WHERE id = ?').run(salt, hash, user.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(user.id, sha(sessionToken(req)));
      return send(res, 200, {});
    }
    if (route === 'GET /api/tickets') {
      const filter = url.searchParams.get('scope') === 'mine' ? { assigneeId: user.id } : {};
      const list = url.searchParams.get('view') === 'finished' ? service.finished(filter) : service.queue(filter);
      return send(res, 200, { tickets: list, serverNow: Date.now() });
    }
    if (route === 'POST /api/tickets') {
      const body = await readJson(req);
      // Manual entry is always an email RFQ; coordinators can only assign to themselves or auto-assign.
      const input = { ...body, source: 'email', externalId: null, assigneeUsername: null };
      if (user.role !== 'manager' && input.assigneeId && Number(input.assigneeId) !== user.id) {
        throw new AppError(403, 'Only a manager can assign to someone else');
      }
      return send(res, 201, service.create(input, user));
    }

    const m = /^\/api\/tickets\/(\d+)(?:\/(status|assign|priority))?$/.exec(url.pathname);
    if (m) {
      const id = Number(m[1]);
      if (req.method === 'GET' && !m[2]) return send(res, 200, service.detail(id));
      if (req.method === 'POST' && m[2]) {
        const body = await readJson(req);
        const ticket = m[2] === 'status' ? service.changeStatus(id, body.to, body.note, user)
          : m[2] === 'assign' ? service.reassign(id, body.assigneeId, body.note, user)
            : service.changePriority(id, body.priority, body.note, user);
        return send(res, 200, { ticket });
      }
    }

    if (route === 'GET /api/report') {
      manager();
      const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days')) || 30));
      return send(res, 200, service.report(days));
    }
    if (route === 'GET /api/audit') {
      manager();
      return send(res, 200, { entries: service.auditLog(300) });
    }
    if (route === 'GET /api/audit.csv') {
      manager();
      const rows = service.auditLog().reverse().map((a) => [
        a.ref, new Date(a.at).toISOString(), a.actor_name, a.action, a.from_value, a.to_value, a.note,
      ]);
      const csv = [['Ticket', 'Timestamp (UTC)', 'Agent', 'Action', 'From', 'To', 'Note'], ...rows]
        .map((r) => r.map(csvCell).join(',')).join('\r\n');
      return send(res, 200, `﻿${csv}`, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="sla-audit-log.csv"',
      });
    }
    throw new AppError(404, 'Not found');
  }

  return http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'");
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      const file = req.method === 'GET' && Object.hasOwn(STATIC, url.pathname) && STATIC[url.pathname];
      if (!file) return send(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': `${file[1]}; charset=utf-8`, 'Cache-Control': 'no-cache' });
      res.end(fs.readFileSync(path.join(PUBLIC, file[0])));
    } catch (err) {
      if (!(err instanceof AppError)) console.error(err);
      if (!res.headersSent) send(res, err.status || 500, { error: err instanceof AppError ? err.message : 'Server error' });
      else res.end();
    }
  });
}

module.exports = { createApp };
