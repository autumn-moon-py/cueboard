// COC 7e 基础值表：属性顺序、技能基础值与派生规则集中在这里维护。
export const COC_ATTRIBUTES = [
  "力量",
  "体质",
  "体型",
  "敏捷",
  "外貌",
  "智力",
  "意志",
  "教育",
  "幸运",
  "理智",
  "生命值",
  "生命值上限",
  "魔法值",
  "移动力",
];

// 技能基础值；闪避、母语按属性实时计算，不在此表
export const SKILL_BASE: Record<string, number> = {
  会计: 5,
  人类学: 1,
  估价: 5,
  考古学: 1,
  取悦: 15,
  攀爬: 20,
  计算机使用: 5,
  信用评级: 0,
  克苏鲁神话: 0,
  乔装: 5,
  汽车驾驶: 20,
  驾驶: 20,
  电气维修: 10,
  电子学: 1,
  话术: 5,
  格斗: 0,
  斗殴: 25,
  刀剑: 20,
  矛: 20,
  斧: 15,
  绞索: 15,
  链锯: 15,
  链枷: 15,
  鞭: 15,
  武术: 15,
  合气道: 15,
  居合: 15,
  柔术: 15,
  空手道: 15,
  剑道: 15,
  弓道: 15,
  薙刀: 15,
  忍术: 15,
  太极: 15,
  射击: 0,
  手枪: 20,
  步枪: 25,
  急救: 30,
  历史: 5,
  恐吓: 15,
  跳跃: 20,
  法律: 5,
  图书馆使用: 20,
  聆听: 20,
  锁匠: 1,
  撬锁: 1,
  机械维修: 10,
  医学: 1,
  博物学: 10,
  导航: 10,
  神秘学: 5,
  操作重型机械: 1,
  说服: 10,
  精神分析: 1,
  心理学: 10,
  骑术: 5,
  骑乘: 5,
  科学: 1,
  数学: 10,
  物理: 1,
  化学: 1,
  药学: 1,
  地质学: 1,
  生物学: 1,
  动物学: 1,
  植物学: 1,
  天文学: 1,
  密码学: 1,
  气象学: 1,
  工程学: 1,
  鉴证: 1,
  制药: 1,
  法医学: 1,
  妙手: 10,
  侦查: 25,
  潜行: 20,
  生存: 10,
  游泳: 20,
  投掷: 20,
  追踪: 10,
  外语: 1,
  艺术与手艺: 5,
  技艺: 5,
  运动: 10,
  宗教: 10,
  读唇: 1,
  东方医学: 25,
  针术: 25,
  指压: 25,
  灸术: 25,
  药术: 25,
  稽古: 5,
  书道: 5,
  花道: 5,
  琴道: 5,
  冲锋枪: 15,
  弓弩: 15,
  机枪: 15,
  重武器: 15,
  火焰喷射器: 15,
  "步/霰": 25,
  船: 1,
  马车: 1,
  飞行器: 1,
  表演: 5,
  音乐: 5,
  美术: 5,
  摄影: 5,
  写作: 5,
  书法: 5,
  打字: 5,
  速记: 5,
  伪造: 5,
  厨艺: 5,
  裁缝: 5,
  理发: 5,
  技术制图: 5,
  耕作: 5,
  木匠: 5,
  铁匠: 5,
  焊接: 5,
  管道工: 5,
  茶道: 5,
  生花: 5,
  盆栽: 5,
  石庭: 5,
  筝: 5,
  三味线: 5,
  尺八: 5,
  太鼓: 5,
  能乐: 5,
  歌舞伎: 5,
  文乐: 5,
  踊: 5,
  芸者: 5,
  俳句: 5,
  墨绘: 5,
  浮世绘: 5,
  漆器: 5,
  日本刀: 5,
  窑业: 5,
  人形: 5,
  着物: 5,
  织物: 5,
  和纸: 5,
  歌唱: 5,
  舞蹈: 5,
  文学: 5,
  艺术史: 5,
  农艺: 5,
  沙漠: 5,
  森林: 5,
  荒岛: 5,
  高山: 5,
  海上: 5,
};

export function skillBase(
  label: string,
  attributes: Record<string, number>,
): number {
  if (label === "闪避") {
    return Math.floor((attributes["敏捷"] ?? 0) / 2);
  }
  if (label === "母语") {
    return attributes["教育"] ?? 0;
  }
  // 参考 trpg-saikou：安抚基础值为外貌的五分之一
  if (label === "安抚") {
    return Math.floor((attributes["外貌"] ?? 0) / 5);
  }
  return SKILL_BASE[label] ?? 0;
}

export function readValue(
  source: Record<string, number> | undefined,
  label: string,
): number {
  const value = source?.[label];
  return typeof value === "number" && Number.isInteger(value) ? value : 0;
}

// COC 7e 移动力：卡片未显式记录时按力量/敏捷/体型推导，规则与海豹 coc-assistant 一致
export function cocMov(source: Record<string, number> | undefined): number {
  if (!source) return 0;
  for (const key of ["移动力", "MOV", "mov"]) {
    const stored = readValue(source, key);
    if (stored > 0) return stored;
  }
  const str = readValue(source, "力量");
  const dex = readValue(source, "敏捷");
  const siz = readValue(source, "体型");
  if (str > 0 && dex > 0 && siz > 0) {
    let value = 7;
    if (str >= siz || dex >= siz) value = 8;
    if (str > siz && dex > siz) value = 9;
    return value;
  }
  return 0;
}

// .st 文本里的常见别名，统一映射到上面的标准键
const ATTRIBUTE_ALIASES: Record<string, string[]> = {
  力量: ["力量", "str"],
  体质: ["体质", "con"],
  体型: ["体型", "siz", "体形"],
  敏捷: ["敏捷", "dex"],
  外貌: ["外貌", "app"],
  智力: ["智力", "int", "灵感"],
  意志: ["意志", "pow"],
  教育: ["教育", "edu"],
  幸运: ["幸运", "运气", "luck"],
  理智: ["理智值", "理智", "san值", "san"],
  生命值: ["生命值", "生命", "hp", "体力"],
  生命值上限: ["生命值上限", "生命上限", "hp上限", "hpmax"],
  魔法值: ["魔法值上限", "魔法值", "魔法", "mp"],
  移动力: ["移动力", "mov"],
};

const SKILL_ALIASES: Record<string, string[]> = {
  会计: ["会计"],
  人类学: ["人类学"],
  估价: ["估价"],
  考古学: ["考古学"],
  取悦: ["取悦"],
  攀爬: ["攀爬"],
  计算机使用: ["计算机使用", "计算机", "电脑"],
  信用评级: ["信用评级", "信誉", "信用"],
  克苏鲁神话: ["克苏鲁神话", "克苏鲁"],
  乔装: ["乔装"],
  闪避: ["闪避"],
  汽车驾驶: ["汽车驾驶", "汽车", "驾驶"],
  电气维修: ["电气维修"],
  电子学: ["电子学"],
  话术: ["话术"],
  格斗: ["格斗"],
  斗殴: ["斗殴"],
  射击: ["射击"],
  手枪: ["手枪"],
  步枪: ["步枪", "步/霰"],
  霰弹枪: ["霰弹枪"],
  急救: ["急救"],
  历史: ["历史"],
  恐吓: ["恐吓"],
  跳跃: ["跳跃"],
  母语: ["母语"],
  法律: ["法律"],
  图书馆使用: ["图书馆使用", "图书馆"],
  聆听: ["聆听"],
  锁匠: ["锁匠", "撬锁", "开锁"],
  机械维修: ["机械维修"],
  医学: ["医学"],
  博物学: ["博物学", "自然学"],
  导航: ["导航", "领航"],
  神秘学: ["神秘学"],
  操作重型机械: ["操作重型机械", "重型机械", "重型操作", "重型"],
  说服: ["说服"],
  精神分析: ["精神分析"],
  心理学: ["心理学"],
  骑术: ["骑术", "骑乘"],
  科学: ["科学"],
  妙手: ["妙手"],
  侦查: ["侦查"],
  潜行: ["潜行"],
  生存: ["生存"],
  游泳: ["游泳"],
  潜水: ["潜水"],
  投掷: ["投掷"],
  追踪: ["追踪"],
  外语: ["外语"],
  艺术与手艺: ["艺术与手艺"],
  爆破: ["爆破"],
  炮术: ["炮术"],
  催眠: ["催眠"],
  驯兽: ["驯兽"],
  武士道: ["武士道"],
  安抚: ["安抚"],
  读唇: ["读唇"],
};

// 参考 trpg-saikou：分组技能与语言子项，用于 .st 导入时按原名保存
const EXTRA_SKILL_NAMES = [
  "刀剑",
  "矛",
  "斧",
  "绞索",
  "链锯",
  "链枷",
  "鞭",
  "武术",
  "合气道",
  "居合",
  "柔术",
  "空手道",
  "剑道",
  "弓道",
  "薙刀",
  "忍术",
  "太极",
  "冲锋枪",
  "弓弩",
  "机枪",
  "重武器",
  "火焰喷射器",
  "船",
  "马车",
  "飞行器",
  "数学",
  "物理",
  "化学",
  "药学",
  "地质学",
  "生物学",
  "动物学",
  "植物学",
  "天文学",
  "密码学",
  "气象学",
  "工程学",
  "鉴证",
  "制药",
  "法医学",
  "技艺",
  "运动",
  "宗教",
  "东方医学",
  "针术",
  "指压",
  "灸术",
  "药术",
  "稽古",
  "书道",
  "花道",
  "琴道",
  "表演",
  "音乐",
  "美术",
  "摄影",
  "写作",
  "书法",
  "打字",
  "速记",
  "伪造",
  "厨艺",
  "裁缝",
  "理发",
  "技术制图",
  "耕作",
  "木匠",
  "铁匠",
  "焊接",
  "管道工",
  "茶道",
  "生花",
  "盆栽",
  "石庭",
  "筝",
  "三味线",
  "尺八",
  "太鼓",
  "能乐",
  "歌舞伎",
  "文乐",
  "踊",
  "芸者",
  "俳句",
  "墨绘",
  "浮世绘",
  "漆器",
  "日本刀",
  "窑业",
  "人形",
  "着物",
  "织物",
  "和纸",
  "歌唱",
  "舞蹈",
  "文学",
  "艺术史",
  "农艺",
  "沙漠",
  "森林",
  "荒岛",
  "高山",
  "海上",
  "汉语",
  "英语",
  "日语",
  "法语",
  "俄语",
  "德语",
  "韩语",
  "粤语",
  "拉丁语",
  "荷兰语",
  "挪威语",
  "丹麦语",
  "印度语",
  "西班牙语",
  "葡萄牙语",
  "阿拉伯语",
];

for (const name of EXTRA_SKILL_NAMES) {
  if (!SKILL_ALIASES[name]) SKILL_ALIASES[name] = [name];
}

type AliasEntry = {
  alias: string;
  canonical: string;
  attribute: boolean;
};

const ALIAS_ENTRIES: AliasEntry[] = [];
for (const [canonical, aliases] of Object.entries(ATTRIBUTE_ALIASES)) {
  for (const alias of aliases) {
    ALIAS_ENTRIES.push({ alias, canonical, attribute: true });
  }
}
for (const [canonical, aliases] of Object.entries(SKILL_ALIASES)) {
  for (const alias of aliases) {
    ALIAS_ENTRIES.push({ alias, canonical, attribute: false });
  }
}
// 长别名优先，避免「克苏鲁」抢先匹配「克苏鲁神话」
ALIAS_ENTRIES.sort((a, b) => b.alias.length - a.alias.length);

const ALIAS_LOOKUP = new Map(
  ALIAS_ENTRIES.map((entry) => [entry.alias.toLowerCase(), entry]),
);

function aliasPattern(alias: string): string {
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (/^[a-z0-9]+$/i.test(alias)) {
    return `(?<![a-zA-Z])${escaped}(?![a-zA-Z])`;
  }
  return escaped;
}

const ST_PATTERN = new RegExp(
  `(${ALIAS_ENTRIES.map((entry) => aliasPattern(entry.alias)).join("|")})\\s*[:：]?\\s*(-?\\d+)`,
  "gi",
);

export type StImport = {
  name: string;
  attributes: Record<string, number>;
  skills: Record<string, number>;
};

// 解析 .st 风格录卡文本：支持中英文别名、无分隔符连写与重复键
export function parseStText(text: string): StImport {
  const attributes: Record<string, number> = {};
  const skills: Record<string, number> = {};
  const normalized = text
    .replace(/[０-９]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    )
    .trim();
  if (!normalized) {
    return { name: "", attributes, skills };
  }

  const matches = [...normalized.matchAll(ST_PATTERN)];
  let name = "";
  if (matches.length > 0) {
    const first = matches[0];
    const prefix = normalized
      .slice(0, first.index ?? 0)
      .replace(/^[\s,，;；、:：\-_|/]+|[\s,，;；、:：\-_|/]+$/g, "")
      .replace(/^\.?st\b/i, "")
      .trim();
    // 第一个键之前的多半是角色名；过长则视为描述文本忽略
    if (prefix && prefix.length <= 24) {
      name = prefix;
    }
  }

  for (const match of matches) {
    const entry = ALIAS_LOOKUP.get(match[1].toLowerCase());
    if (!entry) continue;
    const value = Number(match[2]);
    if (!Number.isInteger(value) || value < 0) continue;
    if (entry.attribute) {
      attributes[entry.canonical] = Math.min(999, value);
    } else {
      skills[entry.canonical] = Math.min(99, value);
    }
  }

  return { name, attributes, skills };
}
