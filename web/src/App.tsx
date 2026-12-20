import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";

import { ASSET_POLICY } from "./assets/policy";
import {
  getLoadedAssetBytes,
  resetLoadedAssetBytes,
  subscribeLoadedAssetBytes,
} from "./assets/resourceTracker";
import { playDiceSound, preloadDiceSound } from "./audio/diceSound";
import { useSyncedBgm } from "./audio/useSyncedBgm";
import { DiceSidebar } from "./components/DiceSidebar";
import { HostModal } from "./components/HostModal";
import { PlayerNameModal } from "./components/PlayerNameModal";
import { StatusModal } from "./components/StatusModal";
import { ToastStack } from "./components/ToastStack";
import { VoiceModal } from "./components/VoiceModal";
import { formatElapsed, useRecorder } from "./recording/useRecorder";
import { RoomClient, type ConnStatus } from "./room/client";
import {
  TwoWaySyncSlot,
  parseSyncSnapshot,
} from "./room/twoWaySync";
import type {
  Character,
  Clue,
  CmdRequest,
  FlowMessage,
  Player,
  Roll,
  RoomView,
  SealEvent,
  ServerMessage,
  Stage,
  WhiteboardAppState,
  WhiteboardElement,
  WhiteboardFile,
  WhiteboardScene,
} from "./room/types";
import {
  guessStageAssetMime,
  prepareStageImage,
  uploadRoomAsset,
} from "./stage/assets";
import { resolveStageAssetUrls } from "./stage/project";
import { StageFlowOverlay } from "./stage/StageFlowOverlay";
import { StageView } from "./stage/StageView";
import {
  usePreloadAssets,
  usePreloadUrls,
  useWarmAssets,
} from "./stage/usePreloadAssets";
import { showToast } from "./ui/toast";
import { useVoice } from "./voice/useVoice";
import type {
  LayerCommand,
  LayerCommandResult,
  LayerPanelAppState,
  LayerSnapshot,
} from "./whiteboard/layers";

const SERVER = (
  import.meta.env.VITE_ROOM_SERVER ?? window.location.origin
).replace(/\/$/, "");

const WHITEBOARD_APP_STATE_KEYS = [
  "viewBackgroundColor",
  "gridSize",
  "gridStep",
  "gridModeEnabled",
  "groupNames",
  "collapsedLayerGroups",
  "emptyLayerGroups",
  "independentGroups",
  "rulerUnitBase",
];

type Target = { roomId: string; token: string; name: string };

function notesStorageKey(roomId: string): string {
  return `cueboard:gm-notes:${roomId}`;
}

function playerNameStorageKey(roomId: string): string {
  return `cueboard:player-name:${roomId}`;
}

function readPlayerName(roomId: string): string {
  try {
    return (localStorage.getItem(playerNameStorageKey(roomId)) ?? "").trim();
  } catch {
    return "";
  }
}

function writePlayerName(roomId: string, name: string): void {
  try {
    localStorage.setItem(playerNameStorageKey(roomId), name);
  } catch {
    // 无法缓存时忽略
  }
}

function readCachedNotes(roomId: string): string {
  try {
    return localStorage.getItem(notesStorageKey(roomId)) ?? "";
  } catch {
    return "";
  }
}

function writeCachedNotes(roomId: string, text: string): void {
  try {
    localStorage.setItem(notesStorageKey(roomId), text);
  } catch {
    // 无法缓存时忽略
  }
}

function readLocation(): Target {
  const params = new URLSearchParams(window.location.search);
  const match = window.location.pathname.match(/^\/r\/([a-z0-9]+)/);
  return {
    roomId: match?.[1] ?? params.get("room") ?? "",
    token: params.get("token") ?? "",
    name: params.get("name") ?? "",
  };
}

const STATUS_TEXT: Record<ConnStatus, string> = {
  connecting: "连接中",
  open: "已连接",
  closed: "重连中",
};

function formatRollFlowText(roll: Roll): string {
  if (roll.source === "seal" || roll.source === "seal-dice") {
    return roll.detail;
  }
  const name = roll.name || "骰点";
  if (roll.detail) {
    const hasTotal =
      typeof roll.total === "number" &&
      roll.detail.includes(String(roll.total));
    const suffix =
      typeof roll.total === "number" && !hasTotal ? `（${roll.total}）` : "";
    return `${name}：${roll.detail}${suffix}`;
  }
  if (roll.expr) {
    return typeof roll.total === "number"
      ? `${name}：${roll.expr} = ${roll.total}`
      : `${name}：${roll.expr}`;
  }
  return `${name}：${roll.detail}`;
}

function pickWhiteboardAppState(raw: unknown): WhiteboardAppState {
  const out: WhiteboardAppState = {};
  if (!raw || typeof raw !== "object") return out;
  const source = raw as Record<string, unknown>;
  for (const key of WHITEBOARD_APP_STATE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      out[key] = source[key];
    }
  }
  return out;
}

function mergeWhiteboardUpdate(
  scene: WhiteboardScene,
  update: {
    rev: number;
    elements: WhiteboardElement[];
    order?: string[];
    appState?: WhiteboardAppState;
    files?: WhiteboardFile[];
  },
): WhiteboardScene {
  const map = new Map(scene.elements.map((item) => [item.id, item]));
  for (const item of update.elements) {
    map.set(item.id, item);
  }
  let elements = [...map.values()];
  if (Array.isArray(update.order)) {
    const used = new Set<string>();
    const ordered: WhiteboardElement[] = [];
    for (const id of update.order) {
      if (typeof id !== "string" || !map.has(id) || used.has(id)) continue;
      ordered.push(map.get(id)!);
      used.add(id);
    }
    for (const item of elements) {
      if (!used.has(item.id)) ordered.push(item);
    }
    elements = ordered;
  }
  const appState = { ...scene.appState, ...(update.appState ?? {}) };
  const fileMap = new Map(scene.files.map((item) => [item.id, item]));
  for (const file of update.files ?? []) {
    fileMap.set(file.id, file);
  }
  return {
    rev: update.rev,
    elements,
    appState,
    files: [...fileMap.values()],
  };
}

async function dataUrlToBytes(dataUrl: string): Promise<Uint8Array> {
  const response = await fetch(dataUrl);
  return new Uint8Array(await response.arrayBuffer());
}

function App() {
  const [target, setTarget] = useState<Target>(readLocation);
  const [status, setStatus] = useState<ConnStatus>("connecting");
  const [stage, setStage] = useState<Stage | null>(null);
  const [players, setPlayers] = useState<Player[]>([]);
  const [role, setRole] = useState<"gm" | "player" | null>(null);
  const [view, setView] = useState<RoomView>("stage");
  const [rolls, setRolls] = useState<Roll[]>([]);
  const [characters, setCharacters] = useState<Character[]>([]);
  const [clues, setClues] = useState<Clue[]>([]);
  const [scRequest, setScRequest] = useState<{
    id: string;
    loss: string;
  } | null>(null);
  const [cmdRequest, setCmdRequest] = useState<CmdRequest | null>(null);
  const [selfCharacter, setSelfCharacter] = useState("");
  const [selfId, setSelfId] = useState("");
  const selfIdRef = useRef("");
  const [selfName, setSelfName] = useState("");
  const [whiteboardNonce, setWhiteboardNonce] = useState(0);
  const [iframeReadyNonce, setIframeReadyNonce] = useState(0);
  const [notesText, setNotesText] = useState("");
  const [statusOpen, setStatusOpen] = useState(false);
  const [hostPanelOpen, setHostPanelOpen] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [playerToken, setPlayerToken] = useState("");
  const [storageBytes, setStorageBytes] = useState<number | null>(null);
  const [stageFullscreen, setStageFullscreen] = useState(false);
  const [pseudoFullscreen, setPseudoFullscreen] = useState(false);
  const [layers, setLayers] = useState<LayerSnapshot | null>(null);
  const [welcomeLoaded, setWelcomeLoaded] = useState(false);
  const [whiteboardExpected, setWhiteboardExpected] = useState(false);
  const [whiteboardReceived, setWhiteboardReceived] = useState(false);
  const [initialWhiteboardFiles, setInitialWhiteboardFiles] = useState<
    WhiteboardFile[]
  >([]);
  const [iframeTimedOut, setIframeTimedOut] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [namePromptOpen, setNamePromptOpen] = useState(false);
  const [namePromptSeed, setNamePromptSeed] = useState("");
  const [namePromptCharacter, setNamePromptCharacter] = useState("");
  const [loadForceFinish, setLoadForceFinish] = useState(false);
  const [loadExiting, setLoadExiting] = useState(false);
  const [loadPercent, setLoadPercent] = useState(0);
  const loadDisplayRef = useRef(0);
  const loadPhaseRef = useRef(0);
  const loadDoneRef = useRef(false);
  const loadExitingRef = useRef(false);
  const [portrait, setPortrait] = useState(() =>
    document.documentElement.classList.contains("is-portrait"),
  );
  const clientRef = useRef<RoomClient | null>(null);
  const welcomeLoadedRef = useRef(false);
  const loadStartedAtRef = useRef(Date.now());
  const stageWrapRef = useRef<HTMLDivElement>(null);
  const orientationLockedRef = useRef(false);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const iframeReadyRef = useRef(false);
  const whiteboardRef = useRef<WhiteboardScene | null>(null);
  const viewportRef = useRef<{ x: number; y: number } | null>(null);
  const layersRef = useRef<LayerSnapshot | null>(null);
  const stageRef = useRef<Stage | null>(null);
  const notesTextRef = useRef("");
  const notesSlotRef = useRef<TwoWaySyncSlot<string> | null>(null);
  const notesInitializedRef = useRef(false);
  const charactersSlotRef = useRef<TwoWaySyncSlot<Character[]> | null>(null);
  const storageFetchSeqRef = useRef(0);
  const storageRefreshTimerRef = useRef<number | null>(null);
  const layerRequestsRef = useRef(
    new Map<
      string,
      {
        resolve: (result: LayerCommandResult) => void;
        reject: (error: Error) => void;
        timer: number;
      }
    >(),
  );
  // 图层重命名等非视觉变化只更新 stage 元数据，保持剧情窗口的视觉输入稳定
  const stageVisualSignature = useMemo(() => {
    if (!stage) return "";
    return JSON.stringify({
      canvas: stage.canvas,
      outputScaleMode: stage.outputScaleMode,
      items: stage.items,
    });
  }, [stage]);
  const stableVisualStageRef = useRef<{
    signature: string;
    stage: Stage | null;
  }>({ signature: "", stage: null });
  const visualStage = useMemo(() => {
    if (!stage) {
      stableVisualStageRef.current = { signature: "", stage: null };
      return null;
    }
    if (stableVisualStageRef.current.signature !== stageVisualSignature) {
      stableVisualStageRef.current = { signature: stageVisualSignature, stage };
    }
    return stableVisualStageRef.current.stage;
  }, [stage, stageVisualSignature]);
  const resolvedStage = useMemo(
    () =>
      visualStage
        ? resolveStageAssetUrls(visualStage, SERVER, target.roomId, target.token)
        : null,
    [visualStage, target.roomId, target.token],
  );
  const stageFlowMessages = useMemo<FlowMessage[]>(() => {
    if (!stage?.flowMessages?.length) return [];
    const rollDetails = new Set(
      rolls.map((roll) => roll.detail).filter(Boolean),
    );
    return stage.flowMessages.filter((item) => !rollDetails.has(item.text));
  }, [rolls, stage?.flowMessages]);
  const flowMessages = useMemo<FlowMessage[]>(() => {
    const fromRolls: FlowMessage[] = rolls.map((roll) => ({
      id: roll.id,
      text: formatRollFlowText(roll),
      colorValue: roll.source === "seal" ? 0xff9be7ff : 0xfffff59d,
    }));
    return [...stageFlowMessages, ...fromRolls].slice(-100);
  }, [rolls, stageFlowMessages]);
  const resolveRoomAssetUrl = useCallback(
    (hash: string) =>
      `${SERVER}/asset/${target.roomId}/${hash}?token=${encodeURIComponent(target.token)}`,
    [target.roomId, target.token],
  );
  const audioTrackHashes = useMemo(() => {
    const unique = new Set<string>();
    for (const track of stage?.audio?.tracks ?? []) {
      if (track && typeof track.assetHash === "string" && track.assetHash) {
        unique.add(track.assetHash);
      }
    }
    return Array.from(unique);
  }, [stage?.audio?.tracks]);
  const warmAudioHash = useMemo(() => {
    const audio = stage?.audio;
    const tracks = Array.isArray(audio?.tracks) ? audio.tracks : [];
    if (!tracks.length) return "";
    const current = audio?.currentTrackId
      ? tracks.find((track) => track.id === audio.currentTrackId)
      : undefined;
    if (current && typeof current.assetHash === "string" && current.assetHash) {
      return current.assetHash;
    }
    const fallback = tracks.find(
      (track) => typeof track.assetHash === "string" && track.assetHash,
    );
    return fallback?.assetHash ?? "";
  }, [stage?.audio]);
  const syncedBgmHandlerRef = useRef<(message: ServerMessage) => void>(
    () => {},
  );
  const syncedBgm = useSyncedBgm({
    role,
    roomId: target.roomId,
    roomKey: `${target.roomId}:${target.token}`,
    audioHashes: audioTrackHashes,
    warmAudioHash,
    resolveAssetUrl: resolveRoomAssetUrl,
  });
  syncedBgmHandlerRef.current = syncedBgm.handleServerMessage;
  const assets = usePreloadAssets(resolvedStage, ASSET_POLICY);
  const whiteboardAssetUrls = useMemo(() => {
    const unique = new Set<string>();
    for (const file of initialWhiteboardFiles) {
      if (file?.hash) {
        unique.add(
          `${SERVER}/asset/${target.roomId}/${file.hash}?token=${encodeURIComponent(target.token)}`,
        );
      }
    }
    return Array.from(unique);
  }, [initialWhiteboardFiles, target.roomId, target.token]);
  const whiteboardAssets = usePreloadUrls(
    ASSET_POLICY === "eager" ? whiteboardAssetUrls : [],
  );
  const stageImageUrls = useMemo(() => {
    const unique = new Set<string>();
    for (const item of resolvedStage?.items ?? []) {
      if (item.type === "image" && item.assetUrl) {
        unique.add(item.assetUrl);
      }
    }
    return Array.from(unique);
  }, [resolvedStage]);
  // 懒加载策略下后台预热全部剧情图片与白板图片，切换到隐藏图层或打开白板时不再卡顿
  useWarmAssets(stageImageUrls, {
    enabled: ASSET_POLICY === "lazy",
    delayMs: 600,
    concurrency: 2,
  });
  useWarmAssets(whiteboardAssetUrls, {
    enabled: ASSET_POLICY === "lazy",
    delayMs: 1200,
    concurrency: 2,
  });

  const iframeReady = iframeReadyNonce > 0;
  const iframeDone = iframeReady || iframeTimedOut;
  const stageAssetsDone =
    welcomeLoaded && (assets.total === 0 || assets.loaded >= assets.total);
  const whiteboardAssetsDone =
    !whiteboardExpected ||
    (whiteboardReceived &&
      (whiteboardAssets.total === 0 ||
        whiteboardAssets.loaded >= whiteboardAssets.total));
  const bgmReady =
    role !== "player" ||
    !stage?.audio?.currentTrackId ||
    syncedBgm.ready;
  const loadComplete =
    welcomeLoaded &&
    iframeDone &&
    stageAssetsDone &&
    whiteboardAssetsDone &&
    bgmReady;
  const stageFraction = !welcomeLoaded
    ? 0
    : assets.total === 0
      ? 1
      : assets.loaded / assets.total;
  const whiteboardFraction = !welcomeLoaded
    ? 0
    : !whiteboardExpected
      ? 1
      : !whiteboardReceived
        ? 0
        : whiteboardAssets.total === 0
          ? 1
          : whiteboardAssets.loaded / whiteboardAssets.total;
  const weightedPercent =
    (welcomeLoaded ? 15 : 0) +
    (iframeDone ? 20 : 0) +
    stageFraction * 35 +
    whiteboardFraction * 30;
  const loadDone = loadComplete || loadForceFinish;
  loadPhaseRef.current = loadComplete ? 100 : Math.min(95, weightedPercent);
  loadDoneRef.current = loadDone;
  let loadLabel = "正在连接房间";
  if (welcomeLoaded) {
    if (!iframeDone) {
      loadLabel = "正在加载白板界面";
    } else if (assets.total > 0 && assets.loaded < assets.total) {
      loadLabel =
        ASSET_POLICY === "lazy"
          ? `正在加载当前图层 ${assets.loaded}/${assets.total}`
          : `正在加载剧情素材 ${assets.loaded}/${assets.total}`;
    } else if (whiteboardExpected && !whiteboardReceived) {
      loadLabel = "正在加载白板场景";
    } else if (
      whiteboardAssets.total > 0 &&
      whiteboardAssets.loaded < whiteboardAssets.total
    ) {
      loadLabel = `正在加载白板素材 ${whiteboardAssets.loaded}/${whiteboardAssets.total}`;
    } else if (!bgmReady) {
      loadLabel = "正在加载背景音乐";
    } else {
      loadLabel = "即将进入房间";
    }
  }

  // 加载条平滑推进：阶段目标 + 等待期缓慢蠕涨，逐帧逼近且不回退
  useEffect(() => {
    if (!initialLoading) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;
      const done = loadDoneRef.current;
      const elapsed = (Date.now() - loadStartedAtRef.current) / 1000;
      const creep = done ? 0 : Math.min(18, elapsed * 1.6);
      const target = done ? 100 : Math.min(95, loadPhaseRef.current + creep);
      const current = loadDisplayRef.current;
      let next = current;
      if (target > current) {
        const factor = 1 - Math.exp(-dt / 0.4);
        const maxStep = 110 * dt;
        next = Math.min(
          target,
          current + Math.min(maxStep, Math.max(0.02, (target - current) * factor)),
        );
        if (done && target - next < 0.6) next = target;
      }
      if (next !== current) {
        loadDisplayRef.current = next;
        setLoadPercent(Math.min(100, Math.floor(next)));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [initialLoading, target.roomId]);

  // 到达 100% 后短暂驻留并淡出，避免进度条突然消失
  useEffect(() => {
    if (!initialLoading || loadExitingRef.current) return;
    if (!loadDone || loadPercent < 100) return;
    loadExitingRef.current = true;
    setLoadExiting(true);
    const timer = window.setTimeout(() => setInitialLoading(false), 320);
    return () => window.clearTimeout(timer);
  }, [initialLoading, loadDone, loadPercent]);

  // 白板界面迟迟未就绪时放行，避免加载弹窗长期阻塞
  useEffect(() => {
    if (!initialLoading || iframeDone) return;
    const timer = window.setTimeout(() => setIframeTimedOut(true), 15000);
    return () => window.clearTimeout(timer);
  }, [initialLoading, iframeDone]);

  // 连接异常或超时兜底，防止加载弹窗永久停留
  useEffect(() => {
    if (!initialLoading) return;
    const timer = window.setTimeout(() => setLoadForceFinish(true), 30000);
    return () => window.clearTimeout(timer);
  }, [initialLoading]);

  const voiceHandlerRef = useRef<(message: ServerMessage) => void>(() => {});
  const voice = useVoice({
    selfId,
    role,
    players,
    connected: status === "open",
    roomId: target.roomId,
    roomKey: `${target.roomId}:${target.token}`,
    send: (payload) => clientRef.current?.send(payload),
  });
  voiceHandlerRef.current = voice.handleServerMessage;
  const recorder = useRecorder({
    roomId: target.roomId,
    getVoiceStream: () => voice.getOutgoingStream(),
  });

  useEffect(() => {
    preloadDiceSound();
  }, []);

  // 与 index.html 首屏脚本保持同一横竖屏判定，供竖屏下隐藏舞台输出浮层等逻辑使用
  useEffect(() => {
    const query = window.matchMedia(
      "(orientation: portrait) and (max-width: 1200px), (max-width: 760px)",
    );
    const sync = () => {
      document.documentElement.classList.toggle("is-portrait", query.matches);
      setPortrait(query.matches);
    };
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  // 备注与角色表统一走双向同步标准槽：本地乐观更新 + 去抖提交 + 服务端 rev 回显抑制
  useEffect(() => {
    const cached = readCachedNotes(target.roomId);
    notesTextRef.current = cached;
    setNotesText(cached);
    notesInitializedRef.current = false;
    const notesSlot = new TwoWaySyncSlot<string>(
      {
        key: "notes",
        equals: (a, b) => a === b,
        debounceMs: 300,
        send: (message) => clientRef.current?.send(message),
        onValue: (value) => {
          notesTextRef.current = value;
          setNotesText(value);
          writeCachedNotes(target.roomId, value);
        },
      },
      cached,
    );
    notesSlotRef.current = notesSlot;
    const charactersSlot = new TwoWaySyncSlot<Character[]>(
      {
        key: "characters",
        equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
        debounceMs: 200,
        send: (message) => clientRef.current?.send(message),
        onValue: (value) => setCharacters(value),
      },
      [],
    );
    charactersSlotRef.current = charactersSlot;
    return () => {
      notesSlot.dispose();
      charactersSlot.dispose();
      notesSlotRef.current = null;
      charactersSlotRef.current = null;
    };
  }, [target.roomId]);

  const applyNotesSnapshot = useCallback(
    (text: string, updatedAt: number, rev: number, initial = false) => {
      const slot = notesSlotRef.current;
      if (!slot) return;
      const current = notesTextRef.current;
      if (!notesInitializedRef.current) {
        notesInitializedRef.current = true;
        if (updatedAt === 0 && text === "" && current.trim() !== "") {
          // 兼容旧版只存在浏览器本地的备注，首次连上房间时迁移到房间服务
          slot.commitLocal();
          return;
        }
      }
      slot.handleRemote({ value: text, rev, updatedAt }, { initial });
    },
    [],
  );

  const handleNotesChange = useCallback(
    (value: string) => {
      const slot = notesSlotRef.current;
      if (slot) {
        slot.setLocal(value);
        return;
      }
      notesTextRef.current = value;
      setNotesText(value);
      writeCachedNotes(target.roomId, value);
    },
    [target.roomId],
  );

  const refreshStorageStats = useCallback(() => {
    if (!target.roomId) return;
    const base = SERVER.replace(/\/+$/, "");
    const seq = ++storageFetchSeqRef.current;
    fetch(`${base}/api/storage?room=${encodeURIComponent(target.roomId)}`)
      .then((response) => response.json())
      .then((data) => {
        if (seq !== storageFetchSeqRef.current) return;
        if (data?.ok && typeof data.bytes === "number") {
          setStorageBytes(data.bytes);
        }
      })
      .catch(() => {
        // 保持上次缓存值
      });
  }, [target.roomId]);

  const scheduleStorageRefresh = useCallback(() => {
    if (storageRefreshTimerRef.current !== null) {
      window.clearTimeout(storageRefreshTimerRef.current);
    }
    storageRefreshTimerRef.current = window.setTimeout(() => {
      storageRefreshTimerRef.current = null;
      refreshStorageStats();
    }, 800);
  }, [refreshStorageStats]);

  // 主持人全资源体积只在进房时取一次，此后由服务端 storage:changed 事件回调刷新，打开面板不再请求
  useEffect(() => {
    if (role !== "gm") {
      setStorageBytes(null);
      return;
    }
    if (status !== "open") return;
    refreshStorageStats();
    return () => {
      storageFetchSeqRef.current += 1;
    };
  }, [role, status, target.roomId, refreshStorageStats]);

  useEffect(() => {
    return () => {
      if (storageRefreshTimerRef.current !== null) {
        window.clearTimeout(storageRefreshTimerRef.current);
        storageRefreshTimerRef.current = null;
      }
    };
  }, [target.roomId]);

  // 玩家端把本地已缓存资源体积上报给房间，供主持人面板资源清单展示
  useEffect(() => {
    if (role !== "player" || status !== "open") return;
    let lastSent = -1;
    let timer: number | null = null;
    const report = (bytes: number) => {
      const rounded = Math.max(0, Math.round(bytes));
      if (rounded === lastSent) return;
      lastSent = rounded;
      clientRef.current?.send({ t: "asset:cache", bytes: rounded });
    };
    report(getLoadedAssetBytes());
    const unsubscribe = subscribeLoadedAssetBytes((bytes) => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        report(bytes);
      }, 1200);
    });
    return () => {
      unsubscribe();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [role, status, target.roomId]);

  const playerLink = useMemo(() => {
    if (!playerToken || !target.roomId) return "";
    const base = SERVER.replace(/\/+$/, "");
    const query = new URLSearchParams({
      token: playerToken,
      name: "玩家",
      assetPolicy: "lazy",
    });
    return `${base}/r/${target.roomId}?${query.toString()}`;
  }, [playerToken, target.roomId]);

  // 主持人桌面端定时向房间上报本机海豹插件桥是否在线
  useEffect(() => {
    const seal = window.cueboardDesktop?.seal;
    if (!seal || role !== "gm" || status !== "open") return;
    let cancelled = false;
    let reported: boolean | null = null;
    const report = async () => {
      let online = false;
      try {
        const result = await seal.status();
        online = result?.online === true;
      } catch {
        online = false;
      }
      if (cancelled || reported === online) return;
      reported = online;
      clientRef.current?.send({ t: "seal:status", online });
    };
    void report();
    const timer = window.setInterval(() => void report(), 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [role, status]);

  // 画面全屏状态与页面内铺满回退保持同步，退出时解除横屏锁定
  useEffect(() => {
    const sync = () => {
      const el = stageWrapRef.current;
      const doc = document as Document & {
        webkitFullscreenElement?: Element | null;
      };
      const full = Boolean(
        el && (doc.fullscreenElement === el || doc.webkitFullscreenElement === el),
      );
      setStageFullscreen(full);
      if (!full) {
        setPseudoFullscreen(false);
        if (orientationLockedRef.current) {
          orientationLockedRef.current = false;
          try {
            (
              screen.orientation as ScreenOrientation & {
                unlock?: () => void;
              }
            )?.unlock?.();
          } catch {
            // 忽略解锁失败
          }
        }
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPseudoFullscreen(false);
    };
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("webkitfullscreenchange", sync);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("webkitfullscreenchange", sync);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const toggleStageFullscreen = async () => {
    const el = stageWrapRef.current;
    if (!el) return;
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    const currentFull = doc.fullscreenElement ?? doc.webkitFullscreenElement;
    if (currentFull) {
      try {
        if (doc.exitFullscreen) await doc.exitFullscreen();
        else await doc.webkitExitFullscreen?.();
      } catch {
        // 退出失败时保持当前状态
      }
      return;
    }
    if (pseudoFullscreen) {
      setPseudoFullscreen(false);
      return;
    }
    try {
      const request =
        el.requestFullscreen?.bind(el) ??
        (
          el as HTMLElement & {
            webkitRequestFullscreen?: () => Promise<void> | void;
          }
        ).webkitRequestFullscreen?.bind(el);
      if (!request) throw new Error("fullscreen unsupported");
      await request();
      try {
        const orientation = screen.orientation as ScreenOrientation & {
          lock?: (value: string) => Promise<void>;
        };
        if (orientation?.lock) {
          await orientation.lock("landscape");
          orientationLockedRef.current = true;
        }
      } catch {
        // 浏览器不支持方向锁定则保持全屏
      }
    } catch {
      setPseudoFullscreen(true);
    }
  };

  const postToIframe = useCallback((data: unknown) => {
    iframeRef.current?.contentWindow?.postMessage(data, window.location.origin);
  }, []);

  // 主持人桌面端把服务端下发的海豹事件交给本机桥执行，再把结果回传给房间
  const handleSealRequest = useCallback(
    (event: SealEvent) => {
      const seal = window.cueboardDesktop?.seal;
      if (!event || typeof event !== "object") return;
      const requestId =
        typeof event.requestId === "string" ? event.requestId : "";
      if (!seal) {
        if (requestId) {
          clientRef.current?.send({
            t: "seal:result",
            requestId,
            ok: false,
            error: "本机主持人端海豹桥不可用",
          });
        }
        return;
      }
      void seal
        .exec({ ...event, roomId: target.roomId })
        .then((result) => {
          if (!requestId) return;
          const ok = result?.ok !== false;
          clientRef.current?.send({
            t: "seal:result",
            requestId,
            ok,
            ...(ok
              ? { result: result?.result }
              : { error: result?.error || "海豹执行失败" }),
          });
        })
        .catch((e: unknown) => {
          if (!requestId) return;
          clientRef.current?.send({
            t: "seal:result",
            requestId,
            ok: false,
            error: e instanceof Error ? e.message : "海豹执行失败",
          });
        });
    },
    [target.roomId],
  );

  const handleMessage = useCallback(
    (message: ServerMessage) => {
      switch (message.t) {
        case "welcome": {
          stageRef.current = message.stage;
          setStage(message.stage);
          setPlayers(message.players);
          setRole(message.you.role);
          setPlayerToken(
            message.you.role === "gm" && typeof message.playerToken === "string"
              ? message.playerToken
              : "",
          );
          setRolls(message.rolls ?? []);
          const fallbackCharacters = message.characters ?? [];
          const syncBundle =
            message.sync && typeof message.sync === "object"
              ? message.sync
              : null;
          const charactersSnapshot = syncBundle
            ? parseSyncSnapshot<Character[]>(syncBundle.characters)
            : null;
          if (charactersSlotRef.current) {
            if (charactersSnapshot && Array.isArray(charactersSnapshot.value)) {
              charactersSlotRef.current.handleRemote(charactersSnapshot, {
                initial: true,
              });
            } else {
              charactersSlotRef.current.handleRemote(
                {
                  value: fallbackCharacters,
                  rev: 0,
                  updatedAt: 0,
                },
                { initial: true },
              );
            }
          } else {
            setCharacters(fallbackCharacters);
          }
          const notesSnapshot = syncBundle
            ? parseSyncSnapshot<string>(syncBundle.notes)
            : null;
          if (notesSnapshot) {
            applyNotesSnapshot(
              typeof notesSnapshot.value === "string"
                ? notesSnapshot.value
                : "",
              notesSnapshot.updatedAt,
              notesSnapshot.rev,
              true,
            );
          }
          setClues(message.clues ?? []);
          setSelfCharacter(message.you.character ?? "");
          selfIdRef.current = message.you.id;
          setSelfId(message.you.id);
          if (message.you.role === "player") {
            const savedName = readPlayerName(target.roomId);
            const boundCharacter = message.you.character ?? "";
            const hasCharacters = fallbackCharacters.length > 0;
            setNamePromptCharacter(boundCharacter);
            if (savedName) {
              setSelfName(savedName);
              setNamePromptSeed(savedName);
              clientRef.current?.send({ t: "profile:name", name: savedName });
              setNamePromptOpen(hasCharacters && !boundCharacter);
            } else {
              const seed =
                message.you.name && message.you.name !== "玩家"
                  ? message.you.name
                  : "";
              setSelfName(message.you.name);
              setNamePromptSeed(seed);
              setNamePromptOpen(true);
            }
          } else {
            setSelfName(message.you.name);
            setNamePromptOpen(false);
          }
          welcomeLoadedRef.current = true;
          console.info(`[room] 已进入房间 ${target.roomId}，角色=${message.you.role}`);
          setWelcomeLoaded(true);
          const expected = message.hasWhiteboard === true;
          setWhiteboardExpected(expected);
          if (!expected) {
            setWhiteboardReceived(true);
            setInitialWhiteboardFiles([]);
          }
          break;
        }
        case "stage":
          stageRef.current = message.stage;
          setStage(message.stage);
          break;
        case "characters": {
          const nextCharacters = message.characters ?? [];
          if (charactersSlotRef.current) {
            charactersSlotRef.current.handleRemote({
              value: nextCharacters,
              rev: 0,
              updatedAt: 0,
            });
          } else {
            setCharacters(nextCharacters);
          }
          break;
        }
        case "clues":
          setClues(message.clues);
          break;
        case "view":
          setView(message.view);
          break;
        case "viewport":
          viewportRef.current = { x: message.x, y: message.y };
          if (iframeReadyRef.current) {
            postToIframe({
              type: "cueboard:viewport",
              x: message.x,
              y: message.y,
            });
          }
          break;
        case "whiteboard":
          whiteboardRef.current = {
            rev: message.rev,
            elements: message.elements ?? [],
            appState: message.appState ?? {},
            files: message.files ?? [],
          };
          setWhiteboardNonce((value) => value + 1);
          setWhiteboardReceived(true);
          setInitialWhiteboardFiles(message.files ?? []);
          break;
        case "whiteboard:update": {
          const current = whiteboardRef.current ?? {
            rev: 0,
            elements: [],
            appState: {},
            files: [],
          };
          whiteboardRef.current = mergeWhiteboardUpdate(current, message);
          if (iframeReadyRef.current) {
            postToIframe({
              type: "cueboard:update",
              elements: message.elements,
              order: message.order,
              appState: message.appState,
              files: message.files,
            });
          }
          break;
        }
        case "sc":
          setScRequest({
            id: message.id,
            loss: message.loss ?? "0/1",
          });
          break;
        case "sc:clear":
          setScRequest(null);
          break;
        case "cmd":
          setCmdRequest({
            id: message.id,
            at: message.at,
            by: message.by,
            command: message.command,
            targetPid: message.targetPid ?? null,
          });
          break;
        case "cmd:clear":
          setCmdRequest(null);
          break;
        case "rolls:cleared":
          setRolls([]);
          break;
        case "bound":
          setSelfCharacter(message.character ?? "");
          break;
        case "roll":
          // 玩家端 BGM 跟随 gm_hub 在掷骰时短暂压低
          syncedBgmHandlerRef.current(message);
          // 自己发出并在本地播放过音效的骰点不再重复播放
          if (
            message.roll.source !== "seal" &&
            message.roll.playerId !== selfIdRef.current
          ) {
            playDiceSound();
          }
          setRolls((prev) => {
            const next = [...prev, message.roll];
            return next.length > 50 ? next.slice(-50) : next;
          });
          break;
        case "presence":
          setPlayers(message.players);
          break;
        case "voice:signal":
        case "voice:ice":
          voiceHandlerRef.current(message);
          break;
        case "audio:state":
          syncedBgmHandlerRef.current(message);
          break;
        case "notes": {
          applyNotesSnapshot(message.text ?? "", message.updatedAt ?? 0, 0);
          break;
        }
        case "sync": {
          if (message.key === "notes") {
            applyNotesSnapshot(
              typeof message.value === "string" ? message.value : "",
              Number(message.updatedAt) || 0,
              Number(message.rev) || 0,
            );
          } else if (
            message.key === "characters" &&
            Array.isArray(message.value)
          ) {
            charactersSlotRef.current?.handleRemote({
              value: message.value as Character[],
              rev: Number(message.rev) || 0,
              updatedAt: Number(message.updatedAt) || 0,
            });
          }
          break;
        }
        case "storage:changed":
          scheduleStorageRefresh();
          break;
        case "notice":
          showToast(message.text, { level: message.level ?? "info" });
          break;
        case "seal:request":
          handleSealRequest(message.event);
          break;
        case "error":
          if (message.code === "rate_limited") {
            console.warn(`[room] 服务器限流: ${message.message}`);
            break;
          }
          console.error(`[room] 服务器错误: ${message.message}`);
          showToast(message.message, { level: "error" });
          if (!welcomeLoadedRef.current) {
            setLoadForceFinish(true);
          }
          break;
        default:
          break;
      }
    },
    [postToIframe, handleSealRequest, target.roomId, applyNotesSnapshot, scheduleStorageRefresh],
  );

  useEffect(() => {
    if (!target.roomId || !target.token) {
      return;
    }
    // 切换房间时先清空上一房间的白板场景、视口、剧情与图层镜像
    whiteboardRef.current = null;
    viewportRef.current = null;
    layersRef.current = null;
    stageRef.current = null;
    setLayers(null);
    setStage(null);
    resetLoadedAssetBytes();
    setScRequest(null);
    setCmdRequest(null);
    setView("stage");
    welcomeLoadedRef.current = false;
    setWelcomeLoaded(false);
    setWhiteboardExpected(false);
    setWhiteboardReceived(false);
    setInitialWhiteboardFiles([]);
    setIframeTimedOut(false);
    loadStartedAtRef.current = Date.now();
    loadDisplayRef.current = 0;
    loadExitingRef.current = false;
    setLoadPercent(0);
    setLoadExiting(false);
    setLoadForceFinish(false);
    setNamePromptOpen(false);
    setNamePromptCharacter("");
    setPlayerToken("");
    setStorageBytes(null);
    setHostPanelOpen(false);
    setInitialLoading(true);
    postToIframe({
      type: "cueboard:snapshot",
      scene: { rev: 0, elements: [], appState: {}, files: [] },
    });
    console.info(`[room] 连接房间 ${target.roomId}`);
    const client = new RoomClient({
      server: SERVER,
      roomId: target.roomId,
      token: target.token,
      name: target.name,
      onStatus: setStatus,
      onMessage: handleMessage,
      onFatal: (message) => {
        console.error(`[room] ${message}`);
        showToast(message, { level: "error" });
      },
    });
    client.connect();
    clientRef.current = client;
    return () => {
      clientRef.current = null;
      client.dispose();
    };
  }, [target, handleMessage]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "cueboard:ready") {
        iframeReadyRef.current = true;
        setIframeReadyNonce((value) => value + 1);
        return;
      }
      if (data.type === "cueboard:viewport") {
        const x = Number(data.x);
        const y = Number(data.y);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          clientRef.current?.send({ t: "viewport", x, y });
        }
        return;
      }
      if (data.type === "cueboard:layers" && data.payload) {
        layersRef.current = data.payload as LayerSnapshot;
        setLayers(layersRef.current);
        return;
      }
      if (data.type === "cueboard:layer-result") {
        const requestId = String(data.requestId || "");
        const pending = layerRequestsRef.current.get(requestId);
        if (!pending) return;
        window.clearTimeout(pending.timer);
        layerRequestsRef.current.delete(requestId);
        if (data.error) {
          pending.reject(new Error(String(data.error)));
        } else {
          pending.resolve((data.result ?? {}) as LayerCommandResult);
        }
        return;
      }
      if (data.type === "cueboard:update" && data.payload) {
        const payload = data.payload as {
          elements?: WhiteboardElement[];
          order?: string[];
          appState?: WhiteboardAppState;
          files?: WhiteboardFile[];
        };
        if (!Array.isArray(payload.elements)) return;
        clientRef.current?.send({
          t: "whiteboard:update",
          elements: payload.elements,
          ...(Array.isArray(payload.order) ? { order: payload.order } : {}),
          ...(payload.appState ? { appState: payload.appState } : {}),
          ...(Array.isArray(payload.files) ? { files: payload.files } : {}),
        });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    if (iframeReadyNonce === 0 || !role) return;
    postToIframe({
      type: "cueboard:init",
      role,
      playerId: selfId,
      name: selfName,
      token: target.token,
      roomId: target.roomId,
      server: SERVER,
      players,
      scene: whiteboardRef.current,
      viewport: viewportRef.current,
    });
    // 只在 iframe 就绪或角色变化时重发初始化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [iframeReadyNonce, role, target.roomId, target.token, postToIframe]);

  useEffect(() => {
    if (whiteboardNonce === 0 || !iframeReadyRef.current) return;
    postToIframe({
      type: "cueboard:snapshot",
      scene: whiteboardRef.current,
    });
  }, [whiteboardNonce, postToIframe]);

  useEffect(() => {
    if (!iframeReadyRef.current) return;
    postToIframe({ type: "cueboard:players", players });
  }, [players, postToIframe]);

  const sendLayerCommand = useCallback(
    (command: LayerCommand) =>
      new Promise<LayerCommandResult>((resolve, reject) => {
        const requestId = crypto.randomUUID();
        const timer = window.setTimeout(() => {
          layerRequestsRef.current.delete(requestId);
          reject(new Error("白板未响应"));
        }, 3000);
        layerRequestsRef.current.set(requestId, { resolve, reject, timer });
        postToIframe({ type: "cueboard:layer-command", requestId, command });
      }),
    [postToIframe],
  );

  const handleLayerAppState = useCallback(
    (
      patch:
        | Partial<LayerPanelAppState>
        | ((prev: LayerPanelAppState) => Partial<LayerPanelAppState>),
    ) => {
      const current = layersRef.current;
      if (!current) return;
      const partial = typeof patch === "function" ? patch(current.appState) : patch;
      if (!partial || !Object.keys(partial).length) return;
      const next = {
        ...current,
        appState: { ...current.appState, ...partial },
      };
      layersRef.current = next;
      setLayers(next);
      postToIframe({ type: "cueboard:layer-appstate", patch: partial });
    },
    [postToIframe],
  );

  const handleLayerFocus = useCallback(
    (id: string) => postToIframe({ type: "cueboard:layer-focus", id }),
    [postToIframe],
  );

  const handleBindToken = useCallback(
    (player: Player) => postToIframe({ type: "cueboard:token-bind", player }),
    [postToIframe],
  );

  const handleUnbindToken = useCallback(
    () => postToIframe({ type: "cueboard:token-unbind" }),
    [postToIframe],
  );

  const join = (roomId: string, token: string, name: string) => {
    const next = { roomId, token, name };
    const query = new URLSearchParams({ token });
    if (name) query.set("name", name);
    window.history.replaceState(null, "", `/r/${roomId}?${query.toString()}`);
    setTarget(next);
  };

  const switchView = (next: RoomView) => {
    if (role !== "gm") return;
    setView(next);
    clientRef.current?.send({ t: "view", view: next });
  };

  const handleMapUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || role !== "gm" || !target.roomId) return;
    try {
      const raw = JSON.parse(await file.text());
      if (!raw || !Array.isArray(raw.elements)) {
        throw new Error("不是有效的 .excalidraw 文件");
      }
      const rawFiles =
        raw.files && typeof raw.files === "object" ? raw.files : {};
      const files: WhiteboardFile[] = [];
      for (const [id, value] of Object.entries<any>(rawFiles)) {
        const dataURL =
          value && typeof value.dataURL === "string" ? value.dataURL : "";
        if (!dataURL) continue;
        const bytes = await dataUrlToBytes(dataURL);
        const mimeType =
          value && typeof value.mimeType === "string" && value.mimeType
            ? value.mimeType
            : "image/png";
        const hash = await uploadRoomAsset(
          SERVER,
          target.roomId,
          target.token,
          bytes,
          mimeType,
        );
        files.push({
          id,
          hash,
          mimeType,
          created:
            value && typeof value.created === "number"
              ? value.created
              : Date.now(),
          version:
            value && typeof value.version === "number" ? value.version : 1,
        });
      }
      clientRef.current?.send({
        t: "whiteboard:publish",
        elements: raw.elements,
        appState: pickWhiteboardAppState(raw.appState),
        files,
      });
      clientRef.current?.send({ t: "view", view: "whiteboard" });
      setView("whiteboard");
    } catch (e) {
      showToast(e instanceof Error ? e.message : "地图上传失败", {
        level: "error",
      });
    }
  };

  const handleStageUpdate = useCallback((next: Stage) => {
    stageRef.current = next;
    setStage(next);
    clientRef.current?.send({ t: "stage:publish", stage: next });
  }, []);

  const handleUploadStageAudio = useCallback(
    async (file: File) => {
      if (!target.roomId || !target.token) {
        throw new Error("房间未连接");
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const mimeType = file.type || guessStageAssetMime(file.name);
      const assetHash = await uploadRoomAsset(
        SERVER,
        target.roomId,
        target.token,
        bytes,
        mimeType,
      );
      return { assetHash };
    },
    [target.roomId, target.token],
  );

  const handleUploadStageAsset = useCallback(
    async (
      file: File,
      hints?: { width?: number; height?: number; scale?: number },
    ) => {
      if (!target.roomId || !target.token) {
        throw new Error("房间未连接");
      }
      const prepared = await prepareStageImage(
        file,
        file.name,
        hints?.width,
        hints?.height,
        hints?.scale ?? 1,
      );
      const assetHash = await uploadRoomAsset(
        SERVER,
        target.roomId,
        target.token,
        prepared.bytes,
        prepared.mimeType,
      );
      return {
        assetHash,
        width: prepared.naturalWidth,
        height: prepared.naturalHeight,
      };
    },
    [target.roomId, target.token],
  );

  if (!target.roomId || !target.token) {
    return <JoinPage onJoin={join} />;
  }

  return (
    <div className={`app${role === "player" ? " player-app" : ""}`}>
      <header className="bar">
        <button
          type="button"
          className="status-button"
          onClick={() => setStatusOpen(true)}
        >
          <span className={`dot ${status}`} />
          <span>{STATUS_TEXT[status]}</span>
          <span className="status-online">在线 {players.length}</span>
        </button>
        {role && (
          <button
            type="button"
            className={`voice-button ${voice.joined ? "on" : ""}`}
            onClick={() => setVoiceOpen(true)}
          >
            <span className={`dot ${voice.joined ? "open" : "closed"}`} />
            <span>语音</span>
          </button>
        )}
        {role === "gm" ? (
          <button
            type="button"
            className="role-button"
            onClick={() => setHostPanelOpen(true)}
          >
            主持
          </button>
        ) : role === "player" ? (
          <span className="sep">玩家</span>
        ) : null}
        {recorder.recording && (
          <button
            type="button"
            className="rec-indicator"
            onClick={() => setHostPanelOpen(true)}
          >
            <span className="rec-dot" />
            <span>录制中 {formatElapsed(recorder.elapsedMs)}</span>
          </button>
        )}
        {assets.total > 0 && assets.loaded < assets.total && (
          <span className="sep">
            素材 {assets.loaded}/{assets.total}
          </span>
        )}
        {role && (
          <div className="view-tabs">
            <button
              type="button"
              className={view === "stage" ? "on" : ""}
              disabled={role !== "gm"}
              onClick={() => switchView("stage")}
            >
              剧情
            </button>
            <button
              type="button"
              className={view === "whiteboard" ? "on" : ""}
              disabled={role !== "gm"}
              onClick={() => switchView("whiteboard")}
            >
              白板
            </button>
          </div>
        )}
        {role === "gm" && (
          <>
            <label className="map-upload">
              上传地图
              <input
                type="file"
                accept=".excalidraw,application/json"
                onChange={handleMapUpload}
              />
            </label>
          </>
        )}
        <span className="room">{target.roomId}</span>
      </header>

      <ToastStack />

      <main className="workspace">
        <div
          ref={stageWrapRef}
          className={`stage-wrap${pseudoFullscreen ? " is-pseudo-fullscreen" : ""}`}
        >
          <div className={`stage-pane ${view === "stage" ? "active" : ""}`}>
            {resolvedStage ? (
              <StageView stage={resolvedStage} />
            ) : (
              <div className="waiting">暂无剧情</div>
            )}
          </div>
          <div
            className={`whiteboard-pane ${view === "whiteboard" ? "active" : ""}`}
          >
            <iframe
              ref={iframeRef}
              className="whiteboard-frame"
              src="/whiteboard/index.html?cueboard=1"
              title="白板"
            />
          </div>
          {!portrait && <StageFlowOverlay messages={flowMessages} />}
          <button
            type="button"
            className="stage-fullscreen-button"
            onClick={() => void toggleStageFullscreen()}
            aria-label={stageFullscreen || pseudoFullscreen ? "退出全屏" : "全屏横屏"}
            title={stageFullscreen || pseudoFullscreen ? "退出全屏" : "全屏横屏"}
          >
            {stageFullscreen || pseudoFullscreen ? (
              <svg
                viewBox="0 0 24 24"
                width="18"
                height="18"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M9 3v5H4" />
                <path d="M4 8l5-5" />
                <path d="M15 3v5h5" />
                <path d="M20 8l-5-5" />
                <path d="M9 21v-5H4" />
                <path d="M4 16l5 5" />
                <path d="M15 21v-5h5" />
                <path d="M20 16l-5 5" />
              </svg>
            ) : (
              <svg
                viewBox="0 0 24 24"
                width="18"
                height="18"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M8 3H3v5" />
                <path d="M3 3l6 6" />
                <path d="M16 3h5v5" />
                <path d="M21 3l-6 6" />
                <path d="M8 21H3v-5" />
                <path d="M3 21l6-6" />
                <path d="M16 21h5v-5" />
                <path d="M21 21l-6-6" />
              </svg>
            )}
          </button>
        </div>
        <DiceSidebar
          roomId={target.roomId}
          rolls={rolls}
          characters={characters}
          clues={clues}
          players={players}
          notesText={notesText}
          selectedCharacter={selfCharacter}
          role={role}
          view={view}
          portrait={portrait}
          stageFlowMessages={stageFlowMessages}
          scRequest={scRequest}
          cmdRequest={cmdRequest}
          playerId={selfId}
          layers={layers}
          stage={stage}
          onBind={(name) => clientRef.current?.send({ t: "character:bind", name })}
          onNotesChange={handleNotesChange}
          onSend={(payload) => {
            const p = payload as { t?: string; characters?: Character[] } | null;
            if (
              p?.t === "characters:save" &&
              Array.isArray(p.characters) &&
              charactersSlotRef.current
            ) {
              charactersSlotRef.current.setLocal(p.characters);
              return;
            }
            clientRef.current?.send(payload);
          }}
          onScDone={() => setScRequest(null)}
          onCmdDone={() => setCmdRequest(null)}
          onSendSc={(loss) => clientRef.current?.send({ t: "sc:send", loss })}
          onScClear={() => clientRef.current?.send({ t: "sc:clear" })}
          onClearRolls={() => clientRef.current?.send({ t: "rolls:clear" })}
          onPublishRoll={(text) =>
            clientRef.current?.send({ t: "roll:publish", text })
          }
          onSaveClues={(next) =>
            clientRef.current?.send({ t: "clues", clues: next })
          }
          onLayerCommand={sendLayerCommand}
          onLayerAppState={handleLayerAppState}
          onLayerFocus={handleLayerFocus}
          onBindToken={handleBindToken}
          onUnbindToken={handleUnbindToken}
          onNotify={showToast}
          onStageUpdate={handleStageUpdate}
          onUploadStageAsset={handleUploadStageAsset}
          onUploadStageAudio={handleUploadStageAudio}
          resolveAssetUrl={resolveRoomAssetUrl}
        />
      </main>

      {statusOpen && (
        <StatusModal
          status={status}
          players={players}
          role={role}
          roomId={target.roomId}
          server={SERVER}
          storageBytes={storageBytes}
          onClose={() => setStatusOpen(false)}
        />
      )}
      {hostPanelOpen && role === "gm" && (
        <HostModal
          players={players}
          roomId={target.roomId}
          playerLink={playerLink}
          storageBytes={storageBytes}
          recorder={recorder}
          onClose={() => setHostPanelOpen(false)}
        />
      )}
      {voiceOpen && (
        <VoiceModal
          voice={voice}
          players={players}
          selfId={selfId}
          role={role}
          onClose={() => setVoiceOpen(false)}
        />
      )}
      {namePromptOpen && !initialLoading && (
        <PlayerNameModal
          initialName={namePromptSeed}
          initialCharacter={namePromptCharacter}
          characters={characters}
          onSubmit={(name, character) => {
            writePlayerName(target.roomId, name);
            setSelfName(name);
            clientRef.current?.send({ t: "profile:name", name });
            if (character) {
              setSelfCharacter(character);
              clientRef.current?.send({ t: "character:bind", name: character });
            }
            setNamePromptOpen(false);
          }}
        />
      )}
      {role === "player" && voice.micSupported && !initialLoading && (
        <button
          type="button"
          className={`player-mic-button${voice.micOn ? " on" : ""}`}
          onClick={voice.toggleMic}
          disabled={!voice.joined}
          aria-label={voice.micOn ? "关闭麦克风" : "开启麦克风"}
          title={voice.micOn ? "关闭麦克风" : "开启麦克风"}
        >
          <svg
            viewBox="0 0 24 24"
            width="22"
            height="22"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect
              x="9"
              y="2.5"
              width="6"
              height="11"
              rx="3"
              fill="currentColor"
              stroke="none"
            />
            <path d="M5.5 11a6.5 6.5 0 0 0 13 0" />
            <path d="M12 17.5V21" />
            {!voice.micOn && (
              <line x1="4" y1="3" x2="20" y2="21" stroke="#ff8a8a" />
            )}
          </svg>
        </button>
      )}
      {initialLoading && (
        <div
          className={`load-overlay${loadExiting ? " exiting" : ""}`}
          role="alertdialog"
          aria-modal="true"
          aria-label="正在进入房间"
        >
          <div className="load-card">
            <div className="load-title">正在进入房间</div>
            <div className="load-track">
              <div
                className="load-fill"
                style={{ width: `${loadPercent}%` }}
              />
            </div>
            <div className="load-meta">
              <span>{loadLabel}</span>
              <span className="load-percent">{loadPercent}%</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function JoinPage({ onJoin }: { onJoin: (room: string, token: string, name: string) => void }) {
  const [room, setRoom] = useState("");
  const [token, setToken] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<{
    roomId: string;
    gmToken: string;
    playerToken: string;
  } | null>(null);

  const createRoom = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`${SERVER}/api/rooms`, { method: "POST" });
      const data = await res.json();
      if (!data.ok) {
        throw new Error(data.error || "建房失败");
      }
      setCreated(data);
      setRoom(data.roomId);
      setToken(data.playerToken);
    } catch (e) {
      setError(e instanceof Error ? e.message : "建房失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="join">
      <h1>跑团会话台</h1>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (room.trim() && token.trim()) {
            onJoin(room.trim(), token.trim(), name.trim());
          }
        }}
      >
        <label>
          房间号
          <input
            value={room}
            onChange={(e) => setRoom(e.target.value)}
            autoComplete="off"
          />
        </label>
        <label>
          凭证
          <input
            value={token}
            onChange={(e) => setToken(e.target.value)}
            autoComplete="off"
          />
        </label>
        <label>
          名字
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="off"
          />
        </label>
        <button type="submit" disabled={!room.trim() || !token.trim()}>
          进入
        </button>
      </form>

      <button className="secondary" onClick={createRoom} disabled={busy}>
        {busy ? "创建中" : "新建房间"}
      </button>

      {error && <p className="error">{error}</p>}

      {created && (
        <div className="created">
          <p>房间号 {created.roomId}</p>
          <button onClick={() => onJoin(created.roomId, created.gmToken, "GM")}>
            以 GM 进入
          </button>
          <button
            onClick={() =>
              onJoin(created.roomId, created.playerToken, name.trim() || "玩家")
            }
          >
            以玩家进入
          </button>
        </div>
      )}
    </div>
  );
}

export default App;
