import { useCallback, useEffect, useRef, useState } from "react";

import { browserAudioVolume } from "./volume";
import type { StageAudio, StageAudioTrack } from "../room/types";

export type BgmController = {
  tracks: StageAudioTrack[];
  currentTrackId: string | null;
  currentTrack: StageAudioTrack | null;
  playing: boolean;
  loop: boolean;
  volume: number;
  selectTrack: (id: string) => void;
  togglePlay: () => void;
  stop: () => void;
  toggleLoop: () => void;
  setVolume: (value: number) => void;
};

const EMPTY_TRACKS: StageAudioTrack[] = [];

// BGM 播放状态挂在常驻的侧栏组件上，切换标签页不中断播放
export function useBgmPlayer(
  audio: StageAudio | undefined,
  resolveAssetUrl: (hash: string) => string,
  notify: (message: string) => void,
): BgmController {
  const tracks = audio?.tracks ?? EMPTY_TRACKS;
  const hasTracks = tracks.length > 0;
  const [currentTrackId, setCurrentTrackId] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(audio?.loop ?? true);
  const [volume, setVolumeState] = useState(() =>
    browserAudioVolume(audio?.volume),
  );
  const elRef = useRef<HTMLAudioElement | null>(null);
  const hadTracksRef = useRef(false);
  const tracksRef = useRef(tracks);
  const currentIdRef = useRef(currentTrackId);
  const resolveRef = useRef(resolveAssetUrl);
  const notifyRef = useRef(notify);
  tracksRef.current = tracks;
  currentIdRef.current = currentTrackId;
  resolveRef.current = resolveAssetUrl;
  notifyRef.current = notify;

  useEffect(() => {
    if (!hasTracks) {
      setCurrentTrackId(null);
      return;
    }
    setCurrentTrackId((prev) => {
      if (prev && tracks.some((track) => track.id === prev)) return prev;
      if (
        audio?.currentTrackId &&
        tracks.some((track) => track.id === audio.currentTrackId)
      ) {
        return audio.currentTrackId;
      }
      return tracks[0].id;
    });
  }, [tracks, hasTracks, audio?.currentTrackId]);

  useEffect(() => {
    if (hasTracks && !hadTracksRef.current) {
      const nextVolume = browserAudioVolume(audio?.volume);
      setLoop(audio?.loop ?? true);
      setVolumeState(nextVolume);
      if (elRef.current) elRef.current.volume = nextVolume;
    }
    hadTracksRef.current = hasTracks;
  }, [hasTracks, audio?.loop, audio?.volume]);

  useEffect(() => {
    const el = new Audio();
    el.preload = "auto";
    el.loop = loop;
    el.volume = volume;
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onEnded = () => {
      if (!el.loop) {
        setPlaying(false);
      }
    };
    el.addEventListener("play", onPlay);
    el.addEventListener("pause", onPause);
    el.addEventListener("ended", onEnded);
    elRef.current = el;
    return () => {
      el.pause();
      delete el.dataset.cueboardSrc;
      el.removeAttribute("src");
      el.load();
      el.removeEventListener("play", onPlay);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("ended", onEnded);
      elRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (elRef.current) elRef.current.loop = loop;
  }, [loop]);

  useEffect(() => {
    if (elRef.current) elRef.current.volume = volume;
  }, [volume]);

  const currentTrack =
    tracks.find((track) => track.id === currentTrackId) ?? null;
  const currentUrl = currentTrack?.assetHash
    ? resolveAssetUrl(currentTrack.assetHash)
    : "";

  useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    if (!currentUrl) {
      if (el.dataset.cueboardSrc) {
        el.pause();
        delete el.dataset.cueboardSrc;
        el.removeAttribute("src");
        el.load();
      }
      return;
    }
    if (el.dataset.cueboardSrc === currentUrl) return;
    el.dataset.cueboardSrc = currentUrl;
    el.src = currentUrl;
    el.load();
  }, [currentUrl]);

  const playCurrent = useCallback(() => {
    const el = elRef.current;
    if (!el) return;
    const track = tracksRef.current.find(
      (item) => item.id === currentIdRef.current,
    );
    if (!track) {
      notifyRef.current("请选择 BGM 曲目");
      return;
    }
    if (!track.assetHash) {
      notifyRef.current("当前 BGM 缺少音频文件");
      return;
    }
    const url = resolveRef.current(track.assetHash);
    if (el.dataset.cueboardSrc !== url) {
      el.dataset.cueboardSrc = url;
      el.src = url;
      el.load();
    }
    const result = el.play();
    if (result && typeof result.catch === "function") {
      result.catch(() => {
        setPlaying(false);
        notifyRef.current("BGM 播放失败");
      });
    }
  }, []);

  const selectTrack = useCallback((id: string) => {
    const track = tracksRef.current.find((item) => item.id === id);
    if (!track) return;
    if (!track.assetHash) {
      notifyRef.current("该 BGM 缺少音频文件");
      return;
    }
    const el = elRef.current;
    const wasCurrent = currentIdRef.current === id;
    currentIdRef.current = id;
    setCurrentTrackId(id);
    if (!el) return;
    const url = resolveRef.current(track.assetHash);
    if (el.dataset.cueboardSrc !== url) {
      el.dataset.cueboardSrc = url;
      el.src = url;
      el.load();
    } else if (wasCurrent) {
      el.currentTime = 0;
    }
    const result = el.play();
    if (result && typeof result.catch === "function") {
      result.catch(() => {
        setPlaying(false);
        notifyRef.current("BGM 播放失败");
      });
    }
  }, []);

  const togglePlay = useCallback(() => {
    const el = elRef.current;
    if (!el) return;
    if (!el.paused) {
      el.pause();
      return;
    }
    playCurrent();
  }, [playCurrent]);

  const stop = useCallback(() => {
    const el = elRef.current;
    if (!el) return;
    el.pause();
    el.currentTime = 0;
  }, []);

  const toggleLoop = useCallback(() => {
    setLoop((prev) => !prev);
  }, []);

  const setVolume = useCallback((value: number) => {
    const next = Math.min(1, Math.max(0, value));
    setVolumeState(next);
    if (elRef.current) elRef.current.volume = next;
  }, []);

  return {
    tracks,
    currentTrackId,
    currentTrack,
    playing,
    loop,
    volume,
    selectTrack,
    togglePlay,
    stop,
    toggleLoop,
    setVolume,
  };
}
