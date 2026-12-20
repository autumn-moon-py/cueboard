import { useEffect, useState } from "react";

import type { Player, VoicePath } from "../room/types";
import type { VoiceController } from "../voice/useVoice";

type Props = {
  voice: VoiceController;
  players: Player[];
  selfId: string;
  role: "gm" | "player" | null;
  onClose: () => void;
};

function pathLabel(path: VoicePath | undefined, solo = false): string {
  if (path === "relay") return "中转";
  if (path === "p2p") return "打洞";
  if (path === "cloud") return "云端";
  return solo ? "已加入" : "连接中";
}

export function VoiceModal({
  voice,
  players,
  selfId,
  role,
  onClose,
}: Props) {
  const [windowPickerOpen, setWindowPickerOpen] = useState(false);
  const [windowList, setWindowList] = useState<
    Array<{ pid: string; title: string }>
  >([]);
  const [windowListLoading, setWindowListLoading] = useState(false);
  const [windowListError, setWindowListError] = useState("");

  const loadWindows = async () => {
    const listFn = window.cueboardDesktop?.windowAudio?.list;
    if (!listFn) {
      setWindowListError("当前桌面端不支持窗口音频");
      return;
    }
    setWindowListLoading(true);
    setWindowListError("");
    try {
      const result = await listFn();
      if (result?.ok) {
        setWindowList(Array.isArray(result.windows) ? result.windows : []);
      } else {
        setWindowListError(result?.error || "获取窗口列表失败");
      }
    } catch {
      setWindowListError("获取窗口列表失败");
    } finally {
      setWindowListLoading(false);
    }
  };

  useEffect(() => {
    if (windowPickerOpen) void loadWindows();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [windowPickerOpen]);

  useEffect(() => {
    if (!voice.joined) setWindowPickerOpen(false);
  }, [voice.joined]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const members = players.filter((player) => player.voice);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card voice-modal"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <span>语音</span>
          <button type="button" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="modal-body">
          <div className="voice-status">
            <span className={`dot ${voice.joined ? "open" : "closed"}`} />
            <span>{voice.joined ? "已加入语音" : "未加入语音"}</span>
            {voice.joined && (
              <span className="status-meta">
                连接 {voice.peerCount} · 本端{" "}
                {voice.selfPath
                  ? pathLabel(voice.selfPath)
                  : voice.peerCount === 0
                    ? "已加入"
                    : "连接中"}
              </span>
            )}
          </div>

          <div className="voice-platform">
            <span>音频平台</span>
            <span className={`voice-platform-tag ${voice.provider}`}>
              {voice.provider === "agora" ? "声网 Agora" : "Cloudflare"}
            </span>
          </div>

          <div className="voice-actions">
            {voice.joined ? (
              <button
                type="button"
                className="voice-button-main leave"
                onClick={voice.leave}
              >
                离开语音
              </button>
            ) : (
              <button
                type="button"
                className="voice-button-main"
                disabled={voice.joining}
                onClick={voice.join}
              >
                {voice.joining ? "正在加入..." : "加入语音"}
              </button>
            )}
          </div>

          <div className="voice-control">
            <button
              type="button"
              className={voice.micOn ? "on" : ""}
              disabled={!voice.joined || !voice.micSupported}
              onClick={voice.toggleMic}
            >
              {voice.micOn ? "关闭麦克风" : "开启麦克风"}
            </button>
            <div className="voice-meter">
              <span style={{ width: `${Math.round(voice.micLevel * 100)}%` }} />
            </div>
          </div>

          {role === "gm" && (
            <>
              <div className="voice-control">
                <button
                  type="button"
                  className={voice.systemOn ? "on" : ""}
                  disabled={!voice.joined || !voice.systemSupported}
                  onClick={voice.toggleSystem}
                >
                  {voice.systemMode === "window"
                    ? "关闭窗口音频"
                    : voice.systemOn
                      ? "关闭系统声音"
                      : "开启系统声音"}
                </button>
                <div className="voice-meter">
                  <span
                    style={{
                      width: `${Math.round(voice.systemLevel * 100)}%`,
                    }}
                  />
                </div>
              </div>
              <div className="voice-window-row">
                <button
                  type="button"
                  className={windowPickerOpen ? "on" : ""}
                  disabled={!voice.joined || !voice.windowAudioSupported}
                  onClick={() => setWindowPickerOpen((open) => !open)}
                >
                  {windowPickerOpen ? "收起窗口列表" : "选择窗口音频"}
                </button>
              </div>
              {windowPickerOpen && (
                <div className="voice-window-picker">
                  <div className="voice-window-head">
                    <span>选择要分享声音的窗口</span>
                    <button
                      type="button"
                      onClick={() => void loadWindows()}
                      disabled={windowListLoading}
                    >
                      {windowListLoading ? "刷新中" : "刷新"}
                    </button>
                  </div>
                  {windowListError && (
                    <div className="voice-hint">{windowListError}</div>
                  )}
                  <div className="voice-window-list">
                    {windowList.length === 0 && !windowListLoading && (
                      <div className="voice-hint">暂无可用窗口</div>
                    )}
                    {windowList.map((item) => (
                      <button
                        key={item.pid}
                        type="button"
                        className={
                          voice.systemMode === "window" &&
                          voice.systemWindowName === item.title
                            ? "on"
                            : ""
                        }
                        onClick={() => {
                          voice.startWindowAudio(item.pid, item.title);
                          setWindowPickerOpen(false);
                        }}
                      >
                        <span>{item.title}</span>
                        <em>PID {item.pid}</em>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {!voice.windowAudioSupported && (
                <div className="voice-hint">
                  窗口音频需使用新版主持人桌面端
                </div>
              )}
              {!voice.systemSupported && (
                <div className="voice-hint">
                  系统声音共享需使用主持人桌面端
                </div>
              )}
            </>
          )}

          {voice.notice && <div className="voice-notice">{voice.notice}</div>}

          <div className="status-section-label">语音成员 {members.length}</div>
          <div className="status-list">
            {members.length === 0 && (
              <div className="status-empty">暂无</div>
            )}
            {members.map((player) => (
              <div className="status-row" key={`${player.role}-${player.id}`}>
                <span className={`presence-role ${player.role}`}>
                  {player.role === "gm" ? "主持" : "玩家"}
                </span>
                <span className="status-name">
                  {player.character || player.name}
                  {player.id === selfId ? "（我）" : ""}
                </span>
                <span
                  className={`status-path ${player.voicePath ?? "pending"}`}
                >
                  {pathLabel(player.voicePath, members.length <= 1)}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
