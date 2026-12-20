import { useRef, type ChangeEvent } from "react";

import type { BgmController } from "../audio/useBgmPlayer";
import type { Stage, StageAudioTrack } from "../room/types";

type FileTask = { mode: "add" } | { mode: "relink"; trackId: string };

type Props = {
  stage: Stage;
  player: BgmController;
  onStageUpdate: (stage: Stage) => void;
  onUploadAudio: (file: File) => Promise<{ assetHash: string }>;
  onNotify: (message: string) => void;
};

function nextTrackId(tracks: StageAudioTrack[]): string {
  const used = new Set<number>();
  for (const track of tracks) {
    if (track.id.startsWith("track_")) {
      const value = Number(track.id.slice("track_".length));
      if (Number.isInteger(value) && value > 0) used.add(value);
    }
  }
  let next = 1;
  while (used.has(next)) next += 1;
  return `track_${next}`;
}

export function BgmPanel({
  stage,
  player,
  onStageUpdate,
  onUploadAudio,
  onNotify,
}: Props) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileTaskRef = useRef<FileTask | null>(null);
  const stageRef = useRef(stage);
  stageRef.current = stage;
  const currentTags = player.currentTrack?.tags?.join(" · ") ?? "";
  const currentPrimary =
    currentTags || player.currentTrack?.name || "未选择曲目";

  const openPicker = (task: FileTask) => {
    fileTaskRef.current = task;
    fileInputRef.current?.click();
  };

  const handleFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    const task = fileTaskRef.current;
    fileTaskRef.current = null;
    if (!files.length || !task) return;
    try {
      if (task.mode === "relink") {
        const file = files[0];
        const { assetHash } = await onUploadAudio(file);
        const latest = stageRef.current;
        const audio = latest.audio ?? { tracks: [] };
        const tracks = audio.tracks.map((track) =>
          track.id === task.trackId
            ? { ...track, asset: file.name, assetHash }
            : track,
        );
        onStageUpdate({ ...latest, audio: { ...audio, tracks } });
        return;
      }
      const latest = stageRef.current;
      const audio = latest.audio ?? { tracks: [] };
      const nextTracks = [...audio.tracks];
      for (const file of files) {
        const { assetHash } = await onUploadAudio(file);
        nextTracks.push({
          id: nextTrackId(nextTracks),
          name: file.name.replace(/\.[^.]+$/, ""),
          asset: file.name,
          assetHash,
        });
      }
      onStageUpdate({
        ...latest,
        audio: {
          ...audio,
          tracks: nextTracks,
          currentTrackId:
            audio.currentTrackId ?? nextTracks[0]?.id ?? null,
        },
      });
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "音频上传失败");
    }
  };

  return (
    <div className="bgm-panel">
      <input
        ref={fileInputRef}
        className="bgm-file"
        type="file"
        accept="audio/*"
        multiple
        onChange={handleFiles}
      />
      <div className="bgm-current">
        <div className="bgm-title" title={currentPrimary}>
          {currentPrimary}
        </div>
        {player.currentTrack?.tags?.length ? (
          <div className="bgm-tags" title={player.currentTrack.name}>
            {player.currentTrack.name}
          </div>
        ) : null}
        <div className="bgm-controls">
          <button type="button" onClick={player.togglePlay}>
            {player.playing ? "暂停" : "播放"}
          </button>
          <button type="button" onClick={player.stop}>
            停止
          </button>
          <button
            type="button"
            className={player.loop ? "on" : ""}
            onClick={player.toggleLoop}
          >
            循环
          </button>
        </div>
        <div className="bgm-volume">
          <span>音量 {Math.round(player.volume * 100)}%</span>
          <input
            type="range"
            min="0"
            max="1"
            step="0.01"
            value={player.volume}
            onChange={(event) => player.setVolume(Number(event.target.value))}
          />
        </div>
      </div>
      <div className="bgm-list-head">
        <span>曲目 {player.tracks.length}</span>
        <button type="button" onClick={() => openPicker({ mode: "add" })}>
          导入音乐
        </button>
      </div>
      <div className="bgm-list">
        {player.tracks.length === 0 ? (
          <div className="dice-hint dice-layers-empty">暂无 BGM</div>
        ) : (
          player.tracks.map((track) => {
            const isCurrent = track.id === player.currentTrackId;
            const tagsText = track.tags?.join(" · ") ?? "";
            const primary = tagsText || track.name;
            return (
              <div
                key={track.id}
                className={`bgm-track${isCurrent ? " is-current" : ""}`}
                onClick={() => player.selectTrack(track.id)}
              >
                <span className="bgm-track__primary" title={primary}>
                  {primary}
                </span>
                {tagsText ? (
                  <span className="bgm-track__secondary" title={track.name}>
                    {track.name}
                  </span>
                ) : null}
                {!track.assetHash && !track.synced && (
                  <button
                    type="button"
                    className="layer-row__flag is-missing"
                    title="选择音频文件"
                    onClick={(event) => {
                      event.stopPropagation();
                      openPicker({ mode: "relink", trackId: track.id });
                    }}
                  >
                    缺
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
