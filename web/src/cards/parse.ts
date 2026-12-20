import { parseStText } from "../coc/data";
import type { CardSystem } from "../room/types";
import { parseSoulHunterText } from "./soulhunter";

export type ParsedCard = {
  system: CardSystem;
  name: string;
  attributes: Record<string, number>;
  skills: Record<string, number>;
};

// 通过狩魂者独有字段判断规则，避免把 COC 卡误判成狩魂者
export function detectCardSystem(text: string): CardSystem {
  return /(?:^|[^a-z])(?:shm|shmmax)(?![a-z])|体魄|心魂|狩魂|道具点/i.test(
    text,
  )
    ? "soulhunter"
    : "coc7";
}

export function parseCardText(text: string): ParsedCard {
  const system = detectCardSystem(text);
  if (system === "soulhunter") {
    const parsed = parseSoulHunterText(text);
    return { system, ...parsed };
  }
  const parsed = parseStText(text);
  return { system: "coc7", ...parsed };
}
