import { FormEvent, useEffect, useMemo, useRef, useState } from "react";

import { useBgmPlayer } from "../audio/useBgmPlayer";
import { SOULHUNTER_ATTRIBUTES } from "../cards/soulhunter";
import { COC_ATTRIBUTES, cocMov, readValue, skillBase } from "../coc/data";
import { parseGmInput } from "../gm/input";
import type {
  Character,
  Clue,
  CmdRequest,
  FlowMessage,
  Player,
  Roll,
  Stage,
} from "../room/types";
import { argbToCss } from "../stage/color";
import type {
  LayerCommand,
  LayerCommandResult,
  LayerPanelAppState,
  LayerPanelHost,
  LayerSnapshot,
} from "../whiteboard/layers";
import { BgmPanel } from "./BgmPanel";
import { CharacterDetailModal } from "./CharacterDetailModal";
import { CharacterEditor } from "./CharacterEditor";
import { CluePanel } from "./CluePanel";
import { GmDicePanel } from "./GmDicePanel";
import { NotesPanel } from "./NotesPanel";
import { StageLayerPanel } from "./StageLayerPanel";
import { TranscriptPanel } from "./TranscriptPanel";
import { WhiteboardLayerPanel } from "./WhiteboardLayerPanel";

type Props = {
  roomId: string;
  rolls: Roll[];
  characters: Character[];
  clues: Clue[];
  players: Player[];
  notesText: string;
  selectedCharacter: string;
  role: "gm" | "player" | null;
  view: "stage" | "whiteboard";
  portrait: boolean;
  stageFlowMessages: FlowMessage[];
  scRequest: { id: string; loss: string } | null;
  cmdRequest: CmdRequest | null;
  playerId: string;
  layers: LayerSnapshot | null;
  stage: Stage | null;
  onBind: (name: string) => void;
  onNotesChange: (value: string) => void;
  onSend: (payload: unknown) => void;
  onScDone: () => void;
  onCmdDone: () => void;
  onSendSc: (loss: string) => void;
  onScClear: () => void;
  onClearRolls: () => void;
  onPublishRoll: (text: string) => void;
  onSaveClues: (clues: Clue[]) => void;
  onLayerCommand: (command: LayerCommand) => Promise<LayerCommandResult>;
  onLayerAppState: (
    patch:
      | Partial<LayerPanelAppState>
      | ((prev: LayerPanelAppState) => Partial<LayerPanelAppState>),
  ) => void;
  onLayerFocus: (id: string) => void;
  onBindToken: (player: Player) => void;
  onUnbindToken: () => void;
  onNotify: (message: string) => void;
  onStageUpdate: (stage: Stage) => void;
  onUploadStageAsset: (
    file: File,
    hints?: { width?: number; height?: number; scale?: number },
  ) => Promise<{ assetHash: string; width?: number; height?: number }>;
  onUploadStageAudio: (file: File) => Promise<{ assetHash: string }>;
  resolveAssetUrl: (assetHash: string) => string;
};

const COMMAND_DEBOUNCE_MS = 500;

type ParsedSealRoll = {
  actor: string;
  verdict: string;
  verdictText: string;
  rows: Array<{ label: string; value: string }>;
  notes: string[];
};

// 骰娘回复按行解析：把出值/挑战值/成功等级/判定结果拆成结构化信息
function parseSealRoll(roll: Roll): ParsedSealRoll | null {
  if (roll.source !== "seal" && roll.source !== "seal-dice") return null;
  const lines = (roll.detail || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^-{3,}$/.test(line));
  if (!lines.length) return null;
  let actor = roll.name && roll.name !== "骰娘" ? roll.name : "";
  let verdict = "";
  let verdictText = "";
  const rows: Array<{ label: string; value: string }> = [];
  const notes: string[] = [];
  for (const line of lines) {
    const header = /^(.+?)进行了命运的掷骰[！!]$/.exec(line);
    if (header) {
      if (!actor || actor === "骰娘") actor = header[1].trim();
      continue;
    }
    const result = /^（(大成功|大失败|成功|失败)）(.*)$/.exec(line);
    if (result) {
      verdict = result[1];
      verdictText = result[2].trim();
      continue;
    }
    const kv = /^(出值|挑战值|成功等级|时髦值增加)[：:](.*)$/.exec(line);
    if (kv) {
      rows.push({ label: kv[1], value: kv[2].trim() });
      continue;
    }
    notes.push(line);
  }
  if (!actor) actor = "骰点";
  return { actor, verdict, verdictText, rows, notes };
}

function rollTone(verdict: string): string {
  if (verdict === "大成功") return "critical";
  if (verdict === "大失败") return "fumble";
  if (verdict === "成功") return "success";
  if (verdict === "失败") return "failure";
  return "neutral";
}

function DiceRollItem({ roll }: { roll: Roll }) {
  const parsed = parseSealRoll(roll);
  if (parsed) {
    const tone = rollTone(parsed.verdict);
    return (
      <div className={`dice-item dice-item--roll tone-${tone}`}>
        <div className="dice-roll-head">
          <span className="dice-roll-actor">{parsed.actor}</span>
          {parsed.verdict && (
            <span className={`dice-roll-badge ${tone}`}>{parsed.verdict}</span>
          )}
        </div>
        {parsed.rows.length > 0 && (
          <div className="dice-roll-grid">
            {parsed.rows.map((row, index) => (
              <div className="dice-roll-row" key={`${row.label}-${index}`}>
                <span>{row.label}</span>
                <strong>{row.value}</strong>
              </div>
            ))}
          </div>
        )}
        {parsed.verdictText && (
          <div className="dice-roll-flavor">{parsed.verdictText}</div>
        )}
        {parsed.notes.map((line, index) => (
          <div className="dice-roll-note" key={`note-${index}`}>
            {line}
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="dice-item">
      <div className="dice-line">
        <span className="dice-name">{roll.name}</span>
        {typeof roll.total === "number" && (
          <span className="dice-total">{roll.total}</span>
        )}
      </div>
      {roll.expr && <div className="dice-expr">{roll.expr}</div>}
      <div className="dice-detail">{roll.detail}</div>
    </div>
  );
}

// COC 面板只常驻展示关键衍生属性，完整属性与技能收进详情弹窗
const COC_DERIVED_FIELDS = [
  "生命值",
  "魔法值",
  "理智",
  "幸运",
  "移动力",
  "生命值上限",
];

const EMPTY_BGM_STAGE: Stage = {
  canvas: { width: 1920, height: 1080 },
  outputScaleMode: "stretch",
  flowMessages: [],
  items: [],
  audio: { tracks: [] },
};

export function DiceSidebar({
  roomId,
  rolls,
  characters,
  clues,
  players,
  notesText,
  selectedCharacter,
  role,
  view,
  portrait,
  stageFlowMessages,
  scRequest,
  cmdRequest,
  playerId,
  layers,
  stage,
  onBind,
  onNotesChange,
  onSend,
  onScDone,
  onCmdDone,
  onSendSc,
  onScClear,
  onClearRolls,
  onPublishRoll,
  onSaveClues,
  onLayerCommand,
  onLayerAppState,
  onLayerFocus,
  onBindToken,
  onUnbindToken,
  onNotify,
  onStageUpdate,
  onUploadStageAsset,
  onUploadStageAudio,
  resolveAssetUrl,
}: Props) {
  const [tab, setTab] = useState<
    "char" | "msg" | "layers" | "dice" | "bgm" | "notes" | "transcript"
  >("char");
  const [command, setCommand] = useState("");
  const [gmMsgCommand, setGmMsgCommand] = useState("");
  const [mentionOpen, setMentionOpen] = useState(false);
  const gmMsgInputRef = useRef<HTMLInputElement>(null);
  const [gmTarget, setGmTarget] = useState("");
  const [editor, setEditor] = useState<{ character: Character | null } | null>(
    null,
  );
  const [detailOpen, setDetailOpen] = useState(false);
  const [scLoss, setScLoss] = useState("");
  const [cmdText, setCmdText] = useState("");
  const [cmdTarget, setCmdTarget] = useState("");
  const [unreadOutput, setUnreadOutput] = useState(false);
  const feedRef = useRef<HTMLDivElement>(null);
  const flowFeedRef = useRef<HTMLDivElement>(null);
  const lastRollIdRef = useRef<string | null>(null);
  const lastFlowIdRef = useRef<string | null>(null);
  const outputBaselineRef = useRef(false);
  const lastCommandAtRef = useRef(0);

  useEffect(() => {
    const feed = feedRef.current;
    if (feed) {
      feed.scrollTop = feed.scrollHeight;
    }
    const flowFeed = flowFeedRef.current;
    if (flowFeed) {
      flowFeed.scrollTop = flowFeed.scrollHeight;
    }
  }, [rolls, stageFlowMessages, tab]);

  // 首次进入以已有记录为基线，之后竖屏下新出现骰点/输出时在消息页签显示红点
  useEffect(() => {
    const lastRoll = rolls[rolls.length - 1] ?? null;
    const lastFlow = stageFlowMessages[stageFlowMessages.length - 1] ?? null;
    if (!outputBaselineRef.current) {
      if (!role) return;
      lastRollIdRef.current = lastRoll?.id ?? null;
      lastFlowIdRef.current = lastFlow?.id ?? null;
      outputBaselineRef.current = true;
      return;
    }
    const rollChanged =
      lastRoll !== null && lastRoll.id !== lastRollIdRef.current;
    const flowChanged =
      lastFlow !== null && lastFlow.id !== lastFlowIdRef.current;
    if (lastRoll) lastRollIdRef.current = lastRoll.id;
    if (lastFlow) lastFlowIdRef.current = lastFlow.id;
    if (
      (rollChanged || flowChanged) &&
      role !== "gm" &&
      portrait &&
      tab !== "msg"
    ) {
      setUnreadOutput(true);
    }
  }, [rolls, stageFlowMessages, role, portrait, tab]);

  useEffect(() => {
    if (!portrait || tab === "msg") {
      setUnreadOutput(false);
    }
  }, [portrait, tab]);

  const active =
    characters.find((item) => item.name === selectedCharacter) ?? null;
  // GM 只是查看/改值，不绑定；玩家始终作用于自己绑定的角色
  const target =
    role === "gm"
      ? characters.find((item) => item.name === gmTarget) ?? null
      : active;
  const attributes = target?.attributes ?? {};
  const skills = target?.skills ?? {};
  const isSoulHunter = target?.system === "soulhunter";
  const isGm = role === "gm";
  const bgm = useBgmPlayer(stage?.audio, resolveAssetUrl, onNotify);

  useEffect(() => {
    if (role !== "gm") return;
    if (!characters.some((item) => item.name === gmTarget)) {
      setGmTarget(characters[0]?.name ?? "");
    }
  }, [role, characters, gmTarget]);

  useEffect(() => {
    if (!target) setDetailOpen(false);
  }, [target]);

  const attributeEntries = useMemo(() => {
    if (!target) return [] as Array<[string, number]>;
    if (isSoulHunter) {
      const ordered = [
        ...SOULHUNTER_ATTRIBUTES,
        ...Object.keys(attributes),
      ];
      const seen = new Set<string>();
      const list: Array<[string, number]> = [];
      for (const key of ordered) {
        if (seen.has(key)) continue;
        seen.add(key);
        const value = readValue(attributes, key);
        if (value > 0) list.push([key, value]);
      }
      return list;
    }
    return COC_ATTRIBUTES.flatMap((label) => {
      const value = readValue(attributes, label);
      return value >= 1 && value <= 99
        ? [[label, value] as [string, number]]
        : [];
    });
  }, [target, attributes, isSoulHunter]);

  const derivedEntries = useMemo(() => {
    if (!target || isSoulHunter) return [] as Array<[string, number]>;
    return COC_DERIVED_FIELDS.filter(
      (key) => key !== "生命值上限" || key in attributes,
    ).map(
      (key) =>
        [key, key === "移动力" ? cocMov(attributes) : readValue(attributes, key)] as [
          string,
          number,
        ],
    );
  }, [target, attributes, isSoulHunter]);

  // COC 只列出加过点的技能；狩魂者直接列出有数值的技能
  const skillEntries = useMemo(() => {
    if (!target) return [] as Array<[string, number]>;
    if (isSoulHunter) {
      return Object.entries(skills)
        .filter(([, value]) => Number.isInteger(value) && value > 0)
        .sort((a, b) => a[0].localeCompare(b[0], "zh"));
    }
    return Object.entries(skills)
      .filter(([label, value]) => {
        if (!Number.isInteger(value) || value < 1 || value > 99) return false;
        return value > skillBase(label, attributes);
      })
      .sort((a, b) => a[0].localeCompare(b[0], "zh"));
  }, [target, attributes, skills, isSoulHunter]);

  const layerHost = useMemo<LayerPanelHost | null>(() => {
    if (!layers) return null;
    return {
      tree: layers.tree,
      elements: layers.elements,
      appState: layers.appState,
      setAppState: onLayerAppState,
      toast: onNotify,
      scrollToContent: onLayerFocus,
      command: onLayerCommand,
    };
  }, [layers, onLayerAppState, onNotify, onLayerFocus, onLayerCommand]);

  // 所有指令发送统一防抖，短时间内的连续触发只发送一次
  const allowCommandSend = (): boolean => {
    const now = Date.now();
    if (now - lastCommandAtRef.current < COMMAND_DEBOUNCE_MS) return false;
    lastCommandAtRef.current = now;
    return true;
  };

  const submitCommand = () => {
    const text = command.trim();
    if (!text) return;
    if (!allowCommandSend()) return;
    onSend({ t: "command", text });
    setCommand("");
  };

  const submitGmText = (text: string): boolean => {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const action = parseGmInput(trimmed, players);
    if (action.kind === "error") {
      onNotify(action.message);
      return false;
    }
    if (allowCommandSend()) {
      onSend({
        t: "command",
        text: action.text,
        ...(action.targetPid ? { targetPid: action.targetPid } : {}),
      });
    }
    return true;
  };

  const submitGmMessage = () => {
    if (submitGmText(gmMsgCommand)) {
      setGmMsgCommand("");
      setMentionOpen(false);
    }
  };

  const insertGmMention = (player: Player) => {
    const label = player.character || player.name;
    setGmMsgCommand((prev) => {
      const rest = prev
        .trim()
        .replace(/^@\S+(?:\s+|$)/, "")
        .trimStart();
      return rest ? `@${label} ${rest}` : `@${label} `;
    });
    setMentionOpen(false);
    window.setTimeout(() => gmMsgInputRef.current?.focus(), 0);
  };

  const handleSc = () => {
    if (!scRequest) return;
    if (allowCommandSend()) {
      onSend({ t: "command", text: `.sc ${scRequest.loss}` });
    }
    onScDone();
  };

  // GM 保存整表：按原位置替换，避免角色顺序跳动
  const saveCharacter = (next: Character, originalName: string | null) => {
    const key = originalName ?? next.name;
    let replaced = false;
    const list = characters.map((item) => {
      if (item.name !== key) return item;
      replaced = true;
      return next;
    });
    if (!replaced) list.push(next);
    onSend({ t: "characters:save", characters: list });
    setGmTarget(next.name);
    setEditor(null);
  };

  const deleteCharacter = (): boolean => {
    if (!target) return false;
    if (!window.confirm(`删除角色卡「${target.name}」？`)) return false;
    const list = characters.filter((item) => item.name !== target.name);
    onSend({ t: "characters:save", characters: list });
    setGmTarget(list[0]?.name ?? "");
    return true;
  };

  const playerList = players.filter((player) => player.role === "player");
  const tokenSelection = layers?.selection ?? null;
  const tokenCount = tokenSelection?.count ?? 0;
  const tokenOwner = tokenSelection?.owner ?? null;

  const statsSection = (
    <div className="dice-section">
      <div className="dice-section-label">属性 / 技能</div>
      <div className="dice-stats">
        {attributeEntries.map(([label, value]) => (
          <span className="dice-stat" key={`a-${label}`}>
            <em>{label}</em>
            {value}
          </span>
        ))}
        {skillEntries.map(([label, value]) => (
          <span className="dice-stat" key={`s-${label}`}>
            <em>{label}</em>
            {value}
          </span>
        ))}
      </div>
    </div>
  );

  const derivedSection = (
    <div className="dice-section">
      <div className="dice-section-label">衍生属性</div>
      <div className="dice-derived">
        {derivedEntries.map(([label, value]) => (
          <span className="dice-derived-item" key={label}>
            <em>{label}</em>
            <strong>{value}</strong>
          </span>
        ))}
      </div>
    </div>
  );

  const detailButton = target ? (
    <button
      type="button"
      className="dice-detail-open"
      onClick={() => setDetailOpen(true)}
    >
      完整角色
    </button>
  ) : null;

  const tokenSection = isGm ? (
    <div className="dice-section token-section">
      <div className="dice-section-label">
        <span>
          Token 绑定{tokenCount > 0 ? ` · 已选 ${tokenCount}` : ""}
        </span>
        {tokenCount > 0 && tokenOwner && (
          <button
            type="button"
            className="token-unbind"
            onClick={onUnbindToken}
          >
            解除
          </button>
        )}
      </div>
      <div className="token-owner">
        {tokenCount === 0
          ? "未选中"
          : tokenOwner
            ? tokenOwner.character ||
              tokenOwner.name ||
              tokenOwner.pid ||
              "已绑定"
            : "未绑定"}
      </div>
      <div className="token-players">
        {playerList.map((player) => (
          <div className="token-player-row" key={player.id}>
            <span title={player.character || player.name}>
              {player.character || player.name}
            </span>
            <button
              type="button"
              disabled={tokenCount === 0}
              onClick={() => onBindToken(player)}
            >
              绑定
            </button>
          </div>
        ))}
        {playerList.length === 0 && (
          <div className="dice-hint">暂无玩家</div>
        )}
      </div>
    </div>
  ) : null;

  return (
    <aside className="dice">
      <div className="dice-tabs">
        <button
          type="button"
          className={tab === "char" ? "on" : ""}
          onClick={() => setTab("char")}
        >
          角色
        </button>
        <button
          type="button"
          className={tab === "msg" ? "on" : ""}
          onClick={() => setTab("msg")}
        >
          消息
          {scRequest && <span className="dice-tab-dot" />}
          {unreadOutput && role !== "gm" && (
            <span className="dice-tab-dot alert" aria-label="有新消息" />
          )}
        </button>
        {isGm && (
          <>
            <button
              type="button"
              className={tab === "layers" ? "on" : ""}
              onClick={() => setTab("layers")}
            >
              图层
            </button>
            <button
              type="button"
              className={tab === "dice" ? "on" : ""}
              onClick={() => setTab("dice")}
            >
              骰子
            </button>
            <button
              type="button"
              className={tab === "bgm" ? "on" : ""}
              onClick={() => setTab("bgm")}
            >
              BGM
            </button>
            <button
              type="button"
              className={tab === "notes" ? "on" : ""}
              onClick={() => setTab("notes")}
            >
              备注
            </button>
          </>
        )}
        <button
          type="button"
          className={tab === "transcript" ? "on" : ""}
          onClick={() => setTab("transcript")}
        >
          转写
        </button>
      </div>

      {tab === "char" ? (
        <>
          <div className="dice-tab-body dice-char">
            <div className="dice-section">
              <div className="dice-section-label">
                {isGm ? "查看角色" : "我的角色"}
              </div>
              {characters.length === 0 ? (
                <div className="dice-hint">暂无角色卡</div>
              ) : isGm ? (
                <select
                  value={target?.name ?? ""}
                  onChange={(event) => setGmTarget(event.target.value)}
                >
                  {characters.map((character) => (
                    <option key={character.name} value={character.name}>
                      {character.playerName
                        ? `${character.name} · ${character.playerName}`
                        : character.name}
                    </option>
                  ))}
                </select>
              ) : (
                <select
                  value={selectedCharacter}
                  onChange={(event) => onBind(event.target.value)}
                >
                  <option value="">选择角色</option>
                  {characters.map((character) => (
                    <option key={character.name} value={character.name}>
                      {character.playerName
                        ? `${character.name} · ${character.playerName}`
                        : character.name}
                    </option>
                  ))}
                </select>
              )}
              {isGm && (
                <div className="char-actions">
                  <button
                    type="button"
                    onClick={() => setEditor({ character: null })}
                  >
                    新建
                  </button>
                  <button
                    type="button"
                    className="danger"
                    disabled={!target}
                    onClick={() => {
                      if (deleteCharacter()) setDetailOpen(false);
                    }}
                  >
                    删除
                  </button>
                </div>
              )}
            </div>

            {isGm ? (
              <>
                {target &&
                  (isSoulHunter ? statsSection : derivedSection)}
                {detailButton}
                {tokenSection}
              </>
            ) : active ? (
              <>
                {isSoulHunter ? statsSection : derivedSection}
                {detailButton}
              </>
            ) : null}
          </div>

          {!isGm && (
            <div className="dice-rollbar">
              <form
                className="dice-form"
                onSubmit={(event: FormEvent) => {
                  event.preventDefault();
                  submitCommand();
                }}
              >
                <input
                  value={command}
                  onChange={(event) => setCommand(event.target.value)}
                  autoComplete="off"
                />
                <button type="submit">发送</button>
              </form>
            </div>
          )}
        </>
      ) : tab === "msg" ? (
        <>
          <div className="dice-tab-body dice-msg">
          {isGm && (
            <div className="dice-section">
              <div className="dice-section-label">
                <span>理智检定</span>
                {scRequest && (
                  <span className="dice-tag">已下发 · {scRequest.loss}</span>
                )}
              </div>
              <div className="dice-sc-form">
                <input
                  value={scLoss}
                  onChange={(event) => setScLoss(event.target.value)}
                  autoComplete="off"
                />
                <div className="dice-sc-actions">
                  <button
                    type="button"
                    onClick={() => {
                      if (allowCommandSend()) onSendSc(scLoss.trim());
                    }}
                    disabled={!scLoss.trim()}
                  >
                    下发
                  </button>
                  {scRequest && (
                    <button
                      type="button"
                      className="ghost"
                      onClick={onScClear}
                    >
                      清除
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {isGm && (
            <div className="dice-section">
              <div className="dice-section-label">
                <span>指令下发</span>
                {cmdRequest && (
                  <span className="dice-tag">已下发 · {cmdRequest.command}</span>
                )}
              </div>
              <div className="dice-sc-form dice-cmd-form">
                <input
                  value={cmdText}
                  onChange={(event) => setCmdText(event.target.value)}
                  autoComplete="off"
                />
                <div className="dice-cmd-row">
                  <select
                    value={cmdTarget}
                    onChange={(event) => setCmdTarget(event.target.value)}
                  >
                    <option value="">全体玩家</option>
                    {playerList.map((player) => (
                      <option key={player.id} value={player.id}>
                        {player.character || player.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => {
                      if (allowCommandSend()) {
                        onSend({
                          t: "cmd:send",
                          command: cmdText.trim(),
                          targetPid: cmdTarget || null,
                        });
                      }
                    }}
                    disabled={!cmdText.trim()}
                  >
                    下发
                  </button>
                  {cmdRequest && (
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => onSend({ t: "cmd:clear" })}
                    >
                      清除
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {stageFlowMessages.length > 0 && (
            <div className="dice-section">
              <div className="dice-feed-head">
                <span>消息输出 {stageFlowMessages.length}</span>
              </div>
              <div className="dice-flow" ref={flowFeedRef}>
                {stageFlowMessages.map((item) => (
                  <div
                    key={item.id}
                    className="dice-flow-item"
                    style={{ color: argbToCss(item.colorValue) }}
                  >
                    {item.text}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="dice-section dice-feed-section">
            <div className="dice-feed-head">
              <span>骰点记录 {rolls.length}</span>
              {isGm && (
                <button
                  type="button"
                  onClick={onClearRolls}
                  disabled={rolls.length === 0}
                >
                  清空
                </button>
              )}
            </div>
            <div className="dice-feed" ref={feedRef}>
              {rolls.length === 0 && (
                <div className="dice-empty">暂无记录</div>
              )}
              {rolls.map((roll) => (
                <DiceRollItem key={roll.id} roll={roll} />
              ))}
            </div>
          </div>

          <CluePanel clues={clues} role={role} onSave={onSaveClues} />
          </div>
          {isGm && (
            <div className="dice-rollbar dice-msg-rollbar">
              {mentionOpen && (
                <>
                  <div
                    className="mention-backdrop"
                    onClick={() => setMentionOpen(false)}
                  />
                  <div className="mention-popover">
                    {playerList.length === 0 ? (
                      <div className="dice-hint">暂无玩家</div>
                    ) : (
                      playerList.map((player) => (
                        <button
                          key={player.id}
                          type="button"
                          onClick={() => insertGmMention(player)}
                        >
                          {player.character || player.name}
                        </button>
                      ))
                    )}
                  </div>
                </>
              )}
              <form
                className="dice-form"
                onSubmit={(event: FormEvent) => {
                  event.preventDefault();
                  submitGmMessage();
                }}
              >
                <button
                  type="button"
                  className="mention-trigger"
                  onClick={() => setMentionOpen((value) => !value)}
                >
                  @
                </button>
                <input
                  ref={gmMsgInputRef}
                  value={gmMsgCommand}
                  onChange={(event) => setGmMsgCommand(event.target.value)}
                  autoComplete="off"
                />
                <button type="submit">发送</button>
              </form>
            </div>
          )}
        </>
      ) : tab === "dice" ? (
        <div className="dice-tab-body dice-gm-dice">
          <GmDicePanel
            onPublishRoll={onPublishRoll}
            onClearRolls={onClearRolls}
            onNotify={onNotify}
          />
        </div>
      ) : tab === "bgm" ? (
        <div className="dice-tab-body dice-bgm">
          <BgmPanel
            stage={stage ?? EMPTY_BGM_STAGE}
            player={bgm}
            onStageUpdate={onStageUpdate}
            onUploadAudio={onUploadStageAudio}
            onNotify={onNotify}
          />
        </div>
      ) : tab === "notes" ? (
        <div className="dice-tab-body dice-notes">
          <NotesPanel text={notesText} onChange={onNotesChange} />
        </div>
      ) : tab === "transcript" ? (
        <div className="dice-tab-body dice-transcript">
          <TranscriptPanel />
        </div>
      ) : (
        <div className="dice-tab-body dice-layers">
          <div className="dice-layers-body">
            {view === "stage" ? (
              stage?.layers?.length ? (
                <StageLayerPanel
                  key={roomId}
                  roomId={roomId}
                  stage={stage}
                  onStageUpdate={onStageUpdate}
                  onUploadAsset={onUploadStageAsset}
                  onNotify={onNotify}
                />
              ) : (
                <div className="dice-hint dice-layers-empty">暂无剧情</div>
              )
            ) : layerHost ? (
              <WhiteboardLayerPanel host={layerHost} />
            ) : (
              <div className="dice-hint dice-layers-empty">暂无白板</div>
            )}
          </div>
        </div>
      )}

      {!isGm && scRequest && (
        <div className="modal-backdrop">
          <div className="modal-card sc-modal">
            <div className="modal-head">
              <span>理智检定</span>
            </div>
            <div className="modal-body sc-modal-body">
              <div className="sc-modal-loss">损失 {scRequest.loss}</div>
              <button
                type="button"
                className="sc-modal-button"
                onClick={handleSc}
                disabled={readValue(attributes, "理智") < 1}
              >
                SC
              </button>
            </div>
          </div>
        </div>
      )}

      {!isGm &&
        cmdRequest &&
        (!cmdRequest.targetPid || cmdRequest.targetPid === playerId) && (
          <div className="modal-backdrop">
            <div className="modal-card sc-modal">
              <div className="modal-head">
                <span>指令</span>
              </div>
              <div className="modal-body sc-modal-body">
                <div className="cmd-modal-text">{cmdRequest.command}</div>
                <button
                  type="button"
                  className="sc-modal-button"
                  onClick={() => {
                    if (allowCommandSend()) {
                      onSend({ t: "command", text: cmdRequest.command });
                    }
                    onCmdDone();
                  }}
                >
                  执行
                </button>
              </div>
            </div>
          </div>
        )}

      {detailOpen && target && (
        <CharacterDetailModal
          target={target}
          role={role}
          onClose={() => setDetailOpen(false)}
        />
      )}

      {editor && (
        <CharacterEditor
          character={editor.character}
          characters={characters}
          onClose={() => setEditor(null)}
          onSave={saveCharacter}
        />
      )}
    </aside>
  );
}
