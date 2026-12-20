// 与 gm_hub 骰子区一致的本地骰点计算，结果通过房间公开 feed 同步

const MAX_COUNT = 100;
const MAX_SIDES = 1000;

export type LocalDiceOutcome = {
  summary: string;
  detail: string;
};

function randomInt(sides: number): number {
  return Math.floor(Math.random() * sides);
}

function formatExpressionForDisplay(normalized: string): string {
  const tokens = normalized.match(/[+-]?[^+-]+/g) ?? [];
  return tokens
    .map((token, index) => {
      let sign = "";
      let body = token;
      if (body.startsWith("+")) {
        sign = "+";
        body = body.slice(1);
      } else if (body.startsWith("-")) {
        sign = "-";
        body = body.slice(1);
      }
      const single = /^1d(\d+)$/.exec(body);
      if (single) body = `d${single[1]}`;
      if (index === 0 && sign === "+") sign = "";
      return `${sign}${body}`;
    })
    .join("");
}

export function rollDiceExpression(expression: string): LocalDiceOutcome | null {
  const normalized = expression.toLowerCase().replace(/\s+/g, "");
  if (!normalized) return null;
  const tokens = normalized.match(/[+-]?[^+-]+/g) ?? [];
  if (!tokens.length || tokens.join("") !== normalized) return null;

  let total = 0;
  const details: string[] = [];

  for (const token of tokens) {
    let sign = 1;
    let body = token;
    if (body.startsWith("+")) {
      body = body.slice(1);
    } else if (body.startsWith("-")) {
      sign = -1;
      body = body.slice(1);
    }
    if (!body) return null;
    const split = body.indexOf("d");
    if (split >= 0) {
      const countText = body.slice(0, split);
      const sidesText = body.slice(split + 1);
      const count = countText === "" ? 1 : Number(countText);
      const sides = Number(sidesText);
      if (!Number.isInteger(count) || !Number.isInteger(sides)) return null;
      if (count <= 0 || count > MAX_COUNT || sides <= 1 || sides > MAX_SIDES) {
        return null;
      }
      const rolls = Array.from(
        { length: count },
        () => randomInt(sides) + 1,
      );
      const part = rolls.reduce((sum, value) => sum + value, 0);
      total += part * sign;
      const prefix = sign < 0 ? "-" : details.length === 0 ? "" : "+";
      details.push(`${prefix}${count}d${sides}[${rolls.join(",")}]`);
    } else {
      const value = Number(body);
      if (!Number.isInteger(value)) return null;
      total += value * sign;
      const prefix = sign < 0 ? "-" : details.length === 0 ? "" : "+";
      details.push(`${prefix}${value}`);
    }
  }

  const display = formatExpressionForDisplay(normalized);
  const summary = `掷出了 ${display}=${total}`;
  return {
    summary,
    detail: `${summary}\n详细结果: ${details.join(" ")}`,
  };
}

export function rollFateDice(options: {
  bonus: number;
  modifierMode: "none" | "advantage" | "disadvantage";
  difficulty: number | null;
}): LocalDiceOutcome {
  const rolls = Array.from({ length: 4 }, () => randomInt(3) - 1);
  const baseTotal = rolls.reduce((sum, value) => sum + value, 0);
  let modifierRoll: number | null = null;
  let modifierDelta = 0;
  if (options.modifierMode === "advantage") {
    modifierRoll = randomInt(2) + 1;
    modifierDelta = modifierRoll;
  } else if (options.modifierMode === "disadvantage") {
    modifierRoll = randomInt(2) + 1;
    modifierDelta = -modifierRoll;
  }
  const totalResult = baseTotal + options.bonus + modifierDelta;
  const valueLabel = (value: number) =>
    value > 0 ? "+1" : value < 0 ? "-1" : "0";
  const summary = `掷出了 命运骰=[${rolls.map(valueLabel).join(", ")}]`;
  const segments = [String(baseTotal)];
  if (options.bonus !== 0) {
    segments.push(`${options.bonus >= 0 ? "+" : "-"} ${Math.abs(options.bonus)}`);
  }
  if (modifierRoll !== null) {
    const sign = options.modifierMode === "advantage" ? "+" : "-";
    segments.push(`${sign} ${modifierRoll}`);
  }
  const lines = [summary, `总结果: ${segments.join(" ")} = ${totalResult}`];
  if (options.difficulty !== null) {
    const diff = Math.max(0, options.difficulty - totalResult);
    lines.push(`伤害档次: ${diff}`);
    if (diff > 0) {
      const hp = diff <= 2 ? 1 : diff <= 4 ? 2 : diff <= 6 ? 3 : 4;
      lines.push(`标记血量: ${hp}`);
    }
  }
  return { summary, detail: lines.join("\n") };
}

export function rollCheckDice(d4Count: number, challenge: number): LocalDiceOutcome {
  const count = Math.max(0, Math.min(99, Math.trunc(d4Count)));
  const target = Math.max(1, Math.min(99, Math.trunc(challenge)));
  const d20 = randomInt(20) + 1;
  const rolls = Array.from({ length: count }, () => randomInt(4) + 1);
  const d4Total = rolls.reduce((sum, value) => sum + value, 0);
  const total = d20 + d4Total;
  const diff = total - target;
  let levels = diff <= 0 ? 0 : 1 + Math.floor(diff / 5);
  if (diff > 0) {
    if (d20 === 20) levels += 1;
    else if (d20 === 1) levels = Math.max(0, levels - 1);
  }
  const expression = count > 0 ? `d20+${count}d4` : "d20";
  const d4Part = count > 0 ? `+[${rolls.join(",")}](${d4Total})` : "";
  const head = `出值：${expression}=[${d20}](${d20})${d4Part}=${total}`;
  const verdict = diff > 0 ? `成功等级：${levels}` : "失败";
  const summary = `${head}，${verdict}`;
  const detail = `${head}\n挑战值：${target} = ${target}\n${verdict}`;
  return { summary, detail };
}
