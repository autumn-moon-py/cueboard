import { useCallback, useEffect, useRef, useState } from "react";

import { ASSET_POLICY } from "../assets/policy";
import { recordLoadedAsset } from "../assets/resourceTracker";
import { browserAudioVolume } from "./volume";
import type { ServerMessage, SyncedAudioState } from "../room/types";

const CACHE_NAME = "cueboard-audio-v1";
const CACHE_LIMIT = 64;
const MAX_CACHE_BYTES = 24 * 1024 * 1024;
const DRIFT_THRESHOLD_SECONDS = 0.6;
const LOOP_TICK_MS = 80;
// 与 gm_hub 播放器一致：掷骰短暂压低、切歌淡入淡出、每 45 分钟安静间歇
const DUCK_GAIN = 0.5;
const DUCK_DOWN_MS = 150;
const DUCK_HOLD_MS = 2000;
const DUCK_UP_MS = 600;
const TRACK_FADE_MS = 3000;
const REST_INTERVAL_MS = 45 * 60 * 1000;
const REST_FADE_OUT_MS = 8000;
const REST_SILENCE_MS = 25000;
const REST_FADE_IN_MS = 8000;

const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms);
  });

const memoryUrls = new Map<string, string>();
const urlInflight = new Map<string, Promise<string>>();
const inflight = new Map<string, Promise<Blob>>();
const cacheWrites = new Map<string, Promise<void>>();

async function fetchAudioBlob(sourceUrl: string): Promise<Blob> {
  const response = await fetch(sourceUrl);
  if (!response.ok) {
    throw new Error(`音频加载失败(${response.status})`);
  }
  return await response.blob();
}

async function storeBlobInCache(cacheKey: string, blob: Blob): Promise<void> {
  if (
    typeof caches === "undefined" ||
    blob.size <= 0 ||
    blob.size > MAX_CACHE_BYTES
  ) {
    return;
  }
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(
      cacheKey,
      new Response(blob, {
        headers: { "content-type": blob.type || "audio/mpeg" },
      }),
    );
    const keys = await cache.keys();
    const overflow = keys.length - CACHE_LIMIT;
    for (let i = 0; i < overflow; i += 1) {
      await cache.delete(keys[i]).catch(() => {});
    }
  } catch {
    // 缓存写入失败时不影响本次播放
  }
}

// 同一首音频的下载合并：优先命中 Cache Storage，未命中才走网络并后台落盘
async function readCachedBlob(
  cacheKey: string,
  sourceUrl: string,
): Promise<Blob | null> {
  if (typeof caches === "undefined") return null;
  try {
    const cache = await caches.open(CACHE_NAME);
    const hit = await cache.match(cacheKey);
    if (!hit) return null;
    const blob = await hit.blob();
    recordLoadedAsset(sourceUrl, blob.size);
    return blob;
  } catch {
    return null;
  }
}

async function ensureCachedBlob(
  cacheKey: string,
  sourceUrl: string,
): Promise<Blob> {
  const cached = await readCachedBlob(cacheKey, sourceUrl);
  if (cached) return cached;
  const pending = inflight.get(cacheKey);
  if (pending) return pending;
  const writing = cacheWrites.get(cacheKey);
  if (writing) {
    await writing.catch(() => {});
    const ready = await readCachedBlob(cacheKey, sourceUrl);
    if (ready) return ready;
  }
  const task = (async () => {
    const blob = await fetchAudioBlob(sourceUrl);
    recordLoadedAsset(sourceUrl, blob.size);
    // 缓存写入放到后台，拿到音频即可起播，不再等整首写入 Cache Storage
    const write = storeBlobInCache(cacheKey, blob);
    cacheWrites.set(cacheKey, write);
    void write.finally(() => {
      if (cacheWrites.get(cacheKey) === write) cacheWrites.delete(cacheKey);
    });
    return blob;
  })().finally(() => {
    inflight.delete(cacheKey);
  });
  inflight.set(cacheKey, task);
  return task;
}

// 先把 R2 音频下载进 Cache Storage 并保留内存 URL，后续同曲目直接复用
async function loadCachedAudioUrl(
  cacheKey: string,
  sourceUrl: string,
): Promise<string> {
  const cached = memoryUrls.get(cacheKey);
  if (cached) return cached;
  const pending = urlInflight.get(cacheKey);
  if (pending) return pending;
  const task = (async () => {
    const blob = await ensureCachedBlob(cacheKey, sourceUrl);
    const existing = memoryUrls.get(cacheKey);
    if (existing) return existing;
    const url = URL.createObjectURL(blob);
    memoryUrls.set(cacheKey, url);
    return url;
  })().finally(() => {
    urlInflight.delete(cacheKey);
  });
  urlInflight.set(cacheKey, task);
  return task;
}

// 后台预下载曲目到 Cache Storage，但不长期占用内存 URL
async function prefetchAudioToCache(
  cacheKey: string,
  sourceUrl: string,
): Promise<void> {
  if (memoryUrls.has(cacheKey)) return;
  await ensureCachedBlob(cacheKey, sourceUrl);
}

function waitMetadata(audio: HTMLAudioElement): Promise<void> {
  return new Promise((resolve) => {
    if (audio.readyState >= 1) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      audio.removeEventListener("loadedmetadata", finish);
      audio.removeEventListener("error", finish);
      resolve();
    };
    const timer = window.setTimeout(finish, 6000);
    audio.addEventListener("loadedmetadata", finish);
    audio.addEventListener("error", finish);
  });
}

type Options = {
  role: "gm" | "player" | null;
  roomId: string;
  roomKey: string;
  audioHashes?: string[];
  // 进入房间后在懒加载策略下预先缓存当前选中/默认曲目，避免首次起播等待下载
  warmAudioHash?: string;
  resolveAssetUrl: (hash: string) => string;
};

export type SyncedBgmController = {
  state: SyncedAudioState | null;
  ready: boolean;
  handleServerMessage: (message: ServerMessage) => void;
};

type LoopTiming = {
  startSec: number;
  endSec: number;
  fadeSec: number;
  loopSec: number;
};

// 玩家端按 GM 同步的状态从 R2 缓存并本地播放；主持人端由 gm_hub 本机播放，这里只跟随状态
export function useSyncedBgm({
  role,
  roomId,
  roomKey,
  audioHashes,
  warmAudioHash = "",
  resolveAssetUrl,
}: Options): SyncedBgmController {
  const audioHashesKey = (audioHashes ?? []).join("|");
  const [state, setState] = useState<SyncedAudioState | null>(null);
  const [ready, setReady] = useState(false);

  const roleRef = useRef(role);
  const roomIdRef = useRef(roomId);
  const resolveRef = useRef(resolveAssetUrl);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const standbyRef = useRef<HTMLAudioElement | null>(null);
  const crossfadeRef = useRef<{ startedAt: number; duration: number } | null>(
    null,
  );
  const loopRetryAtRef = useRef(0);
  const stateRef = useRef<SyncedAudioState | null>(null);
  const basePosRef = useRef(0);
  const baseAtRef = useRef(0);
  const loadedHashRef = useRef("");
  const pendingHashRef = useRef("");
  const trackSwitchRef = useRef(false);
  const loadSeqRef = useRef(0);
  const duckAtRef = useRef<number | null>(null);
  const duckGainRef = useRef(1);
  const restEnabledRef = useRef(true);
  const restPlayedMsRef = useRef(0);
  const restLastTickRef = useRef(0);
  const restPhaseAtRef = useRef<number | null>(null);
  const restGainRef = useRef(1);
  const applyRef = useRef<(next: SyncedAudioState) => void>(() => {});

  roleRef.current = role;
  roomIdRef.current = roomId;
  resolveRef.current = resolveAssetUrl;

  const cacheKeyFor = (hash: string) =>
    `${window.location.origin}/__cueboard_audio_cache/${roomIdRef.current}/${hash}`;

  // 与 gm_hub 相同：最终音量 = 用户音量 * 掷骰闪避增益 * 安静间歇增益
  const outputVolumeFor = (current?: SyncedAudioState | null): number => {
    const state = current ?? stateRef.current;
    if (!state) return 0;
    return (
      browserAudioVolume(state.volume) *
      duckGainRef.current *
      restGainRef.current
    );
  };

  function advanceDuckGain(now: number) {
    const at = duckAtRef.current;
    if (at === null) {
      duckGainRef.current = 1;
      return;
    }
    const elapsed = now - at;
    if (elapsed <= 0) {
      duckGainRef.current = 1;
    } else if (elapsed < DUCK_DOWN_MS) {
      duckGainRef.current = 1 - (1 - DUCK_GAIN) * (elapsed / DUCK_DOWN_MS);
    } else if (elapsed < DUCK_DOWN_MS + DUCK_HOLD_MS) {
      duckGainRef.current = DUCK_GAIN;
    } else if (elapsed < DUCK_DOWN_MS + DUCK_HOLD_MS + DUCK_UP_MS) {
      const progress =
        (elapsed - DUCK_DOWN_MS - DUCK_HOLD_MS) / DUCK_UP_MS;
      duckGainRef.current = DUCK_GAIN + (1 - DUCK_GAIN) * progress;
    } else {
      duckAtRef.current = null;
      duckGainRef.current = 1;
    }
  }

  function advanceRestGain(now: number) {
    const last = restLastTickRef.current;
    restLastTickRef.current = now;
    const phaseAt = restPhaseAtRef.current;
    if (phaseAt !== null) {
      const elapsed = now - phaseAt;
      const silenceEnd = REST_FADE_OUT_MS + REST_SILENCE_MS;
      const total = silenceEnd + REST_FADE_IN_MS;
      if (elapsed < REST_FADE_OUT_MS) {
        restGainRef.current = 1 - elapsed / REST_FADE_OUT_MS;
      } else if (elapsed < silenceEnd) {
        restGainRef.current = 0;
      } else if (elapsed < total) {
        restGainRef.current = (elapsed - silenceEnd) / REST_FADE_IN_MS;
      } else {
        restPhaseAtRef.current = null;
        restGainRef.current = 1;
      }
      return;
    }
    const current = stateRef.current;
    if (!current?.playing || !restEnabledRef.current) {
      restGainRef.current = 1;
      return;
    }
    restGainRef.current = 1;
    const delta = last > 0 ? Math.min(Math.max(0, now - last), 500) : 0;
    restPlayedMsRef.current += delta;
    if (restPlayedMsRef.current >= REST_INTERVAL_MS) {
      restPlayedMsRef.current = 0;
      restPhaseAtRef.current = now;
    }
  }

  // 与 gm_hub 一致：按 BPM 取 4 拍（240/BPM）作为接缝交叉淡化时长，限制 0.8~6 秒且不超过段落 40%
  const loopTimingFor = (
    current: SyncedAudioState,
    audio: HTMLAudioElement,
  ): LoopTiming | null => {
    const duration =
      Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    if (duration <= 0) return null;
    const rawStart = Number(current.loopStartMs ?? 0);
    const rawEnd = Number(current.loopEndMs ?? 0);
    let startSec =
      Number.isFinite(rawStart) && rawStart > 0 ? rawStart / 1000 : 0;
    let endSec =
      Number.isFinite(rawEnd) && rawEnd > rawStart
        ? Math.min(rawEnd / 1000, duration)
        : duration;
    if (endSec <= startSec + 0.1) {
      startSec = 0;
      endSec = duration;
    }
    const loopSec = endSec - startSec;
    const bpm = Number(current.bpm);
    let fadeSec = Number.isFinite(bpm) && bpm > 0 ? 240 / bpm : 2.4;
    fadeSec = Math.min(6, Math.max(0.8, fadeSec));
    const maxFadeSec = loopSec * 0.4;
    if (maxFadeSec > 0.2 && fadeSec > maxFadeSec) fadeSec = maxFadeSec;
    return { startSec, endSec, fadeSec, loopSec };
  };

  function stopAudioElement(element: HTMLAudioElement | null): void {
    if (!element) return;
    try {
      element.pause();
    } catch {
      // 忽略
    }
    delete element.dataset.cueboardHash;
    element.removeAttribute("src");
    try {
      element.load();
    } catch {
      // 忽略
    }
  }

  function cancelCrossfade(applyMaster = true): void {
    crossfadeRef.current = null;
    const standby = standbyRef.current;
    if (standby) {
      try {
        standby.pause();
        standby.volume = 0;
      } catch {
        // 忽略
      }
    }
    const active = audioRef.current;
    if (active && applyMaster) {
      try {
        active.volume = outputVolumeFor();
      } catch {
        // 忽略
      }
    }
  }

  const expectedSeconds = (current: SyncedAudioState): number => {
    const audio = audioRef.current;
    const elapsed = Math.max(0, (performance.now() - baseAtRef.current) / 1000);
    const raw = basePosRef.current / 1000 + elapsed;
    const duration =
      audio && Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : 0;
    if (duration > 0 && audio) {
      const timing = loopTimingFor(current, audio);
      if (timing && timing.loopSec > 0.2) {
        // 与 gm_hub 一致：起播或循环时从可听区间起点开始
        if (raw <= timing.startSec) return timing.startSec;
        if (current.loop) {
          const offset =
            (((raw - timing.startSec) % timing.loopSec) + timing.loopSec) %
            timing.loopSec;
          return timing.startSec + offset;
        }
      }
      if (current.loop && !timing) {
        return ((raw % duration) + duration) % duration;
      }
    }
    if (duration > 0 && raw > duration) return duration;
    return Math.max(0, raw);
  };

  async function applyAudioState(next: SyncedAudioState) {
    stateRef.current = next;
    setState(next);
    const restEnabled = next.restEnabled !== false;
    restEnabledRef.current = restEnabled;
    if (!restEnabled) {
      restPhaseAtRef.current = null;
      restGainRef.current = 1;
    }
    if (!next.playing) {
      // 与 gm_hub 一致：暂停/停止时立即恢复原始增益，清掉闪避与安静间歇
      duckAtRef.current = null;
      duckGainRef.current = 1;
      restPhaseAtRef.current = null;
      restGainRef.current = 1;
    } else if (
      restEnabled &&
      restPhaseAtRef.current === null &&
      typeof next.restPlayedMs === "number" &&
      Number.isFinite(next.restPlayedMs)
    ) {
      restPlayedMsRef.current = next.restPlayedMs;
    }
    if (roleRef.current !== "player") {
      if (roleRef.current === "gm") setReady(true);
      return;
    }
    const audio = audioRef.current;
    if (!audio) {
      setReady(true);
      return;
    }
    // 接缝交叉淡化进行中时，同曲仍在播放的状态只更新元数据，避免打断循环过渡
    if (
      crossfadeRef.current &&
      loadedHashRef.current === next.assetHash &&
      next.playing &&
      next.loop
    ) {
      setReady(true);
      return;
    }
    if (
      trackSwitchRef.current &&
      loadedHashRef.current === next.assetHash &&
      next.playing
    ) {
      setReady(true);
      return;
    }
    if (crossfadeRef.current) cancelCrossfade();
    basePosRef.current = next.positionMs;
    baseAtRef.current = performance.now();

    // 仅 eager 策略静默预取队列里的后续曲目；懒加载只在真正切歌时按需下载
    if (ASSET_POLICY === "eager" && Array.isArray(next.preload)) {
      for (const item of next.preload) {
        if (!item || typeof item.assetHash !== "string") continue;
        const hash = item.assetHash;
        if (!hash || hash === next.assetHash) continue;
        const url = resolveRef.current(hash);
        if (url) {
          void loadCachedAudioUrl(cacheKeyFor(hash), url).catch(() => {});
        }
      }
    }

    if (!next.trackId || !next.assetHash) {
      loadSeqRef.current += 1;
      pendingHashRef.current = "";
      trackSwitchRef.current = false;
      loadedHashRef.current = "";
      cancelCrossfade(false);
      stopAudioElement(audio);
      stopAudioElement(standbyRef.current);
      setReady(true);
      return;
    }

    if (loadedHashRef.current === next.assetHash) {
      setReady(true);
      const standby = standbyRef.current;
      audio.loop = false;
      audio.volume = outputVolumeFor(next);
      if (standby && !crossfadeRef.current) standby.volume = 0;
      if (!next.playing) {
        cancelCrossfade();
        if (!audio.paused) audio.pause();
        if (standby && !standby.paused) standby.pause();
        const target = Math.max(0, next.positionMs / 1000);
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          try {
            audio.currentTime = Math.min(
              target,
              Math.max(0, audio.duration - 0.05),
            );
          } catch {
            // 忽略无效进度
          }
        }
        return;
      }
      const expected = expectedSeconds(next);
      if (audio.paused) {
        try {
          const limit =
            Number.isFinite(audio.duration) && audio.duration > 0
              ? Math.max(0, audio.duration - 0.05)
              : expected;
          audio.currentTime = Math.min(expected, limit);
        } catch {
          // 忽略无效进度
        }
        try {
          await audio.play();
        } catch {
          // 等待用户手势恢复
        }
      } else if (
        !crossfadeRef.current &&
        Math.abs(audio.currentTime - expected) > DRIFT_THRESHOLD_SECONDS
      ) {
        try {
          audio.currentTime = Math.max(
            0,
            Math.min(
              expected,
              Number.isFinite(audio.duration) && audio.duration > 0
                ? audio.duration - 0.05
                : expected,
            ),
          );
        } catch {
          // 忽略无效进度
        }
      }
      return;
    }

    if (pendingHashRef.current === next.assetHash) {
      // 同一首新曲正在加载或淡入淡出，避免重复触发
      return;
    }
    const seq = ++loadSeqRef.current;
    const hash = next.assetHash;
    const sourceUrl = resolveRef.current(hash);
    if (!sourceUrl) {
      setReady(true);
      return;
    }
    pendingHashRef.current = hash;
    // 切歌前结束可能正在进行的旧曲接缝过渡，旧曲继续正常播放直到新曲就绪
    cancelCrossfade();
    let objectUrl = "";
    try {
      // 新曲目下载期间保持旧 BGM 继续播放，加载完成后再切换
      objectUrl = await loadCachedAudioUrl(cacheKeyFor(hash), sourceUrl);
    } catch {
      if (pendingHashRef.current === hash) pendingHashRef.current = "";
      if (seq === loadSeqRef.current) setReady(true);
      return;
    }
    if (seq !== loadSeqRef.current) {
      if (pendingHashRef.current === hash) pendingHashRef.current = "";
      return;
    }
    const latest = stateRef.current ?? next;
    if (!latest.trackId || latest.assetHash !== hash) {
      if (pendingHashRef.current === hash) pendingHashRef.current = "";
      return;
    }
    const active = audioRef.current;
    const nextAudio = standbyRef.current;
    if (!active || !nextAudio) {
      if (pendingHashRef.current === hash) pendingHashRef.current = "";
      return;
    }
    const hadOldPlaying =
      Boolean(loadedHashRef.current) &&
      loadedHashRef.current !== hash &&
      !active.paused;
    // 新曲先加载到备用播放器，旧曲继续播放直到淡出完成
    try {
      nextAudio.pause();
      nextAudio.src = objectUrl;
      nextAudio.dataset.cueboardHash = hash;
      nextAudio.loop = false;
      nextAudio.volume = 0;
      nextAudio.load();
    } catch {
      // 忽略加载异常
    }
    await waitMetadata(nextAudio);
    if (seq !== loadSeqRef.current) {
      if (pendingHashRef.current === hash) pendingHashRef.current = "";
      return;
    }
    const current = stateRef.current ?? latest;
    if (!current.trackId || current.assetHash !== hash) {
      if (pendingHashRef.current === hash) pendingHashRef.current = "";
      return;
    }
    if (hadOldPlaying) {
      // 参考 gm_hub 切歌：旧曲 3 秒线性淡出后再切到新曲
      trackSwitchRef.current = true;
      const fadeStart = performance.now();
      while (true) {
        if (
          seq !== loadSeqRef.current ||
          stateRef.current?.assetHash !== hash
        ) {
          trackSwitchRef.current = false;
          if (pendingHashRef.current === hash) pendingHashRef.current = "";
          try {
            active.volume = outputVolumeFor();
          } catch {
            // 忽略
          }
          return;
        }
        const live = stateRef.current ?? current;
        if (!live.playing) {
          try {
            active.pause();
          } catch {
            // 忽略
          }
          break;
        }
        const progress = Math.min(
          1,
          (performance.now() - fadeStart) / TRACK_FADE_MS,
        );
        try {
          active.volume = outputVolumeFor(live) * (1 - progress);
        } catch {
          // 忽略
        }
        if (progress >= 1) break;
        await delay(40);
      }
    }
    try {
      active.pause();
    } catch {
      // 忽略
    }
    // 交换主备播放器：nextAudio 成为新主播放器，旧主播放器复用为循环备用源
    audioRef.current = nextAudio;
    standbyRef.current = active;
    loadedHashRef.current = hash;
    pendingHashRef.current = "";
    stopAudioElement(active);
    try {
      active.src = objectUrl;
      active.dataset.cueboardHash = hash;
      active.loop = false;
      active.volume = 0;
      active.load();
    } catch {
      // 忽略
    }
    nextAudio.loop = false;
    nextAudio.volume = 0;
    setReady(true);
    const finalState = stateRef.current ?? current;
    if (!finalState.playing) {
      try {
        const start = expectedSeconds(finalState);
        nextAudio.currentTime = Math.max(0, start);
      } catch {
        // 忽略无效进度
      }
      trackSwitchRef.current = false;
      return;
    }
    const target = expectedSeconds(finalState);
    try {
      const limit =
        Number.isFinite(nextAudio.duration) && nextAudio.duration > 0
          ? Math.max(0, nextAudio.duration - 0.05)
          : target;
      nextAudio.currentTime = Math.min(target, limit);
    } catch {
      // 忽略无效进度
    }
    try {
      await nextAudio.play();
    } catch {
      // 等待用户手势恢复
    }
    if (hadOldPlaying) {
      // 新曲 3 秒线性淡入
      trackSwitchRef.current = true;
      const fadeStart = performance.now();
      while (true) {
        if (
          seq !== loadSeqRef.current ||
          stateRef.current?.assetHash !== hash
        ) {
          break;
        }
        const live = stateRef.current ?? finalState;
        if (!live.playing) {
          try {
            nextAudio.pause();
          } catch {
            // 忽略
          }
          break;
        }
        const progress = Math.min(
          1,
          (performance.now() - fadeStart) / TRACK_FADE_MS,
        );
        try {
          nextAudio.volume = outputVolumeFor(live) * progress;
        } catch {
          // 忽略
        }
        if (progress >= 1) break;
        await delay(40);
      }
      trackSwitchRef.current = false;
      try {
        nextAudio.volume = outputVolumeFor();
      } catch {
        // 忽略
      }
    } else {
      try {
        nextAudio.volume = outputVolumeFor(finalState);
      } catch {
        // 忽略
      }
    }
  }

  applyRef.current = (next) => {
    void applyAudioState(next);
  };

  useEffect(() => {
    const createElement = () => {
      const audio = new Audio();
      audio.preload = "auto";
      audio.setAttribute("playsinline", "");
      audio.style.display = "none";
      audio.dataset.cueboardBgm = "1";
      // 循环由双播放器在节拍点交叉淡化实现，不启用原生整曲循环
      audio.loop = false;
      document.body.appendChild(audio);
      return audio;
    };
    const active = createElement();
    const standby = createElement();
    standby.volume = 0;
    audioRef.current = active;
    standbyRef.current = standby;
    return () => {
      cancelCrossfade(false);
      stopAudioElement(active);
      stopAudioElement(standby);
      active.remove();
      standby.remove();
      audioRef.current = null;
      standbyRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    cancelCrossfade(false);
    stopAudioElement(audioRef.current);
    stopAudioElement(standbyRef.current);
    loopRetryAtRef.current = 0;
    loadSeqRef.current += 1;
    loadedHashRef.current = "";
    pendingHashRef.current = "";
    trackSwitchRef.current = false;
    duckAtRef.current = null;
    duckGainRef.current = 1;
    restEnabledRef.current = true;
    restPlayedMsRef.current = 0;
    restLastTickRef.current = 0;
    restPhaseAtRef.current = null;
    restGainRef.current = 1;
    stateRef.current = null;
    setState(null);
    setReady(false);
    return () => {
      audioRef.current?.pause();
      standbyRef.current?.pause();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomKey]);

  // 房间欢迎与音频状态可能在同一批消息到达，角色确定后再补一次播放
  useEffect(() => {
    if (role === "gm") {
      setReady(true);
      return;
    }
    if (role === "player" && stateRef.current) {
      applyRef.current(stateRef.current);
    }
  }, [role]);

  // 没有 BGM 状态消息时兜底，避免加载页被 BGM 就绪条件一直卡住
  useEffect(() => {
    if (role !== "player") return;
    if (!state) {
      const timer = window.setTimeout(() => setReady(true), 5000);
      return () => window.clearTimeout(timer);
    }
    return;
  }, [role, roomKey, state]);

  // 懒加载策略下只预热当前选中/默认曲目，其他曲目仍按需加载
  useEffect(() => {
    if (ASSET_POLICY !== "lazy") return;
    if (role !== "player" || !warmAudioHash) return;
    if (
      loadedHashRef.current === warmAudioHash ||
      pendingHashRef.current === warmAudioHash
    ) {
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled || roleRef.current !== "player") return;
      if (
        loadedHashRef.current === warmAudioHash ||
        pendingHashRef.current === warmAudioHash
      ) {
        return;
      }
      const current = stateRef.current;
      // 正在播放其他曲目时不抢占带宽，交给切歌逻辑处理
      if (current?.playing && current.assetHash !== warmAudioHash) return;
      const url = resolveRef.current(warmAudioHash);
      if (!url) return;
      // 预热时保留内存 URL，起播时可直接复用，避免再次读取缓存
      void loadCachedAudioUrl(cacheKeyFor(warmAudioHash), url).catch(
        () => {},
      );
    }, 500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [role, roomKey, warmAudioHash]);

  // 仅 eager 策略：进入房间后后台把全部 BGM 顺序缓存到 Cache Storage
  useEffect(() => {
    if (ASSET_POLICY !== "eager") return;
    if (role !== "player") return;
    const list = (audioHashes ?? []).filter(Boolean);
    if (!list.length) return;
    let cancelled = false;
    void (async () => {
      for (const hash of list) {
        if (cancelled || roleRef.current !== "player") return;
        const url = resolveRef.current(hash);
        if (!url) continue;
        try {
          await prefetchAudioToCache(cacheKeyFor(hash), url);
        } catch {
          // 单曲预热失败不影响其他曲目
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioHashesKey, role]);

  useEffect(() => {
    if (!state?.playing || role !== "player") return;
    const timer = window.setInterval(() => {
      const audio = audioRef.current;
      const current = stateRef.current;
      if (!audio || !current || !current.playing) return;
      if (loadedHashRef.current !== current.assetHash) return;
      // 接缝交叉淡化与切歌过渡期间由各自调度接管进度
      if (crossfadeRef.current || trackSwitchRef.current || audio.ended) {
        return;
      }
      if (audio.paused) return;
      if (!(Number.isFinite(audio.duration) && audio.duration > 0)) return;
      const expected = expectedSeconds(current);
      if (Math.abs(audio.currentTime - expected) > DRIFT_THRESHOLD_SECONDS) {
        try {
          audio.currentTime = Math.max(
            0,
            Math.min(expected, audio.duration - 0.05),
          );
        } catch {
          // 忽略无效进度
        }
      }
    }, 800);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.playing, state?.trackId, role]);

  useEffect(() => {
    if (!state?.playing || role !== "player") return;
    const resume = () => {
      const audio = audioRef.current;
      const current = stateRef.current;
      if (
        audio &&
        current?.playing &&
        loadedHashRef.current === current.assetHash &&
        !crossfadeRef.current &&
        !trackSwitchRef.current &&
        (!audio.ended || current.loop) &&
        audio.paused
      ) {
        const expected = expectedSeconds(current);
        try {
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            audio.currentTime = Math.max(
              0,
              Math.min(expected, audio.duration - 0.05),
            );
          }
        } catch {
          // 忽略无效进度
        }
        void audio.play().catch(() => {});
      }
    };
    window.addEventListener("pointerdown", resume);
    window.addEventListener("keydown", resume);
    return () => {
      window.removeEventListener("pointerdown", resume);
      window.removeEventListener("keydown", resume);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.playing, state?.trackId, role]);

  // 循环接缝调度：参考 gm_hub 双播放器等功率交叉淡化，在主曲接近循环终点前从循环起点淡入备用播放器
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (roleRef.current !== "player") return;
      const now = performance.now();
      advanceDuckGain(now);
      advanceRestGain(now);
      const current = stateRef.current;
      const active = audioRef.current;
      const standby = standbyRef.current;
      if (!current || !active || !standby) return;
      // 切歌过渡与接缝交叉淡化期间由各自调度接管音量，其余时候按组合增益刷新
      if (!trackSwitchRef.current && !crossfadeRef.current) {
        if (loadedHashRef.current === current.assetHash) {
          try {
            active.volume = outputVolumeFor(current);
          } catch {
            // 忽略
          }
          try {
            standby.volume = 0;
          } catch {
            // 忽略
          }
        }
      }
      if (trackSwitchRef.current) return;
      if (!current.playing || !current.loop) return;
      if (loadedHashRef.current !== current.assetHash) return;
      if (!Number.isFinite(active.duration) || active.duration <= 0) return;
      const timing = loopTimingFor(current, active);
      if (!timing) return;
      const master = outputVolumeFor(current);
      const fade = crossfadeRef.current;
      if (fade) {
        const progress = Math.min(
          1,
          Math.max(0, (now - fade.startedAt) / 1000 / fade.duration),
        );
        try {
          // 等功率曲线：两条曲线平方和为 1，接缝处不会出现音量凹陷
          active.volume = master * Math.cos((progress * Math.PI) / 2);
        } catch {
          // 忽略
        }
        try {
          standby.volume = master * Math.sin((progress * Math.PI) / 2);
        } catch {
          // 忽略
        }
        if (progress >= 1) {
          try {
            active.pause();
            active.volume = 0;
            active.currentTime = timing.startSec;
          } catch {
            // 忽略
          }
          audioRef.current = standby;
          standbyRef.current = active;
          crossfadeRef.current = null;
          try {
            audioRef.current.volume = master;
          } catch {
            // 忽略
          }
        }
        return;
      }
      if (active.paused) return;
      if (standby.dataset.cueboardHash !== current.assetHash) return;
      if (standby.readyState < 1) {
        try {
          standby.load();
        } catch {
          // 忽略
        }
        return;
      }
      const remaining = timing.endSec - active.currentTime;
      // 已到结尾但还没交换时兜底立即开始过渡
      const duration = Math.max(0.2, Math.min(10, remaining));
      if (remaining > timing.fadeSec + 0.1 && !active.ended) return;
      if (now - loopRetryAtRef.current < 1500) return;
      try {
        standby.volume = 0;
        standby.currentTime = timing.startSec;
      } catch {
        return;
      }
      const playResult = standby.play();
      crossfadeRef.current = { startedAt: now, duration };
      if (playResult && typeof playResult.catch === "function") {
        playResult.catch(() => {
          loopRetryAtRef.current = performance.now();
          if (crossfadeRef.current) {
            crossfadeRef.current = null;
            try {
              standby.pause();
              standby.volume = 0;
            } catch {
              // 忽略
            }
          }
        });
      }
    }, LOOP_TICK_MS);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleServerMessage = useCallback((message: ServerMessage) => {
    if (message.t === "audio:state") {
      applyRef.current(message);
    } else if (message.t === "roll") {
      // 与 gm_hub 一致：掷骰时短暂压低 BGM 突出语音
      if (roleRef.current !== "player") return;
      if (!stateRef.current?.playing) return;
      duckAtRef.current = performance.now();
    }
  }, []);

  return { state, ready, handleServerMessage };
}
