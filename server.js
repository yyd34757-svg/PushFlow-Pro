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
let jsonDb = { users: [], projects: [], subscriptions: [], history: [], devices: [], pending: [] };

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
    await pool.query(`
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, token TEXT NOT NULL,
        platform TEXT DEFAULT 'android', user_id TEXT, tags JSONB DEFAULT '[]',
        created_at TIMESTAMPTZ DEFAULT now(), UNIQUE(project_id, token))`);
    await pool.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS fcm_service_account TEXT`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS pending_messages (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, device_token TEXT NOT NULL,
        title TEXT, body TEXT, url TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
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
      await pool.query('DELETE FROM devices WHERE project_id=$1', [id]);
      await pool.query('DELETE FROM history WHERE project_id=$1', [id]);
      await pool.query('DELETE FROM projects WHERE id=$1', [id]);
    } else {
      jsonDb.projects = jsonDb.projects.filter(p => p.id !== id);
      jsonDb.subscriptions = jsonDb.subscriptions.filter(s => s.projectId !== id);
      jsonDb.devices = (jsonDb.devices || []).filter(d => d.projectId !== id);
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
  async setProjectFcm(id, serviceAccountJson) {
    if (USE_PG) await pool.query('UPDATE projects SET fcm_service_account=$1 WHERE id=$2', [serviceAccountJson, id]);
    else { const p = jsonDb.projects.find(p => p.id === id); if (p) p.fcmServiceAccount = serviceAccountJson; saveJson(); }
  },
  async upsertDevice(d) {
    if (USE_PG) {
      await pool.query(
        `INSERT INTO devices(id,project_id,token,platform,user_id,tags) VALUES($1,$2,$3,$4,$5,$6)
         ON CONFLICT(project_id,token) DO UPDATE SET platform=$4, user_id=COALESCE($5,devices.user_id), tags=$6`,
        [d.id, d.projectId, d.token, d.platform, d.userId, JSON.stringify(d.tags || [])]);
    } else {
      const ex = jsonDb.devices.find(x => x.projectId === d.projectId && x.token === d.token);
      if (ex) { ex.platform = d.platform; if (d.userId) ex.userId = d.userId; ex.tags = d.tags || []; }
      else jsonDb.devices.push(d);
      saveJson();
    }
  },
  async devices(projectId) {
    if (USE_PG) {
      const r = await pool.query('SELECT * FROM devices WHERE project_id=$1 ORDER BY created_at DESC', [projectId]);
      return r.rows.map(x => ({ id: x.id, projectId: x.project_id, token: x.token, platform: x.platform, userId: x.user_id, tags: x.tags || [], createdAt: x.created_at }));
    }
    return (jsonDb.devices || []).filter(d => d.projectId === projectId);
  },
  async deleteDevice(projectId, token) {
    if (USE_PG) { const r = await pool.query('DELETE FROM devices WHERE project_id=$1 AND token=$2 RETURNING id', [projectId, token]); return r.rows.length; }
    const before = (jsonDb.devices || []).length;
    jsonDb.devices = (jsonDb.devices || []).filter(d => !(d.projectId === projectId && d.token === token));
    saveJson(); return before - jsonDb.devices.length;
  },
  async deleteDeadDevices(projectId, tokens) {
    if (!tokens.length) return;
    if (USE_PG) await pool.query('DELETE FROM devices WHERE project_id=$1 AND token = ANY($2)', [projectId, tokens]);
    else { jsonDb.devices = (jsonDb.devices || []).filter(d => !(d.projectId === projectId && tokens.includes(d.token))); saveJson(); }
  },
  async queueMessage(m) {
    if (USE_PG) await pool.query('INSERT INTO pending_messages(id,project_id,device_token,title,body,url) VALUES($1,$2,$3,$4,$5,$6)',
      [m.id, m.projectId, m.deviceToken, m.title, m.body, m.url]);
    else { (jsonDb.pending = jsonDb.pending || []).push(m); saveJson(); }
  },
  async pendingFor(projectId, token) {
    if (USE_PG) {
      const r = await pool.query('SELECT * FROM pending_messages WHERE project_id=$1 AND device_token=$2 ORDER BY created_at', [projectId, token]);
      return r.rows.map(x => ({ id: x.id, title: x.title, body: x.body, url: x.url }));
    }
    return (jsonDb.pending || []).filter(m => m.projectId === projectId && m.deviceToken === token);
  },
  async clearPending(ids) {
    if (!ids.length) return;
    if (USE_PG) await pool.query('DELETE FROM pending_messages WHERE id = ANY($1)', [ids]);
    else { jsonDb.pending = (jsonDb.pending || []).filter(m => !ids.includes(m.id)); saveJson(); }
  },
  async counts() {
    if (USE_PG) {
      const r = await pool.query(`SELECT
        (SELECT COUNT(*) FROM users)::int AS users,
        (SELECT COUNT(*) FROM projects)::int AS projects,
        (SELECT COUNT(*) FROM subscriptions)::int AS subscribers,
        (SELECT COUNT(*) FROM devices)::int AS devices,
        (SELECT COUNT(*) FROM history)::int AS campaigns,
        (SELECT COALESCE(SUM(delivered),0) FROM history)::int AS delivered,
        (SELECT COALESCE(SUM(failed),0) FROM history)::int AS failed`);
      return r.rows[0];
    }
    return {
      users: jsonDb.users.length, projects: jsonDb.projects.length,
      subscribers: jsonDb.subscriptions.length, devices: (jsonDb.devices || []).length, campaigns: jsonDb.history.length,
      delivered: jsonDb.history.reduce((a, h) => a + (h.delivered || 0), 0),
      failed: jsonDb.history.reduce((a, h) => a + (h.failed || 0), 0),
    };
  },
};
function mapProject(x) { return { id: x.id, ownerId: x.owner_id, name: x.name, platform: x.platform, apiKey: x.api_key, createdAt: x.created_at, fcmConnected: !!x.fcm_service_account, _fcm: x.fcm_service_account || null }; }
function publicProject(p) { if (!p) return p; const { _fcm, fcmServiceAccount, ...rest } = p; return { ...rest, fcmConnected: !!(p._fcm || p.fcmServiceAccount) }; }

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
  res.json({ ok: true, user: { id: user.id, name, email }, token: makeToken(user.id), project: publicProject(project) });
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
    const devs = await store.devices(p.id);
    withCounts.push({ ...publicProject(p), subscribers: subs.length, devices: devs.length });
  }
  res.json({ ok: true, projects: withCounts });
}));

app.post('/api/projects', requireAuth, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim();
  const platform = ['web', 'android', 'ios', 'other'].includes(req.body.platform) ? req.body.platform : 'web';
  if (!name) return res.status(400).json({ ok: false, error: 'App name is required' });
  const project = await store.createProject({ id: 'app_' + crypto.randomBytes(8).toString('hex'), ownerId: req.user.id, name, platform, apiKey: newApiKey() });
  res.json({ ok: true, project: { ...publicProject(project), subscribers: 0, devices: 0 } });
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
  const devs = await store.devices(p.id);
  const hist = await store.history(p.id, 100);
  res.json({
    ok: true, subscribers: subs.length, devices: devs.length, fcmConnected: !!(p._fcm || p.fcmServiceAccount), campaigns: hist.length,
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



// ============================================================
// PushFlow OWN push channel — no third party at all.
// The app keeps a WebSocket to this server (foreground service
// on Android). Online devices get the push instantly; offline
// devices get it queued in the database and delivered the
// moment they reconnect. No Google, no Firebase, no middleman.
// ============================================================
const nativeSockets = new Map(); // "projectId:token" -> ws
app.post('/api/devices/native', wrap(async (req, res) => {
  const project = await resolveProject(req);
  if (!project) return res.status(400).json({ ok: false, error: 'projectId is required (get it from your PushFlow dashboard)' });
  const deviceToken = 'pf_dev_' + crypto.randomBytes(24).toString('hex');
  await store.upsertDevice({
    id: uid(), projectId: project.id, token: deviceToken,
    platform: (req.body.platform === 'ios' ? 'ios' : 'android') + '-native',
    userId: req.body.userId ? String(req.body.userId) : null,
    tags: Array.isArray(req.body.tags) ? req.body.tags : [],
  });
  res.json({ ok: true, project: project.name, deviceToken, wsPath: '/ws' });
}));

async function deliverNative(project, devices, msg) {
  let delivered = 0, queued = 0;
  for (const d of devices) {
    const ws = nativeSockets.get(project.id + ':' + d.token);
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'push', title: msg.title, body: msg.body || '', url: msg.url || '/', at: new Date().toISOString() }));
      delivered++;
    } else {
      await store.queueMessage({ id: uid(), projectId: project.id, deviceToken: d.token, title: msg.title, body: msg.body || '', url: msg.url || '/' });
      queued++;
    }
  }
  return { delivered, queued };
}

function attachWebSocket(server) {
  const { WebSocketServer } = require('ws');
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', async (ws, req) => {
    try {
      const u = new URL(req.url, 'http://localhost');
      const projectId = u.searchParams.get('projectId');
      const token = u.searchParams.get('token');
      const devs = projectId ? await store.devices(projectId) : [];
      const device = devs.find(d => d.token === token && String(d.platform).endsWith('-native'));
      if (!device) { ws.close(4401, 'unknown device'); return; }
      const key = projectId + ':' + token;
      const old = nativeSockets.get(key);
      if (old && old !== ws) try { old.close(4400, 'replaced'); } catch {}
      nativeSockets.set(key, ws);
      ws.isAlive = true;
      ws.on('pong', () => { ws.isAlive = true; });
      ws.on('close', () => { if (nativeSockets.get(key) === ws) nativeSockets.delete(key); });
      ws.send(JSON.stringify({ type: 'connected', project: projectId }));
      const pending = await store.pendingFor(projectId, token);
      for (const m of pending) ws.send(JSON.stringify({ type: 'push', title: m.title, body: m.body, url: m.url, queued: true }));
      if (pending.length) await store.clearPending(pending.map(m => m.id));
    } catch (e) { try { ws.close(4500, 'error'); } catch {} }
  });
  setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { try { ws.terminate(); } catch {} continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }, 30000).unref();
  console.log('[PushFlow] Own push WebSocket ready at /ws');
}

// ============================================================
// Real FCM (Firebase Cloud Messaging) — sends into native
// Android/iOS apps through Google's own channel, using the
// app owner's Firebase service account. This is the ONLY way
// native apps can receive push; PushFlow manages it for you.
// ============================================================
const fcmTokenCache = new Map(); // client_email -> {token, exp}
async function fcmAccessToken(sa) {
  const cached = fcmTokenCache.get(sa.client_email);
  if (cached && cached.exp > Date.now() + 60000) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  })).toString('base64url');
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(header + '.' + claims);
  const jwt = header + '.' + claims + '.' + signer.sign(sa.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }), signal: AbortSignal.timeout(20000),
  }).then(x => x.json());
  if (!r.access_token) throw new Error('FCM auth failed: ' + (r.error_description || r.error || 'unknown'));
  fcmTokenCache.set(sa.client_email, { token: r.access_token, exp: Date.now() + (r.expires_in || 3600) * 1000 });
  return r.access_token;
}
async function sendFcm(project, devices, msg) {
  const raw = project._fcm || project.fcmServiceAccount;
  if (!raw || !devices.length) return { delivered: 0, failed: 0, dead: [], skipped: devices.length };
  let sa;
  try { sa = JSON.parse(raw); } catch { return { delivered: 0, failed: devices.length, dead: [], error: 'Saved Firebase key is not valid JSON' }; }
  let accessToken;
  try { accessToken = await fcmAccessToken(sa); }
  catch (e) { return { delivered: 0, failed: devices.length, dead: [], error: e.message }; }
  let delivered = 0, failed = 0; const dead = [];
  await Promise.all(devices.map(async (d) => {
    try {
      const r = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken }, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ message: {
          token: d.token,
          notification: { title: msg.title, body: msg.body || '' },
          data: { url: msg.url || '/', title: msg.title, body: msg.body || '' },
          android: { priority: 'high', notification: { sound: 'default', click_action: 'FLUTTER_NOTIFICATION_CLICK' } },
          apns: { payload: { aps: { sound: 'default' } } },
        } }),
      });
      if (r.ok) delivered++;
      else {
        failed++;
        const err = await r.json().catch(() => ({}));
        const status = err && err.error && err.error.status;
        if (status === 'UNREGISTERED' || status === 'INVALID_ARGUMENT') dead.push(d.token);
      }
    } catch { failed++; }
  }));
  return { delivered, failed, dead, skipped: 0 };
}

// Save / remove the Firebase service account for an app (dashboard)
app.post('/api/projects/:id/fcm', requireAuth, wrap(async (req, res) => {
  const p = await ownProject(req, res); if (!p) return;
  const raw = req.body.serviceAccount;
  if (!raw) { await store.setProjectFcm(p.id, null); return res.json({ ok: true, fcmConnected: false }); }
  let sa;
  try { sa = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return res.status(400).json({ ok: false, error: 'That is not valid JSON. Paste the full service account file.' }); }
  if (!sa.project_id || !sa.client_email || !sa.private_key) {
    return res.status(400).json({ ok: false, error: 'Missing project_id / client_email / private_key — download it from Firebase Console > Project settings > Service accounts > Generate new private key.' });
  }
  // verify the key really works before saving
  try { await fcmAccessToken(sa); }
  catch (e) { return res.status(400).json({ ok: false, error: 'Firebase rejected this key: ' + e.message }); }
  await store.setProjectFcm(p.id, JSON.stringify(sa));
  res.json({ ok: true, fcmConnected: true, firebaseProject: sa.project_id });
}));

// Register a native app device token (called from Android/iOS app)
app.post('/api/devices', wrap(async (req, res) => {
  const project = await resolveProject(req);
  if (!project) return res.status(400).json({ ok: false, error: 'projectId is required (get it from your PushFlow dashboard)' });
  const token = String(req.body.token || '').trim();
  if (!token) return res.status(400).json({ ok: false, error: 'token is required (the FCM registration token from your app)' });
  await store.upsertDevice({
    id: uid(), projectId: project.id, token,
    platform: ['android', 'ios'].includes(req.body.platform) ? req.body.platform : 'android',
    userId: req.body.userId ? String(req.body.userId) : null,
    tags: Array.isArray(req.body.tags) ? req.body.tags : [],
  });
  const devs = await store.devices(project.id);
  res.json({ ok: true, project: project.name, devices: devs.length });
}));
app.post('/api/devices/unregister', wrap(async (req, res) => {
  const project = await resolveProject(req);
  if (!project) return res.status(400).json({ ok: false, error: 'projectId is required' });
  const removed = await store.deleteDevice(project.id, String(req.body.token || ''));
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

  // Native app devices via real FCM
  let fcm = { delivered: 0, failed: 0, skipped: 0 };
  let native = { delivered: 0, queued: 0 };
  if (project) {
    let devs = await store.devices(project.id);
    if (userId) devs = devs.filter(d => d.userId === String(userId));
    if (tagFilter) devs = devs.filter(d => (d.tags || []).includes(tagFilter));
    const nativeDevs = devs.filter(d => String(d.platform).endsWith('-native'));
    const fcmDevs = devs.filter(d => !String(d.platform).endsWith('-native'));
    native = await deliverNative(project, nativeDevs, { title, body, url });
    delivered += native.delivered;
    fcm = await sendFcm(project, fcmDevs, { title, body, url });
    delivered += fcm.delivered; failed += fcm.failed;
    if (fcm.dead && fcm.dead.length) { await store.deleteDeadDevices(project.id, fcm.dead); removedDead += fcm.dead.length; }
    targets = targets.concat(devs);
  }

  const record = { id: uid(), projectId: project ? project.id : null, title, body: body || '', url: url || '/', targets: targets.length, delivered, failed, removedDead, fcmDelivered: fcm.delivered, fcmSkipped: fcm.skipped || 0, nativeDelivered: native.delivered, nativeQueued: native.queued, fcmError: fcm.error || undefined, at: new Date().toISOString() };
  await store.addHistory(record);
  res.json({ ok: true, ...record });
}));

// ---------- page routes ----------
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/signup', (req, res) => res.sendFile(path.join(__dirname, 'public', 'signup.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));

initDb()
  .then(() => { const server = app.listen(PORT, () => console.log(`[PushFlow] Running on port ${PORT}`)); attachWebSocket(server); })
  .catch(e => { console.error('DB init failed', e); process.exit(1); });
