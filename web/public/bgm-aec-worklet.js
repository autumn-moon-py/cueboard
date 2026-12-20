// 主持人端自研 BGM 参考回声消除（PBFDAF）
// 参考信号来自主进程回环采集的 gm_hub 进程音频，输出为麦克风减去自适应预测的 BGM 回声。
const BLOCK = 128;
const FFT_SIZE = BLOCK * 2;
const BINS = FFT_SIZE / 2 + 1;
const PARTITIONS = 96; // 96 * 128 = 12288 采样，约 256ms 回声路径
const INPUT_RATE = 48000;
const RING_SECONDS = 2;
const MU = 1.0;

class Radix2Fft {
  constructor(n) {
    this.n = n;
    this.cos = new Float32Array(n / 2);
    this.sin = new Float32Array(n / 2);
    for (let i = 0; i < n / 2; i += 1) {
      const angle = (-2 * Math.PI * i) / n;
      this.cos[i] = Math.cos(angle);
      this.sin[i] = Math.sin(angle);
    }
  }

  transform(re, im, inverse) {
    const n = this.n;
    for (let i = 1, j = 0; i < n; i += 1) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const step = n / len;
      const half = len >> 1;
      for (let i = 0; i < n; i += len) {
        for (let j = 0; j < half; j += 1) {
          const k = j * step;
          const wr = this.cos[k];
          const wi = inverse ? -this.sin[k] : this.sin[k];
          const a = i + j;
          const b = a + half;
          const tr = re[b] * wr - im[b] * wi;
          const ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
    if (inverse) {
      const inv = 1 / n;
      for (let i = 0; i < n; i += 1) {
        re[i] *= inv;
        im[i] *= inv;
      }
    }
  }
}

class CueboardBgmAecProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    // port：主持人端由主进程推送 gm_hub 进程音频；channels：玩家端从第二通道取远端语音参考
    this.referenceMode =
      options?.processorOptions?.referenceMode === "channels"
        ? "channels"
        : "port";
    this.fft = new Radix2Fft(FFT_SIZE);
    this.workRe = new Float32Array(FFT_SIZE);
    this.workIm = new Float32Array(FFT_SIZE);
    this.errRe = new Float32Array(FFT_SIZE);
    this.errIm = new Float32Array(FFT_SIZE);
    this.yRe = new Float32Array(BINS);
    this.yIm = new Float32Array(BINS);
    this.power = new Float32Array(BINS);
    const size = PARTITIONS * BINS;
    this.xRe = new Float32Array(size);
    this.xIm = new Float32Array(size);
    this.wRe = new Float32Array(size);
    this.wIm = new Float32Array(size);
    this.prevRef = new Float32Array(BLOCK);
    this.curRef = new Float32Array(BLOCK);
    this.errTime = new Float32Array(BLOCK);
    this.xHead = 0;
    this.ring = new Float32Array(INPUT_RATE * RING_SECONDS);
    this.ringRead = 0;
    this.ringWrite = 0;
    this.ringCount = 0;
    this.port.onmessage = (event) => {
      const data = event.data;
      if (!data) return;
      if (
        typeof data === "object" &&
        !(data instanceof Float32Array) &&
        !(data instanceof ArrayBuffer)
      ) {
        if (data.type === "reset") this.reset();
        return;
      }
      const samples =
        data instanceof Float32Array ? data : new Float32Array(data);
      const ring = this.ring;
      for (let i = 0; i < samples.length; i += 1) {
        if (this.ringCount >= ring.length) {
          this.ringRead = (this.ringRead + 1) % ring.length;
          this.ringCount -= 1;
        }
        ring[this.ringWrite] = samples[i];
        this.ringWrite = (this.ringWrite + 1) % ring.length;
        this.ringCount += 1;
      }
    };
  }

  reset() {
    this.xHead = 0;
    this.xRe.fill(0);
    this.xIm.fill(0);
    this.wRe.fill(0);
    this.wIm.fill(0);
    this.prevRef.fill(0);
    this.power.fill(0);
    this.ringRead = 0;
    this.ringWrite = 0;
    this.ringCount = 0;
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const out = output[0];
    const inCh = input && input[0] ? input[0] : null;
    if (!inCh) {
      out.fill(0);
      return true;
    }
    if (out.length !== BLOCK || inCh.length !== BLOCK) {
      out.set(inCh);
      return true;
    }

    // 1. 取当前块参考信号
    const ref = this.curRef;
    const channelRef =
      this.referenceMode === "channels" && input && input[1] ? input[1] : null;
    if (this.referenceMode === "channels") {
      if (channelRef && channelRef.length === BLOCK) {
        for (let i = 0; i < BLOCK; i += 1) ref[i] = channelRef[i];
      } else {
        ref.fill(0);
      }
    } else if (this.ringCount >= BLOCK) {
      for (let i = 0; i < BLOCK; i += 1) {
        ref[i] = this.ring[this.ringRead];
        this.ringRead = (this.ringRead + 1) % this.ring.length;
      }
      this.ringCount -= BLOCK;
    } else {
      const available = this.ringCount;
      for (let i = 0; i < available; i += 1) {
        ref[i] = this.ring[this.ringRead];
        this.ringRead = (this.ringRead + 1) % this.ring.length;
      }
      for (let i = available; i < BLOCK; i += 1) ref[i] = 0;
      this.ringRead = this.ringWrite;
      this.ringCount = 0;
    }

    // 2. 参考 FFT（overlap-save 帧：[上一块, 当前块]）
    const workRe = this.workRe;
    const workIm = this.workIm;
    for (let i = 0; i < BLOCK; i += 1) {
      workRe[i] = this.prevRef[i];
      workIm[i] = 0;
      workRe[i + BLOCK] = ref[i];
      workIm[i + BLOCK] = 0;
    }
    this.fft.transform(workRe, workIm, false);
    this.xHead = (this.xHead + 1) % PARTITIONS;
    const head = this.xHead;
    const headBase = head * BINS;
    for (let k = 0; k < BINS; k += 1) {
      this.xRe[headBase + k] = workRe[k];
      this.xIm[headBase + k] = workIm[k];
    }
    for (let i = 0; i < BLOCK; i += 1) this.prevRef[i] = ref[i];

    // 3. 频域卷积：Y = sum_p W_p * X_{n-p}
    const xRe = this.xRe;
    const xIm = this.xIm;
    const wRe = this.wRe;
    const wIm = this.wIm;
    const yRe = this.yRe;
    const yIm = this.yIm;
    yRe.fill(0);
    yIm.fill(0);
    for (let p = 0; p < PARTITIONS; p += 1) {
      let idx = head - p;
      if (idx < 0) idx += PARTITIONS;
      const xb = idx * BINS;
      const wb = p * BINS;
      for (let k = 0; k < BINS; k += 1) {
        const wr = wRe[wb + k];
        const wi = wIm[wb + k];
        const xr = xRe[xb + k];
        const xi = xIm[xb + k];
        yRe[k] += wr * xr - wi * xi;
        yIm[k] += wr * xi + wi * xr;
      }
    }

    // 4. 逆 FFT
    for (let k = 0; k < BINS; k += 1) {
      workRe[k] = yRe[k];
      workIm[k] = yIm[k];
    }
    for (let k = BINS; k < FFT_SIZE; k += 1) {
      const mirror = FFT_SIZE - k;
      workRe[k] = yRe[mirror];
      workIm[k] = -yIm[mirror];
    }
    this.fft.transform(workRe, workIm, true);

    // 5. 误差 e = 麦克风 - 预测回声（overlap-save 有效区间在后半段）
    const err = this.errTime;
    let micPow = 0;
    let echoPow = 0;
    let errPow = 0;
    let refPow = 0;
    for (let i = 0; i < BLOCK; i += 1) {
      const d = inCh[i];
      const y = workRe[BLOCK + i];
      const e = d - y;
      err[i] = e;
      out[i] = e;
      micPow += d * d;
      echoPow += y * y;
      errPow += e * e;
      refPow += ref[i] * ref[i];
    }

    // 6. 自适应更新：主持人说话（双讲）时暂停，避免把近端语音学进滤波器
    const micE = micPow + 1e-12;
    const learned = echoPow > micE * 0.05;
    const doubleTalk = learned && errPow > micE * 0.5;
    if (!doubleTalk && refPow > 1e-9 && micPow > 1e-9) {
      const errRe = this.errRe;
      const errIm = this.errIm;
      for (let i = 0; i < BLOCK; i += 1) {
        errRe[i] = 0;
        errIm[i] = 0;
        errRe[i + BLOCK] = err[i];
        errIm[i + BLOCK] = 0;
      }
      this.fft.transform(errRe, errIm, false);
      const power = this.power;
      for (let k = 0; k < BINS; k += 1) {
        let sum = 0;
        for (let p = 0; p < PARTITIONS; p += 1) {
          let idx = head - p;
          if (idx < 0) idx += PARTITIONS;
          const xo = idx * BINS + k;
          const xr = xRe[xo];
          const xi = xIm[xo];
          sum += xr * xr + xi * xi;
        }
        power[k] = sum;
      }
      const eps = 1e-2;
      const scale = MU / FFT_SIZE;
      for (let p = 0; p < PARTITIONS; p += 1) {
        let idx = head - p;
        if (idx < 0) idx += PARTITIONS;
        const xb = idx * BINS;
        const wb = p * BINS;
        for (let k = 0; k < BINS; k += 1) {
          const g = scale / (power[k] + eps);
          const xr = xRe[xb + k];
          const xi = xIm[xb + k];
          const er = errRe[k];
          const ei = errIm[k];
          wRe[wb + k] += g * (xr * er + xi * ei);
          wIm[wb + k] += g * (xr * ei - xi * er);
        }
      }
    }
    return true;
  }
}

registerProcessor("cueboard-bgm-aec", CueboardBgmAecProcessor);
