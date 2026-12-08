const express = require('express');
const webpush = require('web-push');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const API_KEY = process.env.API_KEY || 'change-me-api-key';
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const VAPID_FILE = path.join(DATA_DIR, 'vapid.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- VAPID keys (env first, else generate + save locally) ----------
let vapid;
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  vapid = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
} else if (fs.existsSync(VAPID_FILE)) {
  vapid = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
} else {
  vapid = webpush.generateVAPIDKeys();
  fs.writeFileSync(VAPID_FILE, JSON.stringify(vapid, null, 2));
  console.warn('[PushFlow] Generated new VAPID keys. Set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY in Railway Variables so they survive redeploys.');
}
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', vapid.publicKey, vapid.privateKey);

// ---------- Tiny JSON store ----------
let db = { subscriptions: [], history: [] };
if (fs.existsSync(DB_FILE)) {
  try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch (e) { console.error('db read failed', e); }
}
function save() { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); }

// ---------- Middleware ----------
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-api-key, x-admin-password');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

function isAdmin(req) {
  return req.headers['x-admin-password'] === ADMIN_PASSWORD || req.headers['x-api-key'] === API_KEY;
}
function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, error: 'Unauthorized: wrong admin password / API key' });
  next();
}

// ---------- Public / health ----------
app.get('/api/health', (req, res) => res.json({ ok: true, service: 'PushFlow Pro', time: new Date().toISOString() }));
app.get('/api/ping', (req, res) => res.json({ ok: true }));
app.get('/api/vapid-public-key', (req, res) => res.json({ ok: true, publicKey: vapid.publicKey }));

app.get('/api/stats', (req, res) => {
  const sent = db.history.reduce((a, h) => a + (h.delivered || 0), 0);
  const failed = db.history.reduce((a, h) => a + (h.failed || 0), 0);
  res.json({ ok: true, subscribers: db.subscriptions.length, campaigns: db.history.length, delivered: sent, failed });
});

// ---------- Subscribe / unsubscribe ----------
app.post('/api/subscribe', (req, res) => {
  const sub = req.body && req.body.subscription ? req.body.subscription : req.body;
  if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
    return res.status(400).json({ ok: false, error: 'Invalid subscription object' });
  }
  const existing = db.subscriptions.find(s => s.endpoint === sub.endpoint);
  if (existing) {
    existing.keys = sub.keys;
    existing.updatedAt = new Date().toISOString();
    if (req.body.userId) existing.userId = String(req.body.userId);
    if (req.body.tags) existing.tags = req.body.tags;
  } else {
    db.subscriptions.push({
      id: crypto.randomUUID(),
      endpoint: sub.endpoint,
      keys: sub.keys,
      userId: req.body.userId ? String(req.body.userId) : null,
      tags: Array.isArray(req.body.tags) ? req.body.tags : [],
      userAgent: req.headers['user-agent'] || '',
      createdAt: new Date().toISOString(),
    });
  }
  save();
  res.json({ ok: true, subscribers: db.subscriptions.length });
});

app.post('/api/unsubscribe', (req, res) => {
  const endpoint = req.body && req.body.endpoint;
  const before = db.subscriptions.length;
  db.subscriptions = db.subscriptions.filter(s => s.endpoint !== endpoint);
  save();
  res.json({ ok: true, removed: before - db.subscriptions.length });
});

// ---------- Admin ----------
app.get('/api/subscribers', requireAdmin, (req, res) => {
  res.json({ ok: true, subscribers: db.subscriptions.map(s => ({ id: s.id, userId: s.userId, tags: s.tags, createdAt: s.createdAt, userAgent: s.userAgent })) });
});
app.get('/api/history', requireAdmin, (req, res) => res.json({ ok: true, history: db.history.slice(0, 50) }));

// Send: { title, body, url, icon, image, tag, userId?, tagFilter? }
// No userId/tagFilter = broadcast to everyone (like Firebase topic "all").
app.post('/api/send', requireAdmin, async (req, res) => {
  const { title, body, url, icon, image, tag, userId, tagFilter } = req.body || {};
  if (!title) return res.status(400).json({ ok: false, error: 'title is required' });

  let targets = db.subscriptions;
  if (userId) targets = targets.filter(s => s.userId === String(userId));
  if (tagFilter) targets = targets.filter(s => (s.tags || []).includes(tagFilter));

  const payload = JSON.stringify({
    title, body: body || '', url: url || '/', icon: icon || '/icon.png',
    image: image || undefined, tag: tag || undefined,
  });

  let delivered = 0, failed = 0;
  const dead = [];
  await Promise.all(targets.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload);
      delivered++;
    } catch (err) {
      failed++;
      if (err.statusCode === 404 || err.statusCode === 410) dead.push(s.endpoint);
    }
  }));
  if (dead.length) { db.subscriptions = db.subscriptions.filter(s => !dead.includes(s.endpoint)); }

  const record = { id: crypto.randomUUID(), title, body: body || '', url: url || '/', targets: targets.length, delivered, failed, removedDead: dead.length, at: new Date().toISOString() };
  db.history.unshift(record);
  db.history = db.history.slice(0, 100);
  save();
  res.json({ ok: true, ...record });
});

app.listen(PORT, () => console.log(`[PushFlow] Running on port ${PORT}`));
