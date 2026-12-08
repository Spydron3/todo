// Todo list server: zero dependencies, SQLite via node:sqlite.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'todo.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pw_hash TEXT NOT NULL,                 -- scrypt: salt:hash (hex)
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    repeat TEXT NOT NULL DEFAULT 'none',   -- none | daily | weekdays | weekly | monthly
    due TEXT,                              -- YYYY-MM-DD, nullable
    done INTEGER NOT NULL DEFAULT 0,       -- only used for non-repeating tasks
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS completions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    title TEXT NOT NULL,                   -- snapshot, survives task deletion/rename
    day TEXT NOT NULL,                     -- YYYY-MM-DD local
    at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
// Migration from the single-user version: add user_id (0 = unassigned, adopted by the first admin).
for (const t of ['tasks', 'completions'])
  if (!db.prepare(`PRAGMA table_info(${t})`).all().some(c => c.name === 'user_id'))
    db.exec(`ALTER TABLE ${t} ADD COLUMN user_id INTEGER NOT NULL DEFAULT 0`);
db.exec(`
  CREATE INDEX IF NOT EXISTS completions_user_day ON completions(user_id, day);
  CREATE INDEX IF NOT EXISTS tasks_user ON tasks(user_id);
`);
const httpErr = (status, message) => Object.assign(new Error(message), { status });

// ---- Auth: users with scrypt-hashed passwords, signed session cookies. ----
const SESSION_DAYS = 30;
const secretFile = path.join(DATA_DIR, 'session.key');
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
const SESSION_KEY = fs.readFileSync(secretFile, 'utf8');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function verifyPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  const a = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 64), b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const DUMMY_HASH = hashPassword('dummy'); // equalises timing for unknown usernames

const U = {
  byId: db.prepare('SELECT * FROM users WHERE id = ?'),
  byName: db.prepare('SELECT * FROM users WHERE username = ?'),
  all: db.prepare('SELECT id, username, is_admin, created_at FROM users ORDER BY username'),
  count: db.prepare('SELECT COUNT(*) c FROM users'),
  insert: db.prepare('INSERT INTO users (username, pw_hash, is_admin) VALUES (?, ?, ?)'),
  setPw: db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?'),
  del: db.prepare('DELETE FROM users WHERE id = ?'),
  adminCount: db.prepare('SELECT COUNT(*) c FROM users WHERE is_admin = 1'),
};
const publicUser = u => ({ id: u.id, username: u.username, is_admin: !!u.is_admin });
function checkUsername(n) {
  n = String(n ?? '').trim();
  if (!/^[A-Za-z0-9._-]{1,32}$/.test(n)) throw httpErr(400, 'Username: 1-32 characters (letters, digits, . _ -)');
  return n;
}
function checkPassword(p) {
  p = String(p ?? '');
  if (p.length < 6 || p.length > 200) throw httpErr(400, 'Password must be at least 6 characters');
  return p;
}

// First start: create the admin from TODO_ADMIN_USER / TODO_PASSWORD (random password logged if unset).
// Data from the single-user version is adopted by this admin.
(function bootstrap() {
  const name = process.env.TODO_ADMIN_USER || 'admin';
  const envPw = process.env.TODO_PASSWORD || '';
  if (!U.count.get().c) {
    const pw = envPw || crypto.randomBytes(9).toString('base64url');
    const id = Number(U.insert.run(name, hashPassword(pw), 1).lastInsertRowid);
    db.prepare('UPDATE tasks SET user_id = ? WHERE user_id = 0').run(id);
    db.prepare('UPDATE completions SET user_id = ? WHERE user_id = 0').run(id);
    console.log(envPw ? `created admin "${name}"` : `created admin "${name}" with generated password: ${pw}  (change it in the Account tab)`);
  } else if (process.env.TODO_ADMIN_RESET === 'true' && envPw) {
    const u = U.byName.get(name);
    if (u) { U.setPw.run(hashPassword(envPw), u.id); console.log(`reset password of "${name}"`); }
    else { U.insert.run(name, hashPassword(envPw), 1); console.log(`created admin "${name}"`); }
  }
})();

// Cookie: uid.exp.sig, where sig covers the user's current pw_hash, so a password change ends their old sessions.
const sign = (uid, exp, pwHash) => crypto.createHmac('sha256', SESSION_KEY).update(`${uid}.${exp}.${pwHash}`).digest('base64url');
const safeEq = (a, b) => { const x = crypto.createHash('sha256').update(a).digest(), y = crypto.createHash('sha256').update(b).digest(); return crypto.timingSafeEqual(x, y); };
const makeSession = u => { const exp = Date.now() + SESSION_DAYS * 864e5; return `${u.id}.${exp}.${sign(u.id, exp, u.pw_hash)}`; };
function currentUser(req) {
  const m = /(?:^|;\s*)session=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const [uid, exp, sig] = decodeURIComponent(m[1]).split('.');
  const u = uid && U.byId.get(+uid);
  return u && sig && +exp > Date.now() && safeEq(sig, sign(u.id, exp, u.pw_hash)) ? u : null;
}
const cookie = (req, value, maxAge) => `session=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}` +
  (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');
// Brute-force throttle: 5 failures per IP per 15 min.
const fails = new Map();
const ipOf = req => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
function throttled(ip) {
  const f = fails.get(ip); if (!f) return false;
  if (Date.now() - f.first > 15 * 60e3) { fails.delete(ip); return false; }
  return f.n >= 5;
}

// ---- Weather: Open-Meteo (public, no API key). Fetched server-side and cached. ----
const WEATHER_ON = (process.env.WEATHER || 'on').toLowerCase() !== 'off';
const W_LAT = process.env.WEATHER_LAT || '48.2082', W_LON = process.env.WEATHER_LON || '16.3738';
const W_NAME = process.env.WEATHER_NAME || 'Vienna';
let wCache = null;
async function weather() {
  if (!WEATHER_ON) return { enabled: false };
  if (wCache && Date.now() - wCache.at < 10 * 60e3) return wCache.data;
  try {
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(W_LAT)}&longitude=${encodeURIComponent(W_LON)}` +
      '&current=temperature_2m,weather_code,is_day&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=3';
    const r = await fetch(u, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error('weather HTTP ' + r.status);
    const j = await r.json();
    const data = {
      enabled: true, name: W_NAME,
      current: { temp: j.current.temperature_2m, code: j.current.weather_code, day: !!j.current.is_day },
      days: j.daily.time.map((d, i) => ({ day: d, code: j.daily.weather_code[i], max: j.daily.temperature_2m_max[i], min: j.daily.temperature_2m_min[i], rain: j.daily.precipitation_probability_max[i] })),
    };
    wCache = { at: Date.now(), data };
    return data;
  } catch (e) {
    console.error('weather:', e.message);
    if (wCache) return wCache.data;           // serve stale data on failure
    return { enabled: true, error: true };
  }
}

const REPEATS = ['none', 'daily', 'weekdays', 'weekly', 'monthly'];
const pad = n => String(n).padStart(2, '0');
const fmt = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => fmt(new Date());
const parse = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const validDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && fmt(parse(s)) === s;

function step(d, repeat) {
  const n = new Date(d);
  if (repeat === 'daily') n.setDate(n.getDate() + 1);
  else if (repeat === 'weekly') n.setDate(n.getDate() + 7);
  else if (repeat === 'monthly') {
    const day = n.getDate();
    n.setDate(1); n.setMonth(n.getMonth() + 1);
    const last = new Date(n.getFullYear(), n.getMonth() + 1, 0).getDate();
    n.setDate(Math.min(day, last));
  } else if (repeat === 'weekdays') {
    do n.setDate(n.getDate() + 1); while ([0, 6].includes(n.getDay()));
  }
  return n;
}
// Next due date strictly after today, keeping the original rhythm.
function nextDue(due, repeat) {
  const t = today();
  let d = parse(due || t);
  do d = step(d, repeat); while (fmt(d) <= t);
  return fmt(d);
}

const q = {
  list: db.prepare('SELECT * FROM tasks WHERE user_id = ? ORDER BY done, due IS NULL, due, id'),
  get: db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?'),
  insert: db.prepare('INSERT INTO tasks (title, repeat, due, user_id) VALUES (?, ?, ?, ?)'),
  update: db.prepare('UPDATE tasks SET title = ?, repeat = ?, due = ?, done = ? WHERE id = ? AND user_id = ?'),
  del: db.prepare('DELETE FROM tasks WHERE id = ? AND user_id = ?'),
  logCompletion: db.prepare('INSERT INTO completions (task_id, title, day, user_id) VALUES (?, ?, ?, ?)'),
  getCompletion: db.prepare('SELECT * FROM completions WHERE id = ? AND user_id = ?'),
  delCompletion: db.prepare('DELETE FROM completions WHERE id = ? AND user_id = ?'),
};

function cleanTask(b, old = {}) {
  const title = (b.title ?? old.title ?? '').toString().trim();
  if (!title || title.length > 200) throw httpErr(400, 'title required (max 200 chars)');
  const repeat = b.repeat ?? old.repeat ?? 'none';
  if (!REPEATS.includes(repeat)) throw httpErr(400, 'bad repeat');
  let due = 'due' in b ? b.due || null : old.due ?? null;
  if (due && !validDate(due)) throw httpErr(400, 'bad due date');
  if (repeat !== 'none' && !due) due = today(); // repeating tasks always have a due date
  return { title, repeat, due };
}

function stats(uid, days) {
  const since = new Date(); since.setDate(since.getDate() - (days - 1));
  const from = fmt(since);
  const perDay = Object.fromEntries(db.prepare(
    'SELECT day, COUNT(*) c FROM completions WHERE user_id = ? AND day >= ? GROUP BY day').all(uid, from).map(r => [r.day, r.c]));
  const series = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(since); d.setDate(d.getDate() + i);
    series.push({ day: fmt(d), count: perDay[fmt(d)] || 0 });
  }
  const perTask = db.prepare(`
    SELECT task_id, (SELECT title FROM completions c2 WHERE c2.task_id = c.task_id ORDER BY id DESC LIMIT 1) AS title,
           COUNT(*) AS total, SUM(day >= ?) AS in_range, MAX(day) AS last,
           EXISTS(SELECT 1 FROM tasks t WHERE t.id = c.task_id) AS exists_now
    FROM completions c WHERE user_id = ? GROUP BY task_id ORDER BY total DESC, last DESC`).all(from, uid);
  const total = db.prepare('SELECT COUNT(*) c FROM completions WHERE user_id = ?').get(uid).c;
  const rangeTotal = series.reduce((a, s) => a + s.count, 0);
  // current streak: consecutive days (ending today, or yesterday if nothing today yet) with >=1 completion
  const allDays = new Set(db.prepare('SELECT DISTINCT day FROM completions WHERE user_id = ?').all(uid).map(r => r.day));
  let streak = 0; const d = new Date();
  if (!allDays.has(fmt(d))) d.setDate(d.getDate() - 1);
  while (allDays.has(fmt(d))) { streak++; d.setDate(d.getDate() - 1); }
  return { days, total, rangeTotal, streak, series, perTask: perTask.map(r => ({ ...r, in_range: r.in_range || 0, exists_now: !!r.exists_now })) };
}

const requireAdmin = u => { if (!u.is_admin) throw httpErr(403, 'admin only'); };
function removeUser(id) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM completions WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM tasks WHERE user_id = ?').run(id);
    U.del.run(id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// Route handlers get (match, body, url, user).
const routes = [
  ['GET', /^\/api\/me$/, (m, b, url, u) => publicUser(u)],
  ['POST', /^\/api\/me\/password$/, (m, b, url, u, res, req) => {
    if (!verifyPassword(String(b.current ?? ''), u.pw_hash)) throw httpErr(403, 'Current password is wrong');
    U.setPw.run(hashPassword(checkPassword(b.password)), u.id);
    res.setHeader('Set-Cookie', cookie(req, makeSession(U.byId.get(u.id)), SESSION_DAYS * 86400)); // keep this session alive
    return { ok: true };
  }],
  ['GET', /^\/api\/users$/, (m, b, url, u) => { requireAdmin(u); return U.all.all().map(x => ({ ...x, is_admin: !!x.is_admin })); }],
  ['POST', /^\/api\/users$/, (m, b, url, u) => {
    requireAdmin(u);
    const name = checkUsername(b.username), pw = checkPassword(b.password);
    if (U.byName.get(name)) throw httpErr(409, 'Username already exists');
    const id = Number(U.insert.run(name, hashPassword(pw), b.is_admin ? 1 : 0).lastInsertRowid);
    return publicUser(U.byId.get(id));
  }],
  ['POST', /^\/api\/users\/(\d+)\/password$/, (m, b, url, u) => {
    requireAdmin(u);
    const t = U.byId.get(+m[1]); if (!t) throw httpErr(404, 'not found');
    U.setPw.run(hashPassword(checkPassword(b.password)), t.id);
    return { ok: true };
  }],
  ['DELETE', /^\/api\/users\/(\d+)$/, (m, b, url, u) => {
    requireAdmin(u);
    const t = U.byId.get(+m[1]); if (!t) throw httpErr(404, 'not found');
    if (t.id === u.id) throw httpErr(400, "You can't delete yourself");
    removeUser(t.id);
    return { ok: true };
  }],
  ['GET', /^\/api\/tasks$/, (m, b, url, u) => ({ today: today(), tasks: q.list.all(u.id) })],
  ['POST', /^\/api\/tasks$/, (m, b, url, u) => {
    const t = cleanTask(b);
    const r = q.insert.run(t.title, t.repeat, t.due, u.id);
    return q.get.get(r.lastInsertRowid, u.id);
  }],
  ['PATCH', /^\/api\/tasks\/(\d+)$/, (m, b, url, u) => {
    const old = q.get.get(+m[1], u.id); if (!old) throw httpErr(404, 'not found');
    const t = cleanTask(b, old);
    q.update.run(t.title, t.repeat, t.due, t.repeat === 'none' ? (b.done ?? old.done) ? 1 : 0 : 0, old.id, u.id);
    return q.get.get(old.id, u.id);
  }],
  ['DELETE', /^\/api\/tasks\/(\d+)$/, (m, b, url, u) => { q.del.run(+m[1], u.id); return { ok: true }; }],
  ['POST', /^\/api\/tasks\/(\d+)\/complete$/, (m, b, url, u) => {
    const t = q.get.get(+m[1], u.id); if (!t) throw httpErr(404, 'not found');
    const prev = { due: t.due, done: t.done };
    const c = q.logCompletion.run(t.id, t.title, today(), u.id);
    if (t.repeat === 'none') q.update.run(t.title, t.repeat, t.due, 1, t.id, u.id);
    else q.update.run(t.title, t.repeat, nextDue(t.due, t.repeat), 0, t.id, u.id);
    return { completion_id: Number(c.lastInsertRowid), prev, task: q.get.get(t.id, u.id) };
  }],
  // Undo a completion (accidental tap): removes the log entry and restores task state.
  ['POST', /^\/api\/completions\/(\d+)\/undo$/, (m, b, url, u) => {
    const c = q.getCompletion.get(+m[1], u.id); if (!c) throw httpErr(404, 'not found');
    q.delCompletion.run(c.id, u.id);
    const t = q.get.get(c.task_id, u.id);
    if (t && b.prev) q.update.run(t.title, t.repeat, b.prev.due ?? null, b.prev.done ? 1 : 0, t.id, u.id);
    return { ok: true };
  }],
  ['GET', /^\/api\/weather$/, () => weather()],
  ['GET', /^\/api\/stats$/, (m, b, url, u) => stats(u.id, Math.min(365, Math.max(7, +url.searchParams.get('days') || 30)))],
];

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.gif': 'image/gif' };
const PUBLIC = path.join(__dirname, 'public');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (status, body, type = 'application/json', cache = 'no-store') => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': cache });
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  try {
    if (url.pathname === '/api/health') return send(200, { ok: true });
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const ip = ipOf(req);
      if (throttled(ip)) throw httpErr(429, 'Too many attempts, try again in 15 minutes');
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1e4) throw httpErr(413, 'too large'); }
      let b = {}; try { b = JSON.parse(raw); } catch {}
      const u = U.byName.get(String(b.username ?? '').trim());
      const ok = verifyPassword(String(b.password ?? ''), u ? u.pw_hash : DUMMY_HASH) && !!u;
      if (!ok) {
        const f = fails.get(ip) || { n: 0, first: Date.now() }; f.n++; fails.set(ip, f);
        await new Promise(r => setTimeout(r, 500));
        throw httpErr(401, 'Wrong username or password');
      }
      fails.delete(ip);
      res.setHeader('Set-Cookie', cookie(req, makeSession(u), SESSION_DAYS * 86400));
      return send(200, { ok: true });
    }
    if (url.pathname === '/api/logout' && req.method === 'POST') {
      res.setHeader('Set-Cookie', cookie(req, '', 0));
      return send(200, { ok: true });
    }
    if (url.pathname === '/login') url.pathname = '/login.html';
    const user = currentUser(req);
    if (url.pathname !== '/login.html' && !user) {
      if (url.pathname.startsWith('/api/')) return send(401, { error: 'login required' });
      res.writeHead(302, { Location: '/login' }); return res.end();
    }
    if (url.pathname.startsWith('/api/')) {
      for (const [method, re, fn] of routes) {
        const m = url.pathname.match(re);
        if (m && req.method === method) {
          let body = {};
          if (method !== 'GET' && method !== 'DELETE') {
            let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1e5) throw httpErr(413, 'too large'); }
            if (raw) try { body = JSON.parse(raw); } catch { throw httpErr(400, 'bad json'); }
          }
          return send(200, await fn(m, body, url, user, res, req));
        }
      }
      return send(404, { error: 'not found' });
    }
    const file = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
    if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(404, 'not found', 'text/plain');
    const ext = path.extname(file);
    send(200, fs.readFileSync(file), MIME[ext] || 'application/octet-stream', ext === '.gif' ? 'private, max-age=86400' : 'no-store');
  } catch (e) {
    send(e.status || 500, { error: e.message });
    if (!e.status) console.error(e);
  }
});
server.listen(PORT, () => console.log(`todo listening on :${PORT}, data in ${DATA_DIR}, ${U.count.get().c} user(s)`));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { server.close(); db.close(); process.exit(0); });
