// Keep Opus payload numbers negotiated by the browser. A preference is not a guarantee.
export function musicSDP(sdp, bitrate, frame) {
  const lines = sdp.split('\r\n');
  const opus = lines.find((l) => /^a=rtpmap:\d+ opus\/48000\/2/i.test(l))?.split(/[ :]/)[1];
  if (!opus) return sdp;
  const fmt = 'a=fmtp:' + opus + ' ';
  const idx = lines.findIndex((l) => l.startsWith(fmt));
  const fields = new Map(
    (idx < 0 ? [] : lines[idx].slice(fmt.length).split(';')).map((s) => s.trim().split('=')),
  );
  for (const [k, v] of Object.entries({
    stereo: 1,
    'sprop-stereo': 1,
    usedtx: 0,
    maxaveragebitrate: bitrate,
    useinbandfec: 1,
  }))
    fields.set(k, v);
  const str = fmt + Array.from(fields, ([k, v]) => k + '=' + v).join(';');
  if (idx >= 0) lines[idx] = str;
  else lines.splice(lines.findIndex((l) => l.startsWith('a=rtpmap:' + opus + ' ')) + 1, 0, str);
  const result = lines.filter((l) => !l.startsWith('a=ptime:'));
  result.splice(result.indexOf(str) + 1, 0, 'a=ptime:' + frame);
  return result.join('\r\n');
}
export function inspect(stats, prev = new Map()) {
  const result = {};
  for (const r of stats.values()) {
    if (r.type === 'transport') {
      const pair = stats.get(r.selectedCandidatePairId);
      if (!pair) continue;
      const c = [stats.get(pair.localCandidateId), stats.get(pair.remoteCandidateId)].filter(
        Boolean,
      );
      const relay = c.find((i) => i.candidateType === 'relay');
      result.link =
        (relay ? 'TURN' : 'P2P') +
        ' · ' +
        (relay?.relayProtocol || c[0]?.protocol || '').toUpperCase();
      if (pair.currentRoundTripTime != null)
        result.rtt = Math.round(pair.currentRoundTripTime * 1000);
    }
    if (!['inbound-rtp', 'outbound-rtp'].includes(r.type) || r.kind !== 'audio') continue;
    const p = prev.get(r.id);
    if (r.jitter != null) result.jitter = Math.round(1000 * r.jitter);
    if (!p || r.timestamp <= p.timestamp) continue;
    const delta = (k) => r[k] - p[k];
    const rate = (k) => Math.round((delta(k) * 8) / delta('timestamp'));
    if (r.type === 'inbound-rtp') {
      result.down = rate('bytesReceived');
      const total = delta('packetsReceived') + delta('packetsLost');
      if (total > 0) result.loss = ((100 * Math.max(0, delta('packetsLost'))) / total).toFixed(1);
      if (delta('jitterBufferEmittedCount') > 0)
        result.buffer = Math.round(
          (1000 * delta('jitterBufferDelay')) / delta('jitterBufferEmittedCount'),
        );
    } else result.up = rate('bytesSent');
  }
  return result;
}
export function wave(data, rate) {
  const buf = new ArrayBuffer(44 + data.byteLength),
    v = new DataView(buf);
  const put = (n, s) => [...s].forEach((c, i) => v.setUint8(n + i, c.charCodeAt(0)));
  const u16 = (n, x) => v.setUint16(n, x, true),
    u32 = (n, x) => v.setUint32(n, x, true);
  put(0, 'RIFF');
  u32(4, buf.byteLength - 8);
  put(8, 'WAVEfmt ');
  u32(16, 16);
  u16(20, 1);
  u16(22, 2);
  u32(24, rate);
  u32(28, rate * 4);
  u16(32, 4);
  u16(34, 16);
  put(36, 'data');
  u32(40, data.byteLength);
  data.forEach((x, i) => u16(44 + i * 2, x));
  return buf;
}
