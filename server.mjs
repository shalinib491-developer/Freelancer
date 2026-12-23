import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createHash,
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

const scrypt = promisify(scryptCallback);
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(ROOT, process.env.DATA_DIR || 'data');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const APP_ORIGIN = process.env.APP_ORIGIN ? new URL(process.env.APP_ORIGIN).origin : null;
const SESSION_COOKIE = 'scopewise_session';
const SESSION_TTL_SECONDS = 8 * 60 * 60;
const HASH_BYTES = 64;
const SCRYPT_OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const MAX_BODY_BYTES = 256 * 1024;
let activePasswordDerivations = 0;

if (IS_PRODUCTION && !APP_ORIGIN) {
  throw new Error('Set APP_ORIGIN to the public HTTPS origin before production startup.');
}
if (IS_PRODUCTION && !APP_ORIGIN.startsWith('https://')) {
  throw new Error('APP_ORIGIN must use HTTPS in production.');
}

const sampleData = {
  rate: 1500,
  scope: [
    { id: 's1', title: 'Website pages', details: 'Up to 5 responsive pages: Home, About, Services, Work and Contact.' },
    { id: 's2', title: 'Visual direction', details: 'One design direction with colour palette and typography, approved before build.' },
    { id: 's3', title: 'Contact form', details: 'Name, email and message fields with delivery to the studio inbox.' },
    { id: 's4', title: 'Mobile responsive layout', details: 'Layouts tested at common mobile, tablet and desktop widths.' },
    { id: 's5', title: 'SEO foundations', details: 'Page titles, descriptions and image alt text for agreed pages.' },
    { id: 's6', title: 'Two revision rounds', details: 'Two consolidated rounds of feedback on the approved design.' },
  ],
  requests: [
    { id: 'r1', title: 'Add a member login area', details: 'Could we add a login page so our members can access their resources?', date: 'Today', scopeId: null, hours: 3, status: 'review' },
    { id: 'r2', title: 'Add one more service page', details: 'We have a new service to launch. Can we add a dedicated page for it?', date: 'Yesterday', scopeId: 's1', hours: 1.5, status: 'review' },
    { id: 'r3', title: 'Update the contact form fields', details: 'Please add a phone number field to the contact form.', date: '18 Oct 2026', scopeId: 's3', hours: 0.5, status: 'agreed' },
  ],
};

await mkdir(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'scopewise.sqlite'));
db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id);
  CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
  CREATE TABLE IF NOT EXISTS user_data (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    payload TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

const rateBuckets = new Map();
function hash(value) { return createHash('sha256').update(value).digest('hex'); }
function sessionCookie(value, maxAge = SESSION_TTL_SECONDS) {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${IS_PRODUCTION ? '; Secure' : ''}`;
}
function parseCookies(header = '') {
  const cookies = new Map();
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    cookies.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  return cookies;
}
function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (IS_PRODUCTION) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'");
}
function sendJson(res, status, data, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(data));
}
function originIsValid(req) {
  const expected = APP_ORIGIN || `${IS_PRODUCTION ? 'https' : 'http'}://${req.headers.host || ''}`;
  return Boolean(req.headers.origin) && req.headers.origin === expected;
}
async function readJson(req, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Request is too large.'), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Request must contain valid JSON.'), { status: 400 }); }
}
function limited(key, maximum, windowMs) {
  const now = Date.now();
  const recent = (rateBuckets.get(key) || []).filter(time => now - time < windowMs);
  if (recent.length >= maximum) {
    rateBuckets.set(key, recent);
    return false;
  }
  recent.push(now);
  if (rateBuckets.size >= 10_000 && !rateBuckets.has(key)) rateBuckets.delete(rateBuckets.keys().next().value);
  rateBuckets.set(key, recent);
  return true;
}
setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [key, times] of rateBuckets) {
    const recent = times.filter(time => time > cutoff);
    if (recent.length) rateBuckets.set(key, recent); else rateBuckets.delete(key);
  }
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Math.floor(Date.now() / 1000));
}, 15 * 60 * 1000).unref();
function clientKey(req) {
  return hash(req.socket.remoteAddress || 'unknown');
}
function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}
function validAppData(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.scope) || !Array.isArray(value.requests)) return false;
  if (value.scope.length > 100 || value.requests.length > 300 || !Number.isFinite(Number(value.rate)) || Number(value.rate) < 0 || Number(value.rate) > 10_000_000) return false;
  const validItems = (items, kind) => items.every(item => {
    if (!item || typeof item !== 'object') return false;
    const title = cleanText(item.title, 120);
    const details = cleanText(item.details, 500);
    if (!title || title !== item.title || details !== (item.details || '')) return false;
    if (typeof item.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(item.id)) return false;
    if (kind === 'scope') return true;
    return typeof item.date === 'string' && item.date.length <= 80 &&
      (item.scopeId === null || typeof item.scopeId === 'string') &&
      Number.isFinite(Number(item.hours)) && Number(item.hours) >= 0 && Number(item.hours) <= 10000 &&
      ['review', 'agreed', 'declined', 'in-scope'].includes(item.status);
  });
  if (!validItems(value.scope, 'scope') || !validItems(value.requests, 'request')) return false;
  const scopeIds = new Set(value.scope.map(item => item.id));
  const requestIds = new Set(value.requests.map(item => item.id));
  if (scopeIds.size !== value.scope.length || requestIds.size !== value.requests.length) return false;
  return value.requests.every(request => request.scopeId === null || scopeIds.has(request.scopeId));
}
async function derivePassword(password, salt) {
  return scrypt(password.normalize('NFKC'), salt, HASH_BYTES, SCRYPT_OPTIONS);
}
async function derivePasswordForRequest(password, salt) {
  if (activePasswordDerivations >= 5) throw Object.assign(new Error('Sign-in is busy. Please try again shortly.'), { status: 503 });
  activePasswordDerivations++;
  try { return await derivePassword(password, salt); }
  finally { activePasswordDerivations--; }
}
async function createSession(userId, res) {
  const token = randomBytes(32).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(hash(token), userId, now, now + SESSION_TTL_SECONDS);
  res.setHeader('Set-Cookie', sessionCookie(token));
}
function currentUser(req) {
  const token = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
  if (!token || !/^[A-Za-z0-9_-]{40,50}$/.test(token)) return null;
  const row = db.prepare(`SELECT users.id, users.name, users.email
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?`).get(hash(token), Math.floor(Date.now() / 1000));
  return row || null;
}
function publicUser(user) { return { id: user.id, name: user.name, email: user.email }; }
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/login', ['login.html', 'text/html; charset=utf-8']],
  ['/login.html', ['login.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/auth.css', ['auth.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/auth.js', ['auth.js', 'text/javascript; charset=utf-8']],
]);
async function serveStatic(route, res) {
  const entry = staticFiles.get(route);
  if (!entry) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not found'); return; }
  const [filename, type] = entry;
  try {
    const content = await readFile(path.join(ROOT, filename));
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(content);
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Unable to load this page.');
  }
}

const server = createServer(async (req, res) => {
  securityHeaders(res);
  const url = new URL(req.url || '/', 'http://localhost');
  const route = url.pathname;
  try {
    if (req.method === 'GET' && (route === '/' || route === '/index.html') && !currentUser(req)) {
      res.writeHead(303, { Location: '/login', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (req.method === 'GET' && (route === '/login' || route === '/login.html') && currentUser(req)) {
      res.writeHead(303, { Location: '/', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (req.method === 'GET' && route === '/api/auth/me') {
      const user = currentUser(req);
      return user ? sendJson(res, 200, { user: publicUser(user) }) : sendJson(res, 401, { error: 'Sign in to continue.' });
    }

    if (req.method === 'POST' && ['/api/auth/login', '/api/auth/register', '/api/auth/logout'].includes(route)) {
      if (!originIsValid(req)) return sendJson(res, 403, { error: 'This request could not be verified. Reload the page and try again.' });
      if (route !== '/api/auth/logout' && !String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
        return sendJson(res, 415, { error: 'Send this request as JSON.' });
      }
      if (route === '/api/auth/logout') {
        const token = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
        if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash(token));
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
      }

      const body = await readJson(req, 16 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: 'Send a valid account request.' });
      const email = cleanText(body.email, 254).toLowerCase();
      const password = typeof body.password === 'string' ? body.password : '';
      const ipKey = clientKey(req);
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || Buffer.byteLength(password, 'utf8') > 256) {
        return sendJson(res, 400, { error: 'Enter a valid email and password.' });
      }

      if (route === '/api/auth/register') {
        if (!limited(`register:${ipKey}`, 8, 60 * 60 * 1000)) return sendJson(res, 429, { error: 'Too many account attempts. Please try again later.' }, { 'Retry-After': '3600' });
        const name = cleanText(body.name, 80);
        if (name.length < 2 || [...password.normalize('NFKC')].length < 12 || Buffer.byteLength(password, 'utf8') > 256) {
          return sendJson(res, 400, { error: 'Use a name with at least 2 characters and a password with at least 12 characters.' });
        }
        const userId = randomUUID();
        const salt = randomBytes(16).toString('hex');
        const passwordHash = (await derivePasswordForRequest(password, salt)).toString('hex');
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = db.prepare('INSERT OR IGNORE INTO users (id, name, email, password_salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(userId, name, email, salt, passwordHash, new Date().toISOString());
          if (result.changes === 0) {
            db.exec('ROLLBACK');
            return sendJson(res, 400, { error: 'Unable to create an account with those details. Try signing in or use another email.' });
          }
          db.prepare('INSERT INTO user_data (user_id, payload, updated_at) VALUES (?, ?, ?)')
            .run(userId, JSON.stringify(sampleData), new Date().toISOString());
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        await createSession(userId, res);
        return sendJson(res, 201, { user: { id: userId, name, email } });
      }

      const limitKey = `login:${ipKey}:${hash(email)}`;
      if (!limited(`login-ip:${ipKey}`, 30, 15 * 60 * 1000)) return sendJson(res, 429, { error: 'Too many sign-in attempts. Wait a while and try again.' }, { 'Retry-After': '900' });
      if (!limited(limitKey, 10, 15 * 60 * 1000)) return sendJson(res, 429, { error: 'Too many sign-in attempts. Wait a while and try again.' }, { 'Retry-After': '900' });
      const user = db.prepare('SELECT id, name, email, password_salt, password_hash FROM users WHERE email = ? COLLATE NOCASE').get(email);
      const salt = user?.password_salt || 'scopewise-dummy-salt';
      const expected = user ? Buffer.from(user.password_hash, 'hex') : Buffer.alloc(HASH_BYTES);
      const actual = await derivePasswordForRequest(password, salt);
      const matches = expected.length === actual.length && timingSafeEqual(expected, actual);
      if (!user || !matches) return sendJson(res, 401, { error: 'Email or password is incorrect.' });
      rateBuckets.delete(limitKey);
      rateBuckets.delete(`login-ip:${ipKey}`);
      await createSession(user.id, res);
      return sendJson(res, 200, { user: publicUser(user) });
    }

    if (route.startsWith('/api/')) {
      const user = currentUser(req);
      if (!user) return sendJson(res, 401, { error: 'Sign in to continue.' });
      if (req.method === 'GET' && route === '/api/app-data') {
        const row = db.prepare('SELECT payload FROM user_data WHERE user_id = ?').get(user.id);
        return sendJson(res, 200, { data: row ? JSON.parse(row.payload) : structuredClone(sampleData) });
      }
      if (req.method === 'PUT' && route === '/api/app-data') {
        if (!originIsValid(req)) return sendJson(res, 403, { error: 'This request could not be verified. Reload the page and try again.' });
        if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return sendJson(res, 415, { error: 'Send this request as JSON.' });
        const body = await readJson(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: 'Send valid project data.' });
        if (!validAppData(body.data)) return sendJson(res, 400, { error: 'The project data did not pass validation.' });
        db.prepare(`INSERT INTO user_data (user_id, payload, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`)
          .run(user.id, JSON.stringify(body.data), new Date().toISOString());
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 404, { error: 'Not found.' });
    }

    if (req.method === 'GET') return serveStatic(route, res);
    res.writeHead(405, { Allow: 'GET, POST, PUT' });
    res.end('Method not allowed');
  } catch (error) {
    const status = error.status || 500;
    if (status === 500) console.error('Request failed:', error.message);
    if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Something went wrong. Please try again.' : error.message });
    else res.end();
  }
});

server.requestTimeout = 20_000;
server.headersTimeout = 10_000;
server.maxHeadersCount = 80;
server.listen(PORT, HOST, () => {
  console.log(`Scopewise server listening at ${IS_PRODUCTION ? APP_ORIGIN : `http://${HOST}:${PORT}`}`);
});
