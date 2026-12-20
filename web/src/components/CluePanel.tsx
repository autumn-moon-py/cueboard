import { useState } from "react";

import type { Clue } from "../room/types";

type Props = {
  clues: Clue[];
  role: "gm" | "player" | null;
  onSave: (clues: Clue[]) => void;
};

// 线索区：GM 可发布并管理；标题可选，新线索默认玩家可见。
export function CluePanel({ clues, role, onSave }: Props) {
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const isGm = role === "gm";
  const ordered = [...clues].sort(
    (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
  );

  const add = () => {
    const trimmedTitle = title.trim();
    const trimmedText = text.trim();
    if (!trimmedTitle && !trimmedText) return;
    const clue: Clue = {
      id: crypto.randomUUID(),
      title: trimmedTitle,
      text: trimmedText,
      visible: true,
      createdAt: Date.now(),
    };
    onSave([clue, ...clues]);
    setTitle("");
    setText("");
  };

  const toggle = (id: string) => {
    onSave(
      clues.map((item) =>
        item.id === id ? { ...item, visible: !item.visible } : item,
      ),
    );
  };

  const remove = (id: string) => {
    onSave(clues.filter((item) => item.id !== id));
  };

  return (
    <section className="clue-panel">
      <div className="clue-panel-head">线索</div>

      {isGm && (
        <div className="clue-form">
          <input
            value={title}
            maxLength={60}
            placeholder="标题（可选）"
            onChange={(event) => setTitle(event.target.value)}
          />
          <textarea
            value={text}
            maxLength={4000}
            rows={3}
            placeholder="正文"
            onChange={(event) => setText(event.target.value)}
          />
          <div className="clue-form-foot">
            <button
              onClick={add}
              disabled={!title.trim() && !text.trim()}
            >
              发布
            </button>
          </div>
        </div>
      )}

      {ordered.length === 0 ? (
        <div className="clue-empty">暂无线索</div>
      ) : (
        ordered.map((clue) => (
          <article className="clue-item" key={clue.id}>
            {(clue.title || (isGm && !clue.visible)) && (
              <div className="clue-title">
                {clue.title}
                {isGm && !clue.visible && (
                  <span className="clue-tag">仅 GM</span>
                )}
              </div>
            )}
            {clue.text && <div className="clue-text">{clue.text}</div>}
            {isGm && (
              <div className="clue-actions">
                <button onClick={() => toggle(clue.id)}>
                  {clue.visible ? "设为隐藏" : "公开"}
                </button>
                <button onClick={() => remove(clue.id)}>删除</button>
              </div>
            )}
          </article>
        ))
      )}
    </section>
  );
}
