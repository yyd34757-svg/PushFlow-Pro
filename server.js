const express = require('express');
const webpush = require('web-push');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || process.env.API_KEY || 'pushflow-dev-secret-change-me';
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const VAPID_FILE = path.join(DATA_DIR, 'vapid.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- VAPID ----------
let vapid;
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  vapid = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
} else if (fs.existsSync(VAPID_FILE)) {
  vapid = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
} else {
  vapid = webpush.generateVAPIDKeys();
  fs.writeFileSync(VAPID_FILE, JSON.stringify(vapid, null, 2));
  console.warn('[PushFlow] Generated VAPID keys. Set VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY in env so they survive redeploys.');
}
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', vapid.publicKey, vapid.privateKey);

// ============================================================
// Database layer — Postgres when DATABASE_URL is set (data
// survives redeploys/restarts), JSON file otherwise (local dev).
// ============================================================
const USE_PG = !!process.env.DATABASE_URL;
let pool = null;
let jsonDb = { users: [], projects: [], subscriptions: [], history: [] };

function saveJson() { fs.writeFileSync(DB_FILE, JSON.stringify(jsonDb, null, 2)); }

async function initDb() {
  if (USE_PG) {
    if (/neon\.tech/.test(process.env.DATABASE_URL)) {
      // Neon serverless driver talks HTTPS — works everywhere, no raw TCP needed.
      const { neon } = require('@neondatabase/serverless');
      const sql = neon(process.env.DATABASE_URL);
      pool = { query: async (text, params) => ({ rows: await sql.query(text, params || []) }) };
    } else {
      const { Pool } = require('pg');
      let connStr = process.env.DATABASE_URL;
      try {
        const u = new URL(connStr);
        u.searchParams.delete('channel_binding');
        u.searchParams.delete('sslmode');
        connStr = u.toString();
      } catch (e) { /* keep original */ }
      pool = new Pool({
        connectionString: connStr,
        ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
        max: 5,
      });
    }
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
        pass_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
        platform TEXT DEFAULT 'web', api_key TEXT UNIQUE NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, endpoint TEXT NOT NULL,
        keys JSONB NOT NULL, user_id TEXT, tags JSONB DEFAULT '[]', user_agent TEXT,
        created_at TIMESTAMPTZ DEFAULT now(), UNIQUE(project_id, endpoint))`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS history (
        id TEXT PRIMARY KEY, project_id TEXT, title TEXT, body TEXT, url TEXT,
        targets INT DEFAULT 0, delivered INT DEFAULT 0, failed INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT now())`);
    console.log('[PushFlow] Database: Postgres (persistent)');
  } else {
    if (fs.existsSync(DB_FILE)) {
      try { jsonDb = { ...jsonDb, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch (e) { console.error('db read failed', e); }
    }
    console.log('[PushFlow] Database: local JSON file (set DATABASE_URL for persistent Postgres)');
  }
}

const store = {
  async createUser(u) {
    if (USE_PG) await pool.query('INSERT INTO users(id,name,email,pass_hash,salt) VALUES($1,$2,$3,$4,$5)', [u.id, u.name, u.email, u.passHash, u.salt]);
    else { jsonDb.users.push(u); saveJson(); }
    return u;
  },
  async userByEmail(email) {
    if (USE_PG) { const r = await pool.query('SELECT * FROM users WHERE email=$1', [email]); const x = r.rows[0]; return x && { id: x.id, name: x.name, email: x.email, passHash: x.pass_hash, salt: x.salt }; }
    return jsonDb.users.find(u => u.email === email) || null;
  },
  async userById(id) {
    if (USE_PG) { const r = await pool.query('SELECT * FROM users WHERE id=$1', [id]); const x = r.rows[0]; return x && { id: x.id, name: x.name, email: x.email }; }
    const u = jsonDb.users.find(u => u.id === id); return u && { id: u.id, name: u.name, email: u.email };
  },
  async createProject(p) {
    if (USE_PG) await pool.query('INSERT INTO projects(id,owner_id,name,platform,api_key) VALUES($1,$2,$3,$4,$5)', [p.id, p.ownerId, p.name, p.platform, p.apiKey]);
    else { jsonDb.projects.push(p); saveJson(); }
    return p;
  },
  async projectsByOwner(ownerId) {
    if (USE_PG) { const r = await pool.query('SELECT * FROM projects WHERE owner_id=$1 ORDER BY created_at', [ownerId]); return r.rows.map(mapProject); }
    return jsonDb.projects.filter(p => p.ownerId === ownerId);
  },
  async projectById(id) {
    if (USE_PG) { const r = await pool.query('SELECT * FROM projects WHERE id=$1', [id]); return r.rows[0] ? mapProject(r.rows[0]) : null; }
    return jsonDb.projects.find(p => p.id === id) || null;
  },
  async projectByApiKey(key) {
    if (!key) return null;
    if (USE_PG) { const r = await pool.query('SELECT * FROM projects WHERE api_key=$1', [key]); return r.rows[0] ? mapProject(r.rows[0]) : null; }
    return jsonDb.projects.find(p => p.apiKey === key) || null;
  },
  async updateProjectKey(id, apiKey) {
    if (USE_PG) await pool.query('UPDATE projects SET api_key=$1 WHERE id=$2', [apiKey, id]);
    else { const p = jsonDb.projects.find(p => p.id === id); if (p) p.apiKey = apiKey; saveJson(); }
  },
  async deleteProject(id) {
    if (USE_PG) {
      await pool.query('DELETE FROM subscriptions WHERE project_id=$1', [id]);
      await pool.query('DELETE FROM history WHERE project_id=$1', [id]);
      await pool.query('DELETE FROM projects WHERE id=$1', [id]);
    } else {
      jsonDb.projects = jsonDb.projects.filter(p => p.id !== id);
      jsonDb.subscriptions = jsonDb.subscriptions.filter(s => s.projectId !== id);
      jsonDb.history = jsonDb.history.filter(h => h.projectId !== id);
      saveJson();
    }
  },
  async upsertSubscription(s) {
    if (USE_PG) {
      await pool.query(
        `INSERT INTO subscriptions(id,project_id,endpoint,keys,user_id,tags,user_agent)
         VALUES($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT(project_id,endpoint) DO UPDATE SET keys=$4, user_id=COALESCE($5,subscriptions.user_id), tags=$6`,
        [s.id, s.projectId, s.endpoint, JSON.stringify(s.keys), s.userId, JSON.stringify(s.tags || []), s.userAgent || '']);
    } else {
      const ex = jsonDb.subscriptions.find(x => x.projectId === s.projectId && x.endpoint === s.endpoint);
      if (ex) { ex.keys = s.keys; if (s.userId) ex.userId = s.userId; ex.tags = s.tags || []; }
      else jsonDb.subscriptions.push(s);
      saveJson();
    }
  },
  async subscriptions(projectId) {
    if (USE_PG) {
      const r = projectId
        ? await pool.query('SELECT * FROM subscriptions WHERE project_id=$1 ORDER BY created_at DESC', [projectId])
        : await pool.query('SELECT * FROM subscriptions ORDER BY created_at DESC');
      return r.rows.map(x => ({ id: x.id, projectId: x.project_id, endpoint: x.endpoint, keys: x.keys, userId: x.user_id, tags: x.tags || [], userAgent: x.user_agent, createdAt: x.created_at }));
    }
    return jsonDb.subscriptions.filter(s => !projectId || s.projectId === projectId);
  },
  async deleteSubscription(projectId, endpoint) {
    if (USE_PG) { const r = await pool.query('DELETE FROM subscriptions WHERE project_id=$1 AND endpoint=$2 RETURNING id', [projectId, endpoint]); return r.rows.length; }
    const before = jsonDb.subscriptions.length;
    jsonDb.subscriptions = jsonDb.subscriptions.filter(s => !(s.projectId === projectId && s.endpoint === endpoint));
    saveJson(); return before - jsonDb.subscriptions.length;
  },
  async deleteDead(projectId, endpoints) {
    if (!endpoints.length) return;
    if (USE_PG) await pool.query('DELETE FROM subscriptions WHERE project_id=$1 AND endpoint = ANY($2)', [projectId, endpoints]);
    else { jsonDb.subscriptions = jsonDb.subscriptions.filter(s => !(s.projectId === projectId && endpoints.includes(s.endpoint))); saveJson(); }
  },
  async addHistory(h) {
    if (USE_PG) await pool.query('INSERT INTO history(id,project_id,title,body,url,targets,delivered,failed) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [h.id, h.projectId, h.title, h.body, h.url, h.targets, h.delivered, h.failed]);
    else { jsonDb.history.unshift(h); jsonDb.history = jsonDb.history.slice(0, 500); saveJson(); }
  },
  async history(projectId, limit = 50) {
    if (USE_PG) {
      const r = projectId
        ? await pool.query('SELECT * FROM history WHERE project_id=$1 ORDER BY created_at DESC LIMIT $2', [projectId, limit])
        : await pool.query('SELECT * FROM history ORDER BY created_at DESC LIMIT $1', [limit]);
      return r.rows.map(x => ({ id: x.id, projectId: x.project_id, title: x.title, body: x.body, url: x.url, targets: x.targets, delivered: x.delivered, failed: x.failed, at: x.created_at }));
    }
    return jsonDb.history.filter(h => !projectId || h.projectId === projectId).slice(0, limit);
  },
  async counts() {
    if (USE_PG) {
      const r = await pool.query(`SELECT
        (SELECT COUNT(*) FROM users)::int AS users,
        (SELECT COUNT(*) FROM projects)::int AS projects,
        (SELECT COUNT(*) FROM subscriptions)::int AS subscribers,
        (SELECT COUNT(*) FROM history)::int AS campaigns,
        (SELECT COALESCE(SUM(delivered),0) FROM history)::int AS delivered,
        (SELECT COALESCE(SUM(failed),0) FROM history)::int AS failed`);
      return r.rows[0];
    }
    return {
      users: jsonDb.users.length, projects: jsonDb.projects.length,
      subscribers: jsonDb.subscriptions.length, campaigns: jsonDb.history.length,
      delivered: jsonDb.history.reduce((a, h) => a + (h.delivered || 0), 0),
      failed: jsonDb.history.reduce((a, h) => a + (h.failed || 0), 0),
    };
  },
};
function mapProject(x) { return { id: x.id, ownerId: x.owner_id, name: x.name, platform: x.platform, apiKey: x.api_key, createdAt: x.created_at }; }

// ---------- helpers ----------
const uid = () => crypto.randomUUID();
const newApiKey = () => 'pf_live_' + crypto.randomBytes(24).toString('hex');
function hashPassword(password, salt) { return crypto.scryptSync(password, salt, 64).toString('hex'); }
function makeToken(userId) {
  const payload = Buffer.from(JSON.stringify({ uid: userId, exp: Date.now() + 30 * 24 * 3600 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function readToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expect = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try { const d = JSON.parse(Buffer.from(payload, 'base64url').toString()); return d.exp > Date.now() ? d.uid : null; }
  catch { return null; }
}
function tokenFromReq(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/(?:^|;\s*)pf_token=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}
async function requireAuth(req, res, next) {
  const userId = readToken(tokenFromReq(req));
  if (!userId) return res.status(401).json({ ok: false, error: 'Please log in first' });
  const user = await store.userById(userId);
  if (!user) return res.status(401).json({ ok: false, error: 'Account not found' });
  req.user = user; next();
}
function setAuthCookie(res, userId) {
  res.setHeader('Set-Cookie', `pf_token=${makeToken(userId)}; HttpOnly; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax`);
}
const wrap = (fn) => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ ok: false, error: 'Server error' }); });

// simple auth rate limit
const attempts = new Map();
function rateLimit(req, res, next) {
  const key = req.ip + req.path;
  const now = Date.now();
  const list = (attempts.get(key) || []).filter(t => now - t < 10 * 60 * 1000);
  if (list.length >= 20) return res.status(429).json({ ok: false, error: 'Too many attempts, try again later' });
  list.push(now); attempts.set(key, list); next();
}

// ---------- middleware ----------
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-api-key, x-admin-password, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

// ---------- public ----------
app.get('/api/health', (req, res) => res.json({ ok: true, service: 'PushFlow Pro', database: USE_PG ? 'postgres' : 'json', time: new Date().toISOString() }));
app.get('/api/ping', (req, res) => res.json({ ok: true }));
app.get('/api/vapid-public-key', (req, res) => res.json({ ok: true, publicKey: vapid.publicKey }));
app.get('/api/stats', wrap(async (req, res) => res.json({ ok: true, ...(await store.counts()) })));

// ---------- auth ----------
app.post('/api/auth/signup', rateLimit, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!name) return res.status(400).json({ ok: false, error: 'Name is required' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ ok: false, error: 'Valid email is required' });
  if (password.length < 6) return res.status(400).json({ ok: false, error: 'Password must be at least 6 characters' });
  if (await store.userByEmail(email)) return res.status(409).json({ ok: false, error: 'This email already has an account. Please log in.' });
  const salt = crypto.randomBytes(16).toString('hex');
  const user = await store.createUser({ id: uid(), name, email, salt, passHash: hashPassword(password, salt) });
  const project = await store.createProject({ id: 'app_' + crypto.randomBytes(8).toString('hex'), ownerId: user.id, name: 'My First App', platform: 'web', apiKey: newApiKey() });
  setAuthCookie(res, user.id);
  res.json({ ok: true, user: { id: user.id, name, email }, token: makeToken(user.id), project });
}));

app.post('/api/auth/login', rateLimit, wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const user = await store.userByEmail(email);
  if (!user || hashPassword(password, user.salt) !== user.passHash) {
    return res.status(401).json({ ok: false, error: 'Wrong email or password' });
  }
  setAuthCookie(res, user.id);
  res.json({ ok: true, user: { id: user.id, name: user.name, email: user.email }, token: makeToken(user.id) });
}));

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'pf_token=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
  res.json({ ok: true });
});
app.get('/api/auth/me', requireAuth, (req, res) => res.json({ ok: true, user: req.user }));

// ---------- projects (apps) ----------
app.get('/api/projects', requireAuth, wrap(async (req, res) => {
  const projects = await store.projectsByOwner(req.user.id);
  const withCounts = [];
  for (const p of projects) {
    const subs = await store.subscriptions(p.id);
    withCounts.push({ ...p, subscribers: subs.length });
  }
  res.json({ ok: true, projects: withCounts });
}));

app.post('/api/projects', requireAuth, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim();
  const platform = ['web', 'android', 'ios', 'other'].includes(req.body.platform) ? req.body.platform : 'web';
  if (!name) return res.status(400).json({ ok: false, error: 'App name is required' });
  const project = await store.createProject({ id: 'app_' + crypto.randomBytes(8).toString('hex'), ownerId: req.user.id, name, platform, apiKey: newApiKey() });
  res.json({ ok: true, project: { ...project, subscribers: 0 } });
}));

async function ownProject(req, res) {
  const p = await store.projectById(req.params.id);
  if (!p || p.ownerId !== req.user.id) { res.status(404).json({ ok: false, error: 'App not found' }); return null; }
  return p;
}
app.delete('/api/projects/:id', requireAuth, wrap(async (req, res) => {
  const p = await ownProject(req, res); if (!p) return;
  await store.deleteProject(p.id);
  res.json({ ok: true });
}));
app.post('/api/projects/:id/regenerate-key', requireAuth, wrap(async (req, res) => {
  const p = await ownProject(req, res); if (!p) return;
  const apiKey = newApiKey();
  await store.updateProjectKey(p.id, apiKey);
  res.json({ ok: true, apiKey });
}));
app.get('/api/projects/:id/stats', requireAuth, wrap(async (req, res) => {
  const p = await ownProject(req, res); if (!p) return;
  const subs = await store.subscriptions(p.id);
  const hist = await store.history(p.id, 100);
  res.json({
    ok: true, subscribers: subs.length, campaigns: hist.length,
    delivered: hist.reduce((a, h) => a + (h.delivered || 0), 0),
    failed: hist.reduce((a, h) => a + (h.failed || 0), 0),
    history: hist.slice(0, 20),
  });
}));
app.get('/api/projects/:id/subscribers', requireAuth, wrap(async (req, res) => {
  const p = await ownProject(req, res); if (!p) return;
  const subs = await store.subscriptions(p.id);
  res.json({ ok: true, subscribers: subs.map(s => ({ id: s.id, userId: s.userId, tags: s.tags, createdAt: s.createdAt, userAgent: s.userAgent })) });
}));

// ---------- subscribe (called by SDK on any website/app) ----------
async function resolveProject(req) {
  const byKey = await store.projectByApiKey(req.headers['x-api-key']);
  if (byKey) return byKey;
  const pid = (req.body && (req.body.projectId || req.body.appId)) || req.query.projectId;
  return pid ? store.projectById(pid) : null;
}
app.post('/api/subscribe', wrap(async (req, res) => {
  const project = await resolveProject(req);
  if (!project) return res.status(400).json({ ok: false, error: 'projectId is required (get it from your PushFlow dashboard)' });
  const sub = req.body.subscription || req.body;
  if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
    return res.status(400).json({ ok: false, error: 'Invalid subscription object' });
  }
  await store.upsertSubscription({
    id: uid(), projectId: project.id, endpoint: sub.endpoint, keys: sub.keys,
    userId: req.body.userId ? String(req.body.userId) : null,
    tags: Array.isArray(req.body.tags) ? req.body.tags : [],
    userAgent: req.headers['user-agent'] || '',
  });
  const subs = await store.subscriptions(project.id);
  res.json({ ok: true, project: project.name, subscribers: subs.length });
}));
app.post('/api/unsubscribe', wrap(async (req, res) => {
  const project = await resolveProject(req);
  if (!project) return res.status(400).json({ ok: false, error: 'projectId is required' });
  const removed = await store.deleteSubscription(project.id, req.body.endpoint);
  res.json({ ok: true, removed });
}));

// ---------- send ----------
// Auth: x-api-key (any app/backend) OR logged-in dashboard session + projectId
// OR legacy x-admin-password (broadcast to every app).
app.post('/api/send', wrap(async (req, res) => {
  const { title, body, url, icon, image, tag, userId, tagFilter } = req.body || {};
  if (!title) return res.status(400).json({ ok: false, error: 'title is required' });

  let project = await store.projectByApiKey(req.headers['x-api-key']);
  if (!project) {
    const userIdAuth = readToken(tokenFromReq(req));
    if (userIdAuth && req.body.projectId) {
      const p = await store.projectById(req.body.projectId);
      if (p && p.ownerId === userIdAuth) project = p;
    }
  }
  const isLegacyAdmin = ADMIN_PASSWORD && req.headers['x-admin-password'] === ADMIN_PASSWORD;
  if (!project && !isLegacyAdmin) {
    return res.status(401).json({ ok: false, error: 'Unauthorized: use your app API key (x-api-key) or log in' });
  }

  let targets = await store.subscriptions(project ? project.id : null);
  if (userId) targets = targets.filter(s => s.userId === String(userId));
  if (tagFilter) targets = targets.filter(s => (s.tags || []).includes(tagFilter));

  const payload = JSON.stringify({ title, body: body || '', url: url || '/', icon: icon || '/icon.png', image: image || undefined, tag: tag || undefined });
  let delivered = 0, failed = 0;
  const deadByProject = {};
  await Promise.all(targets.map(async (s) => {
    try { await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload); delivered++; }
    catch (err) {
      failed++;
      if (err.statusCode === 404 || err.statusCode === 410) (deadByProject[s.projectId] = deadByProject[s.projectId] || []).push(s.endpoint);
    }
  }));
  let removedDead = 0;
  for (const [pid, eps] of Object.entries(deadByProject)) { await store.deleteDead(pid, eps); removedDead += eps.length; }

  const record = { id: uid(), projectId: project ? project.id : null, title, body: body || '', url: url || '/', targets: targets.length, delivered, failed, removedDead, at: new Date().toISOString() };
  await store.addHistory(record);
  res.json({ ok: true, ...record });
}));

// ---------- page routes ----------
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/signup', (req, res) => res.sendFile(path.join(__dirname, 'public', 'signup.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));

initDb()
  .then(() => app.listen(PORT, () => console.log(`[PushFlow] Running on port ${PORT}`)))
  .catch(e => { console.error('DB init failed', e); process.exit(1); });
