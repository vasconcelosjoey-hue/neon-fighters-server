'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 10000;
const HOST = '0.0.0.0';
const MAX_PLAYERS_PER_ROOM = 2;
const MAX_MESSAGE_BYTES = 64 * 1024;
const ROOM_CODE_ALPHABET = '0123456789';
const ROOM_CODE_LENGTH = 5;
const GAME_HTML_PATH = path.join(__dirname, 'public-index.html');
const RANKING_PATH = path.join(__dirname, 'ranking.json');
const MAX_RANKING_ENTRIES = 100;
// Ranking permanente (opcional): banco Redis gratuito do Upstash via REST.
// Sem estas variáveis, o ranking fica só no arquivo local, que no plano
// gratuito do Render é apagado a cada reinício, nova publicação ou pausa.
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const RANKING_KEY = 'neon-fighters:ranking';

/** @type {Map<string, Set<import('ws').WebSocket>>} */
const rooms = new Map();

let rankingEntries = [];
try {
  const parsed = JSON.parse(fs.readFileSync(RANKING_PATH, 'utf8'));
  if (Array.isArray(parsed)) rankingEntries = parsed;
} catch {
  rankingEntries = [];
}

async function redisCommand(command) {
  const response = await fetch(UPSTASH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${UPSTASH_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
  });
  if (!response.ok) throw new Error(`upstash_${response.status}`);
  const data = await response.json();
  return data.result;
}

async function loadRanking() {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return;
  try {
    const stored = await redisCommand(['GET', RANKING_KEY]);
    if (stored) {
      const parsed = JSON.parse(stored);
      if (Array.isArray(parsed)) rankingEntries = parsed;
    }
  } catch (error) {
    console.error('ranking_load_failed', error.message);
  }
}
loadRanking();

function saveRanking() {
  fs.writeFile(RANKING_PATH, JSON.stringify(rankingEntries, null, 2), () => {});
  if (UPSTASH_URL && UPSTASH_TOKEN) {
    redisCommand(['SET', RANKING_KEY, JSON.stringify(rankingEntries)]).catch((error) => {
      console.error('ranking_save_failed', error.message);
    });
  }
}

function cleanText(value, maxLength) {
  return String(value || '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLength);
}

function cleanNumber(value, max) {
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(number, max);
}

function rankingPayload() {
  const sorted = rankingEntries
    .slice()
    .sort((a, b) => b.score - a.score || b.kills - a.kills || b.phase - a.phase);
  const kept = [];
  const counts = { solo: 0, multiplayer: 0 };
  for (const entry of sorted) {
    const mode = entry.mode === 'multiplayer' ? 'multiplayer' : 'solo';
    if (counts[mode] >= MAX_RANKING_ENTRIES) continue;
    counts[mode] += 1;
    kept.push({ position: counts[mode], ...entry, mode });
  }
  return kept;
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(payload));
}

function send(socket, payload) {
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify(payload));
}

function sendError(socket, code, message) {
  send(socket, { type: 'error', code, message });
}

function normalizeRoomCode(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

function generateRoomCode() {
  let code;
  do {
    code = Array.from({ length: ROOM_CODE_LENGTH }, () => {
      return ROOM_CODE_ALPHABET[crypto.randomInt(ROOM_CODE_ALPHABET.length)];
    }).join('');
  } while (rooms.has(code));
  return code;
}

function roomPayload(type, socket, extra = {}) {
  const room = rooms.get(socket.roomCode);
  return {
    type,
    roomCode: socket.roomCode,
    playerId: socket.playerId,
    players: room ? room.size : 0,
    maxPlayers: MAX_PLAYERS_PER_ROOM,
    ...extra,
  };
}

function broadcastToRoom(roomCode, payload, exceptSocket = null) {
  const room = rooms.get(roomCode);
  if (!room) return;
  for (const client of room) {
    if (client !== exceptSocket) send(client, payload);
  }
}

function leaveCurrentRoom(socket, notify = true) {
  const roomCode = socket.roomCode;
  if (!roomCode) return;

  const room = rooms.get(roomCode);
  socket.roomCode = null;

  if (!room) return;
  room.delete(socket);

  if (room.size === 0) {
    rooms.delete(roomCode);
    return;
  }

  if (notify) {
    broadcastToRoom(roomCode, {
      type: 'player_left',
      roomCode,
      playerId: socket.playerId,
      players: room.size,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
    });
  }
}

function joinRoom(socket, roomCode, created) {
  let room = rooms.get(roomCode);
  if (!room) {
    if (!created) {
      sendError(socket, 'ROOM_NOT_FOUND', 'Sala não encontrada.');
      return false;
    }
    room = new Set();
    rooms.set(roomCode, room);
  }

  if (room.size >= MAX_PLAYERS_PER_ROOM) {
    sendError(socket, 'ROOM_FULL', 'A sala já possui dois jogadores.');
    return false;
  }

  leaveCurrentRoom(socket);
  socket.roomCode = roomCode;
  room.add(socket);

  send(socket, roomPayload(created ? 'room_created' : 'room_joined', socket));
  broadcastToRoom(roomCode, {
    type: 'player_joined',
    roomCode,
    playerId: socket.playerId,
    players: room.size,
    maxPlayers: MAX_PLAYERS_PER_ROOM,
  }, socket);

  return true;
}

function relayMessage(socket, message) {
  if (!socket.roomCode) {
    sendError(socket, 'NOT_IN_ROOM', 'Entre em uma sala antes de enviar mensagens do jogo.');
    return;
  }

  const room = rooms.get(socket.roomCode);
  if (!room || !room.has(socket)) {
    socket.roomCode = null;
    sendError(socket, 'ROOM_NOT_FOUND', 'A sala não existe mais.');
    return;
  }

  const payload = {
    type: message.type,
    roomCode: socket.roomCode,
    fromPlayerId: socket.playerId,
    data: message.data ?? null,
    sentAt: Date.now(),
  };

  broadcastToRoom(socket.roomCode, payload, socket);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS' && url.pathname === '/ranking') {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/ranking') {
    sendJson(res, 200, { ok: true, ranking: rankingPayload() });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/ranking') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 16 * 1024) req.destroy();
    });
    req.on('end', () => {
      let data;
      try {
        data = JSON.parse(body || '{}');
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid_json' });
        return;
      }
      const name = (cleanText(data.name, 24) || 'Jogador').toUpperCase();
      const entry = {
        id: crypto.randomUUID(),
        name,
        score: cleanNumber(data.score, 100000000),
        kills: cleanNumber(data.kills, 1000000),
        phase: cleanNumber(data.phase, 10000),
        timeSeconds: cleanNumber(data.timeSeconds, 1000000),
        character: cleanText(data.character, 24),
        mode: cleanText(data.mode, 16),
        createdAt: new Date().toISOString(),
      };
      rankingEntries.push(entry);
      rankingEntries = rankingPayload().map(({ position, ...rest }) => rest);
      saveRanking();
      sendJson(res, 201, { ok: true, entry, ranking: rankingPayload() });
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({
      ok: true,
      service: 'neon-fighters-server',
      rooms: rooms.size,
      uptimeSeconds: Math.floor(process.uptime()),
    }));
    return;
  }

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    fs.readFile(GAME_HTML_PATH, (error, html) => {
      if (error) {
        res.writeHead(500, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: false, error: 'game_page_not_found' }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error: 'not_found' }));
});

const wss = new WebSocketServer({
  server,
  maxPayload: MAX_MESSAGE_BYTES,
});

wss.on('connection', (socket) => {
  socket.playerId = crypto.randomUUID();
  socket.roomCode = null;
  socket.isAlive = true;

  send(socket, {
    type: 'connected',
    playerId: socket.playerId,
    maxPlayers: MAX_PLAYERS_PER_ROOM,
  });

  socket.on('pong', () => {
    socket.isAlive = true;
  });

  socket.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      sendError(socket, 'INVALID_JSON', 'A mensagem deve estar em JSON válido.');
      return;
    }

    if (!message || typeof message.type !== 'string') {
      sendError(socket, 'INVALID_MESSAGE', 'A mensagem precisa possuir o campo type.');
      return;
    }

    switch (message.type) {
      case 'create_room': {
        const requestedCode = normalizeRoomCode(message.roomCode);
        if (requestedCode && rooms.has(requestedCode)) {
          sendError(socket, 'ROOM_ALREADY_EXISTS', 'Já existe uma sala com esse código.');
          return;
        }
        joinRoom(socket, requestedCode || generateRoomCode(), true);
        break;
      }
      case 'join_room': {
        const roomCode = normalizeRoomCode(message.roomCode);
        if (!roomCode) {
          sendError(socket, 'ROOM_CODE_REQUIRED', 'Informe o código da sala.');
          return;
        }
        joinRoom(socket, roomCode, false);
        break;
      }
      case 'leave_room': {
        const roomCode = socket.roomCode;
        leaveCurrentRoom(socket);
        send(socket, { type: 'room_left', roomCode });
        break;
      }
      case 'ping': {
        send(socket, { type: 'pong', sentAt: Date.now() });
        break;
      }
      case 'state':
      case 'event':
      case 'game_state':
      case 'game_event': {
        relayMessage(socket, message);
        break;
      }
      default: {
        // Tipos futuros do jogo também são retransmitidos, desde que o
        // jogador esteja em uma sala. Isso evita alterar o servidor a cada
        // novo evento criado no cliente.
        relayMessage(socket, message);
        break;
      }
    }
  });

  socket.on('close', () => leaveCurrentRoom(socket));
  socket.on('error', () => leaveCurrentRoom(socket));
});

const heartbeat = setInterval(() => {
  for (const socket of wss.clients) {
    if (!socket.isAlive) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    socket.ping();
  }
}, 30000);

heartbeat.unref();

server.listen(PORT, HOST, () => {
  console.log(`NEON FIGHTERS server listening on ${HOST}:${PORT}`);
});

function shutdown(signal) {
  console.log(`Received ${signal}; shutting down.`);
  clearInterval(heartbeat);
  for (const socket of wss.clients) socket.close(1001, 'Server shutting down');
  wss.close(() => {
    server.close(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
