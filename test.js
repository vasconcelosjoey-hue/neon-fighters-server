'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');

const PORT = 10123;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}`;

function waitForMessage(socket, predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Tempo esgotado aguardando mensagem WebSocket.'));
    }, timeoutMs);

    function cleanup() {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('error', onError);
    }

    function onMessage(raw) {
      const message = JSON.parse(raw.toString());
      if (!predicate(message)) return;
      cleanup();
      resolve(message);
    }

    function onError(error) {
      cleanup();
      reject(error);
    }

    socket.on('message', onMessage);
    socket.on('error', onError);
  });
}

function connect() {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(WS_URL);
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

async function waitForHealth() {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE_URL}/health`);
      if (response.ok) return response.json();
    } catch {
      // Servidor ainda iniciando.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Servidor não respondeu em /health.');
}

async function main() {
  const server = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  server.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  try {
    const health = await waitForHealth();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'neon-fighters-server');

    const player1 = await connect();
    const connected1 = await waitForMessage(player1, (m) => m.type === 'connected');
    assert.ok(connected1.playerId);

    player1.send(JSON.stringify({ type: 'create_room' }));
    const created = await waitForMessage(player1, (m) => m.type === 'room_created');
    assert.match(created.roomCode, /^[A-Z0-9]{6}$/);
    assert.equal(created.players, 1);

    const player2 = await connect();
    await waitForMessage(player2, (m) => m.type === 'connected');

    const joinedNoticePromise = waitForMessage(player1, (m) => m.type === 'player_joined');
    player2.send(JSON.stringify({ type: 'join_room', roomCode: created.roomCode }));
    const joined = await waitForMessage(player2, (m) => m.type === 'room_joined');
    const joinedNotice = await joinedNoticePromise;
    assert.equal(joined.players, 2);
    assert.equal(joinedNotice.players, 2);

    const relayPromise = waitForMessage(player2, (m) => m.type === 'state');
    player1.send(JSON.stringify({
      type: 'state',
      data: { x: 120, y: 240, hp: 85 },
    }));
    const relayed = await relayPromise;
    assert.equal(relayed.roomCode, created.roomCode);
    assert.deepEqual(relayed.data, { x: 120, y: 240, hp: 85 });

    const player3 = await connect();
    await waitForMessage(player3, (m) => m.type === 'connected');
    player3.send(JSON.stringify({ type: 'join_room', roomCode: created.roomCode }));
    const full = await waitForMessage(player3, (m) => m.type === 'error');
    assert.equal(full.code, 'ROOM_FULL');

    const leftNoticePromise = waitForMessage(player1, (m) => m.type === 'player_left');
    player2.close();
    const leftNotice = await leftNoticePromise;
    assert.equal(leftNotice.players, 1);

    player1.close();
    player3.close();

    console.log('Teste aprovado: /health, criação de sala, entrada do segundo jogador, retransmissão, limite de 2 jogadores e aviso de saída.');
  } finally {
    server.kill('SIGTERM');
    await new Promise((resolve) => {
      server.once('exit', resolve);
      setTimeout(resolve, 2000);
    });
    if (stderr.trim()) console.error(stderr.trim());
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
