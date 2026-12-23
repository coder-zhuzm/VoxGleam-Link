import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { randomBytes, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { WebSocketServer, WebSocket } from 'ws';

const {
  BIND = '127.0.0.1',
  PORT = '8787',
  TLS_CERT,
  TLS_KEY,
  CREATE_KEY,
  ALLOWED_ORIGINS = '',
  TURN_SECRET,
  TURN_URLS = '',
  STUN_URLS = '',
} = process.env;
const split = (v) =>
  v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
const allowed = new Set(split(ALLOWED_ORIGINS));
if (!!TLS_CERT !== !!TLS_KEY) throw Error('Set both TLS_CERT and TLS_KEY');
if (!['127.0.0.1', '::1', 'localhost'].includes(BIND) && (!CREATE_KEY || !allowed.size))
  throw Error('Remote access needs ALLOWED_ORIGINS and CREATE_KEY');
if (!!TURN_SECRET !== !!TURN_URLS) throw Error('Set both TURN_SECRET and TURN_URLS');
const server = TLS_CERT
  ? https({ cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) })
  : http();
// Reload rotated short-lived certificates without disconnecting active rooms.
if (TLS_CERT) {
  let active = readFileSync(TLS_CERT, 'utf8');
  setInterval(() => {
    try {
      const cert = readFileSync(TLS_CERT, 'utf8');
      if (active !== cert) {
        server.setSecureContext({ cert, key: readFileSync(TLS_KEY) });
        active = cert;
        console.log('TLS reloaded');
      }
    } catch {
      console.error('TLS reload failed; retrying in 60 seconds');
    }
  }, 60000).unref();
}

const frontend = new Map(
  ['index.html', 'config.js', 'style.css', 'app.js', 'rtc.js', 'pcm.js', 'logo.svg'].map((name) => [
    '/' + name,
    [
      readFileSync(new URL('./public/' + name, import.meta.url)),
      { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' }[
        name.split('.').pop()
      ],
    ],
  ]),
);
server.on('request', (req, res) => {
  const file = frontend.get(req.url === '/' ? '/index.html' : req.url);
  if (file && ['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(200, {
      'Content-Type': file[1] + '; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'microphone=(self),camera=()',
    });
    return res.end(req.method === 'HEAD' ? undefined : file[0]);
  }

  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    return res.end('ok');
  }
  res.writeHead(404).end();
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 32768, perMessageDeflate: false });
server.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin;
  const permitted = allowed.size
    ? allowed.has(origin)
    : ['localhost', '127.0.0.1', '[::1]'].some(
        (h) => origin === (TLS_CERT ? 'https' : 'http') + '://' + h + ':' + PORT,
      );
  if (req.url != '/signal' || !permitted || wss.clients.size >= 128)
    return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});
function iceServers() {
  const list = STUN_URLS ? [{ urls: split(STUN_URLS) }] : [];
  if (TURN_SECRET) {
    const username = Math.floor(Date.now() / 1000 + 7200) + ':' + randomBytes(9).toString('hex');
    const credential = createHmac('sha1', TURN_SECRET).update(username).digest('base64');
    list.push({ urls: split(TURN_URLS), username, credential });
  }
  return list;
}
function match(room) {
  const [a, b] = room.clients;
  room.session = token();
  send(b, { type: 'pair', session: room.session, offer: false });
  send(a, { type: 'pair', session: room.session, offer: true });
}
const rooms = new Map();
const send = (ws, msg) => {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > 512 * 1024) {
    ws.terminate();
    return;
  }
  ws.send(JSON.stringify(msg));
};
const token = () => randomBytes(24).toString('base64url');
wss.on('connection', (ws) => {
  let room,
    id,
    start = Date.now(),
    count = 0;
  const fail = (error) => {
    send(ws, { type: 'error', error });
    ws.close(1008);
  };
  ws.ok = true;
  ws.on('pong', () => (ws.ok = true));
  ws.on('error', () => ws.terminate());
  const deadline = setTimeout(() => {
    if (!room) ws.terminate();
  }, 12000);
  ws.on('message', (raw, binary) => {
    if (Date.now() - start > 10000) {
      count = 0;
      start = Date.now();
    }
    if (binary || ++count > 240) return ws.terminate();
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return fail('invalid');
    }
    if (!m || typeof m.type !== 'string') return fail('invalid');
    if (!room) {
      if (m.type === 'create') {
        if (CREATE_KEY && m.key !== CREATE_KEY) return fail('key');
        id = token();
        rooms.set(id, { clients: new Set() });
      } else if (m.type === 'join' && typeof m.id === 'string' && rooms.has(m.id)) {
        id = m.id;
        if (rooms.get(id).clients.size >= 2) return fail('full');
      } else return fail('expired');
      room = rooms.get(id);
      room.clients.add(ws);
      clearTimeout(deadline);
      send(ws, { type: 'ready', id, ice: iceServers() });
      if (room.clients.size === 2) match(room);
      return;
    }
    if (room.clients.size !== 2 || m.session !== room.session) return;
    if (m.type === 'retry') return match(room);
    if (!['sdp', 'ice', 'state'].includes(m.type)) return;
    if (
      m.type === 'sdp' &&
      (!['answer', 'offer'].includes(m.desc?.type) || typeof m.desc.sdp !== 'string')
    )
      return;
    if (m.type === 'ice' && typeof m.candidate?.candidate !== 'string') return;
    for (const other of room.clients) if (other !== ws) send(other, m);
  });
  ws.on('close', () => {
    clearTimeout(deadline);
    if (!room) return;
    room.clients.delete(ws);
    if (!room.clients.size) rooms.delete(id);
    else for (const other of room.clients) send(other, { type: 'alone' });
  });
});
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.ok) ws.terminate();
    else {
      ws.ok = false;
      ws.ping();
    }
  }
}, 20000).unref();
server.listen(+PORT, BIND, () =>
  console.log('VoxGleam Link  ' + (TLS_CERT ? 'https' : 'http') + '://' + BIND + ':' + PORT),
);
