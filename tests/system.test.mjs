import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import WebSocket from 'ws';
import { musicSDP, inspect, wave } from '../public/rtc.js';

test('Opus preferences preserve payload and unrelated attributes', () => {
  const offer =
    'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 109\r\na=rtpmap:109 opus/48000/2\r\na=fmtp:109 minptime=10;stereo=0\r\na=ptime:60\r\n';
  const s = musicSDP(offer, 320000, 10);
  assert.match(s, /a=fmtp:109 minptime=10;stereo=1/);
  assert.match(s, /maxaveragebitrate=320000/);
  assert.match(s, /usedtx=0/);
  assert.match(s, /a=ptime:10\r\n/);
  assert.doesNotMatch(s, /a=ptime:60/);
  assert.equal(musicSDP(s, 320000, 10), s);
  assert.equal(musicSDP('v=0', 128000, 20), 'v=0');
});
test('stats use interval deltas, detect remote relay and separate RTT from jitter buffer', () => {
  const before = {
    id: 'i',
    kind: 'audio',
    type: 'inbound-rtp',
    timestamp: 1000,
    bytesReceived: 123,
    packetsLost: 5,
    packetsReceived: 200,
    jitterBufferDelay: 50,
    jitterBufferEmittedCount: 1000,
  };
  const now = {
    ...before,
    timestamp: 3000,
    bytesReceived: 80123,
    packetsReceived: 299,
    packetsLost: 6,
    jitter: 0.004,
    jitterBufferDelay: 52,
    jitterBufferEmittedCount: 1100,
  };
  const r = inspect(
    new Map([
      ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
      ['p', { remoteCandidateId: 'r', currentRoundTripTime: 0.012 }],
      ['r', { candidateType: 'relay', protocol: 'udp' }],
      ['i', now],
    ]),
    new Map([['i', before]]),
  );
  assert.deepEqual(r, {
    link: 'TURN · UDP',
    rtt: 12,
    down: 320,
    loss: '1.0',
    jitter: 4,
    buffer: 20,
  });
});
test('PCM16 WAV interleaves samples, preserves signs and declares correct duration', () => {
  const data = Buffer.from(wave(Int16Array.from([-200, 100, 7, -8]), 48000));
  assert.equal(data.toString('ascii', 0, 4), 'RIFF');
  assert.equal(data.readUInt32LE(4), 44);
  assert.equal(data.readUInt16LE(22), 2);
  assert.equal(data.readUInt32LE(24), 48000);
  assert.equal(data.readUInt32LE(40), 8);
  assert.equal(data.readInt16LE(44), -200);
  assert.equal(data.readInt16LE(46), 100);
});
test(
  'restricted creation, invite isolation, stale messages, temporary TURN credentials and static allowlist',
  { timeout: 9000 },
  async (t) => {
    const port = String(30000 + Math.floor(Math.random() * 16000));
    const origin = 'https://test.example.invalid';
    const child = spawn(process.execPath, ['server.mjs'], {
      env: {
        ...process.env,
        PORT: port,
        BIND: '127.0.0.1',
        ALLOWED_ORIGINS: origin,
        CREATE_KEY: 'test-only',
        TURN_SECRET: 'test-secret',
        TURN_URLS: 'turn:127.0.0.1:3478',
        STUN_URLS: 'stun:127.0.0.1:3478',
        TLS_CERT: '',
        TLS_KEY: '',
      },
    });
    t.after(() => child.kill());
    await once(child.stdout, 'data');
    const base = '127.0.0.1:' + port;
    const get = (path) => fetch('http://' + base + path);
    assert.equal((await get('/server.mjs')).status, 404);
    assert.equal((await get('/.env')).status, 404);
    assert.equal((await get('/')).status, 200);
    function socket(url = origin) {
      const s = new WebSocket('ws://' + base + '/signal', { origin: url });
      s.on('error', () => {});
      t.after(() => s.terminate());
      return s;
    }
    const bad = socket('https://wrong.example.invalid');
    const [error] = await once(bad, 'error');
    assert.match(error.message, /403/);
    const open = async () => {
      const s = socket();
      await once(s, 'open');
      return s;
    };
    const read = async (s) => JSON.parse((await once(s, 'message'))[0]);
    const submit = (s, m) => s.send(JSON.stringify(m));
    const noKey = await open();
    submit(noKey, { type: 'create' });
    assert.equal((await read(noKey)).error, 'key');
    const first = await open();
    submit(first, { type: 'create', key: 'test-only' });
    const { id, ice } = await read(first);
    assert.equal(id.length, 32);
    assert.equal(ice.length, 2);
    assert.equal(
      ice[1].credential,
      createHmac('sha1', 'test-secret').update(ice[1].username).digest('base64'),
    );
    assert.ok(+ice[1].username.split(':')[0] > Date.now() / 1000);
    assert.ok(!JSON.stringify(ice).includes('test-secret'));
    const second = await open();
    submit(second, { type: 'join', id });
    const pair = await read(first);
    assert.equal(pair.offer, true);
    const third = await open();
    submit(third, { type: 'join', id });
    assert.equal((await read(third)).error, 'full');
    submit(second, { type: 'retry', session: pair.session });
    const fresh = await read(first);
    assert.notEqual(fresh.session, pair.session);
    submit(second, { type: 'state', session: pair.session, muted: true });
    submit(second, { type: 'state', session: fresh.session, muted: false });
    assert.equal((await read(first)).muted, false);
    second.close();
    assert.equal((await read(first)).type, 'alone');
  },
);
