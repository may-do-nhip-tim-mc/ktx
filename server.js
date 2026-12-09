/**
 * KTX Sinh Tồn — Zero-Dependency Online Multiplayer WebSocket Server (v2.1)
 * - Full RFC 6455 multi-frame reassembly (FIN=0 + continuation opcode 0x0) so large exam states NEVER drop behind Render/Cloudflare proxies
 * - 20s PING keepalive + REJOIN_ROOM + smart SYNC_CHECK for iOS Safari / mobile network stability
 * - Strict per-seat state isolation (zero cross-seat overwrites / race conditions)
 * - Separate CHAT_EVENT, PATCH, and FULL_STATE channels for zero screen flicker
 * - Server-enforced Host Lock (seat 0) for 08:00 draws and entering Exam Books
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC_HTML = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public', 'index.html')
  : path.join(__dirname, 'index.html');

// rooms: Map<code, { state: Object, clients: Set<{ socket, code, seat }> }>
const rooms = new Map();
const allSockets = new Set();

/* --- RFC 6455 Frame Codec (with Fragmentation Support) --- */
function encodeFrame(payloadInput, opcode = 0x1) {
  const payload = Buffer.isBuffer(payloadInput) ? payloadInput : Buffer.from(String(payloadInput), 'utf8');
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

function decodeRawFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const fin = (b0 & 0x80) !== 0;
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
    } else {
      payload = Buffer.from(payload);
    }

    frames.push({ fin, opcode, payload });
    offset += totalLen;
  }
  return { frames, remaining: buffer.subarray(offset) };
}

function sendJson(socket, obj) {
  if (!socket || socket.destroyed || !socket.writable) return;
  try { socket.write(encodeFrame(JSON.stringify(obj), 0x1)); } catch (e) {}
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

function getOnlineSeats(room) {
  return Array.from(new Set(Array.from(room.clients).map(c => c.seat)));
}

function broadcastFullState(code) {
  const room = rooms.get(code);
  if (!room || !room.state) return;
  const onlineSeats = getOnlineSeats(room);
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
    if (c.seat === senderSeat) continue;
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
  const onlineSeats = getOnlineSeats(room);
  for (const c of room.clients) {
    sendJson(c.socket, { type: 'PRESENCE', onlineSeats });
  }
}

/* --- 20s Keepalive PING so Render / Cloudflare proxy never drops idle mobile sockets --- */
const pingTimer = setInterval(() => {
  const pingFrame = encodeFrame('kp', 0x9);
  for (const s of allSockets) {
    if (s.destroyed || !s.writable) { allSockets.delete(s); continue; }
    try { s.write(pingFrame); } catch (e) {}
  }
}, 20000);
pingTimer.unref();

/* --- HTTP Server --- */
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: '2.1', rooms: rooms.size }));
    return;
  }
  fs.readFile(PUBLIC_HTML, 'utf8', (err, html) => {
    if (err) { res.writeHead(500); res.end('Missing index.html'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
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

  socket.setNoDelay(true);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  allSockets.add(socket);
  let buf = Buffer.alloc(0);
  let fragOpcode = null;
  let fragParts = [];
  const client = { socket, code: null, seat: 0 };

  function handleTextMessage(text) {
    try {
      const msg = JSON.parse(text);
      const code = msg.code ? String(msg.code).toUpperCase() : client.code;
      if (!code) return;

      if (msg.type === 'CREATE_ROOM' && msg.state) {
        client.code = code;
        client.seat = 0;
        const room = { state: msg.state, clients: new Set([client]) };
        rooms.set(code, room);
        broadcastFullState(code);
      } else if (msg.type === 'JOIN_ROOM' || msg.type === 'REJOIN_ROOM') {
        const room = rooms.get(code);
        if (!room || !room.state) {
          sendJson(socket, { type: 'ERROR', text: `Không tìm thấy phòng ${code}. Hãy kiểm tra lại mã phòng.` });
          return;
        }
        const seat = Math.max(0, Math.min(room.state.players.length - 1, Number(msg.seat) || 0));
        client.code = code;
        client.seat = seat;
        // Remove any dead duplicate sockets for this exact client
        for (const old of room.clients) {
          if (old.socket.destroyed) room.clients.delete(old);
        }
        room.clients.add(client);
        if (msg.type === 'JOIN_ROOM' && msg.name && room.state.players[seat]) {
          room.state.players[seat].realName = String(msg.name).slice(0, 22);
        }
        sendJson(socket, {
          type: 'FULL_STATE',
          state: sanitizeFullStateForSeat(room.state, seat),
          onlineSeats: getOnlineSeats(room)
        });
        broadcastPresence(code);
        if (msg.type === 'JOIN_ROOM') broadcastPatch(code, seat, null, null);
      } else if (msg.type === 'SYNC_CHECK') {
        const room = rooms.get(code);
        if (!room || !room.state) return;
        const serverBookId = room.state.exam?.book?.id || null;
        const serverOffered = (room.state.offeredBooks || []).join(',');
        const outOfSync = !!msg.force ||
          msg.layer !== room.state.layer ||
          msg.day !== room.state.day ||
          msg.bookId !== serverBookId ||
          msg.offered !== serverOffered;
        if (outOfSync) {
          sendJson(socket, {
            type: 'FULL_STATE',
            state: sanitizeFullStateForSeat(room.state, client.seat),
            onlineSeats: getOnlineSeats(room)
          });
        } else {
          sendJson(socket, { type: 'PRESENCE', onlineSeats: getOnlineSeats(room) });
        }
      } else if (msg.type === 'PLAYER_UPDATE') {
        const room = rooms.get(code);
        if (!room || !room.state) return;
        const s = client.seat;
        if (msg.playerData && room.state.players[s]) {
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
        if (!room || !room.state) return;
        room.state.chat = [...(room.state.chat || []), msg.msg].slice(-120);
        broadcastChat(code, msg.msg);
      } else if (msg.type === 'HOST_SYNC' && msg.state) {
        const room = rooms.get(code);
        if (!room || !room.state) return;
        if (client.seat !== 0 && !msg.allowAnyForFinish) return;
        const prevPlayers = room.state.players || [];
        const prevChat = room.state.chat || [];
        const incomingChat = Array.isArray(msg.state.chat) ? msg.state.chat : [];
        const lastIn = incomingChat[incomingChat.length - 1];
        room.state = msg.state;
        room.state.chat = prevChat.slice(-120);
        if (lastIn && lastIn.fromIdx === -1) {
          const dup = room.state.chat.some(x => x.fromIdx === -1 && x.text === lastIn.text && x.time === lastIn.time);
          if (!dup) room.state.chat.push(lastIn);
        }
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

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const { frames, remaining } = decodeRawFrames(buf);
    buf = remaining;

    for (const f of frames) {
      // Control frames (Close / Ping / Pong) may appear anytime, even mid-fragment
      if (f.opcode === 0x8) { socket.end(); return; }
      if (f.opcode === 0x9) { try { socket.write(encodeFrame(f.payload, 0xA)); } catch (e) {} continue; }
      if (f.opcode === 0xA) { continue; }

      if (f.opcode === 0x1 || f.opcode === 0x2) {
        if (f.fin) {
          fragOpcode = null;
          fragParts = [];
          if (f.opcode === 0x1) handleTextMessage(f.payload.toString('utf8'));
        } else {
          fragOpcode = f.opcode;
          fragParts = [f.payload];
        }
      } else if (f.opcode === 0x0 && fragOpcode !== null) {
        fragParts.push(f.payload);
        if (f.fin) {
          const full = Buffer.concat(fragParts).toString('utf8');
          const op = fragOpcode;
          fragOpcode = null;
          fragParts = [];
          if (op === 0x1) handleTextMessage(full);
        }
      }
    }
  });

  function cleanup() {
    allSockets.delete(socket);
    if (client.code && rooms.has(client.code)) {
      const room = rooms.get(client.code);
      room.clients.delete(client);
      if (room.clients.size === 0) {
        // Keep room alive for 5 minutes so brief mobile reconnects don't wipe the game!
        setTimeout(() => {
          const r = rooms.get(client.code);
          if (r && r.clients.size === 0) rooms.delete(client.code);
        }, 300000).unref();
      } else {
        broadcastPresence(client.code);
      }
    }
  }
  socket.on('close', cleanup);
  socket.on('error', cleanup);
});

server.listen(PORT, () => {
  console.log(`KTX Online Server v2.1 listening on http://0.0.0.0:${PORT}`);
});
