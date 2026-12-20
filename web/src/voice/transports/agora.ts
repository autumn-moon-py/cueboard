import type {
  IAgoraRTCClient,
  ILocalAudioTrack,
  IMicrophoneAudioTrack,
  IRemoteAudioTrack,
  UID,
} from "agora-rtc-sdk-ng";

import type { Player, ServerMessage } from "../../room/types";
import type { AgoraVoiceConfig } from "../config";
import type { VoiceTransport, VoiceTransportContext } from "./types";

type AgoraSdkModule = typeof import("agora-rtc-sdk-ng");

// 声网要求 uid 为 32 位无符号整数，这里把房间内 pid 稳定映射为数字并在收到远端音频时反查
function uidForPid(pid: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < pid.length; i += 1) {
    hash ^= pid.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const uid = hash >>> 0;
  return uid === 0 ? 1 : uid;
}

function resolvePid(uid: UID, players: Player[]): string {
  const direct = players.find((player) => player.id === String(uid));
  if (direct) return direct.id;
  const uidNumber = Number(uid);
  if (Number.isFinite(uidNumber)) {
    const matched = players.find(
      (player) => uidForPid(player.id) === uidNumber,
    );
    if (matched) return matched.id;
  }
  return String(uid);
}

export function createAgoraTransport(config: AgoraVoiceConfig): VoiceTransport {
  let ctx: VoiceTransportContext | null = null;
  let sdkModule: AgoraSdkModule | null = null;
  let client: IAgoraRTCClient | null = null;
  let localAuxTrack: ILocalAudioTrack | null = null;
  let micTrack: IMicrophoneAudioTrack | null = null;
  let micMuted = false;
  let active = false;
  // key 为声网 uid 字符串，值为远端音频轨
  const remoteTracks = new Map<string, IRemoteAudioTrack>();
  const remotePids = new Map<string, string>();

  function updatePeerCount() {
    ctx?.onPeerCountChange(remoteTracks.size);
  }

  function pidForUid(uid: UID): string {
    const key = String(uid);
    const cached = remotePids.get(key);
    if (cached) return cached;
    const resolved = resolvePid(uid, ctx?.getPlayers() ?? []);
    remotePids.set(key, resolved);
    return resolved;
  }

  function cleanupRemote(uid: UID) {
    const key = String(uid);
    const track = remoteTracks.get(key);
    const pid = remotePids.get(key) ?? String(uid);
    remoteTracks.delete(key);
    remotePids.delete(key);
    if (track) {
      try {
        track.stop();
      } catch {
        // 已停止
      }
    }
    ctx?.onRemoteStream(pid, null);
    updatePeerCount();
  }

  function bindClientEvents(c: IAgoraRTCClient) {
    c.on("user-published", async (user, mediaType) => {
      if (!active || mediaType !== "audio") return;
      try {
        await c.subscribe(user, "audio");
      } catch (error) {
        console.warn(
          `[voice] 声网订阅远端音频失败: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
      if (!active) return;
      const track = user.audioTrack;
      if (!track) return;
      const key = String(user.uid);
      const pid = pidForUid(user.uid);
      const previous = remoteTracks.get(key);
      if (previous) {
        try {
          previous.stop();
        } catch {
          // 已停止
        }
      }
      remoteTracks.set(key, track);
      remotePids.set(key, pid);
      try {
        track.play();
      } catch (error) {
        console.warn(
          `[voice] 声网远端音频播放失败: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      // 复用桌面端分流转写：取原生轨只做转写/参考，不再经网页侧重复播放（SDK 已 track.play）
      try {
        const nativeTrack = track.getMediaStreamTrack();
        if (nativeTrack) {
          ctx?.onRemoteStream(pid, new MediaStream([nativeTrack]), {
            playback: false,
            reference: false,
          });
        }
      } catch {
        // 拿不到原生轨时仅保留 SDK 侧播放，不影响语音互通
      }
      updatePeerCount();
    });

    c.on("user-unpublished", (user, mediaType) => {
      if (mediaType === "audio") cleanupRemote(user.uid);
    });

    c.on("user-left", (user) => {
      cleanupRemote(user.uid);
    });

    c.on("connection-state-change", (curState, _revState, reason) => {
      if (!active || !ctx) return;
      if (curState === "CONNECTED") {
        ctx.onPathChange("cloud");
        return;
      }
      if (curState === "DISCONNECTED") {
        console.warn(`[voice] 声网连接中断: ${reason ?? "unknown"}`);
        ctx.onPathChange(null);
        ctx.onPeerFailed();
      }
    });

    c.on("token-privilege-did-expire", () => {
      console.warn("[voice] 声网 Token 已过期");
    });
  }

  function releaseLocalTracks() {
    const activeCtx = ctx;
    if (micTrack) {
      try {
        micTrack.stop();
        micTrack.close();
      } catch {
        // 已释放
      }
      micTrack = null;
      activeCtx?.onLocalMicStream(null);
    }
    if (localAuxTrack) {
      try {
        localAuxTrack.stop();
        localAuxTrack.close();
      } catch {
        // 已释放
      }
      localAuxTrack = null;
    }
  }

  async function failJoin(c: IAgoraRTCClient, error: unknown) {
    active = false;
    releaseLocalTracks();
    if (client === c) client = null;
    ctx = null;
    try {
      c.removeAllListeners();
    } catch {
      // 忽略
    }
    void c.leave().catch(() => {});
    sdkModule = null;
    console.warn(
      `[voice] 声网加入失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return {
    id: "agora",
    nativeMic: true,
    async join(context) {
      if (!config.appId || !config.token || !config.channel) {
        throw new Error("声网语音平台配置不完整");
      }
      ctx = context;
      const sdk = await import("agora-rtc-sdk-ng");
      sdkModule = sdk;
      const AgoraRTC = sdk.default;
      const c = AgoraRTC.createClient({ mode: "rtc", codec: "vp8" });
      client = c;
      active = true;
      bindClientEvents(c);
      try {
        await c.join(
          config.appId,
          config.channel,
          config.token || null,
          uidForPid(context.selfId || "cueboard"),
        );
        if (!active) {
          void c.leave().catch(() => {});
          return;
        }
        // 主持人端把系统/窗口音频轨作为第二路音频发布，SDK 会自动与麦克风混成一路
        if (context.role === "gm") {
          const mediaTrack = context.getLocalTrack();
          if (mediaTrack) {
            const auxTrack = AgoraRTC.createCustomAudioTrack({
              mediaStreamTrack: mediaTrack,
              encoderConfig: { sampleRate: 48000, stereo: false, bitrate: 64 },
            });
            localAuxTrack = auxTrack;
            await c.publish([auxTrack]);
            if (!active) return;
          }
        }
        context.onPathChange("cloud");
      } catch (error) {
        await failJoin(c, error);
        throw error;
      }
    },
    leave() {
      active = false;
      micMuted = false;
      const activeCtx = ctx;
      for (const key of [...remoteTracks.keys()]) {
        const track = remoteTracks.get(key);
        const pid = remotePids.get(key) ?? key;
        remoteTracks.delete(key);
        remotePids.delete(key);
        if (track) {
          try {
            track.stop();
          } catch {
            // 已停止
          }
        }
        activeCtx?.onRemoteStream(pid, null);
      }
      const c = client;
      client = null;
      if (c) {
        try {
          c.removeAllListeners();
        } catch {
          // 忽略
        }
        void c.leave().catch(() => {});
      }
      releaseLocalTracks();
      activeCtx?.onPeerCountChange(0);
      activeCtx?.onPathChange(null);
      ctx = null;
      sdkModule = null;
    },
    syncPeers() {
      // 声网由云端维护成员列表，成员变化通过 user-published / user-left 事件通知
    },
    handleServerMessage(_message: ServerMessage) {
      // 声网链路不依赖房间信令转发
    },
    async enableMic() {
      const activeCtx = ctx;
      const sdk = sdkModule;
      const c = client;
      if (!active || !activeCtx || !sdk || !c) return false;
      if (micTrack) {
        micMuted = false;
        try {
          micTrack.setVolume(100);
        } catch {
          // 忽略
        }
        return true;
      }
      let track: IMicrophoneAudioTrack;
      try {
        // 使用声网 SDK 自带 3A（回声消除/降噪/自动增益），桌面与移动端浏览器通用
        track = await sdk.default.createMicrophoneAudioTrack({
          AEC: true,
          ANS: true,
          AGC: true,
          encoderConfig: { sampleRate: 48000, stereo: false, bitrate: 64 },
        });
      } catch (error) {
        console.warn(
          `[voice] 声网麦克风采集失败: ${error instanceof Error ? error.message : String(error)}`,
        );
        return false;
      }
      if (!active || client !== c || ctx !== activeCtx) {
        try {
          track.stop();
          track.close();
        } catch {
          // 已释放
        }
        return false;
      }
      micTrack = track;
      micMuted = false;
      track.on("track-ended", () => {
        if (!active || micTrack !== track) return;
        try {
          track.stop();
          track.close();
        } catch {
          // 已释放
        }
        micTrack = null;
        ctx?.onLocalMicStream(null);
        ctx?.onMicLost();
      });
      try {
        await c.publish([track]);
      } catch (error) {
        console.warn(
          `[voice] 声网发布麦克风失败: ${error instanceof Error ? error.message : String(error)}`,
        );
        if (micTrack === track) micTrack = null;
        try {
          track.stop();
          track.close();
        } catch {
          // 已释放
        }
        return false;
      }
      if (!active) {
        if (micTrack === track) micTrack = null;
        try {
          track.stop();
          track.close();
        } catch {
          // 已释放
        }
        return false;
      }
      try {
        track.setVolume(micMuted ? 0 : 100);
      } catch {
        // 忽略
      }
      try {
        const nativeTrack = track.getMediaStreamTrack();
        if (nativeTrack) {
          activeCtx.onLocalMicStream(new MediaStream([nativeTrack]));
        }
      } catch {
        // 取不到原生轨时仅跳过分流与录制混音，不影响语音
      }
      return true;
    },
    setMicMuted(muted: boolean) {
      micMuted = muted;
      if (!micTrack) return;
      try {
        // 用音量静音而非 setMuted，避免远端收到 user-unpublished 导致系统音频一并中断
        micTrack.setVolume(muted ? 0 : 100);
      } catch {
        // 忽略
      }
    },
    getMicLevel() {
      if (!micTrack || micMuted) return 0;
      try {
        return Math.min(1, Math.max(0, micTrack.getVolumeLevel()));
      } catch {
        return 0;
      }
    },
    resume() {
      for (const track of remoteTracks.values()) {
        try {
          if (!track.isPlaying) track.play();
        } catch {
          // 忽略
        }
      }
    },
  };
}
