import type { VoiceConfig } from "../config";
import { createAgoraTransport } from "./agora";
import { createCfTransport } from "./cf";
import type { VoiceTransport } from "./types";

export function createTransport(config: VoiceConfig): VoiceTransport {
  if (config.provider === "agora" && config.agora) {
    return createAgoraTransport(config.agora);
  }
  return createCfTransport();
}

export type { VoiceTransport, VoiceTransportContext } from "./types";
