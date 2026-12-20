import { useMemo, useState } from "react";

import { parseCardText } from "../cards/parse";
import { SOULHUNTER_ATTRIBUTES } from "../cards/soulhunter";
import { COC_ATTRIBUTES, cocMov, skillBase } from "../coc/data";
import type { CardSystem, Character } from "../room/types";

type Props = {
  character: Character | null;
  characters: Character[];
  onClose: () => void;
  onSave: (next: Character, originalName: string | null) => void;
};

type SkillRow = { key: string; value: string };

function attributeTemplate(system: CardSystem): string[] {
  return system === "soulhunter" ? SOULHUNTER_ATTRIBUTES : COC_ATTRIBUTES;
}

function initialSystem(character: Character | null): CardSystem {
  return character?.system === "soulhunter" ? "soulhunter" : "coc7";
}

function initialAttributeKeys(
  system: CardSystem,
  character: Character | null,
): string[] {
  const keys = [...attributeTemplate(system)];
  for (const key of Object.keys(character?.attributes ?? {})) {
    if (keys.indexOf(key) < 0) keys.push(key);
  }
  return keys;
}

function initialAttributes(
  system: CardSystem,
  character: Character | null,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of attributeTemplate(system)) {
    const value = character?.attributes?.[key];
    if (typeof value === "number") {
      out[key] = String(value);
    } else if (system === "coc7" && key === "移动力") {
      const mov = cocMov(character?.attributes);
      out[key] = mov > 0 ? String(mov) : "";
    } else {
      out[key] = "";
    }
  }
  for (const [key, value] of Object.entries(character?.attributes ?? {})) {
    if (!(key in out)) out[key] = String(value);
  }
  return out;
}

// GM 录卡/改卡：按规则切换字段，支持粘贴 .st 文本批量填入
export function CharacterEditor({
  character,
  characters,
  onClose,
  onSave,
}: Props) {
  const initial = initialSystem(character);
  const [system, setSystem] = useState<CardSystem>(initial);
  const [name, setName] = useState(character?.name ?? "");
  const [playerName, setPlayerName] = useState(character?.playerName ?? "");
  const [attributeKeys, setAttributeKeys] = useState<string[]>(() =>
    initialAttributeKeys(initial, character),
  );
  const [attributes, setAttributes] = useState<Record<string, string>>(() =>
    initialAttributes(initial, character),
  );
  const [skills, setSkills] = useState<SkillRow[]>(() =>
    Object.entries(character?.skills ?? {}).map(([key, value]) => ({
      key,
      value: String(value),
    })),
  );
  const [importText, setImportText] = useState("");
  const [note, setNote] = useState("");

  const numericAttributes = useMemo(() => {
    const out: Record<string, number> = {};
    for (const key of attributeKeys) {
      const value = Number(attributes[key]);
      if (Number.isInteger(value)) out[key] = value;
    }
    return out;
  }, [attributeKeys, attributes]);

  const handleSystemChange = (nextSystem: CardSystem) => {
    setSystem(nextSystem);
    const template = attributeTemplate(nextSystem);
    const keys = [...template];
    for (const key of Object.keys(attributes)) {
      if (attributes[key]?.trim() && keys.indexOf(key) < 0) {
        keys.push(key);
      }
    }
    setAttributeKeys(keys);
    setAttributes((prev) => {
      const next: Record<string, string> = {};
      for (const key of template) {
        next[key] = prev[key] ?? "";
      }
      for (const [key, value] of Object.entries(prev)) {
        if (!(key in next)) next[key] = value;
      }
      return next;
    });
  };

  const applyImport = () => {
    const parsed = parseCardText(importText);
    const attrCount = Object.keys(parsed.attributes).length;
    const skillCount = Object.keys(parsed.skills).length;
    if (!parsed.name && attrCount === 0 && skillCount === 0) {
      setNote("未解析到内容");
      return;
    }
    const switched = parsed.system !== system;
    setSystem(parsed.system);
    if (!name.trim() && parsed.name) {
      setName(parsed.name);
    }
    if (switched) {
      const template = attributeTemplate(parsed.system);
      const keys = [...template];
      for (const key of Object.keys(parsed.attributes)) {
        if (keys.indexOf(key) < 0) keys.push(key);
      }
      setAttributeKeys(keys);
      const next: Record<string, string> = {};
      for (const key of template) next[key] = "";
      for (const [key, value] of Object.entries(parsed.attributes)) {
        next[key] = String(value);
      }
      setAttributes(next);
      setSkills(
        Object.entries(parsed.skills).map(([key, value]) => ({
          key,
          value: String(value),
        })),
      );
    } else {
      setAttributeKeys((prev) => {
        const next = [...prev];
        for (const key of Object.keys(parsed.attributes)) {
          if (next.indexOf(key) < 0) next.push(key);
        }
        return next;
      });
      setAttributes((prev) => {
        const next = { ...prev };
        for (const [key, value] of Object.entries(parsed.attributes)) {
          next[key] = String(value);
        }
        return next;
      });
      setSkills((prev) => {
        const map = new Map<string, string>();
        for (const row of prev) {
          const key = row.key.trim();
          if (key) map.set(key, row.value);
        }
        for (const [key, value] of Object.entries(parsed.skills)) {
          map.set(key, String(value));
        }
        return [...map.entries()].map(([key, value]) => ({ key, value }));
      });
    }
    setNote(`已填入 ${attrCount} 项属性、${skillCount} 项技能`);
  };

  const addSkill = () => {
    setSkills((prev) => [...prev, { key: "", value: "" }]);
  };

  const removeSkill = (index: number) => {
    setSkills((prev) => prev.filter((_, i) => i !== index));
  };

  const updateSkill = (index: number, patch: Partial<SkillRow>) => {
    setSkills((prev) =>
      prev.map((row, i) => (i === index ? { ...row, ...patch } : row)),
    );
  };

  const save = () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setNote("缺少角色名");
      return;
    }
    if (
      characters.some(
        (item) => item.name === trimmed && item.name !== character?.name,
      )
    ) {
      setNote("角色名已存在");
      return;
    }

    const nextAttributes: Record<string, number> = {};
    for (const key of attributeKeys) {
      const raw = attributes[key]?.trim() ?? "";
      if (!raw) continue;
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 0 || value > 999) {
        setNote(`${key} 需为 0-999 的整数`);
        return;
      }
      nextAttributes[key] = value;
    }

    const nextSkills: Record<string, number> = {};
    for (const row of skills) {
      const key = row.key.trim();
      if (!key) continue;
      const raw = row.value.trim();
      if (!raw) continue;
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 0 || value > 99) {
        setNote(`${key} 需为 0-99 的整数`);
        return;
      }
      nextSkills[key] = value;
    }

    onSave(
      {
        ...(character ?? {}),
        system,
        name: trimmed,
        playerName: playerName.trim() || undefined,
        attributes: nextAttributes,
        skills: nextSkills,
      },
      character?.name ?? null,
    );
  };

  const isCoc = system === "coc7";

  return (
    <div className="char-editor-backdrop" onClick={onClose}>
      <div className="char-editor" onClick={(event) => event.stopPropagation()}>
        <div className="char-editor-head">
          <span>{character ? "编辑角色卡" : "新建角色卡"}</span>
          <button type="button" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="char-editor-body">
          <div className="char-editor-row">
            <label>
              角色名
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                autoComplete="off"
              />
            </label>
            <label>
              玩家名
              <input
                value={playerName}
                onChange={(event) => setPlayerName(event.target.value)}
                autoComplete="off"
              />
            </label>
            <label>
              规则
              <select
                value={system}
                onChange={(event) =>
                  handleSystemChange(event.target.value as CardSystem)
                }
              >
                <option value="coc7">COC 7e</option>
                <option value="soulhunter">狩魂者</option>
              </select>
            </label>
          </div>

          <div className="char-editor-import">
            <textarea
              rows={4}
              value={importText}
              onChange={(event) => setImportText(event.target.value)}
              placeholder="粘贴 .st 录卡"
            />
            <div className="char-editor-import-foot">
              {note && <span>{note}</span>}
              <button type="button" onClick={applyImport}>
                解析并填入
              </button>
            </div>
          </div>

          <div className="char-editor-title">属性</div>
          <div className="char-editor-grid">
            {attributeKeys.map((key) => (
              <label key={key} className="char-editor-field">
                <span>{key}</span>
                <input
                  inputMode="numeric"
                  value={attributes[key] ?? ""}
                  onChange={(event) =>
                    setAttributes((prev) => ({
                      ...prev,
                      [key]: event.target.value.replace(/[^0-9]/g, ""),
                    }))
                  }
                  placeholder="0"
                  autoComplete="off"
                />
              </label>
            ))}
          </div>

          <div className="char-editor-title">
            <span>技能</span>
            <button type="button" onClick={addSkill}>
              添加技能
            </button>
          </div>
          <div className="char-editor-skills">
            {skills.length === 0 && (
              <div className="char-editor-empty">暂无技能</div>
            )}
            {skills.map((row, index) => {
              const base = isCoc
                ? skillBase(row.key.trim(), numericAttributes)
                : 0;
              return (
                <div className="char-skill-row" key={index}>
                  <input
                    value={row.key}
                    onChange={(event) =>
                      updateSkill(index, { key: event.target.value })
                    }
                    placeholder="技能名"
                    autoComplete="off"
                  />
                  <input
                    className="char-skill-value"
                    inputMode="numeric"
                    value={row.value}
                    onChange={(event) =>
                      updateSkill(index, {
                        value: event.target.value.replace(/[^0-9]/g, ""),
                      })
                    }
                    placeholder={isCoc && base > 0 ? String(base) : "0"}
                    autoComplete="off"
                  />
                  <span className="char-skill-base">
                    {isCoc ? `基础 ${base}` : ""}
                  </span>
                  <button
                    type="button"
                    className="char-skill-remove"
                    onClick={() => removeSkill(index)}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        <div className="char-editor-actions">
          <button type="button" className="ghost" onClick={onClose}>
            取消
          </button>
          <button type="button" onClick={save}>
            保存
          </button>
        </div>
      </div>
    </div>
  );
}
