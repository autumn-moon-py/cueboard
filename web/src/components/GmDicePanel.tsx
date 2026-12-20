import { useState, type FormEvent } from "react";

import { playDiceSound } from "../audio/diceSound";
import {
  rollCheckDice,
  rollDiceExpression,
  rollFateDice,
  type LocalDiceOutcome,
} from "../dice/roll";

const PRESET_DICE = [4, 6, 8, 10, 12, 20, 100];
const DEFAULT_CHALLENGE = 10;

type FateMode = "none" | "advantage" | "disadvantage";

type Props = {
  onPublishRoll: (text: string) => void;
  onClearRolls: () => void;
  onNotify: (message: string) => void;
};

function digitsOnly(value: string): string {
  return value.replace(/[^0-9]/g, "");
}

// 复刻 gm_hub 骰子区面板：预设骰、命运骰、狩魂检定、暗骰与自定义公式
export function GmDicePanel({ onPublishRoll, onClearRolls, onNotify }: Props) {
  const [formula, setFormula] = useState("");
  const [fateBonus, setFateBonus] = useState("0");
  const [fateDifficulty, setFateDifficulty] = useState("");
  const [fateDifficultyVisible, setFateDifficultyVisible] = useState(false);
  const [fateMode, setFateMode] = useState<FateMode>("none");
  const [d4Count, setD4Count] = useState("0");
  const [challenge, setChallenge] = useState(String(DEFAULT_CHALLENGE));
  const [darkDice, setDarkDice] = useState(false);

  const publishOutcome = (outcome: LocalDiceOutcome) => {
    // 主持人面板每次掷骰都在本地立即触发音效
    playDiceSound();
    if (darkDice) {
      onPublishRoll("黑暗的角落里，传来命运转动的声音");
      onNotify(outcome.detail);
      return;
    }
    onPublishRoll(outcome.summary);
  };

  const rollPreset = (sides: number) => {
    const outcome = rollDiceExpression(`1d${sides}`);
    if (outcome) publishOutcome(outcome);
  };

  const rollFate = () => {
    const bonus = Number.parseInt(fateBonus, 10);
    let difficulty: number | null = null;
    if (fateDifficultyVisible) {
      const parsed = Number.parseInt(fateDifficulty, 10);
      difficulty = Number.isFinite(parsed) ? parsed : null;
    } else {
      setFateDifficultyVisible(true);
    }
    publishOutcome(
      rollFateDice({
        bonus: Number.isFinite(bonus) ? bonus : 0,
        modifierMode: fateMode,
        difficulty,
      }),
    );
  };

  const rollCheck = () => {
    const count = Number.parseInt(d4Count, 10);
    const target = Number.parseInt(challenge, 10);
    publishOutcome(
      rollCheckDice(
        Number.isFinite(count) ? Math.max(0, Math.min(99, count)) : 0,
        Number.isFinite(target) && target > 0
          ? Math.max(1, Math.min(99, target))
          : DEFAULT_CHALLENGE,
      ),
    );
  };

  const rollCustom = () => {
    const expression = formula.trim();
    if (!expression) return;
    const outcome = rollDiceExpression(expression);
    if (!outcome) {
      onNotify(`骰子公式无效：${expression}`);
      return;
    }
    publishOutcome(outcome);
  };

  const submitFormula = (event: FormEvent) => {
    event.preventDefault();
    rollCustom();
  };

  const adjustFateBonus = (delta: number) => {
    const current = Number.parseInt(fateBonus, 10);
    const next = Math.max(0, Math.min(9999, (Number.isFinite(current) ? current : 0) + delta));
    setFateBonus(String(next));
  };

  const clearResults = () => {
    onClearRolls();
    setFateDifficulty("");
  };

  return (
    <div className="gm-dice-panel">
      <div className="gm-dice-wrap">
        {PRESET_DICE.map((sides) => (
          <button
            key={sides}
            type="button"
            className="gm-dice-chip"
            onClick={() => rollPreset(sides)}
          >
            d{sides}
          </button>
        ))}
        <div className="gm-dice-inline">
          <button type="button" className="gm-dice-chip" onClick={rollFate}>
            命运
          </button>
          <input
            className="gm-dice-num gm-dice-num--bonus"
            inputMode="numeric"
            value={fateBonus}
            onChange={(event) => setFateBonus(digitsOnly(event.target.value))}
            aria-label="命运骰加值"
          />
          <button
            type="button"
            className="gm-dice-step"
            onClick={() => adjustFateBonus(1)}
          >
            +
          </button>
          <button
            type="button"
            className="gm-dice-step"
            onClick={() => adjustFateBonus(-1)}
          >
            -
          </button>
          {fateDifficultyVisible && (
            <input
              className="gm-dice-num gm-dice-num--difficulty"
              inputMode="numeric"
              value={fateDifficulty}
              onChange={(event) =>
                setFateDifficulty(digitsOnly(event.target.value))
              }
              placeholder="难"
              aria-label="命运骰难度"
            />
          )}
        </div>
      </div>

      <div className="gm-dice-row">
        <button type="button" className="gm-dice-chip" onClick={rollCheck}>
          狩魂
        </button>
        <input
          className="gm-dice-num gm-dice-num--d4"
          inputMode="numeric"
          value={d4Count}
          onChange={(event) => setD4Count(digitsOnly(event.target.value))}
          aria-label="额外 d4 数量"
        />
        <span className="gm-dice-unit">d4</span>
        <span className="gm-dice-label">挑战</span>
        <input
          className="gm-dice-num gm-dice-num--challenge"
          inputMode="numeric"
          value={challenge}
          onChange={(event) => setChallenge(digitsOnly(event.target.value))}
          aria-label="挑战值"
        />
      </div>

      <div className="gm-dice-checks">
        <label className="gm-dice-check">
          <input
            type="checkbox"
            checked={darkDice}
            onChange={(event) => setDarkDice(event.target.checked)}
          />
          <span>暗骰</span>
        </label>
        <label className="gm-dice-check">
          <input
            type="checkbox"
            checked={fateMode === "advantage"}
            onChange={(event) =>
              setFateMode(event.target.checked ? "advantage" : "none")
            }
          />
          <span>优势</span>
        </label>
        <label className="gm-dice-check">
          <input
            type="checkbox"
            checked={fateMode === "disadvantage"}
            onChange={(event) =>
              setFateMode(event.target.checked ? "disadvantage" : "none")
            }
          />
          <span>劣势</span>
        </label>
      </div>

      <form className="gm-dice-formula" onSubmit={submitFormula}>
        <input
          className="gm-dice-formula__input"
          value={formula}
          onChange={(event) => setFormula(event.target.value)}
          placeholder={formula ? "" : "例如：2d6+1"}
          autoComplete="off"
          aria-label="自定义公式"
        />
        <span className="gm-dice-formula__label">自定义公式</span>
        {formula && (
          <button
            type="button"
            className="gm-dice-formula__clear"
            onClick={() => setFormula("")}
            aria-label="清空公式"
          >
            ×
          </button>
        )}
      </form>

      <div className="gm-dice-actions">
        <button type="button" className="gm-dice-roll" onClick={rollCustom}>
          投掷
        </button>
        <button type="button" className="gm-dice-clear" onClick={clearResults}>
          清空
        </button>
      </div>
    </div>
  );
}
