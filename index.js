const express = require('express');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const IP_SALT = process.env.IP_HASH_SALT || 'roulette2-change-this-salt';
const ADMIN_BAN_SECRET = process.env.ADMIN_BAN_SECRET || '';
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || '';

// In-memory fallback (ephemeral on Vercel serverless; swap for Redis/DB for permanent bans)
const bannedIds = new Set();
const bannedIpHashes = new Set();
const idToIpHash = new Map();
const joinLogs = [];

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length > 0) {
    return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || '0.0.0.0';
}

function hashIp(ip) {
  return crypto.createHmac('sha256', IP_SALT).update(String(ip)).digest('hex');
}

function isAuthorizedAdmin(req) {
  if (!ADMIN_BAN_SECRET) return false;
  const token = req.headers['x-admin-secret'];
  return typeof token === 'string' && token === ADMIN_BAN_SECRET;
}

app.post('/api/session/register', async (req, res) => {
  const playerId = String(req.body?.playerId || '').trim().slice(0, 32);
  const name = String(req.body?.name || 'Player').trim().slice(0, 30);
  const code = String(req.body?.code || '').trim().toUpperCase().slice(0, 6);
  const role = req.body?.role === 'host' ? 'host' : 'guest';

  if (!playerId) {
    return res.status(400).json({ error: 'Missing playerId' });
  }

  const ip = getClientIp(req);
  const ipHash = hashIp(ip);

  if (bannedIds.has(playerId) || bannedIpHashes.has(ipHash)) {
    return res.status(403).json({
      banned: true,
      reason: 'You are banned from this server.'
    });
  }

  idToIpHash.set(playerId, ipHash);

  const entry = {
    playerId,
    name,
    code,
    role,
    ipHash: ipHash.slice(0, 12),
    joinedAt: new Date().toISOString()
  };
  joinLogs.push(entry);
  if (joinLogs.length > 500) joinLogs.shift();

  if (DISCORD_WEBHOOK_URL) {
    fetch(DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: `**${name}** (\`${playerId}\`, ${role}) joined lobby \`${code}\` | ipHash: \`${entry.ipHash}\``
      })
    }).catch(() => {});
  }

  return res.json({ banned: false, playerId, ipHashPrefix: entry.ipHash });
});

app.post('/api/ban', (req, res) => {
  if (!isAuthorizedAdmin(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const targetId = String(req.body?.playerId || '').trim();
  const explicitIpHash = String(req.body?.ipHash || '').trim();
  const ipHash = explicitIpHash || idToIpHash.get(targetId) || '';

  if (targetId) bannedIds.add(targetId);
  if (ipHash) bannedIpHashes.add(ipHash);

  return res.json({
    ok: true,
    bannedId: targetId || null,
    bannedIpHash: ipHash || null
  });
});

app.get('/api/logs', (req, res) => {
  if (!isAuthorizedAdmin(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  return res.json({ logs: joinLogs.slice(-100) });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

if (require.main === module) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`THE ROULETTE 2 running on :${port}`));
}

module.exports = app;
