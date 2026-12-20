import type { Player, ServerMessage, VoicePath } from "../../room/types";

// 音频传输插件只负责媒体收发与成员发现；CF 由上层做本地降噪混音，声网交由 SDK 采集与 3A 处理
export type VoiceTransportContext = {
  selfId: string;
  role: "gm" | "player" | null;
  roomId: string;
  send: (payload: unknown) => void;
  getPlayers: () => Player[];
  getLocalTrack: () => MediaStreamTrack | null;
  // 远端成员音频流变化，null 表示该成员音频结束或离开；声网由 SDK 自行播放，需关闭网页侧重复播放
  onRemoteStream: (
    pid: string,
    stream: MediaStream | null,
    options?: { playback?: boolean; reference?: boolean },
  ) => void;
  // 插件自行采集麦克风后通知上层，用于录制混音与桌面端分流转写
  onLocalMicStream: (stream: MediaStream | null) => void;
  onMicLost: () => void;
  onPeerCountChange: (count: number) => void;
  onPathChange: (path: VoicePath) => void;
  onPeerFailed: () => void;
};

export type VoiceTransport = {
  readonly id: "cf" | "agora";
  // true 表示由插件接管麦克风采集与降噪（声网 3A），上层不再启用网页降噪链路
  readonly nativeMic: boolean;
  join(ctx: VoiceTransportContext): Promise<void>;
  leave(): void;
  syncPeers(players: Player[]): void;
  handleServerMessage(message: ServerMessage): void;
  enableMic?(): Promise<boolean>;
  setMicMuted?(muted: boolean): void;
  getMicLevel?(): number;
  resume?(): void;
};
