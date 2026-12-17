# NEON FIGHTERS — servidor WebSocket

Servidor Node.js mínimo para o modo multiplayer online do **NEON FIGHTERS**, preparado para publicação como **Web Service** no Render.

## Recursos

- Escuta em `0.0.0.0` e na porta definida por `process.env.PORT` (padrão local: `10000`).
- Responde `GET /health` com JSON simples.
- Aceita conexões WebSocket.
- Cria salas com código curto de 6 caracteres.
- Permite no máximo **2 jogadores** por sala.
- Retransmite mensagens de estado e eventos entre os jogadores da mesma sala.
- Avisa quando um jogador entra ou sai.
- Remove salas vazias automaticamente.
- Não contém senhas, tokens ou outros segredos.

## Executar localmente

```bash
npm install
npm start
```

Verificação de saúde:

```bash
curl http://localhost:10000/health
```

Testes:

```bash
npm run check
npm test
```

## Publicação no Render

Crie um **Web Service** a partir do repositório que contém estes arquivos e use:

- **Runtime:** Node
- **Build Command:** `npm install`
- **Start Command:** `npm start`
- **Health Check Path:** `/health`

O Render fornece a variável `PORT`; não é necessário defini-la manualmente.

Depois da publicação, o endereço WebSocket do jogo será o endereço HTTPS do serviço trocando `https://` por `wss://`. Exemplo:

```text
https://neon-fighters-server.onrender.com
wss://neon-fighters-server.onrender.com
```

## Protocolo WebSocket

Todas as mensagens são JSON.

### Criar sala

Cliente:

```json
{ "type": "create_room" }
```

Servidor:

```json
{
  "type": "room_created",
  "roomCode": "ABC234",
  "playerId": "...",
  "players": 1,
  "maxPlayers": 2
}
```

Também é possível solicitar um código específico:

```json
{ "type": "create_room", "roomCode": "NEON42" }
```

### Entrar em uma sala

Cliente:

```json
{ "type": "join_room", "roomCode": "ABC234" }
```

Servidor para quem entrou:

```json
{
  "type": "room_joined",
  "roomCode": "ABC234",
  "playerId": "...",
  "players": 2,
  "maxPlayers": 2
}
```

O outro jogador recebe `player_joined`. Quando alguém sai ou desconecta, o jogador restante recebe `player_left`.

### Enviar estado ou evento

Cliente:

```json
{
  "type": "state",
  "data": { "x": 120, "y": 240, "hp": 85 }
}
```

O servidor retransmite a mensagem somente ao outro jogador da mesma sala, acrescentando `roomCode`, `fromPlayerId` e `sentAt`.

Tipos conhecidos: `state`, `event`, `game_state` e `game_event`. Outros tipos também são retransmitidos para permitir novos eventos do jogo sem alterar o servidor.

### Sair da sala

```json
{ "type": "leave_room" }
```

### Erros

Erros são enviados neste formato:

```json
{ "type": "error", "code": "ROOM_FULL", "message": "A sala já possui dois jogadores." }
```

Códigos principais: `ROOM_NOT_FOUND`, `ROOM_FULL`, `ROOM_ALREADY_EXISTS`, `ROOM_CODE_REQUIRED`, `NOT_IN_ROOM`, `INVALID_JSON` e `INVALID_MESSAGE`.
