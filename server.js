/**
 * KTX Sinh Tồn — Zero-Dependency Online Multiplayer WebSocket Server (Node.js 18+)
 * - Serves public/index.html on HTTP
 * - RFC 6455 WebSocket server using only Node built-in modules (http, crypto, fs, path)
 * - Enforces per-seat blind context filtering so remote players only receive their own logs, clues & blind item
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC_HTML = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public', 'index.html')
  : path.join(__dirname, 'index.html');

// rooms: Map<roomCode, { state: Object, clients: Set<{ socket, seat }> }>
const rooms = new Map();

/* --- RFC 6455 WebSocket Frame Helpers --- */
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

/* --- Server-Side Blind Context Sanitizer --- */
function sanitizeStateForSeat(fullState, seatIdx) {
  if (!fullState) return null;
  const clone = JSON.parse(JSON.stringify(fullState));
  if (Array.isArray(clone.players)) {
    clone.players = clone.players.map(p => {
      if (p.idx === seatIdx) return p;
      // Strip private context of other seats!
      return {
        ...p,
        clues: [],
        logs: [],
        item: { id: 'hidden', name: '???', eff: 'hidden' },
        itemNotes: [],
        repeats: {}
      };
    });
  }
  // Filter private /call whispers not belonging to this seat
  if (Array.isArray(clone.chat)) {
    clone.chat = clone.chat.filter(m => m.to === 'all' || m.to === seatIdx || m.fromIdx === seatIdx);
  }
  return clone;
}

function mergeIncomingState(existing, incoming, senderSeat) {
  if (!existing) return incoming;
  // Preserve other seats' private logs, clues, items & repeats that were stripped on sender's client!
  const merged = JSON.parse(JSON.stringify(incoming));
  if (Array.isArray(existing.players) && Array.isArray(merged.players)) {
    merged.players = merged.players.map((p, idx) => {
      const prev = existing.players[idx];
      if (!prev || idx === senderSeat) return p;
      return {
        ...p,
        clues: p.clues.length ? p.clues : prev.clues,
        logs: p.logs.length ? p.logs : prev.logs,
        item: p.item && p.item.id !== 'hidden' ? p.item : prev.item,
        itemNotes: p.itemNotes.length ? p.itemNotes : prev.itemNotes,
        repeats: Object.keys(p.repeats || {}).length ? p.repeats : prev.repeats
      };
    });
  }
  // Merge unseen whispers from existing chat
  if (Array.isArray(existing.chat) && Array.isArray(merged.chat)) {
    const existingPrivate = existing.chat.filter(m => m.to !== 'all' && m.to !== senderSeat && m.fromIdx !== senderSeat);
    if (existingPrivate.length) {
      merged.chat = [...merged.chat, ...existingPrivate];
    }
  }
  return merged;
}

function broadcastRoom(code) {
  const room = rooms.get(code);
  if (!room || !room.state) return;
  for (const client of room.clients) {
    if (client.socket.destroyed) continue;
    const filtered = sanitizeStateForSeat(room.state, client.seat);
    try {
      client.socket.write(encodeFrame(JSON.stringify({ type: 'STATE', state: filtered })));
    } catch (e) {}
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
    if (err) {
      res.writeHead(500); res.end('Missing public/index.html'); return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
});

/* --- WebSocket Upgrade Handler --- */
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
      if (m.opcode === 0x8) { socket.end(); return; } // Close
      if (m.opcode === 0x9) { socket.write(encodeFrame(m.data, 0xA)); continue; } // Pong
      if (m.opcode !== 0x1) continue;
      try {
        const msg = JSON.parse(m.data);
        if (msg.type === 'SUBSCRIBE' && msg.code) {
          const code = String(msg.code).toUpperCase();
          client.code = code;
          client.seat = Number(msg.seat) || 0;
          if (!rooms.has(code)) rooms.set(code, { state: null, clients: new Set() });
          const room = rooms.get(code);
          room.clients.add(client);
          if (room.state) {
            const filtered = sanitizeStateForSeat(room.state, client.seat);
            socket.write(encodeFrame(JSON.stringify({ type: 'STATE', state: filtered })));
          }
        } else if (msg.type === 'PUSH_STATE' && msg.code && msg.state) {
          const code = String(msg.code).toUpperCase();
          if (!rooms.has(code)) rooms.set(code, { state: null, clients: new Set() });
          const room = rooms.get(code);
          room.clients.add(client);
          room.state = mergeIncomingState(room.state, msg.state, client.seat);
          broadcastRoom(code);
        }
      } catch (err) {}
    }
  });

  socket.on('close', () => {
    if (client.code && rooms.has(client.code)) {
      const room = rooms.get(client.code);
      room.clients.delete(client);
      if (room.clients.size === 0) rooms.delete(client.code);
    }
  });
  socket.on('error', () => {});
});

server.listen(PORT, () => {
  console.log(`KTX Online Server listening on http://0.0.0.0:${PORT}`);
});
