import { useEffect, useState } from "react";

import {
  getLoadedAssetBytes,
  subscribeLoadedAssetBytes,
} from "../assets/resourceTracker";
import type { Player } from "../room/types";

type Props = {
  status: "connecting" | "open" | "closed";
  players: Player[];
  role: "gm" | "player" | null;
  roomId: string;
  server: string;
  /** 主持人端由 App 缓存并通过 storage:changed 事件刷新，打开面板不再重复请求 */
  storageBytes?: number | null;
  onClose: () => void;
};

const STATUS_TEXT: Record<Props["status"], string> = {
  connecting: "连接中",
  open: "已连接",
  closed: "重连中",
};

function latencyTone(value?: number | null): string {
  if (typeof value !== "number") return "unknown";
  if (value <= 80) return "good";
  if (value <= 200) return "fair";
  return "poor";
}

function voicePathText(player: Player, soloVoice: boolean): string {
  if (!player.voice) return "--";
  if (player.voicePath === "relay") return "中转";
  if (player.voicePath === "p2p") return "打洞";
  if (player.voicePath === "cloud") return "云端";
  return soloVoice ? "已加入" : "连接中";
}

function voicePathTone(player: Player): string {
  if (!player.voice) return "none";
  if (player.voicePath === "relay") return "relay";
  if (player.voicePath === "p2p") return "p2p";
  if (player.voicePath === "cloud") return "cloud";
  return "pending";
}

export function StatusModal({
  status,
  players,
  role,
  roomId,
  storageBytes = null,
  onClose,
}: Props) {
  const [exporting, setExporting] = useState(false);
  const [exportMsg, setExportMsg] = useState("");
  const [loadedBytes, setLoadedBytes] = useState<number | null>(null);
  const displayBytes = role === "gm" ? storageBytes : loadedBytes;
  const canExportLogs =
    typeof window !== "undefined" &&
    typeof window.cueboardDesktop?.logs?.export === "function";
  const voiceMemberCount = players.filter((player) => player.voice).length;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (role === "player") {
      setLoadedBytes(getLoadedAssetBytes());
      return subscribeLoadedAssetBytes((bytes) => setLoadedBytes(bytes));
    }
    setLoadedBytes(null);
  }, [role]);

  const exportLogs = async () => {
    if (!canExportLogs || exporting) return;
    setExporting(true);
    setExportMsg("");
    try {
      const result = await window.cueboardDesktop?.logs?.export?.();
      if (result?.ok) {
        setExportMsg(`已导出：${result.path || ""}`);
      } else if (!result?.canceled) {
        setExportMsg(result?.error ? `导出失败：${result.error}` : "导出失败");
      }
    } catch (error) {
      setExportMsg(
        `导出失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card status-modal"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <span>状态</span>
          <button type="button" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="modal-body">
          <div className="status-summary">
            <span className={`dot ${status}`} />
            <span>{STATUS_TEXT[status]}</span>
            {role && (
              <span className="status-meta">
                {role === "gm" ? "主持" : "玩家"}
              </span>
            )}
            <span className="status-meta">房间 {roomId}</span>
            {(role === "gm" || role === "player") && (
              <span className="status-meta">
                {role === "gm" ? "全资源" : "已加载"}{" "}
                {displayBytes === null
                  ? "--"
                  : `${(displayBytes / 1024 / 1024).toFixed(1)} M`}
              </span>
            )}
          </div>
          <div className="status-section-label">在线 {players.length}</div>
          <div className="status-list">
            {players.length === 0 && <div className="status-empty">暂无</div>}
            {players.map((player) => (
              <div className="status-row" key={`${player.role}-${player.id}`}>
                <span className={`presence-role ${player.role}`}>
                  {player.role === "gm" ? "主持" : "玩家"}
                </span>
                <span className="status-name">
                  {player.character || player.name}
                </span>
                {player.character && (
                  <span className="status-sub">{player.name}</span>
                )}
                <span
                  className={`status-latency ${latencyTone(player.latency)}`}
                >
                  {typeof player.latency === "number"
                    ? `${player.latency} ms`
                    : "--"}
                </span>
                <span className={`status-path ${voicePathTone(player)}`}>
                  {voicePathText(player, voiceMemberCount <= 1)}
                </span>
              </div>
            ))}
          </div>
          {canExportLogs && (
            <>
              <div className="status-section-label">诊断</div>
              <div className="status-log-tools">
                <button
                  type="button"
                  className="status-log-export"
                  onClick={exportLogs}
                  disabled={exporting}
                >
                  {exporting ? "导出中..." : "导出日志"}
                </button>
                {exportMsg && (
                  <span className="status-log-hint">{exportMsg}</span>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
