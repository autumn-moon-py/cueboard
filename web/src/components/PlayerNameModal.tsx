import { useState, type FormEvent } from "react";

import type { Character } from "../room/types";

type Props = {
  initialName?: string;
  initialCharacter?: string;
  characters?: Character[];
  onSubmit: (name: string, character: string) => void;
};

// 玩家首次进入房间时填写昵称；房间有角色卡时还必须选择角色卡
export function PlayerNameModal({
  initialName = "",
  initialCharacter = "",
  characters = [],
  onSubmit,
}: Props) {
  const [name, setName] = useState(initialName);
  const [character, setCharacter] = useState(() => {
    const bound = initialCharacter.trim();
    if (bound && characters.some((item) => item.name === bound)) return bound;
    return "";
  });
  const trimmed = name.trim().slice(0, 24);
  const hasCharacters = characters.length > 0;
  const canSubmit = Boolean(trimmed) && (!hasCharacters || Boolean(character));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    onSubmit(trimmed, character);
  };

  return (
    <div className="modal-backdrop">
      <form
        className="modal-card name-modal"
        onClick={(event) => event.stopPropagation()}
        onSubmit={submit}
      >
        <div className="modal-head">
          <span>进入房间</span>
        </div>
        <div className="modal-body">
          <div className="name-hint">请输入你在本次跑团中显示的名称</div>
          <input
            className="name-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="你的昵称"
            maxLength={24}
            autoFocus
            autoComplete="off"
          />
          {hasCharacters && (
            <>
              <div className="name-hint">请选择你本次使用的角色卡</div>
              <select
                className="name-select"
                value={character}
                onChange={(event) => setCharacter(event.target.value)}
                required
              >
                <option value="">请选择角色卡</option>
                {characters.map((item) => (
                  <option key={item.name} value={item.name}>
                    {item.name}
                    {item.playerName ? `（${item.playerName}）` : ""}
                  </option>
                ))}
              </select>
            </>
          )}
          <div className="name-actions">
            <button type="submit" disabled={!canSubmit}>
              进入
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
