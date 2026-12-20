// 狩魂者卡字段与 .st 解析：字段名对齐 soul-hunter 车卡器与海豹插件模板
export const SOULHUNTER_ATTRIBUTES = [
  "HP",
  "HPMAX",
  "MP",
  "MPMAX",
  "SHM",
  "SHMMAX",
  "EXP",
  "道具点",
  "体魄",
  "智慧",
  "心魂",
];

const ATTRIBUTE_ALIASES: Record<string, string[]> = {
  HP: ["HP", "hp", "生命值", "生命", "体力", "血量", "HITPOINTS"],
  HPMAX: [
    "HPMAX",
    "hpmax",
    "生命值max",
    "生命值上限",
    "最大生命值",
  ],
  MP: [
    "MP",
    "mp",
    "魔力值",
    "魔力",
    "灵力值",
    "灵力",
    "法力",
    "魔法值",
    "魔法",
    "MAGICPOINTS",
  ],
  MPMAX: [
    "MPMAX",
    "mpmax",
    "魔力值max",
    "魔力值上限",
    "灵力值上限",
    "灵力上限",
    "魔法上限",
  ],
  SHM: ["SHM", "shm", "狩魂值", "时髦值", "时髦"],
  SHMMAX: [
    "SHMMAX",
    "shmmax",
    "狩魂值max",
    "狩魂值上限",
    "时髦值上限",
    "时髦上限",
  ],
  EXP: ["EXP", "exp", "经验"],
  道具点: ["道具点"],
  体魄: ["体魄", "体质", "CON", "con"],
  智慧: ["智慧", "智力", "INT", "int"],
  心魂: ["心魂", "魂力", "精神", "SOU", "sou"],
  力量: ["力量", "STR", "str"],
  敏捷: ["敏捷", "DEX", "dex"],
  意志: ["意志", "WIL", "wil"],
  武技强度: ["武技强度", "体魄强度"],
  术法强度: ["术法强度", "智慧强度"],
  灵能力强度: ["灵能力强度", "心魂强度"],
};

const SKILL_ALIASES: Record<string, string[]> = {
  运动: ["运动"],
  操作: ["操作"],
  隐秘: ["隐秘", "潜行", "隐蔽"],
  调查: ["调查", "侦查", "侦察", "搜索"],
  洞察: ["洞察", "感知", "心理学"],
  说服: ["说服", "交涉", "欺骗", "威吓", "社交"],
  狩魂学识: ["狩魂学识", "学识", "知识"],
  格斗: ["格斗", "近战", "武技"],
  射击: ["射击", "远程", "射术"],
  护身符制作: ["护身符制作", "制符", "符咒制作"],
  护身符激活: ["护身符激活", "激符", "符咒激活"],
  灵魂感知: ["灵魂感知", "感魂", "灵感"],
  灵魂操控: ["灵魂操控", "控魂", "操控"],
  灵魂净化: ["灵魂净化", "净魂", "净化"],
};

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

export type SoulHunterImport = {
  name: string;
  attributes: Record<string, number>;
  skills: Record<string, number>;
};

function normalizeText(text: string): string {
  return text
    .replace(/[０-９]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    )
    .trim();
}

export function parseSoulHunterText(text: string): SoulHunterImport {
  const attributes: Record<string, number> = {};
  const skills: Record<string, number> = {};
  const normalized = normalizeText(text);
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
    if (prefix && prefix.length <= 32) {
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
      skills[entry.canonical] = Math.min(999, value);
    }
  }

  return { name, attributes, skills };
}
