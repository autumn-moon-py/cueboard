// 骰点表达式校验：沿用 gm_hub 的扁平算式语法，用于校验理智损失等公式。
// 语法：±NdM±K 的求和，例如 1d100、2d6+3、d20-1；count<=100，sides<=1000。

const MAX_COUNT = 100;
const MAX_SIDES = 1000;

// 只校验表达式语法，不消耗随机数
export function isValidExpression(expression) {
  const normalized = String(expression).toLowerCase().replaceAll(" ", "");
  if (!normalized) return false;

  const tokens = normalized.match(/[+-]?[^+-]+/g) ?? [];
  if (!tokens.length || tokens.join("") !== normalized) return false;

  for (const token of tokens) {
    let body = token;
    if (body.startsWith("+") || body.startsWith("-")) {
      body = body.slice(1);
    }
    if (!body) return false;
    const split = body.indexOf("d");
    if (split >= 0) {
      const countText = body.slice(0, split);
      const sidesText = body.slice(split + 1);
      const count = countText === "" ? 1 : Number(countText);
      const sides = Number(sidesText);
      if (!Number.isInteger(count) || !Number.isInteger(sides)) return false;
      if (count <= 0 || count > MAX_COUNT || sides <= 1 || sides > MAX_SIDES) {
        return false;
      }
    } else {
      const value = Number(body);
      if (!Number.isInteger(value)) return false;
    }
  }
  return true;
}
