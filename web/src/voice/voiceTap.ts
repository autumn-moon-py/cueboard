export type SpeakerMeta = {
  id: string;
  name: string;
  role: "gm" | "player";
};

let tapContext: AudioContext | null = null;
const workletLoadedContexts = new WeakSet<BaseAudioContext>();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

async function ensureTapContext(): Promise<AudioContext | null> {
  if (!window.cueboardDesktop?.voiceStream) return null;
  if (!tapContext) {
    try {
      tapContext = new AudioContext({ sampleRate: 48_000 });
    } catch {
      tapContext = new AudioContext();
    }
  }
  if (tapContext.state === "suspended") {
    void tapContext.resume().catch(() => {});
  }
  return tapContext;
}

// 把一路音频轨单独转成 16k PCM16 交给主持人桌面端，供外部转写项目消费
export async function createSpeakerTap(
  stream: MediaStream,
  getMeta: () => SpeakerMeta,
): Promise<() => void> {
  const api = window.cueboardDesktop?.voiceStream;
  if (!api) return () => {};
  const ctx = await ensureTapContext();
  if (!ctx || !stream.getAudioTracks().length) return () => {};
  try {
    if (!workletLoadedContexts.has(ctx)) {
      await ctx.audioWorklet.addModule("/pcm-tap-worklet.js");
      workletLoadedContexts.add(ctx);
    }
    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, "cueboard-pcm-tap", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
      processorOptions: { targetRate: 16000 },
    });
    const sink = ctx.createGain();
    sink.gain.value = 0;
    source.connect(node);
    node.connect(sink);
    sink.connect(ctx.destination);
    let closed = false;
    node.port.onmessage = (event) => {
      if (closed) return;
      const buffer = event.data as ArrayBuffer;
      if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0) return;
      const meta = getMeta();
      if (!meta.id) return;
      api.send?.({
        id: meta.id,
        name: meta.name,
        role: meta.role,
        pcm: bytesToBase64(new Uint8Array(buffer)),
      });
    };
    return () => {
      if (closed) return;
      closed = true;
      try {
        node.port.postMessage({ type: "stop" });
        node.port.onmessage = null;
        source.disconnect();
        node.disconnect();
        sink.disconnect();
      } catch {
        // 已断开
      }
      api.end?.(getMeta().id);
    };
  } catch {
    return () => {};
  }
}
