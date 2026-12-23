// Recording is a passive branch. Never feed the capture signal to the speakers.
class PCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data === 'start') {
        this.live = true;
        this.frames = 0;
        this.chunk = new Int16Array(8192);
        this.pos = 0;
      } else if (data === 'stop' && this.live) this.finish();
    };
  }
  flush() {
    const part = this.chunk.subarray(0, this.pos);
    this.port.postMessage(part, [part.buffer]);
    this.chunk = new Int16Array(8192);
    this.pos = 0;
  }
  finish() {
    if (this.pos) this.flush();
    this.live = false;
    this.port.postMessage('done');
  }
  process(inputs) {
    const [l, r = l] = inputs[0];
    if (this.live && l) {
      for (let i = 0; i < l.length; i++) {
        this.chunk[this.pos++] = Math.round(Math.min(1, Math.max(-1, l[i])) * 32767);
        this.chunk[this.pos++] = Math.round(Math.min(1, Math.max(-1, r[i])) * 32767);
        if (this.pos === 8192) this.flush();
        if (++this.frames >= sampleRate * 120) {
          this.finish();
          break;
        }
      }
    }
    return true;
  }
}
registerProcessor('vg-pcm', PCM);
