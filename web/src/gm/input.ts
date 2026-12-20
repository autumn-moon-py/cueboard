// 主持人输入解析：只处理 @玩家 目标，其余交给海豹执行
import type { Player } from "../room/types";

export type GmInputAction =
  | { kind: "error"; message: string }
  | { kind: "command"; text: string; targetPid?: string };

function splitMention(
  text: string,
  players: Player[],
): { target: Player | null; rest: string; unknown?: string } {
  if (!text.startsWith("@")) {
    return { target: null, rest: text };
  }
  const body = text.slice(1);
  const entries: Array<{ label: string; player: Player }> = [];
  const seen = new Set<string>();
  for (const player of players) {
    if (player.role !== "player") continue;
    for (const raw of [player.character, player.name]) {
      const label = (raw ?? "").trim();
      if (!label || seen.has(label)) continue;
      seen.add(label);
      entries.push({ label, player });
    }
  }
  entries.sort((a, b) => b.label.length - a.label.length);
  for (const entry of entries) {
    if (!body.startsWith(entry.label)) continue;
    const after = body.slice(entry.label.length);
    if (!after || /^\s/.test(after)) {
      return { target: entry.player, rest: after.trim() };
    }
  }
  const fallback = body.match(/^(\S+)\s*([\s\S]*)$/);
  return { target: null, rest: text, unknown: fallback?.[1] ?? body };
}

export function parseGmInput(raw: string, players: Player[]): GmInputAction {
  const text = raw.trim();
  if (!text) return { kind: "error", message: "请输入指令" };
  const { target, rest, unknown } = splitMention(text, players);
  if (unknown !== undefined) return { kind: "error", message: `未找到玩家：${unknown}` };
  if (!rest) return { kind: "error", message: "请输入指令" };
  return {
    kind: "command",
    text: rest,
    ...(target ? { targetPid: target.id } : {}),
  };
}
