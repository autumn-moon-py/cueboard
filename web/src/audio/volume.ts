// 浏览器端音频默认音量上限 15%，避免玩家端与骰子音效过响
export const BROWSER_AUDIO_MAX_VOLUME = 0.15;

export function browserAudioVolume(value: unknown): number {
  const raw =
    typeof value === "number" && Number.isFinite(value)
      ? value
      : BROWSER_AUDIO_MAX_VOLUME;
  return Math.min(BROWSER_AUDIO_MAX_VOLUME, Math.max(0, raw));
}
