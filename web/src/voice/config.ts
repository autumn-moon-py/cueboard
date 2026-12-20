export type VoiceProviderId = "cf" | "agora";

export type AgoraVoiceConfig = {
  appId: string;
  token: string;
  channel: string;
};

export type VoiceConfig = {
  provider: VoiceProviderId;
  agora?: AgoraVoiceConfig;
};

export const DEFAULT_VOICE_CONFIG: VoiceConfig = { provider: "cf" };

// 平台由 Worker 环境变量统一决定，客户端启动后拉取一次，保证房间内所有人走同一条链路
export async function fetchVoiceConfig(roomId: string): Promise<VoiceConfig> {
  const base = (import.meta.env.VITE_ROOM_SERVER ?? "").replace(/\/$/, "");
  try {
    const response = await fetch(
      `${base}/api/voice/config?room=${encodeURIComponent(roomId)}`,
      { cache: "no-store" },
    );
    if (!response.ok) return DEFAULT_VOICE_CONFIG;
    const data = (await response.json()) as {
      provider?: string;
      agora?: { appId?: string; token?: string; channel?: string };
    };
    if (data.provider === "agora" && data.agora) {
      const appId = String(data.agora.appId ?? "").trim();
      const token = String(data.agora.token ?? "").trim();
      const channel = String(data.agora.channel ?? "").trim();
      if (appId && token && channel) {
        return { provider: "agora", agora: { appId, token, channel } };
      }
    }
  } catch {
    // 配置服务不可用时保持默认 CF 链路
  }
  return DEFAULT_VOICE_CONFIG;
}
