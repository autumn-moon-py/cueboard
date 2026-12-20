import { useCallback, useEffect, useRef, useState } from "react";
import {
  RnnoiseWorkletNode,
  loadRnnoise,
} from "@sapphi-red/web-noise-suppressor";
import rnnoiseWorkletUrl from "@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url";
import rnnoiseWasmUrl from "@sapphi-red/web-noise-suppressor/rnnoise.wasm?url";
import rnnoiseSimdWasmUrl from "@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url";

import type { Player, ServerMessage, VoicePath } from "../room/types";
import {
  DEFAULT_VOICE_CONFIG,
  fetchVoiceConfig,
  type VoiceConfig,
  type VoiceProviderId,
} from "./config";
import {
  createTransport,
  type VoiceTransport,
  type VoiceTransportContext,
} from "./transports";
import { createSpeakerTap, type SpeakerMeta } from "./voiceTap";

// RNNoise 固定按 48kHz 帧处理，WASM 只加载一次，worklet 模块按 AudioContext 加载
let rnnoiseWasmPromise: Promise<ArrayBuffer | null> | null = null;
const rnnoiseLoadedContexts = new WeakSet<BaseAudioContext>();

function loadRnnoiseBinary(): Promise<ArrayBuffer | null> {
  if (!rnnoiseWasmPromise) {
    rnnoiseWasmPromise = loadRnnoise({
      url: rnnoiseWasmUrl,
      simdUrl: rnnoiseSimdWasmUrl,
    }).catch(() => {
      rnnoiseWasmPromise = null;
      return null;
    });
  }
  return rnnoiseWasmPromise;
}

async function createRnnoiseNode(
  ctx: AudioContext,
): Promise<RnnoiseWorkletNode | null> {
  if (ctx.sampleRate !== 48_000 || !ctx.audioWorklet) return null;
  try {
    const wasmBinary = await loadRnnoiseBinary();
    if (!wasmBinary) return null;
    if (!rnnoiseLoadedContexts.has(ctx)) {
      await ctx.audioWorklet.addModule(rnnoiseWorkletUrl);
      rnnoiseLoadedContexts.add(ctx);
    }
    return new RnnoiseWorkletNode(ctx, { wasmBinary, maxChannels: 1 });
  } catch {
    return null;
  }
}

// 窗口音频由主进程按进程回环采集，输出 48kHz 双声道 16bit PCM，在这里喂给音频图
const PCM_TAP_WORKLET_SOURCE = `
class CueboardPcmTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = Math.round(sampleRate * 2);
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.readPos = 0;
    this.writePos = 0;
    this.length = 0;
    this.subPos = 0;
    this.port.onmessage = (event) => {
      const buffer = event.data;
      if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 4) return;
      const pcm = new Int16Array(buffer);
      const frames = Math.floor(pcm.length / 2);
      for (let i = 0; i < frames; i += 1) {
        this.push(pcm[i * 2] / 32768, pcm[i * 2 + 1] / 32768);
      }
      // 积压超过 1.5 秒说明消费端停顿，丢弃最旧数据保持低延迟
      const maxFrames = Math.round(sampleRate * 1.5);
      if (this.length > maxFrames) {
        const drop = this.length - maxFrames;
        this.readPos = (this.readPos + drop) % this.capacity;
        this.length -= drop;
      }
    };
  }
  push(left, right) {
    if (this.length >= this.capacity) {
      this.readPos = (this.readPos + 1) % this.capacity;
      this.length -= 1;
    }
    this.left[this.writePos] = left;
    this.right[this.writePos] = right;
    this.writePos = (this.writePos + 1) % this.capacity;
    this.length += 1;
  }
  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const left = output[0];
    const right = output[1] || output[0];
    const step = 48000 / sampleRate;
    for (let i = 0; i < left.length; i += 1) {
      if (this.length <= 0) {
        left[i] = 0;
        right[i] = 0;
        this.subPos = 0;
        continue;
      }
      left[i] = this.left[this.readPos];
      right[i] = this.right[this.readPos];
      this.subPos += step;
      while (this.subPos >= 1 && this.length > 0) {
        this.subPos -= 1;
        this.readPos = (this.readPos + 1) % this.capacity;
        this.length -= 1;
      }
    }
    return true;
  }
}
registerProcessor("cueboard-pcm-tap", CueboardPcmTap);
`;

let pcmWorkletUrl = "";
const pcmWorkletContexts = new WeakSet<BaseAudioContext>();

async function createWindowAudioNode(
  ctx: AudioContext,
): Promise<AudioWorkletNode | null> {
  if (!ctx.audioWorklet) return null;
  try {
    if (!pcmWorkletUrl) {
      pcmWorkletUrl = URL.createObjectURL(
        new Blob([PCM_TAP_WORKLET_SOURCE], { type: "application/javascript" }),
      );
    }
    if (!pcmWorkletContexts.has(ctx)) {
      await ctx.audioWorklet.addModule(pcmWorkletUrl);
      pcmWorkletContexts.add(ctx);
    }
    return new AudioWorkletNode(ctx, "cueboard-pcm-tap", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
  } catch {
    return null;
  }
}

const bgmAecWorkletContexts = new WeakSet<BaseAudioContext>();

// 自研回声消除节点：主持人端由主进程推送 gm_hub 进程音频作参考，玩家端用第二通道远端语音作参考
async function createBgmAecNode(
  ctx: AudioContext,
  referenceMode: "port" | "channels" = "port",
): Promise<AudioWorkletNode | null> {
  if (!ctx.audioWorklet || ctx.sampleRate !== 48_000) return null;
  try {
    if (!bgmAecWorkletContexts.has(ctx)) {
      await ctx.audioWorklet.addModule("/bgm-aec-worklet.js");
      bgmAecWorkletContexts.add(ctx);
    }
    if (referenceMode === "channels") {
      return new AudioWorkletNode(ctx, "cueboard-bgm-aec", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 2,
        channelCountMode: "explicit",
        channelInterpretation: "discrete",
        processorOptions: { referenceMode: "channels" },
      });
    }
    return new AudioWorkletNode(ctx, "cueboard-bgm-aec", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
      channelInterpretation: "speakers",
      processorOptions: { referenceMode: "port" },
    });
  } catch {
    return null;
  }
}

// ApplicationLoopback 输出 48kHz 双声道 16bit PCM，这里转成单声道作为参考
function stereoPcm16ToMono(buffer: ArrayBuffer): Float32Array | null {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 4) return null;
  const frames = Math.floor(buffer.byteLength / 4);
  if (frames <= 0) return null;
  const view = new DataView(buffer);
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    const left = view.getInt16(i * 4, true) / 32768;
    const right = view.getInt16(i * 4 + 2, true) / 32768;
    mono[i] = (left + right) * 0.5;
  }
  return mono;
}

const LEVEL_INTERVAL_MS = 200;
// 语音对端连接失败后先等待重连，持续异常才全局播报，避免网络波动刷屏
const PEER_ISSUE_GRACE_MS = 12 * 1000;

type Options = {
  selfId: string;
  role: "gm" | "player" | null;
  players: Player[];
  connected: boolean;
  roomId: string;
  roomKey: string;
  send: (payload: unknown) => void;
};

export type VoiceController = {
  joined: boolean;
  joining: boolean;
  micOn: boolean;
  micSupported: boolean;
  micLevel: number;
  systemOn: boolean;
  systemSupported: boolean;
  systemLevel: number;
  systemMode: "system" | "window" | null;
  systemWindowName: string;
  windowAudioSupported: boolean;
  selfPath: VoicePath;
  peerCount: number;
  // 当前房间统一使用的音频平台（由服务端环境变量决定）
  provider: VoiceProviderId;
  notice: string;
  join: () => void;
  leave: () => void;
  toggleMic: () => void;
  toggleSystem: () => void;
  startWindowAudio: (pid: string, title: string) => void;
  handleServerMessage: (message: ServerMessage) => void;
  // 录制用：当前语音链路的输出流（麦克风 + 系统/窗口分享音频）
  getOutgoingStream: () => MediaStream | null;
};

type KeepAlive = {
  osc: OscillatorNode;
  gain: GainNode;
};

export function useVoice({
  selfId,
  role,
  players,
  connected,
  roomId,
  roomKey,
  send,
}: Options): VoiceController {
  const [joined, setJoined] = useState(false);
  const [joining, setJoining] = useState(false);
  const [micOn, setMicOn] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [systemOn, setSystemOn] = useState(false);
  const [systemLevel, setSystemLevel] = useState(0);
  const [systemMode, setSystemMode] = useState<"system" | "window" | null>(null);
  const [systemWindowName, setSystemWindowName] = useState("");
  const [selfPath, setSelfPath] = useState<VoicePath>(null);
  const [peerCount, setPeerCount] = useState(0);
  const [provider, setProvider] = useState<VoiceProviderId>(
    DEFAULT_VOICE_CONFIG.provider,
  );
  const [notice, setNotice] = useState("");

  const micSupported =
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia);
  const systemSupported =
    role === "gm" &&
    typeof window !== "undefined" &&
    window.cueboardDesktop?.systemAudio === true;
  const windowAudioSupported =
    role === "gm" &&
    typeof window !== "undefined" &&
    typeof window.cueboardDesktop?.windowAudio?.start === "function";

  const selfIdRef = useRef(selfId);
  const sendRef = useRef(send);
  const playersRef = useRef(players);
  const roleRef = useRef(role);
  const tapsRef = useRef(new Map<string, () => void>());
  const joinedRef = useRef(false);
  const joiningRef = useRef(false);
  const autoJoinedRef = useRef(false);
  const micOnRef = useRef(false);
  const micEverOnRef = useRef(false);
  const micRetryUsedRef = useRef(false);
  const systemOnRef = useRef(false);
  const systemModeRef = useRef<"system" | "window" | null>(null);
  const selfPathRef = useRef<VoicePath>(null);
  const transportRef = useRef<VoiceTransport | null>(null);
  // 声网模式下玩家使用 SDK 麦克风，主持人改用本地处理链路以保留 BGM 回声消除
  const nativeMicRef = useRef(false);
  const peerIssueTimerRef = useRef<number | null>(null);
  const voiceConfigRef = useRef<VoiceConfig>(DEFAULT_VOICE_CONFIG);
  const voiceConfigPromiseRef = useRef<Promise<VoiceConfig> | null>(null);
  // 远端成员音频的统一播放与 AEC 参考源，由传输插件通过 remoteStream 事件驱动
  const remoteAudiosRef = useRef(new Map<string, HTMLAudioElement>());
  const remoteRefSourcesRef = useRef(
    new Map<string, MediaStreamAudioSourceNode>(),
  );
  // 声网模式：麦克风由 SDK 采集，这里单独混一条给录制使用的音轨（麦克风 + 系统/窗口音频）
  const recordMixDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const recordAuxSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const recordMicSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);

  const ctxRef = useRef<AudioContext | null>(null);
  const destRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const localTrackRef = useRef<MediaStreamTrack | null>(null);
  const keepAliveRef = useRef<KeepAlive | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const micGainRef = useRef<GainNode | null>(null);
  const micAnalyserRef = useRef<AnalyserNode | null>(null);
  const rnnoiseRef = useRef<RnnoiseWorkletNode | null>(null);
  const systemStreamRef = useRef<MediaStream | null>(null);
  const systemSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const systemGainRef = useRef<GainNode | null>(null);
  const systemAnalyserRef = useRef<AnalyserNode | null>(null);
  const windowAudioNodeRef = useRef<AudioWorkletNode | null>(null);
  const windowAudioGainRef = useRef<GainNode | null>(null);
  const windowAudioAnalyserRef = useRef<AnalyserNode | null>(null);
  const windowAudioDataUnsubRef = useRef<(() => void) | null>(null);
  const windowAudioEndUnsubRef = useRef<(() => void) | null>(null);
  const systemSeqRef = useRef(0);
  const bgmAecNodeRef = useRef<AudioWorkletNode | null>(null);
  const bgmRefUnsubsRef = useRef<Array<() => void>>([]);
  const bgmRefRetryRef = useRef<number | null>(null);
  const playerAecNodeRef = useRef<AudioWorkletNode | null>(null);
  const playerAecMergerRef = useRef<ChannelMergerNode | null>(null);
  const remoteRefMixRef = useRef<GainNode | null>(null);

  const levelTimerRef = useRef<number | null>(null);

  selfIdRef.current = selfId;
  sendRef.current = send;
  playersRef.current = players;
  roleRef.current = role;

  // 主持人桌面端把每个说话人的音频单独导出给外部转写项目
  function speakerMetaFor(pid: string): SpeakerMeta {
    const player = playersRef.current.find((item) => item.id === pid);
    if (player) {
      return {
        id: pid,
        name: player.character || player.name || pid,
        role: player.role,
      };
    }
    if (pid === selfIdRef.current) {
      return {
        id: pid,
        name: roleRef.current === "gm" ? "主持人" : "玩家",
        role: roleRef.current === "gm" ? "gm" : "player",
      };
    }
    return { id: pid, name: pid, role: "player" };
  }

  function stopTap(pid: string) {
    const stop = tapsRef.current.get(pid);
    if (!stop) return;
    tapsRef.current.delete(pid);
    try {
      stop();
    } catch {
      // 已结束
    }
  }

  function stopAllTaps() {
    for (const pid of [...tapsRef.current.keys()]) {
      stopTap(pid);
    }
  }

  function startSpeakerTap(pid: string, stream: MediaStream) {
    if (!window.cueboardDesktop?.voiceStream) return;
    if (!pid || tapsRef.current.has(pid)) return;
    let cancelled = false;
    tapsRef.current.set(pid, () => {
      cancelled = true;
    });
    void createSpeakerTap(stream, () => speakerMetaFor(pid))
      .then((stop) => {
        if (cancelled) {
          stop();
          return;
        }
        tapsRef.current.set(pid, stop);
      })
      .catch(() => {
        tapsRef.current.delete(pid);
      });
  }

  // 音频链路异常统一上报服务端，由 notice 标准广播给全体成员
  function reportVoiceIssue(
    kind: "peer-failed" | "mic-lost" | "system-lost",
    source?: "system" | "window",
  ) {
    if (!joinedRef.current) return;
    sendRef.current({
      t: "voice:issue",
      kind,
      ...(source ? { source } : {}),
    });
  }

  function clearPeerIssueTimer() {
    if (peerIssueTimerRef.current !== null) {
      window.clearTimeout(peerIssueTimerRef.current);
      peerIssueTimerRef.current = null;
    }
  }

  function schedulePeerIssue() {
    if (!joinedRef.current || peerIssueTimerRef.current !== null) return;
    peerIssueTimerRef.current = window.setTimeout(() => {
      peerIssueTimerRef.current = null;
      reportVoiceIssue("peer-failed");
    }, PEER_ISSUE_GRACE_MS);
  }

  function updateSelfPath(path: VoicePath) {
    // 有可用连接即取消等待中的对端异常播报
    if (path) clearPeerIssueTimer();
    if (selfPathRef.current === path) return;
    selfPathRef.current = path;
    setSelfPath(path);
    console.info(`[voice] 本端语音路径: ${path ?? "无已连接对端"}`);
    if (joinedRef.current) {
      sendRef.current({ t: "voice:stats", path });
    }
  }

  // 玩家端回声消除的参考混音：所有远端语音汇总成单声道，仅用于 AEC 参考，不直接输出
  function ensureRemoteRefMix(ctx: AudioContext): GainNode {
    let mix = remoteRefMixRef.current;
    if (mix) return mix;
    mix = ctx.createGain();
    mix.gain.value = 1;
    mix.channelCount = 1;
    mix.channelCountMode = "explicit";
    mix.channelInterpretation = "speakers";
    remoteRefMixRef.current = mix;
    return mix;
  }

  function disconnectPlayerAec() {
    if (playerAecMergerRef.current) {
      try {
        playerAecMergerRef.current.disconnect();
      } catch {
        // 已断开
      }
      playerAecMergerRef.current = null;
    }
    if (playerAecNodeRef.current) {
      try {
        playerAecNodeRef.current.disconnect();
      } catch {
        // 已断开
      }
      playerAecNodeRef.current = null;
    }
  }

  function stopRemoteStream(pid: string) {
    stopTap(pid);
    const audio = remoteAudiosRef.current.get(pid);
    if (audio) {
      audio.srcObject = null;
      audio.remove();
      remoteAudiosRef.current.delete(pid);
    }
    const refSource = remoteRefSourcesRef.current.get(pid);
    if (refSource) {
      try {
        refSource.disconnect();
      } catch {
        // 已断开
      }
      remoteRefSourcesRef.current.delete(pid);
    }
  }

  // 传输插件把远端成员音频交给这里统一播放或转写；声网 SDK 自行播放时关闭网页侧播放避免双声/回声
  function handleRemoteStream(
    pid: string,
    stream: MediaStream | null,
    options?: { playback?: boolean; reference?: boolean },
  ) {
    if (!stream) {
      stopRemoteStream(pid);
      return;
    }
    stopRemoteStream(pid);
    if (options?.playback !== false) {
      const audio = new Audio();
      audio.autoplay = true;
      audio.setAttribute("playsinline", "");
      audio.style.display = "none";
      audio.srcObject = stream;
      document.body.appendChild(audio);
      remoteAudiosRef.current.set(pid, audio);
      void audio.play().catch(() => {
        // 自动播放被拦截时等下一次用户操作再恢复
      });
    }
    if (options?.reference !== false) {
      // 把同一路远端语音接入 AEC 参考混音，用于抵消手机外放被麦克风拾取的回声
      const ctx = ctxRef.current;
      if (ctx) {
        try {
          const mix = ensureRemoteRefMix(ctx);
          const refSource = ctx.createMediaStreamSource(stream);
          refSource.connect(mix);
          remoteRefSourcesRef.current.set(pid, refSource);
        } catch {
          // 无法建立参考源时仅保留播放
        }
      }
    }
    startSpeakerTap(pid, stream);
  }

  // 声网插件接管麦克风后，把本地麦克风接入录制混音与桌面端分流转写
  function handleLocalMicStream(stream: MediaStream | null) {
    if (recordMicSourceRef.current) {
      try {
        recordMicSourceRef.current.disconnect();
      } catch {
        // 已断开
      }
      recordMicSourceRef.current = null;
    }
    const ctx = ctxRef.current;
    const recordDest = recordMixDestRef.current;
    if (stream && ctx && recordDest) {
      try {
        const source = ctx.createMediaStreamSource(stream);
        source.connect(recordDest);
        recordMicSourceRef.current = source;
      } catch {
        // 忽略录制混音失败
      }
    }
    const selfKey = selfIdRef.current || "self";
    stopTap(selfKey);
    if (stream && window.cueboardDesktop?.voiceStream) {
      startSpeakerTap(selfKey, stream);
    }
  }

  function handleMicLost() {
    if (!joinedRef.current) return;
    micOnRef.current = false;
    setMicOn(false);
    setNotice("麦克风已断开");
    reportVoiceIssue("mic-lost");
  }

  function resumeRemoteAudio() {
    for (const audio of remoteAudiosRef.current.values()) {
      if (audio.paused) {
        void audio.play().catch(() => {});
      }
    }
    transportRef.current?.resume?.();
  }

  function readLevel(analyser: AnalyserNode | null): number {
    if (!analyser) return 0;
    const data = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i += 1) {
      const value = (data[i] - 128) / 128;
      sum += value * value;
    }
    return Math.min(1, Math.sqrt(sum / data.length) * 3);
  }

  function stopTimers() {
    if (levelTimerRef.current !== null) {
      window.clearInterval(levelTimerRef.current);
      levelTimerRef.current = null;
    }
  }

  function startTimers() {
    stopTimers();
    levelTimerRef.current = window.setInterval(() => {
      const transport = transportRef.current;
      setMicLevel(
        micOnRef.current
          ? nativeMicRef.current
            ? (transport?.getMicLevel?.() ?? 0)
            : readLevel(micAnalyserRef.current)
          : 0,
      );
      setSystemLevel(
        systemOnRef.current
          ? readLevel(systemAnalyserRef.current ?? windowAudioAnalyserRef.current)
          : 0,
      );
    }, LEVEL_INTERVAL_MS);
  }

  function clearBgmReferenceRetry() {
    if (bgmRefRetryRef.current !== null) {
      window.clearTimeout(bgmRefRetryRef.current);
      bgmRefRetryRef.current = null;
    }
  }

  function stopBgmReferenceCapture() {
    clearBgmReferenceRetry();
    for (const unsub of bgmRefUnsubsRef.current) {
      try {
        unsub();
      } catch {
        // 忽略
      }
    }
    bgmRefUnsubsRef.current = [];
    const api = window.cueboardDesktop?.bgmReference;
    if (api?.stop) {
      void Promise.resolve(api.stop()).catch(() => {});
    }
  }

  function scheduleBgmReferenceRetry(node: AudioWorkletNode) {
    if (bgmAecNodeRef.current !== node) return;
    if (bgmRefRetryRef.current !== null) return;
    bgmRefRetryRef.current = window.setTimeout(() => {
      bgmRefRetryRef.current = null;
      if (bgmAecNodeRef.current === node) {
        void launchBgmReferenceCapture(node);
      }
    }, 3000);
  }

  async function launchBgmReferenceCapture(node: AudioWorkletNode) {
    const api = window.cueboardDesktop?.bgmReference;
    if (!api?.start || bgmAecNodeRef.current !== node) return;
    clearBgmReferenceRetry();
    for (const unsub of bgmRefUnsubsRef.current) {
      try {
        unsub();
      } catch {
        // 忽略
      }
    }
    bgmRefUnsubsRef.current = [];
    const offData = api.onData?.((buffer) => {
      if (bgmAecNodeRef.current !== node) return;
      const mono = stereoPcm16ToMono(buffer);
      if (!mono) return;
      try {
        node.port.postMessage(mono, [mono.buffer]);
      } catch {
        // 忽略
      }
    });
    const offEnd = api.onEnd?.(() => {
      if (bgmAecNodeRef.current !== node) return;
      scheduleBgmReferenceRetry(node);
    });
    if (offData) bgmRefUnsubsRef.current.push(offData);
    if (offEnd) bgmRefUnsubsRef.current.push(offEnd);
    try {
      const result = await api.start();
      if (bgmAecNodeRef.current !== node) return;
      if (!result?.ok) {
        scheduleBgmReferenceRetry(node);
        return;
      }
      // 参考流重新开始，清空滤波器与缓冲重新收敛
      try {
        node.port.postMessage({ type: "reset" });
      } catch {
        // 忽略
      }
    } catch {
      if (bgmAecNodeRef.current === node) scheduleBgmReferenceRetry(node);
    }
  }

  function cleanupMedia(sendLeave: boolean) {
    const wasJoined = joinedRef.current;
    joinedRef.current = false;
    if (sendLeave && wasJoined) {
      sendRef.current({ t: "voice:leave" });
    }
    stopTimers();
    clearPeerIssueTimer();
    stopAllTaps();
    const transport = transportRef.current;
    transportRef.current = null;
    nativeMicRef.current = false;
    if (transport) {
      try {
        transport.leave();
      } catch {
        // 忽略传输层关闭异常
      }
    }
    for (const pid of new Set([
      ...remoteAudiosRef.current.keys(),
      ...remoteRefSourcesRef.current.keys(),
    ])) {
      stopRemoteStream(pid);
    }
    if (recordMicSourceRef.current) {
      try {
        recordMicSourceRef.current.disconnect();
      } catch {
        // 已断开
      }
      recordMicSourceRef.current = null;
    }
    if (recordAuxSourceRef.current) {
      try {
        recordAuxSourceRef.current.disconnect();
      } catch {
        // 已断开
      }
      recordAuxSourceRef.current = null;
    }
    recordMixDestRef.current = null;
    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) track.stop();
      micStreamRef.current = null;
    }
    micSourceRef.current = null;
    micGainRef.current = null;
    micAnalyserRef.current = null;
    if (rnnoiseRef.current) {
      try {
        rnnoiseRef.current.disconnect();
        rnnoiseRef.current.destroy();
      } catch {
        // 已销毁
      }
      rnnoiseRef.current = null;
    }
    stopBgmReferenceCapture();
    if (bgmAecNodeRef.current) {
      try {
        bgmAecNodeRef.current.disconnect();
      } catch {
        // 已断开
      }
      bgmAecNodeRef.current = null;
    }
    disconnectPlayerAec();
    if (remoteRefMixRef.current) {
      try {
        remoteRefMixRef.current.disconnect();
      } catch {
        // 已断开
      }
      remoteRefMixRef.current = null;
    }
    releaseSystemAudio();
    if (keepAliveRef.current) {
      try {
        keepAliveRef.current.osc.stop();
        keepAliveRef.current.osc.disconnect();
      } catch {
        // 已停止
      }
      keepAliveRef.current = null;
    }
    if (ctxRef.current) {
      void ctxRef.current.close().catch(() => {});
      ctxRef.current = null;
    }
    destRef.current = null;
    localTrackRef.current = null;
    micOnRef.current = false;
    micEverOnRef.current = false;
    micRetryUsedRef.current = false;
    systemOnRef.current = false;
    selfPathRef.current = null;
    setJoined(false);
    setMicOn(false);
    setSystemOn(false);
    setSystemMode(null);
    setSystemWindowName("");
    setMicLevel(0);
    setSystemLevel(0);
    setSelfPath(null);
    setPeerCount(0);
  }

  const join = async () => {
    if (joinedRef.current || joiningRef.current) return;
    if (!connected) {
      setNotice("房间未连接");
      return;
    }
    if (!selfIdRef.current) {
      setNotice("正在连接房间，请稍后");
      return;
    }
    joiningRef.current = true;
    setJoining(true);
    setNotice("");
    // 语音混音统一用 48kHz，供 RNNoise 固定帧长处理；不支持时退回默认采样率
    let ctx: AudioContext;
    try {
      ctx = new AudioContext({ sampleRate: 48_000 });
    } catch {
      ctx = new AudioContext();
    }
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    try {
      const dest = ctx.createMediaStreamDestination();
      // 静音保活，保证混音轨持续产出音频帧
      const osc = ctx.createOscillator();
      const silent = ctx.createGain();
      silent.gain.value = 0;
      osc.connect(silent);
      silent.connect(dest);
      osc.start();
      ctxRef.current = ctx;
      destRef.current = dest;
      ensureRemoteRefMix(ctx);
      keepAliveRef.current = { osc, gain: silent };
      localTrackRef.current = dest.stream.getAudioTracks()[0] ?? null;
      if (!localTrackRef.current) {
        throw new Error("无法创建本地音频轨");
      }
      const config = await (voiceConfigPromiseRef.current ??=
        fetchVoiceConfig(roomId));
      voiceConfigRef.current = config;
      setProvider(config.provider);
      const transport = createTransport(config);
      transportRef.current = transport;
      // 主持人端即使走声网也使用本地处理后的麦克风与系统音频混合轨，保留 BGM 自研 AEC
      nativeMicRef.current =
        transport.nativeMic && roleRef.current !== "gm";
      if (transport.nativeMic) {
        // 声网模式麦克风不在本地混音图里，单独把系统音频轨与麦克风汇总给录制使用
        const recordDest = ctx.createMediaStreamDestination();
        recordMixDestRef.current = recordDest;
        try {
          const auxSource = ctx.createMediaStreamSource(dest.stream);
          auxSource.connect(recordDest);
          recordAuxSourceRef.current = auxSource;
        } catch {
          // 忽略录制混音初始化失败
        }
      }
      const transportCtx: VoiceTransportContext = {
        selfId: selfIdRef.current,
        role: roleRef.current,
        roomId,
        send: (payload) => sendRef.current(payload),
        getPlayers: () => playersRef.current,
        getLocalTrack: () => localTrackRef.current,
        onRemoteStream: handleRemoteStream,
        onLocalMicStream: handleLocalMicStream,
        onMicLost: handleMicLost,
        onPeerCountChange: (count) => setPeerCount(count),
        onPathChange: updateSelfPath,
        onPeerFailed: schedulePeerIssue,
      };
      await transport.join(transportCtx);
      joinedRef.current = true;
      setJoined(true);
      console.info(`[voice] 已加入语音（${transport.id}），等待其他成员`);
      sendRef.current({ t: "voice:join" });
      // 传输层加入时可能已上报路径（如声网云端），此时 voice:join 才发出，需要补报一次
      if (selfPathRef.current) {
        sendRef.current({ t: "voice:stats", path: selfPathRef.current });
      }
      transport.syncPeers(playersRef.current);
      startTimers();
      // 加入语音后自动申请麦克风权限，未授权时仍可收听
      void enableMic(true);
    } catch {
      joinedRef.current = false;
      autoJoinedRef.current = false;
      cleanupMedia(false);
      void ctx.close().catch(() => {});
      setNotice(
        voiceConfigRef.current.provider === "agora"
          ? "语音加入失败，请检查声网配置"
          : "语音初始化失败",
      );
    } finally {
      joiningRef.current = false;
      setJoining(false);
    }
  };

  const leave = () => {
    cleanupMedia(true);
    setNotice("");
  };

  async function enableMic(showNotice: boolean): Promise<boolean> {
    if (!joinedRef.current || !ctxRef.current || !destRef.current) return false;
    if (micOnRef.current) return true;
    // 玩家声网模式直接用 SDK 麦克风轨与自带 3A；主持人与 CF 链路走本地处理
    const transport = transportRef.current;
    if (nativeMicRef.current) {
      if (!transport?.enableMic) return false;
      const ok = await transport.enableMic();
      if (!ok) {
        if (showNotice) setNotice("未获得麦克风权限，可在语音面板手动开启");
        return false;
      }
      if (!joinedRef.current) {
        transport.setMicMuted?.(true);
        return false;
      }
      micOnRef.current = true;
      micEverOnRef.current = true;
      setMicOn(true);
      sendRef.current({ t: "voice:mic", on: true });
      setNotice("");
      resumeRemoteAudio();
      return true;
    }
    // CF 链路：主持人端不用 RNNoise，避免降噪过强吞掉近麦语音；改用浏览器内置 AEC/NS/AGC
    const isGmHost = roleRef.current === "gm";
    let rnnoise: RnnoiseWorkletNode | null = null;
    let bgmAec: AudioWorkletNode | null = null;
    let playerAec: AudioWorkletNode | null = null;
    let playerMerger: ChannelMergerNode | null = null;
    try {
      if (!micStreamRef.current) {
        const ctx = ctxRef.current;
        if (!joinedRef.current || !ctx || !destRef.current) return false;
        if (!isGmHost) {
          // 玩家端环境嘈杂，保留 RNNoise 主体降噪；不可用时回退浏览器降噪
          rnnoise = await createRnnoiseNode(ctx);
          if (!joinedRef.current || !ctxRef.current || !destRef.current) {
            rnnoise?.destroy();
            return false;
          }
          if (ctx.sampleRate === 48_000 && remoteRefMixRef.current) {
            // 玩家端也挂自研回声消除：用远端语音混合作参考，抵消手机外放回路
            playerAec = await createBgmAecNode(ctx, "channels");
            if (!joinedRef.current || !ctxRef.current || !destRef.current) {
              try {
                playerAec?.disconnect();
              } catch {
                // 已断开
              }
              playerAec = null;
              rnnoise?.destroy();
              return false;
            }
            if (playerAec) {
              playerMerger = ctx.createChannelMerger(2);
            }
          }
        } else if (window.cueboardDesktop?.bgmReference) {
          // 主持人端挂载自研 BGM 回声消除节点，参考信号来自 gm_hub 进程回环
          bgmAec = await createBgmAecNode(ctx);
          if (!joinedRef.current || !ctxRef.current || !destRef.current) {
            try {
              bgmAec?.disconnect();
            } catch {
              // 已断开
            }
            bgmAec = null;
            return false;
          }
        }
        // 主持人端开启自动增益，避免靠近麦克风时音量过大削波后又被误判成噪声
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: isGmHost ? true : !rnnoise,
            autoGainControl: isGmHost,
          },
        });
        micStreamRef.current = stream;
        // 麦克风设备被拔出/停用时音轨会触发 ended，作为音频链路异常播报
        for (const track of stream.getAudioTracks()) {
          track.addEventListener("ended", () => {
            if (!joinedRef.current || !micOnRef.current) return;
            micOnRef.current = false;
            setMicOn(false);
            if (micGainRef.current) micGainRef.current.gain.value = 0;
            setNotice("麦克风已断开");
            reportVoiceIssue("mic-lost");
          });
        }
        if (!joinedRef.current || !ctxRef.current || !destRef.current) {
          stream.getTracks().forEach((track) => track.stop());
          micStreamRef.current = null;
          rnnoise?.destroy();
          if (bgmAec) {
            try {
              bgmAec.disconnect();
            } catch {
              // 已断开
            }
            bgmAec = null;
          }
          if (playerMerger) {
            try {
              playerMerger.disconnect();
            } catch {
              // 已断开
            }
            playerMerger = null;
          }
          if (playerAec) {
            try {
              playerAec.disconnect();
            } catch {
              // 已断开
            }
            playerAec = null;
          }
          return false;
        }
        if (ctx.state === "suspended") {
          await ctx.resume().catch(() => {});
        }
        const source = ctx.createMediaStreamSource(stream);
        // 实测主持人麦克风底噪集中在 80Hz 以下，先做高通滤掉低频轰鸣
        const highpass = ctx.createBiquadFilter();
        highpass.type = "highpass";
        highpass.frequency.value = 90;
        highpass.Q.value = 0.707;
        const gain = ctx.createGain();
        gain.gain.value = 1;
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(highpass);
        let tail: AudioNode = highpass;
        const refMix = remoteRefMixRef.current;
        if (playerAec && playerMerger && refMix) {
          // ChannelMerger 第 0 路为麦克风，第 1 路为远端语音参考
          highpass.connect(playerMerger, 0, 0);
          refMix.connect(playerMerger, 0, 1);
          playerMerger.connect(playerAec);
          playerAecNodeRef.current = playerAec;
          playerAecMergerRef.current = playerMerger;
          tail = playerAec;
        } else if (playerAec) {
          try {
            playerAec.disconnect();
          } catch {
            // 已断开
          }
          playerAec = null;
        }
        if (rnnoise) {
          tail.connect(rnnoise);
          rnnoiseRef.current = rnnoise;
          tail = rnnoise;
          rnnoise = null;
        }
        if (bgmAec) {
          tail.connect(bgmAec);
          bgmAecNodeRef.current = bgmAec;
          tail = bgmAec;
        }
        tail.connect(gain);
        gain.connect(destRef.current);
        gain.connect(analyser);
        micSourceRef.current = source;
        micGainRef.current = gain;
        micAnalyserRef.current = analyser;
        if (bgmAec) {
          void launchBgmReferenceCapture(bgmAec);
        }
        // 主持人端额外导出处理后的麦克风（静音时增益为 0，导出也是静音）
        if (window.cueboardDesktop?.voiceStream) {
          const micOut = ctx.createMediaStreamDestination();
          gain.connect(micOut);
          const selfKey = selfIdRef.current || "self";
          startSpeakerTap(selfKey, micOut.stream);
        }
      } else if (micGainRef.current) {
        micGainRef.current.gain.value = 1;
      }
      micOnRef.current = true;
      micEverOnRef.current = true;
      setMicOn(true);
      // 通过全局提示标准播报麦克风状态
      sendRef.current({ t: "voice:mic", on: true });
      setNotice("");
      resumeRemoteAudio();
      return true;
    } catch {
      if (rnnoise) {
        try {
          rnnoise.destroy();
        } catch {
          // 已销毁
        }
      }
      if (bgmAec) {
        if (bgmAecNodeRef.current === bgmAec) {
          stopBgmReferenceCapture();
          bgmAecNodeRef.current = null;
        }
        try {
          bgmAec.disconnect();
        } catch {
          // 已断开
        }
      }
      if (playerMerger) {
        try {
          playerMerger.disconnect();
        } catch {
          // 已断开
        }
      }
      if (playerAec) {
        if (playerAecNodeRef.current === playerAec) {
          disconnectPlayerAec();
        } else {
          try {
            playerAec.disconnect();
          } catch {
            // 已断开
          }
        }
      }
      if (showNotice) {
        setNotice("未获得麦克风权限，可在语音面板手动开启");
      }
      return false;
    }
  }

  const toggleMic = async () => {
    if (!joinedRef.current || !ctxRef.current || !destRef.current) {
      setNotice("请先加入语音");
      return;
    }
    if (micOnRef.current) {
      micOnRef.current = false;
      setMicOn(false);
      if (nativeMicRef.current) {
        transportRef.current?.setMicMuted?.(true);
      } else if (micGainRef.current) {
        micGainRef.current.gain.value = 0;
      }
      sendRef.current({ t: "voice:mic", on: false });
      return;
    }
    await enableMic(true);
  };

  // 释放系统声音/窗口音频的全部节点与主进程捕获
  function releaseSystemAudio() {
    systemSeqRef.current += 1;
    systemOnRef.current = false;
    systemModeRef.current = null;
    if (windowAudioDataUnsubRef.current) {
      windowAudioDataUnsubRef.current();
      windowAudioDataUnsubRef.current = null;
    }
    if (windowAudioEndUnsubRef.current) {
      windowAudioEndUnsubRef.current();
      windowAudioEndUnsubRef.current = null;
    }
    if (systemStreamRef.current) {
      for (const track of systemStreamRef.current.getTracks()) track.stop();
      systemStreamRef.current = null;
    }
    try {
      systemSourceRef.current?.disconnect();
      systemGainRef.current?.disconnect();
    } catch {
      // 已断开
    }
    systemSourceRef.current = null;
    systemGainRef.current = null;
    systemAnalyserRef.current = null;
    try {
      windowAudioNodeRef.current?.disconnect();
      windowAudioGainRef.current?.disconnect();
    } catch {
      // 已断开
    }
    windowAudioNodeRef.current = null;
    windowAudioGainRef.current = null;
    windowAudioAnalyserRef.current = null;
    const api = window.cueboardDesktop?.windowAudio;
    if (api?.stop) {
      void Promise.resolve(api.stop()).catch(() => {});
    }
  }

  function stopSystemAudio() {
    releaseSystemAudio();
    setSystemOn(false);
    setSystemMode(null);
    setSystemWindowName("");
    setSystemLevel(0);
  }

  const toggleSystem = async () => {
    if (!joinedRef.current || !ctxRef.current || !destRef.current) {
      setNotice("请先加入语音");
      return;
    }
    if (systemOnRef.current) {
      stopSystemAudio();
      return;
    }
    if (!systemSupported) {
      setNotice("系统声音共享仅主持人桌面端支持");
      return;
    }
    releaseSystemAudio();
    const seq = ++systemSeqRef.current;
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: true,
      });
      // 系统声音共享只需要音频，获取后立刻释放屏幕画面
      for (const track of stream.getVideoTracks()) track.stop();
      const audioTracks = stream.getAudioTracks();
      if (!audioTracks.length) {
        stream.getTracks().forEach((track) => track.stop());
        setNotice("未获取到系统声音");
        return;
      }
      const audioStream = new MediaStream(audioTracks);
      for (const track of audioTracks) {
        track.addEventListener("ended", () => {
          if (!joinedRef.current || !systemOnRef.current) return;
          stopSystemAudio();
          setNotice("系统音频采集中断");
          reportVoiceIssue("system-lost", "system");
        });
      }
      if (
        seq !== systemSeqRef.current ||
        !joinedRef.current ||
        !ctxRef.current ||
        !destRef.current
      ) {
        audioStream.getTracks().forEach((track) => track.stop());
        return;
      }
      systemStreamRef.current = audioStream;
      const ctx = ctxRef.current;
      const dest = destRef.current;
      const source = ctx.createMediaStreamSource(audioStream);
      const gain = ctx.createGain();
      gain.gain.value = 1;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(gain);
      gain.connect(dest);
      gain.connect(analyser);
      systemSourceRef.current = source;
      systemGainRef.current = gain;
      systemAnalyserRef.current = analyser;
      systemOnRef.current = true;
      systemModeRef.current = "system";
      setSystemOn(true);
      setSystemMode("system");
      setSystemWindowName("");
      setNotice("");
      resumeRemoteAudio();
    } catch {
      setNotice("系统声音采集失败");
    }
  };

  const startWindowAudio = async (pid: string, title: string) => {
    if (!joinedRef.current || !ctxRef.current || !destRef.current) {
      setNotice("请先加入语音");
      return;
    }
    const api = window.cueboardDesktop?.windowAudio;
    if (!api?.start) {
      setNotice("当前桌面端不支持窗口音频");
      return;
    }
    releaseSystemAudio();
    const seq = ++systemSeqRef.current;
    const ctx = ctxRef.current;
    const dest = destRef.current;
    const node = await createWindowAudioNode(ctx);
    if (!node) {
      setNotice("窗口音频初始化失败");
      return;
    }
    if (
      seq !== systemSeqRef.current ||
      !joinedRef.current ||
      !ctxRef.current ||
      !destRef.current
    ) {
      try {
        node.disconnect();
      } catch {
        // 已断开
      }
      return;
    }
    const gain = ctx.createGain();
    gain.gain.value = 1;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    node.connect(gain);
    gain.connect(dest);
    gain.connect(analyser);
    windowAudioNodeRef.current = node;
    windowAudioGainRef.current = gain;
    windowAudioAnalyserRef.current = analyser;
    const offData = api.onData?.((buffer) => {
      if (seq !== systemSeqRef.current) return;
      const target = windowAudioNodeRef.current;
      if (!target || !buffer) return;
      try {
        target.port.postMessage(buffer, [buffer]);
      } catch {
        // 忽略音频帧传输失败
      }
    });
    windowAudioDataUnsubRef.current = offData ?? null;
    const offEnd = api.onEnd?.((info) => {
      if (seq !== systemSeqRef.current) return;
      const wasActive = systemOnRef.current;
      stopSystemAudio();
      setNotice(info?.message || "窗口音频已结束");
      if (wasActive) reportVoiceIssue("system-lost", "window");
    });
    windowAudioEndUnsubRef.current = offEnd ?? null;
    try {
      const result = await api.start(pid);
      if (!result?.ok) {
        stopSystemAudio();
        setNotice(result?.error || "窗口音频启动失败");
        return;
      }
    } catch {
      stopSystemAudio();
      setNotice("窗口音频启动失败");
      return;
    }
    if (
      seq !== systemSeqRef.current ||
      !joinedRef.current ||
      !ctxRef.current ||
      !destRef.current
    ) {
      releaseSystemAudio();
      return;
    }
    systemOnRef.current = true;
    systemModeRef.current = "window";
    setSystemOn(true);
    setSystemMode("window");
    setSystemWindowName(title);
    setNotice("");
    resumeRemoteAudio();
  };

  const handleServerMessage = useCallback((message: ServerMessage) => {
    transportRef.current?.handleServerMessage(message);
  }, []);

  // 启动时拉取统一的音频平台配置；默认 CF，切换平台只需改 Worker 环境变量
  useEffect(() => {
    let alive = true;
    voiceConfigRef.current = DEFAULT_VOICE_CONFIG;
    setProvider(DEFAULT_VOICE_CONFIG.provider);
    const promise = fetchVoiceConfig(roomId);
    voiceConfigPromiseRef.current = promise;
    void promise.then((config) => {
      if (!alive) return;
      voiceConfigRef.current = config;
      setProvider(config.provider);
    });
    return () => {
      alive = false;
      voiceConfigPromiseRef.current = null;
    };
  }, [roomId, roomKey]);

  useEffect(() => {
    if (joinedRef.current) transportRef.current?.syncPeers(players);
  }, [players]);

  useEffect(() => {
    if (!connected && joinedRef.current) {
      cleanupMedia(false);
      setNotice("连接已断开，语音已退出");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);

  // 进入房间后自动加入语音；断线重连后也重新加入
  useEffect(() => {
    if (!connected) {
      autoJoinedRef.current = false;
      return;
    }
    if (!selfId || autoJoinedRef.current) return;
    if (joinedRef.current || joiningRef.current) return;
    autoJoinedRef.current = true;
    void join();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, selfId]);

  // 移动端自动播放被拦截时，任意一次触摸/按键后恢复远端音频与音频上下文
  useEffect(() => {
    if (!joined) return;
    const resume = () => {
      if (ctxRef.current && ctxRef.current.state === "suspended") {
        void ctxRef.current.resume().catch(() => {});
      }
      resumeRemoteAudio();
      // 浏览器要求手势才允许申请麦克风时，首次点击补一次授权
      if (
        !micOnRef.current &&
        !micEverOnRef.current &&
        !micRetryUsedRef.current
      ) {
        micRetryUsedRef.current = true;
        void enableMic(true);
      }
    };
    window.addEventListener("pointerdown", resume);
    window.addEventListener("keydown", resume);
    return () => {
      window.removeEventListener("pointerdown", resume);
      window.removeEventListener("keydown", resume);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [joined]);

  useEffect(() => {
    autoJoinedRef.current = false;
    return () => {
      autoJoinedRef.current = false;
      cleanupMedia(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomKey]);

  return {
    joined,
    joining,
    micOn,
    micSupported,
    micLevel,
    systemOn,
    systemSupported,
    systemLevel,
    systemMode,
    systemWindowName,
    windowAudioSupported,
    selfPath,
    peerCount,
    provider,
    notice,
    join: () => void join(),
    leave,
    toggleMic: () => void toggleMic(),
    toggleSystem: () => void toggleSystem(),
    startWindowAudio: (pid: string, title: string) => void startWindowAudio(pid, title),
    handleServerMessage,
    getOutgoingStream: () =>
      recordMixDestRef.current?.stream ?? destRef.current?.stream ?? null,
  };
}
