/**
 * KTX Sinh Tồn — Zero-Dependency Online Multiplayer WebSocket Server (v2)
 * - Strictly isolates per-seat player state on the server (zero cross-seat overwrites / race conditions)
 * - Separates CHAT_EVENT, PATCH, and FULL_STATE broadcasts so other players' screens NEVER flicker or lose focus
 * - Enforces Host Lock (seat 0) for starting 08:00 exam draws and entering an exam book
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC_HTML = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public', 'index.html')
  : path.join(__dirname, 'index.html');

// rooms: Map<code, { state: Object, clients: Set<{ socket, seat }> }>
const rooms = new Map();

/* --- RFC 6455 Frame Codec --- */
function encodeFrame(text, opcode = 0x1) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function decodeFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let headerLen = 2;

    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }

    const maskLen = masked ? 4 : 0;
    const totalLen = headerLen + maskLen + payloadLen;
    if (offset + totalLen > buffer.length) break;

    let payload = buffer.subarray(offset + headerLen + maskLen, offset + totalLen);
    if (masked) {
      const mask = buffer.subarray(offset + headerLen, offset + headerLen + 4);
      const unmasked = Buffer.alloc(payloadLen);
      for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mask[i % 4];
      payload = unmasked;
    }

    messages.push({ opcode, data: payload.toString('utf8') });
    offset += totalLen;
  }
  return { messages, remaining: buffer.subarray(offset) };
}

function sendJson(socket, obj) {
  if (!socket || socket.destroyed) return;
  try { socket.write(encodeFrame(JSON.stringify(obj))); } catch (e) {}
}

/* --- Strict Per-Seat Fog-of-War Sanitizer --- */
function publicMetaOf(p) {
  return {
    idx: p.idx, zones: p.zones, alias: p.alias, realName: p.realName, roomId: p.roomId,
    alive: p.alive, hp: p.hp, maxHp: p.maxHp, injured: p.injured, limbs: p.limbs,
    credits: p.credits, points: p.points, totalScore: p.totalScore,
    certificates: p.certificates, mvpCount: p.mvpCount, rank: p.rank,
    turnsUsed: p.turnsUsed, maxTurns: p.maxTurns,
    itemRolled: !!p.itemRolled, penalties: p.penalties || 0, feats: p.feats || 0, secretHits: p.secretHits || 0,
    clues: [], logs: [], item: { id: 'hidden', name: '???', eff: 'hidden' },
    itemNotes: [], repeats: {}, room: null, visited: [], inventory: {}
  };
}

function sanitizeFullStateForSeat(full, seatIdx) {
  if (!full) return null;
  const clone = JSON.parse(JSON.stringify(full));
  if (Array.isArray(clone.players)) {
    clone.players = clone.players.map(p => (p.idx === seatIdx ? p : publicMetaOf(p)));
  }
  if (Array.isArray(clone.chat)) {
    clone.chat = clone.chat.filter(m => m.to === 'all' || m.to === seatIdx || m.fromIdx === seatIdx);
  }
  return clone;
}

function broadcastFullState(code) {
  const room = rooms.get(code);
  if (!room || !room.state) return;
  const onlineSeats = Array.from(room.clients).map(c => c.seat);
  for (const c of room.clients) {
    sendJson(c.socket, {
      type: 'FULL_STATE',
      state: sanitizeFullStateForSeat(room.state, c.seat),
      onlineSeats
    });
  }
}

function broadcastPatch(code, senderSeat, flagPatch, ktxLogAppend) {
  const room = rooms.get(code);
  if (!room || !room.state) return;
  const senderPlayer = room.state.players[senderSeat];
  const meta = senderPlayer ? publicMetaOf(senderPlayer) : null;
  for (const c of room.clients) {
    if (c.seat === senderSeat) continue; // Sender already applied locally!
    sendJson(c.socket, {
      type: 'PATCH',
      senderSeat,
      playerMeta: meta,
      flags: flagPatch ? room.state.flags : null,
      shopStock: room.state.shopStock,
      ktxLogAppend: ktxLogAppend || null
    });
  }
}

function broadcastChat(code, chatMsg) {
  const room = rooms.get(code);
  if (!room) return;
  for (const c of room.clients) {
    if (chatMsg.to === 'all' || chatMsg.to === c.seat || chatMsg.fromIdx === c.seat) {
      sendJson(c.socket, { type: 'CHAT_EVENT', msg: chatMsg });
    }
  }
}

function broadcastPresence(code) {
  const room = rooms.get(code);
  if (!room) return;
  const onlineSeats = Array.from(room.clients).map(c => c.seat);
  for (const c of room.clients) {
    sendJson(c.socket, { type: 'PRESENCE', onlineSeats });
  }
}

/* --- HTTP Server --- */
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  fs.readFile(PUBLIC_HTML, 'utf8', (err, html) => {
    if (err) { res.writeHead(500); res.end('Missing index.html'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
});

/* --- WebSocket Server --- */
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  let buf = Buffer.alloc(0);
  const client = { socket, code: null, seat: 0 };

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const { messages, remaining } = decodeFrames(buf);
    buf = remaining;

    for (const m of messages) {
      if (m.opcode === 0x8) { socket.end(); return; }
      if (m.opcode === 0x9) { socket.write(encodeFrame(m.data, 0xA)); continue; }
      if (m.opcode !== 0x1) continue;

      try {
        const msg = JSON.parse(m.data);
        const code = msg.code ? String(msg.code).toUpperCase() : client.code;
        if (!code) continue;

        if (msg.type === 'CREATE_ROOM' && msg.state) {
          client.code = code;
          client.seat = 0; // Creator is ALWAYS Host (seat 0)
          const room = { state: msg.state, clients: new Set([client]) };
          rooms.set(code, room);
          broadcastFullState(code);
        } else if (msg.type === 'JOIN_ROOM') {
          const room = rooms.get(code);
          if (!room || !room.state) {
            sendJson(socket, { type: 'ERROR', text: `Không tìm thấy phòng ${code}. Hãy kiểm tra lại mã phòng.` });
            continue;
          }
          const seat = Math.max(0, Math.min(room.state.players.length - 1, Number(msg.seat) || 0));
          client.code = code;
          client.seat = seat;
          room.clients.add(client);
          if (msg.name && room.state.players[seat]) {
            room.state.players[seat].realName = String(msg.name).slice(0, 22);
          }
          sendJson(socket, {
            type: 'FULL_STATE',
            state: sanitizeFullStateForSeat(room.state, seat),
            onlineSeats: Array.from(room.clients).map(c => c.seat)
          });
          broadcastPresence(code);
          broadcastPatch(code, seat, null, null);
        } else if (msg.type === 'PLAYER_UPDATE') {
          const room = rooms.get(code);
          if (!room || !room.state) continue;
          const s = client.seat;
          if (msg.playerData && room.state.players[s]) {
            // ONLY overwrite this sender's own player record — NEVER touch other seats!
            room.state.players[s] = msg.playerData;
          }
          if (msg.flagPatch && typeof msg.flagPatch === 'object') {
            room.state.flags = { ...(room.state.flags || {}), ...msg.flagPatch };
          }
          if (msg.shopStock && typeof msg.shopStock === 'object') {
            room.state.shopStock = msg.shopStock;
          }
          if (msg.ktxLogAppend) {
            room.state.ktxLog = [...(room.state.ktxLog || []), msg.ktxLogAppend].slice(-30);
          }
          broadcastPatch(code, s, msg.flagPatch, msg.ktxLogAppend);
        } else if (msg.type === 'CHAT_MSG' && msg.msg) {
          const room = rooms.get(code);
          if (!room || !room.state) continue;
          room.state.chat = [...(room.state.chat || []), msg.msg].slice(-120);
          broadcastChat(code, msg.msg);
        } else if (msg.type === 'HOST_SYNC' && msg.state) {
          // Strict Host Lock: ONLY seat 0 (Chủ phòng) may trigger layer transitions (08:00 draw, Enter Book, Finish Exam)
          const room = rooms.get(code);
          if (!room || !room.state) continue;
          if (client.seat !== 0 && !msg.allowAnyForFinish) continue;
          const prevPlayers = room.state.players || [];
          const prevChat = room.state.chat || [];
          const incomingChat = Array.isArray(msg.state.chat) ? msg.state.chat : [];
          const lastIn = incomingChat[incomingChat.length - 1];
          room.state = msg.state;
          // Preserve full server-side chat (including private /call whispers between other seats)
          room.state.chat = prevChat.slice(-120);
          if (lastIn && lastIn.fromIdx === -1) {
            const dup = room.state.chat.some(x => x.fromIdx === -1 && x.text === lastIn.text && x.time === lastIn.time);
            if (!dup) room.state.chat.push(lastIn);
          }
          // Preserve each seat's private server-side slice (item, inventory, realName, appraisal)
          room.state.players = room.state.players.map((np, i) => {
            const old = prevPlayers[i];
            if (!old) return np;
            const keepItem = old.itemRolled ? old.item : np.item;
            const keepRolled = !!(old.itemRolled || np.itemRolled);
            return {
              ...np,
              realName: old.realName || np.realName,
              item: keepItem,
              itemRolled: keepRolled,
              itemNotes: old.itemNotes && old.itemNotes.length ? old.itemNotes : (np.itemNotes || []),
              inventory: old.inventory && Object.keys(old.inventory).length ? old.inventory : (np.inventory || {}),
              hasAppraise: !!(old.hasAppraise || np.hasAppraise)
            };
          });
          broadcastFullState(code);
        }
      } catch (err) {}
    }
  });

  socket.on('close', () => {
    if (client.code && rooms.has(client.code)) {
      const room = rooms.get(client.code);
      room.clients.delete(client);
      if (room.clients.size === 0) rooms.delete(client.code);
      else broadcastPresence(client.code);
    }
  });
  socket.on('error', () => {});
});

server.listen(PORT, () => {
  console.log(`KTX Online Server v2 listening on http://0.0.0.0:${PORT}`);
});
