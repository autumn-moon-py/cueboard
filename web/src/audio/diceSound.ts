import { BROWSER_AUDIO_MAX_VOLUME } from "./volume";

// 内置骰子音效：浏览器默认播放音量 15%
const DICE_SOUND_URL = "/dice.mp3";

let diceAudio: HTMLAudioElement | null = null;

function ensureDiceAudio(): HTMLAudioElement {
  if (!diceAudio) {
    diceAudio = new Audio(DICE_SOUND_URL);
    diceAudio.preload = "auto";
  }
  return diceAudio;
}

export function preloadDiceSound(): void {
  try {
    ensureDiceAudio().load();
  } catch {
    // 音频不可用时静默忽略
  }
}

export function playDiceSound(): void {
  try {
    const audio = ensureDiceAudio();
    audio.volume = BROWSER_AUDIO_MAX_VOLUME;
    audio.currentTime = 0;
    const result = audio.play();
    if (result && typeof result.catch === "function") {
      result.catch(() => undefined);
    }
  } catch {
    // 自动播放受限时忽略
  }
}
