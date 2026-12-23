import { musicSDP, inspect, wave } from './rtc.js';
const $ = (id) => document.getElementById(id);
const text = (id, value) => ($(id).textContent = value);
const show = (id, on) => ($(id).hidden = !on);
const note = (msg) => {
  text('notice', msg || '');
  show('notice', !!msg);
};
let toastId;
function toast(msg) {
  clearTimeout(toastId);
  text('toast', msg);
  show('toast', true);
  toastId = setTimeout(() => show('toast', false), 3200);
}
function modal(title, mode = 'help', value = '') {
  if ($('dialog').open) return Promise.resolve(null);
  text('title', title);
  show('helpText', mode === 'help');
  show('field', ['password', 'text', 'url'].includes(mode));
  $('field').type = mode === 'password' ? 'password' : 'text';
  $('field').value = value;
  $('dialog').returnValue = 'cancel';
  $('dialog').showModal();
  if (!$('field').hidden) {
    $('field').focus();
    $('field').select();
  }
  return new Promise(
    (resolve) =>
      ($('dialog').onclose = () => {
        const answer = $('field').value.trim();
        $('field').value = '';
        resolve($('dialog').returnValue === 'ok' ? answer : null);
      }),
  );
}
$('close').onclick = () => $('dialog').close('cancel');
$('guide').onclick = () => modal('监听指南');
const fmt = (seconds) =>
  [Math.floor(seconds / 60), Math.floor(seconds % 60)]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
const range = (el, n) => {
  el.value = n;
  el.style.setProperty('--pct', (el.value / el.max) * 100 + '%');
};
const remote = $('remoteAudio'),
  player = $('player');
function volume() {
  const v = $('volume').value;
  range($('volume'), v);
  text('vol', v + '%');
  remote.volume = player.volume = Number(v) / 100;
}
$('volume').oninput = volume;
volume();
const valid = (id) => /^[\w-]{32}$/.test(id);
let invite = location.hash.slice(1);
function resetIntro() {
  const yes = valid(invite);
  $('start').querySelector('span').textContent = yes ? '接受邀请' : '创建房间';
  text(
    'intro',
    yes ? '收到双人调音邀请，请戴好耳机后加入。' : '戴上耳机，邀请一位伙伴开始双人监听。',
  );
  $('join').innerHTML = yes ? '取消邀请' : '<svg><use href="#link"/></svg>加入房间';
}
resetIntro();
function status(label, kind = '') {
  text('status', label);
  $('status').className = 'status ' + kind;
}
let ctx,
  local,
  peer,
  muted = false,
  loading = false,
  outputId = '',
  ws,
  pc,
  session,
  ice = [],
  connectTimer,
  paired = false,
  previous,
  statsTimer;
let recording = null,
  selected = 'A',
  takes = {},
  recTimer;
const socketUrl =
  window.VOX_SIGNAL ||
  (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/signal';
function update() {
  const active = !!ws;
  for (const id of ['start', 'join']) show(id, !active);
  show('leave', active);
  show('invite', active && !!session?.id);
  for (const id of ['quality', 'fast']) $(id).disabled = paired;
  $('mute').disabled = !local;
  $('listen').disabled = !peer;
  $('preflight').disabled = loading || !!recording;
  show('preflight', !active || paired);
  text('preflight', paired ? '重新连接' : local ? '停止测试' : '测试输入');
  $('start').disabled = loading || !!recording;
  $('join').disabled = loading || !!recording;
  $('input').disabled = loading || !!recording;
  $('source').disabled = !!recording;
  for (const k of ['A', 'B']) {
    $('record' + k).disabled = !!recording
      ? recording.k !== k
      : !($('source').value === 'local' ? local : peer);
    $('download' + k).disabled = !takes[k];
    $('slot' + k).disabled = !takes[k];
    $('take' + k).classList.toggle('active', !!takes[k] && selected === k);
  }
  $('seek').disabled = $('playAB').disabled = !takes[selected] || !!recording;
}
$('fast').onchange = () =>
  text('frameTip', $('fast').checked ? '优先协商 10 ms 音频包' : '优先协商 20 ms 音频包');
async function devices() {
  if (!navigator.mediaDevices) return;
  const all = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  for (const [id, kind] of [
    ['input', 'audioinput'],
    ['output', 'audiooutput'],
  ]) {
    const select = $(id),
      old = select.value;
    while (select.length > (id === 'input' ? 2 : 1)) select.remove(select.length - 1);
    for (const d of all)
      if (d.kind === kind && d.deviceId && d.deviceId !== 'default')
        select.add(new Option(d.label || '音频设备 ' + select.length, d.deviceId));
    select.value = [...select.options].some((o) => o.value === old) ? old : '';
  }
  if (!remote.setSinkId) {
    $('output').disabled = true;
    $('output').options[0].text = '跟随系统输出';
  }
}
navigator.mediaDevices?.addEventListener('devicechange', devices);
devices();
$('output').onchange = async () => {
  const id = $('output').value;
  try {
    await remote.setSinkId(id);
    await player.setSinkId(id);
    outputId = id;
  } catch {
    await Promise.allSettled([remote.setSinkId(outputId), player.setSinkId(outputId)]);
    $('output').value = outputId;
    toast('切换失败，请检查输出设备权限');
  }
};
async function audio() {
  if (!window.isSecureContext || !navigator.mediaDevices)
    throw Error('请使用 HTTPS 或 localhost 访问，浏览器才能启用麦克风。');
  if (!ctx) {
    try {
      ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    } catch {
      ctx = new AudioContext({ latencyHint: 'interactive' });
    }
  }
  await ctx.resume();
}
function tap(stream) {
  const node = ctx.createMediaStreamSource(stream),
    split = ctx.createChannelSplitter(2);
  node.connect(split);
  const channels = [0, 1].map((i) => {
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    split.connect(analyser, i);
    return { analyser, data: new Float32Array(analyser.fftSize) };
  });
  return { node, stream, channels, track: stream.getAudioTracks()[0] };
}
function release(src) {
  if (!src) return;
  src.track.onended = null;
  src.node.disconnect();
  src.osc?.forEach((o) => o.stop());
  src.stream.getTracks().forEach((t) => t.stop());
}
async function makeInput(id) {
  await audio();
  if (id === 'tone') {
    const dest = ctx.createMediaStreamDestination(),
      mix = ctx.createChannelMerger(2);
    mix.connect(dest);
    const osc = [440, 660].map((hz, i) => {
      const o = ctx.createOscillator(),
        g = ctx.createGain();
      o.frequency.value = hz;
      g.gain.value = 0.06;
      o.connect(g);
      g.connect(mix, 0, i);
      o.start();
      return o;
    });
    return { ...tap(dest.stream), osc, id };
  }
  const opts = {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    sampleRate: { ideal: 48000 },
    channelCount: { ideal: 2 },
    latency: { ideal: 0.01 },
  };
  if (id) opts.deviceId = { exact: id };
  const stream = await navigator.mediaDevices.getUserMedia({ audio: opts, video: false });
  return { ...tap(stream), id };
}
let deviceEpoch = 0;
async function acquire() {
  if (loading) return false;
  const epoch = ++deviceEpoch;
  loading = true;
  update();
  note();
  let next;
  try {
    next = await makeInput($('input').value);
    if (epoch !== deviceEpoch) {
      release(next);
      return false;
    }
    next.track.enabled = !muted;
    if (pc)
      await pc
        .getSenders()
        .find((s) => s.track?.kind === 'audio')
        ?.replaceTrack(next.track);
    if (epoch !== deviceEpoch) {
      release(next);
      return false;
    }
    release(local);
    local = next;
    local.track.onended = () => {
      leave();
      note('输入设备已断开，请重新选择。');
    };
    const s = local.track.getSettings();
    text(
      'localInfo',
      local.osc
        ? '立体声测试音'
        : [
            s.sampleRate ? s.sampleRate / 1000 + ' kHz' : '',
            s.channelCount ? s.channelCount + ' 声道' : '',
          ]
            .filter(Boolean)
            .join(' · ') || '已开启',
    );
    devices();
    return true;
  } catch (e) {
    release(next);
    $('input').value = local?.id || '';
    note(
      {
        NotAllowedError: '麦克风权限未开启。请允许访问，或选择测试音。',
        NotFoundError: '未找到麦克风。可选择测试音验证链路。',
        NotReadableError: '声卡不可用，请检查 ASIO 独占或更换输入设备。',
      }[e.name] || e.message,
    );
    return false;
  } finally {
    loading = false;
    update();
  }
}
$('input').onchange = () => {
  if (local) acquire();
};
$('preflight').onclick = async () => {
  if (local) {
    leave();
    return;
  }
  if (await acquire()) {
    status('本机测试', 'wait');
    text('intro', '测试仅在本机进行。创建或加入房间后才会发送声音。');
  }
};
function state() {
  signal('state', { muted, recording: recording?.source === 'remote' });
}
$('mute').onclick = () => {
  muted = !muted;
  local.track.enabled = !muted;
  $('mute').classList.toggle('off', muted);
  $('mute').querySelector('span').textContent = muted ? '已静音' : '麦克风';
  state();
};
$('listen').onclick = async () => {
  if (remote.paused) {
    try {
      await remote.play();
      remote.muted = false;
    } catch {
      return note('请检查系统播放权限');
    }
  } else remote.muted = !remote.muted;
  $('listen').classList.toggle('off', remote.muted);
  $('listen').querySelector('span').textContent = remote.muted ? '监听关闭' : '监听';
};
function plot() {
  const canvas = $('waves'),
    w = canvas.clientWidth,
    h = canvas.clientHeight,
    d = Math.min(devicePixelRatio, 2);
  if (canvas.width !== Math.round(w * d) || canvas.height !== Math.round(h * d)) {
    canvas.width = Math.round(w * d);
    canvas.height = Math.round(h * d);
  }
  const g = canvas.getContext('2d');
  g.setTransform(d, 0, 0, d, 0, 0);
  g.clearRect(0, 0, w, h);
  for (const [i, src] of [local, peer].entries()) {
    const c = i ? '#6ad7cd' : '#ff8659',
      base = h * (0.31 + 0.5 * i);
    const peaks = src?.channels.map(({ analyser, data }) => {
      analyser.getFloatTimeDomainData(data);
      let peak = 0;
      for (const n of data) peak = Math.max(peak, Math.abs(n));
      return peak;
    }) || [0, 0];
    const a = src?.channels[peaks[1] > peaks[0] ? 1 : 0].data;
    const label = peaks.map((v) => (v > 0.000032 ? (20 * Math.log10(v)).toFixed(1) : '−∞'));
    const meter = $(i ? 'peerDb' : 'myDb');
    meter.textContent = (a ? 'L ' + label[0] + '  R ' + label[1] : '−∞') + ' dBFS';
    meter.style.color = Math.max(...peaks) >= 0.999 ? '#ff6a63' : '';
    g.strokeStyle = c;
    g.lineWidth = 1.4;
    if (!a) {
      // Decorative wire grid for an empty input, distinct from live sample data.
      for (let j = 0; j < 17; j++) {
        g.beginPath();
        g.globalAlpha = 0.07 + j * 0.018;
        for (let x = 0; x <= w; x += 2) {
          const u = x / w;
          const y =
            (Math.sin(15 * u - j * 0.15 + i * 2) + 0.6 * Math.sin(25 * u + j * 0.04 + i)) *
            Math.sin(Math.PI * u) *
            15;
          g.lineTo(x, base + y);
        }
        g.stroke();
      }
      g.globalAlpha = 1;
    } else {
      g.beginPath();
      for (let x = 0; x < w; x++) {
        const y = Math.max(-1, Math.min(1, a[Math.floor((x * a.length) / w)] * 2.7));
        g.lineTo(x, base - y * h * 0.145);
      }
      g.stroke();
    }
  }
}
let lastFrame = 0;
function draw(t) {
  if (t - lastFrame > (local || peer ? 32 : 400)) {
    plot();
    lastFrame = t;
  }
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);
function numbers(n = {}) {
  for (const id of ['rtt', 'jitter', 'loss', 'buffer']) text(id, n[id] ?? '—');
  text('linkType', n.link || '等待连接');
  text('rate', (n.down ?? '—') + ' / ' + (n.up ?? '—'));
}
function signal(type, data = {}) {
  if (ws?.readyState === 1 && session?.pair)
    ws.send(JSON.stringify({ type, session: session.pair, ...data }));
}
function clearPeer() {
  if (recording?.source === 'remote') stopRecord();
  clearTimeout(connectTimer);
  clearInterval(statsTimer);
  previous = undefined;
  numbers();
  const old = pc;
  pc = null;
  old?.close();
  release(peer);
  peer = null;
  remote.srcObject = null;
  text('remoteInfo', '等待对方');
  paired = false;
  update();
}
let pending = [];
async function pair(offer) {
  clearPeer();
  paired = true;
  pending = [];
  update();
  const p = (pc = new RTCPeerConnection({ iceServers: ice }));
  status('协商中', 'wait');
  text('intro', '正在建立双向音频连接…');
  const sender = p.addTrack(local.track, local.stream);
  p.onicecandidate = (e) => {
    if (p === pc && e.candidate) signal('ice', { candidate: e.candidate.toJSON() });
  };
  p.ontrack = (e) => {
    if (pc !== p) return;
    const stream = new MediaStream([e.track]);
    peer = tap(stream);
    remote.srcObject = stream;
    if ('jitterBufferTarget' in e.receiver && $('fast').checked) {
      try {
        e.receiver.jitterBufferTarget = 20;
      } catch {}
    }
    remote.play().catch(() => {
      if (p === pc) toast('点击「监听」开启播放');
    });
    text('remoteInfo', '已接入');
    update();
  };
  const retryOption = () => {
    if (p !== pc || p.connectionState === 'connected') return;
    status('连接中断', 'wait');
    note('未能连通，点击「重新连接」重试。跨网直连失败时请配置 TURN。');
    show('preflight', true);
    $('preflight').disabled = false;
    text('preflight', '重新连接');
  };
  connectTimer = setTimeout(retryOption, 15000);
  p.onconnectionstatechange = async () => {
    if (pc !== p) return;
    if (p.connectionState === 'connected') {
      clearTimeout(connectTimer);
      update();
      note();
      status('已连接', 'live');
      text('intro', '双人监听中 · 请保持耳机连接，避免声音回授。');
      state();
      const params = sender.getParameters();
      if (params.encodings?.length) {
        params.encodings[0].maxBitrate = +$('quality').value;
        try {
          await sender.setParameters(params);
        } catch {
          if (p === pc) toast('浏览器未接受发送上限，已保留协商参数');
        }
      }
    } else if (['disconnected', 'failed'].includes(p.connectionState)) {
      retryOption();
    }
  };
  statsTimer = setInterval(async () => {
    if (p !== pc) return;
    const r = await p.getStats().catch(() => null);
    if (p === pc && r) {
      numbers(inspect(r, previous));
      previous = r;
    }
  }, 1000);
  if (offer) await describe(p, await p.createOffer());
}
async function describe(p, desc) {
  if (pc !== p) return;
  // Configure the local decoder as well as the remote encoder for stereo.
  const music = {
    type: desc.type,
    sdp: musicSDP(desc.sdp, +$('quality').value, $('fast').checked ? 10 : 20),
  };
  try {
    await p.setLocalDescription(music);
  } catch {
    await p.setLocalDescription(desc);
    toast('浏览器未接受立体声参数，使用默认音频设置');
  }
  if (pc === p) signal('sdp', { desc: p.localDescription });
}
const preview = $('preflight').onclick;
$('preflight').onclick = () => {
  if (!ws) return preview();
  if (recording) return toast('请先结束录音');
  $('preflight').disabled = true;
  signal('retry');
};
async function message(m) {
  if (m.type === 'ready') {
    session = { id: m.id };
    ice = m.ice;
    update();
    status('等待对方', 'wait');
    text('intro', '房间已就绪。复制邀请链接发给对方，最多两人。');
    return;
  }
  if (m.type === 'alone') {
    clearPeer();
    session.pair = null;
    status('等待对方', 'wait');
    text('intro', '对方已离开，可使用原邀请链接重新加入。');
    note();
    return;
  }
  if (m.type === 'pair') {
    session.pair = m.session;
    note();
    return pair(m.offer);
  }
  if (!session?.pair || m.session !== session.pair || !pc) return;

  const p = pc;
  if (m.type === 'sdp') {
    await p.setRemoteDescription(m.desc);
    for (const c of pending) await p.addIceCandidate(c);
    pending = [];
    if (m.desc.type === 'offer') await describe(p, await p.createAnswer());
  } else if (m.type === 'ice') {
    if (p.remoteDescription) await p.addIceCandidate(m.candidate);
    else pending.push(m.candidate);
  } else if (m.type === 'state') {
    text('remoteInfo', m.recording ? '对方正在录制你的声音' : m.muted ? '对方已静音' : '已接入');
  }
}
function leave() {
  deviceEpoch++;
  if (recording) stopRecord();
  const socket = ws;
  ws = null;
  socket?.close();
  session = null;
  clearPeer();
  release(local);
  local = null;
  muted = remote.muted = false;
  for (const id of ['mute', 'listen']) $(id).classList.remove('off');
  $('mute').querySelector('span').textContent = '麦克风';
  $('listen').querySelector('span').textContent = '监听';
  text('localInfo', '尚未启用');
  status('未连接');
  note();
  resetIntro();
  update();
}
async function connect(key = '') {
  note();
  if (!local && !(await acquire())) return;
  let s;
  try {
    s = ws = new WebSocket(socketUrl);
  } catch {
    leave();
    note('请检查信令服务地址和 HTTPS 配置。');
    return;
  }
  update();
  status('正在连接', 'wait');
  text('intro', '正在连接房间服务…');
  const timer = setTimeout(() => {
    if (s === ws && !session) {
      leave();
      note('房间服务连接超时。请检查信令地址和网络。');
    }
  }, 12000);
  s.onopen = () =>
    s.send(JSON.stringify(valid(invite) ? { type: 'join', id: invite } : { type: 'create', key }));
  let queue = Promise.resolve();
  s.onmessage = ({ data }) => {
    if (s !== ws) return;
    const m = JSON.parse(data);
    if (m.type === 'error') {
      clearTimeout(timer);
      leave();
      if (m.error === 'key') {
        const answer = modal(key ? '口令错误，请重试' : '输入建房口令', 'password');
        answer.then((v) => {
          if (v) connect(v);
        });
      } else
        note(
          m.error === 'full' ? '房间已满，仅支持两人。' : '链接已失效，请向对方索取新的邀请链接。',
        );
      return;
    }
    queue = queue
      .then(() => {
        if (ws === s) return message(m);
      })
      .catch(() => {
        if (s === ws) {
          leave();
          note('音频协商失败，请重新加入或检查网络配置。');
        }
      });
  };
  s.onclose = () => {
    clearTimeout(timer);
    if (s === ws) {
      leave();
      note('信令已断开，麦克风已释放。检查网络后可重新加入。');
    }
  };
}
$('start').onclick = () => connect();
$('join').onclick = async () => {
  if (valid(invite)) {
    invite = '';
    history.replaceState(null, '', location.pathname);
    resetIntro();
    note();
    return;
  }
  const url = await modal('粘贴邀请链接', 'text');
  if (!url) return;
  const id = url.split('#').pop();
  if (!valid(id)) return note('邀请链接格式不正确。');
  invite = id;
  history.replaceState(null, '', '#' + id);
  resetIntro();
  connect();
};
$('invite').onclick = async () => {
  const link = location.origin + location.pathname + '#' + session.id;
  try {
    await navigator.clipboard.writeText(link);
    toast('已复制邀请链接');
  } catch {
    modal('复制以下邀请链接', 'url', link);
  }
};
$('leave').onclick = leave;
window.addEventListener('pagehide', leave);

let workletReady;
for (const k of ['A', 'B']) {
  $('takes').insertAdjacentHTML(
    'beforeend',
    '<div class="take" id="take' +
      k +
      '">' +
      '<button class="slot" aria-label="切换至 ' +
      k +
      '" id="slot' +
      k +
      '">' +
      k +
      '</button>' +
      '<div><strong>' +
      (k === 'A' ? '调音前' : '调音后') +
      '</strong><small class="time" id="time' +
      k +
      '">00:00</small></div>' +
      '<canvas id="strip' +
      k +
      '" width="460" height="72"></canvas>' +
      '<button class="record" id="record' +
      k +
      '">录制</button>' +
      '<button class="icon" aria-label="下载 ' +
      k +
      ' WAV" id="download' +
      k +
      '"><svg><use href="#download"/></svg></button></div>',
  );
  $('record' + k).onclick = async () => {
    if (recording) return stopRecord();
    const source = $('source').value;
    if (takes[k] && (await modal('覆盖 ' + k + ' 段录音？', 'confirm')) === null) return;
    if (source === 'remote' && (await modal('已征得对方同意录制？', 'confirm')) === null) return;
    try {
      player.pause();
      await ctx.resume();
      workletReady ??= ctx.audioWorklet.addModule('./pcm.js');
      await workletReady;
      const target = source === 'local' ? local : peer;
      if (!target || recording) return;
      const node = new AudioWorkletNode(ctx, 'vg-pcm', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      const rec = (recording = { k, source, target, node, parts: [], size: 0 });
      node.port.onmessage = ({ data }) => {
        if (data === 'done') return finishRecord(rec);
        rec.parts.push(data);
        rec.size += data.length;
      };
      node.connect(ctx.destination);
      target.node.connect(node);
      node.port.postMessage('start');
      recTimer = setInterval(() => {
        text('time' + k, fmt(rec.size / 2 / ctx.sampleRate));
      }, 200);
      text('record' + k, '停止');
      $('record' + k).classList.add('busy');
      state();
      update();
    } catch (e) {
      workletReady = null;
      note('无法启动录音，请检查 AudioWorklet 支持和 HTTPS 设置。');
    }
  };
  $('slot' + k).onclick = () => selectTake(k, player.currentTime, !player.paused);
  $('download' + k).onclick = () => {
    const a = document.createElement('a');
    a.href = takes[k].url;
    a.download = 'VoxGleam-' + k + '-' + takes[k].source + '.wav';
    a.click();
  };
  strip(k);
}
function strip(k, samples) {
  const canvas = $('strip' + k),
    g = canvas.getContext('2d');
  g.clearRect(0, 0, 460, 72);
  g.fillStyle = samples ? (k === 'A' ? '#ff8659' : '#6ad7cd') : '#494c56';
  for (let x = 0; x < 460; x += 6) {
    let peak = 0;
    if (samples)
      for (
        let i = Math.floor((samples.length * x) / 460);
        i < Math.min(samples.length, (samples.length * (x + 6)) / 460);
        i += 7
      )
        peak = Math.max(peak, Math.abs(samples[i]));
    const h = Math.min(35, peak / 390 + 1);
    g.fillRect(x, 36 - h, 3, 2 * h);
  }
}
function stopRecord() {
  if (!recording || recording.stopping) return;
  recording.stopping = true;
  recording.node.port.postMessage('stop');
}
function finishRecord(rec) {
  const { k, node, target, size, parts, source } = rec;
  clearInterval(recTimer);
  try {
    target.node.disconnect(node);
  } catch {}
  node.disconnect();
  node.port.close();
  recording = null;
  state();
  text('record' + k, '录制');
  $('record' + k).classList.remove('busy');
  if (size < ctx.sampleRate * 0.2) {
    toast('录音过短，请重试');
    text('time' + k, fmt(takes[k]?.duration || 0));
    update();
    return;
  }
  const samples = new Int16Array(size);
  let offset = 0;
  for (const part of parts) {
    samples.set(part, offset);
    offset += part.length;
  }
  if (takes[k]) URL.revokeObjectURL(takes[k].url);
  const url = URL.createObjectURL(new Blob([wave(samples, ctx.sampleRate)], { type: 'audio/wav' }));
  takes[k] = { url, duration: size / 2 / ctx.sampleRate, source };
  text('time' + k, fmt(takes[k].duration));
  strip(k, samples);
  selectTake(k, 0, false);
}
function selectTake(k, t, resume) {
  if (!takes[k] || recording) return;
  selected = k;
  player.src = takes[k].url;
  player.currentTime = t >= takes[k].duration ? 0 : t;
  if (resume) player.play().catch(() => toast('请点击播放'));
  update();
  progress();
}
function progress() {
  const d = takes[selected]?.duration || 0;
  range($('seek'), d ? player.currentTime / d : 0);
  text('clock', fmt(player.currentTime) + ' / ' + fmt(d));
  $('playAB').querySelector('span').textContent = player.paused ? '播放' : '暂停';
}
$('source').onchange = update;
$('playAB').onclick = () =>
  player.paused ? player.play().catch(() => toast('回放失败')) : player.pause();
$('seek').oninput = () => {
  player.currentTime = +$('seek').value * takes[selected].duration;
  progress();
};
player.onplay = player.onpause = player.ontimeupdate = player.onloadedmetadata = progress;
update();
if (!window.isSecureContext) note('当前地址无法采集音频。请用 HTTPS 或 localhost 访问。');
