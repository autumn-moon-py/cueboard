import { useEffect, useMemo } from "react";

import { SOULHUNTER_ATTRIBUTES } from "../cards/soulhunter";
import { COC_ATTRIBUTES, cocMov, skillBase } from "../coc/data";
import type { Character } from "../room/types";

type Props = {
  target: Character;
  role: "gm" | "player" | null;
  onClose: () => void;
};

function orderedAttributes(target: Character): Array<[string, number]> {
  const template =
    target.system === "soulhunter" ? SOULHUNTER_ATTRIBUTES : COC_ATTRIBUTES;
  const seen = new Set<string>();
  const list: Array<[string, number]> = [];
  const source = target.attributes ?? {};
  for (const key of [...template, ...Object.keys(source)]) {
    if (seen.has(key)) continue;
    seen.add(key);
    const value =
      target.system !== "soulhunter" && key === "移动力"
        ? cocMov(source)
        : source[key];
    if (typeof value === "number" && Number.isInteger(value)) {
      list.push([key, value]);
    }
  }
  return list;
}

function orderedSkills(target: Character): Array<[string, number]> {
  const attributes = target.attributes ?? {};
  const entries = Object.entries(target.skills ?? {}).filter(([, value]) =>
    Number.isInteger(value),
  );
  const visible =
    target.system === "soulhunter"
      ? entries.filter(([, value]) => value > 0)
      : entries.filter(
          ([label, value]) =>
            value >= 1 &&
            value <= 99 &&
            value > skillBase(label, attributes),
        );
  return visible.sort((a, b) => a[0].localeCompare(b[0], "zh"));
}

export function CharacterDetailModal({
  target,
  role,
  onClose,
}: Props) {
  const isGm = role === "gm";

  const fullAttributes = useMemo(() => orderedAttributes(target), [target]);
  const fullSkills = useMemo(() => orderedSkills(target), [target]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card char-detail-modal"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <div className="char-detail-title">
            <span>{target.name}</span>
            <span className="char-detail-system">
              {target.system === "soulhunter" ? "狩魂者" : "COC 7e"}
            </span>
          </div>
          <button type="button" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="modal-body char-detail-body">
          {target.playerName && (
            <div className="char-detail-meta">玩家 {target.playerName}</div>
          )}

          <div className="char-detail-section">
            <div className="dice-section-label">属性</div>
            <div className="char-detail-grid">
              {fullAttributes.map(([label, value]) => (
                <span className="dice-stat" key={label}>
                  <em>{label}</em>
                  {value}
                </span>
              ))}
            </div>
          </div>

          <div className="char-detail-section">
            <div className="dice-section-label">
              技能 {fullSkills.length}
            </div>
            {fullSkills.length === 0 ? (
              <div className="dice-hint">暂无技能</div>
            ) : (
              <div className="char-detail-grid char-detail-skills">
                {fullSkills.map(([label, value]) => (
                  <span className="dice-stat" key={label}>
                    <em>{label}</em>
                    {value}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
        {!isGm && (
          <div className="modal-foot">
            <button type="button" className="ghost" onClick={onClose}>
              关闭
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
