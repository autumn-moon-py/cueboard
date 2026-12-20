import { useEffect, useState } from "react";

import { formatElapsed, type RecorderController } from "../recording/useRecorder";
import type { Player } from "../room/types";
import { showToast } from "../ui/toast";

type Props = {
  players: Player[];
  roomId: string;
  playerLink: string;
  storageBytes: number | null;
  recorder: RecorderController;
  onClose: () => void;
};

function formatBytes(bytes?: number | null): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "--";
  return `${(bytes / 1024 / 1024).toFixed(1)} M`;
}

export function HostModal({
  players,
  roomId,
  playerLink,
  storageBytes,
  recorder,
  onClose,
}: Props) {
  const [exporting, setExporting] = useState(false);
  const [exportMsg, setExportMsg] = useState("");
  const canExportLogs =
    typeof window !== "undefined" &&
    typeof window.cueboardDesktop?.logs?.export === "function";
  const playerRows = players.filter((player) => player.role === "player");

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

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

  const copyPlayerLink = async () => {
    if (!playerLink) {
      showToast("未获取到玩家链接", { level: "error" });
      return;
    }
    try {
      await navigator.clipboard.writeText(playerLink);
      showToast("已复制到剪贴板", { level: "success" });
      return;
    } catch {
      // 退回旧式复制
    }
    try {
      const input = document.createElement("textarea");
      input.value = playerLink;
      input.style.position = "fixed";
      input.style.opacity = "0";
      document.body.appendChild(input);
      input.select();
      const ok = document.execCommand("copy");
      input.remove();
      if (ok) {
        showToast("已复制到剪贴板", { level: "success" });
      } else {
        showToast("复制失败，请手动复制", { level: "error" });
      }
    } catch {
      showToast("复制失败，请手动复制", { level: "error" });
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card host-modal"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <span>主持人面板</span>
          <button type="button" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="modal-body">
          <div className="status-summary">
            <span>全资源 {formatBytes(storageBytes)}</span>
            <span className="status-meta">在线 {players.length}</span>
          </div>

          <div className="status-section-label">房间</div>
          <div className="host-room-row">
            <span className="host-room-id">{roomId}</span>
            <button
              type="button"
              className="host-copy-link"
              onClick={() => void copyPlayerLink()}
              disabled={!playerLink}
            >
              复制玩家端链接
            </button>
          </div>
          <div className="host-link-text">{playerLink || "暂无玩家链接"}</div>

          <div className="status-section-label">录制</div>
          {recorder.targetPath && (
            <div className="host-record-path">
              写入文件：{recorder.targetPath}
            </div>
          )}
          <div className="host-record-actions">
            {!recorder.recording ? (
              <button
                type="button"
                className="host-record-start"
                onClick={() => void recorder.start()}
                disabled={!recorder.supported || recorder.processing}
              >
                开始录制
              </button>
            ) : (
              <button
                type="button"
                className="host-record-stop"
                onClick={recorder.stop}
              >
                结束录制（{formatElapsed(recorder.elapsedMs)}）
              </button>
            )}
            {recorder.processing && (
              <span className="host-record-processing">
                {recorder.transcodeProgress !== null
                  ? `正在转码为 MP4（${recorder.transcodeProgress}%）...`
                  : "正在收尾写入录制文件..."}
              </span>
            )}
          </div>
          {recorder.result ? (
            <div
              className={`host-record-result${recorder.error ? " error" : ""}`}
            >
              {recorder.result}
            </div>
          ) : (
            recorder.error && (
              <div className="status-log-hint">{recorder.error}</div>
            )
          )}

          <div className="status-section-label">
            资源清单 · 玩家已缓存体积
          </div>
          <div className="status-list">
            {playerRows.length === 0 && (
              <div className="status-empty">暂无玩家</div>
            )}
            {playerRows.map((player) => (
              <div className="status-row" key={`host-${player.id}`}>
                <span className={`presence-role ${player.role}`}>玩家</span>
                <span className="status-name">
                  {player.character || player.name}
                </span>
                {player.character && (
                  <span className="status-sub">{player.name}</span>
                )}
                <span className="host-cache-bytes">
                  已缓存 {formatBytes(player.cachedBytes)}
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
                  onClick={() => void exportLogs()}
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
