const express = require('express');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(express.json({ limit: '1mb' }));

const ADMIN_BAN_SECRET = (process.env.ADMIN_BAN_SECRET || '').trim();
const IP_HASH_SALT = (process.env.IP_HASH_SALT || ADMIN_BAN_SECRET || 'roulette-salt').trim();
const REDIS_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const SITE_DEPLOY_ID = (
  process.env.SITE_DEPLOY_ID ||
  process.env.VERCEL_DEPLOYMENT_ID ||
  process.env.VERCEL_GIT_COMMIT_SHA ||
  'local-dev'
).trim();

const memSessions = new Map();
const memBanById = new Map();
const memBanByIp = new Map();

async function redisCmd(...args) {
  if (!REDIS_URL || !REDIS_TOKEN) return null;
  const res = await fetch(REDIS_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(args)
  });
  if (!res.ok) throw new Error(`Redis error: ${res.status}`);
  const data = await res.json();
  return data.result;
}

async function saveSession(record) {
  memSessions.set(record.playerId, record);
  if (REDIS_URL && REDIS_TOKEN) {
    await redisCmd('HSET', 'rlt:sessions', record.playerId, JSON.stringify(record));
  }
}

async function getSession(playerId) {
  if (REDIS_URL && REDIS_TOKEN) {
    const raw = await redisCmd('HGET', 'rlt:sessions', playerId);
    if (raw) return JSON.parse(raw);
  }
  return memSessions.get(playerId) || null;
}

async function saveBan(record) {
  if (record.playerId) {
    memBanById.set(record.playerId, record);
    if (REDIS_URL && REDIS_TOKEN) {
      await redisCmd('HSET', 'rlt:bans:id', record.playerId, JSON.stringify(record));
    }
  }
  if (record.ipHash) {
    memBanByIp.set(record.ipHash, record);
    if (REDIS_URL && REDIS_TOKEN) {
      await redisCmd('HSET', 'rlt:bans:ip', record.ipHash, JSON.stringify(record));
    }
  }
}

async function findBan({ playerId, ipHash }) {
  if (ipHash) {
    if (REDIS_URL && REDIS_TOKEN) {
      const raw = await redisCmd('HGET', 'rlt:bans:ip', ipHash);
      if (raw) return JSON.parse(raw);
    }
    if (memBanByIp.has(ipHash)) return memBanByIp.get(ipHash);
  }
  if (playerId) {
    if (REDIS_URL && REDIS_TOKEN) {
      const raw = await redisCmd('HGET', 'rlt:bans:id', playerId);
      if (raw) return JSON.parse(raw);
    }
    if (memBanById.has(playerId)) return memBanById.get(playerId);
  }
  return null;
}

async function listAllBans() {
  const byId = {};
  const byIp = {};

  if (REDIS_URL && REDIS_TOKEN) {
    const [idArr, ipArr] = await Promise.all([
      redisCmd('HGETALL', 'rlt:bans:id'),
      redisCmd('HGETALL', 'rlt:bans:ip')
    ]);
    for (let i = 0; i < (idArr || []).length; i += 2) {
      byId[idArr[i]] = JSON.parse(idArr[i + 1]);
    }
    for (let i = 0; i < (ipArr || []).length; i += 2) {
      byIp[ipArr[i]] = JSON.parse(ipArr[i + 1]);
    }
  } else {
    memBanById.forEach((v, k) => { byId[k] = v; });
    memBanByIp.forEach((v, k) => { byIp[k] = v; });
  }

  const merged = new Map();
  Object.entries(byIp).forEach(([ipHash, val]) => {
    const key = val?.playerId || `ip:${ipHash}`;
    merged.set(key, {
      playerId: val?.playerId || '',
      name: val?.name || 'Unknown',
      ipHash,
      reason: val?.reason || '',
      bannedAt: val?.bannedAt || 0
    });
  });
  Object.entries(byId).forEach(([playerId, val]) => {
    const prev = merged.get(playerId) || {};
    merged.set(playerId, {
      playerId,
      name: val?.name || prev.name || 'Unknown',
      ipHash: val?.ipHash || prev.ipHash || '',
      reason: val?.reason || prev.reason || '',
      bannedAt: val?.bannedAt || prev.bannedAt || 0
    });
  });

  return Array.from(merged.values()).sort((a, b) => (b.bannedAt || 0) - (a.bannedAt || 0));
}

async function deleteBan({ playerId, ipHash }) {
  let resolvedIp = ipHash || '';
  if (playerId && !resolvedIp) {
    const existing = await findBan({ playerId, ipHash: '' });
    if (existing?.ipHash) resolvedIp = existing.ipHash;
  }

  if (playerId) {
    memBanById.delete(playerId);
    if (REDIS_URL && REDIS_TOKEN) await redisCmd('HDEL', 'rlt:bans:id', playerId);
  }
  if (resolvedIp) {
    memBanByIp.delete(resolvedIp);
    if (REDIS_URL && REDIS_TOKEN) await redisCmd('HDEL', 'rlt:bans:ip', resolvedIp);
  }

  return { playerId: playerId || null, ipHash: resolvedIp || null };
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length > 0) return xff.split(',')[0].trim();
  return req.headers['x-real-ip'] || req.socket?.remoteAddress || '0.0.0.0';
}

function hashIp(ip) {
  return crypto.createHmac('sha256', IP_HASH_SALT).update(String(ip)).digest('hex');
}

function normalizePlayerId(raw) {
  const id = String(raw || '').trim().toUpperCase();
  return /^RLT-[A-Z0-9]{4,16}$/.test(id) ? id : '';
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  return header.split(';').reduce((acc, part) => {
    const i = part.indexOf('=');
    if (i > -1) acc[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    return acc;
  }, {});
}

function isAuthorizedAdmin(req) {
  if (!ADMIN_BAN_SECRET) return false;
  const provided = String(req.headers['x-admin-secret'] || '').trim();
  if (!provided || provided.length !== ADMIN_BAN_SECRET.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(ADMIN_BAN_SECRET));
}

function renderBannedPage(res) {
  return res
    .status(403)
    .set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
    .set('X-Site-Deploy-Id', SITE_DEPLOY_ID)
    .type('html')
    .send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>BANNED</title>
  <style>
    html, body {
      margin: 0;
      width: 100vw;
      height: 100vh;
      background: #050505;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      font-family: 'Bebas Neue', Impact, sans-serif;
    }
    .ban-text {
      color: #ff0000;
      font-size: clamp(5rem, 22vw, 18rem);
      letter-spacing: 0.12em;
      text-shadow: 0 0 45px rgba(255, 0, 0, 0.85);
      user-select: none;
    }
  </style>
</head>
<body><div class="ban-text">BANNED</div></body>
</html>`);
}

// Site-wide ban enforcement BEFORE static files and API routes
app.use(async (req, res, next) => {
  try {
    const ipHash = hashIp(getClientIp(req));
    const cookies = parseCookies(req);
    const playerId = normalizePlayerId(req.headers['x-player-id']) || normalizePlayerId(cookies.roulette_player_id);

    const ban = await findBan({ playerId, ipHash });
    if (ban) {
      if (req.path.startsWith('/api/')) {
        return res
          .status(403)
          .set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
          .set('X-Site-Deploy-Id', SITE_DEPLOY_ID)
          .json({ banned: true, deployId: SITE_DEPLOY_ID, reason: ban.reason || 'BANNED' });
      }
      return renderBannedPage(res);
    }

    res.set('X-Site-Deploy-Id', SITE_DEPLOY_ID);
    req.ipHash = ipHash;
    return next();
  } catch (err) {
    console.error('Ban middleware error:', err);
    return next();
  }
});

app.get('/api/ban-status', async (req, res) => {
  const ipHash = req.ipHash || hashIp(getClientIp(req));
  const cookies = parseCookies(req);
  const playerId = normalizePlayerId(req.headers['x-player-id']) || normalizePlayerId(cookies.roulette_player_id);
  const ban = await findBan({ playerId, ipHash });
  res
    .set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
    .set('X-Site-Deploy-Id', SITE_DEPLOY_ID);
  if (ban) {
    return res.status(403).json({ banned: true, deployId: SITE_DEPLOY_ID, reason: ban.reason || 'BANNED' });
  }
  return res.json({ banned: false, deployId: SITE_DEPLOY_ID });
});

app.post('/api/session/register', async (req, res) => {
  const playerId = normalizePlayerId(req.body?.playerId);
  const name = String(req.body?.name || '').trim().slice(0, 30) || 'Player';
  const ipHash = req.ipHash || hashIp(getClientIp(req));

  const ban = await findBan({ playerId, ipHash });
  if (ban) {
    return res
      .status(403)
      .set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
      .set('X-Site-Deploy-Id', SITE_DEPLOY_ID)
      .json({ banned: true, deployId: SITE_DEPLOY_ID, reason: ban.reason || 'BANNED' });
  }

  if (playerId) {
    await saveSession({ playerId, name, ipHash, seenAt: Date.now() });
  }
  return res.json({ ok: true, deployId: SITE_DEPLOY_ID });
});

app.post('/api/ban', async (req, res) => {
  if (!isAuthorizedAdmin(req)) return res.status(401).json({ error: 'Unauthorized' });

  const playerId = normalizePlayerId(req.body?.playerId);
  let ipHash = String(req.body?.ipHash || '').trim();
  let name = String(req.body?.name || '').trim().slice(0, 30);

  if (playerId) {
    const sess = await getSession(playerId);
    if (sess) {
      if (!ipHash && sess.ipHash) ipHash = sess.ipHash;
      if (!name && sess.name) name = sess.name;
    }
  }

  if (!playerId && !ipHash) return res.status(400).json({ error: 'Missing playerId or ipHash' });

  const record = {
    playerId: playerId || null,
    name: name || 'Unknown',
    ipHash: ipHash || null,
    reason: String(req.body?.reason || 'Permanent site ban').slice(0, 140),
    deployId: SITE_DEPLOY_ID,
    bannedAt: Date.now()
  };

  await saveBan(record);
  return res.json({ ok: true, deployId: SITE_DEPLOY_ID, ban: record });
});

app.get('/api/bans', async (req, res) => {
  if (!isAuthorizedAdmin(req)) return res.status(401).json({ error: 'Unauthorized' });
  const bans = await listAllBans();
  return res.json({ ok: true, deployId: SITE_DEPLOY_ID, bans });
});

app.post('/api/unban', async (req, res) => {
  if (!isAuthorizedAdmin(req)) return res.status(401).json({ error: 'Unauthorized' });

  const playerId = normalizePlayerId(req.body?.playerId);
  const ipHash = String(req.body?.ipHash || '').trim();
  if (!playerId && !ipHash) return res.status(400).json({ error: 'Missing playerId or ipHash' });

  const removed = await deleteBan({ playerId, ipHash });
  return res.json({ ok: true, deployId: SITE_DEPLOY_ID, ...removed });
});

app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server listening on ${PORT} (deploy: ${SITE_DEPLOY_ID})`));
