// 采集音频并降采样为 16k 单声道 PCM16，按 40ms 一包回传主线程
class PcmTapProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetRate = opts.targetRate || 16000;
    this.ratio = sampleRate / this.targetRate;
    this.outSize = Math.max(160, Math.round(this.targetRate * 0.04));
    this.buffer = new Int16Array(this.outSize);
    this.pos = 0;
    this.acc = 0;
    this.count = 0;
    this.active = true;
    this.port.onmessage = (event) => {
      if (event.data && event.data.type === "stop") {
        if (this.pos > 0) {
          const tail = this.buffer.slice(0, this.pos);
          this.port.postMessage(tail.buffer, [tail.buffer]);
          this.pos = 0;
        }
        this.active = false;
      }
    };
  }

  process(inputs) {
    if (!this.active) return false;
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i += 1) {
      this.acc += channel[i];
      this.count += 1;
      if (this.count >= this.ratio) {
        let value = this.acc / this.count;
        if (value > 1) value = 1;
        else if (value < -1) value = -1;
        this.buffer[this.pos++] =
          value < 0 ? Math.round(value * 32768) : Math.round(value * 32767);
        this.acc = 0;
        this.count = 0;
        if (this.pos >= this.outSize) {
          const chunk = this.buffer.slice(0, this.pos);
          this.port.postMessage(chunk.buffer, [chunk.buffer]);
          this.pos = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("cueboard-pcm-tap", PcmTapProcessor);
