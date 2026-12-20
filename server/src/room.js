import { isValidExpression } from "./dice.js";
import {
  CLOSE,
  LIMITS,
  TYPES,
  validateCharacters,
  validateClues,
  validateStage,
} from "./protocol.js";

const KEY = {
  gmToken: "gmToken",
  playerToken: "playerToken",
  rev: "rev",
  stage: "stage",
  characters: "characters",
  bindings: "bindings",
  clues: "clues",
  scRequest: "scRequest",
  cmdRequest: "cmdRequest",
  audioState: "audioState",
  notes: "notes",
  rolls: "rolls",
  view: "view",
  viewport: "viewport",
  syncSlots: "syncSlots",
  gmInterrupted: "gmInterrupted",
  pendingNotices: "pendingNotices",
};

// 双向同步标准：可编辑共享字段统一走 sync:set / sync，服务端持有单调 rev；legacy 消息桥接旧端
const SYNC_SLOT_CONFIG = {
  notes: {
    roles: ["gm"],
    validate: (value) =>
      typeof value === "string"
        ? value.length <= LIMITS.maxNotesLength
          ? null
          : `备注超过 ${LIMITS.maxNotesLength} 字`
        : "备注内容无效",
    async apply(value, updatedAt) {
      this.notes = value;
      this.notesUpdatedAt = updatedAt;
      await this.state.storage.put(KEY.notes, { text: value, updatedAt });
      this.broadcastSyncSlot("notes");
      this.broadcastNotes();
    },
  },
  characters: {
    roles: ["gm"],
    validate: (value) => validateCharacters(value),
    async apply(value) {
      this.characters = value;
      await this.state.storage.put(KEY.characters, value);
      const names = new Set(value.map((item) => item.name));
      let changed = false;
      for (const [pid, name] of Object.entries(this.bindings)) {
        if (!names.has(name)) {
          delete this.bindings[pid];
          changed = true;
        }
      }
      if (changed) await this.persistBindings();
      this.broadcastSyncSlot("characters");
      this.broadcast({ t: TYPES.characters, characters: value });
      this.broadcastPresence();
      this.markCardsChanged();
    },
  },
};

// 理智检定下发后在 welcome 里保留 5 分钟，刷新或晚加入的玩家仍能看到
const SC_TTL_MS = 5 * 60 * 1000;
// 客户端每 30 秒发一次 ping；超过这个时间没有任何消息就视为掉线
const ONLINE_TTL_MS = 3 * 60 * 1000;
// 语音 ICE 凭证缓存键；Cloudflare TURN 短期凭证按 TTL 提前一小时刷新
const ICE_FALLBACK_CACHE_MS = 10 * 60 * 1000;
const TURN_TTL_SECONDS = 24 * 60 * 60;
const DEFAULT_STUN_URLS = [
  "stun:stun.cloudflare.com:3478",
  "stun:stun.cloudflare.com:443",
];
// 海豹请求经主持人端转发到本机插件桥，超时视为未返回
const BRIDGE_RESULT_TIMEOUT_MS = 15 * 1000;
// 指令发送防抖窗口：同一玩家短时间内再次发送直接忽略
const COMMAND_DEBOUNCE_MS = 500;
// 白板：整份场景存 R2，限制元素与文件数量，避免单帧过大
const WHITEBOARD_MAX_ELEMENTS = 5000;
const WHITEBOARD_MAX_FILES = 300;
const WHITEBOARD_MAX_BYTES = 900 * 1024;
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
const HASH_RE = /^[a-f0-9]{16,64}$/;
// 防止 error 与 close 回调重复播报同一连接的离开提醒
const leaveAnnouncedSockets = new WeakSet();
// 标记心跳超时与异常断开的连接，便于区分正常离开与网络异常
const staleSockets = new WeakSet();
const errorSockets = new WeakSet();
// 断线延迟播报：快速重连视为网络波动不提醒，持续掉线超过该时长才全局广播
const NETWORK_DROP_NOTICE_DELAY_MS = 15 * 1000;
// 同一种音频链路异常的最小播报间隔
const VOICE_ISSUE_COOLDOWN_MS = 15 * 1000;

// 本机调试时所有连接都来自回环地址，退回客户端 ID 以便同机模拟多个玩家
function normalizeClientIp(ip) {
  const value = String(ip ?? "").trim().slice(0, 64);
  if (!value) return "";
  if (value === "::1" || value.startsWith("127.") || value.startsWith("::ffff:127.")) {
    return "";
  }
  return value;
}

// 由 IP 生成稳定的玩家 pid，刷新或换标签页后仍能恢复同一角色绑定
async function playerIdFromIp(ip) {
  const data = new TextEncoder().encode(`cueboard-player-ip:${ip}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const hex = [...new Uint8Array(digest)]
    .slice(0, 12)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `ip-${hex}`;
}

function isValidLossPart(part) {
  const value = part.trim();
  if (!value) return false;
  if (/^\d+$/.test(value)) return true;
  return isValidExpression(value);
}

// 支持 1（等价 0/1）、0/1、1/d4、1d6/1d10
function normalizeScLoss(text) {
  const raw = String(text ?? "").trim();
  if (!raw || raw.length > LIMITS.maxScLossLength) return null;
  const parts = raw.split("/");
  if (parts.length === 1) {
    const value = parts[0].trim();
    return isValidLossPart(value) ? `0/${value}` : null;
  }
  if (parts.length !== 2) return null;
  const left = parts[0].trim();
  const right = parts[1].trim();
  if (!isValidLossPart(left) || !isValidLossPart(right)) return null;
  return `${left}/${right}`;
}

// 一个房间的 Durable Object。
// 状态：凭证、rev、当前剧情快照，全部落在 DO SQLite，GM 关页面后玩家仍能拿到最后画面。
export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.rev = 0;
    this.gmToken = "";
    this.playerToken = "";
    // 公开 roll feed 只保留最近 50 条，并持久化
    this.rolls = [];
    this.characters = [];
    // playerId -> 角色名，跟玩家身份走，重连后可恢复
    this.bindings = {};
    // GM 发布的资料/线索，整表落库
    this.clues = [];
    // 最近一次理智检定下发；持久化，刷新或晚加入的玩家也能补看到
    this.scRequest = null;
    // 最近一次指令下发（下发给指定玩家或全体）
    this.cmdRequest = null;
    // 最近一次 BGM 播放状态，由 GM 端（gm_hub）同步，供所有客户端本地播放
    this.audioState = null;
    // 主持人备注：持久化在房间内，供网页与 gm_hub 跨场次同步
    this.notes = "";
    this.notesUpdatedAt = 0;
    // 主持人异常断线标记：重连后补发全局提醒，随 DO 休眠持久化
    this.gmInterrupted = false;
    // 待播报的断线提醒：key -> { text, level, dueAt }，由 DO alarm 延迟触发
    this.pendingNotices = new Map();
    // 双向同步标准槽：key -> { value, rev, updatedAt }
    this.syncSlots = new Map();
    // 频率限制只做近似，休眠后重置可以接受
    this.rate = new Map();
    // 指令发送防抖：连接 ID -> 上次发送时间
    this.commandDebounce = new Map();
    // 海豹请求队列：多个用户同时发送时按到达顺序逐个派发，避免相互阻塞或超时
    this.sealQueue = [];
    this.sealActive = null;
    // 当前展示的页面：剧情或白板
    this.view = "stage";
    // GM 白板视口中心（场景坐标），玩家端跟随
    this.viewport = null;
    // 白板场景：{ rev, elements, appState, files, updatedAt }
    this.whiteboard = null;
    // 语音 ICE 凭证缓存：{ iceServers, expiresAt }
    this.iceCache = null;

    state.blockConcurrencyWhile(async () => {
      const [
        rev,
        gmToken,
        playerToken,
        characters,
        bindings,
        clues,
        scRequest,
        cmdRequest,
        audioState,
        notes,
        rolls,
        view,
        viewport,
        whiteboard,
        syncSlots,
        gmInterrupted,
        pendingNotices,
      ] = await Promise.all([
        state.storage.get(KEY.rev),
        state.storage.get(KEY.gmToken),
        state.storage.get(KEY.playerToken),
        state.storage.get(KEY.characters),
        state.storage.get(KEY.bindings),
        state.storage.get(KEY.clues),
        state.storage.get(KEY.scRequest),
        state.storage.get(KEY.cmdRequest),
        state.storage.get(KEY.audioState),
        state.storage.get(KEY.notes),
        state.storage.get(KEY.rolls),
        state.storage.get(KEY.view),
        state.storage.get(KEY.viewport),
        this.loadWhiteboard(),
        state.storage.get(KEY.syncSlots),
        state.storage.get(KEY.gmInterrupted),
        state.storage.get(KEY.pendingNotices),
      ]);
      this.rev = Number(rev) || 0;
      this.gmToken = gmToken || "";
      this.playerToken = playerToken || "";
      this.characters = Array.isArray(characters) ? characters : [];
      this.bindings =
        bindings && typeof bindings === "object" && !Array.isArray(bindings)
          ? bindings
          : {};
      this.clues = Array.isArray(clues) ? clues : [];
      this.scRequest =
        scRequest && typeof scRequest === "object"
          ? { ...scRequest, loss: scRequest.loss ?? "0/1" }
          : null;
      this.cmdRequest =
        cmdRequest &&
        typeof cmdRequest === "object" &&
        typeof cmdRequest.command === "string"
          ? cmdRequest
          : null;
      this.audioState =
        audioState &&
        typeof audioState === "object" &&
        typeof audioState.trackId === "string"
          ? audioState
          : null;
      if (notes && typeof notes === "object") {
        this.notes = typeof notes.text === "string" ? notes.text : "";
        this.notesUpdatedAt = Number(notes.updatedAt) || 0;
      } else {
        this.notes = typeof notes === "string" ? notes : "";
        this.notesUpdatedAt = 0;
      }
      this.rolls = Array.isArray(rolls) ? rolls : [];
      this.view = view === "whiteboard" ? "whiteboard" : "stage";
      this.viewport =
        viewport &&
        Number.isFinite(viewport.x) &&
        Number.isFinite(viewport.y)
          ? { x: viewport.x, y: viewport.y }
          : null;
      this.whiteboard = whiteboard;
      this.gmInterrupted = gmInterrupted === true;
      this.pendingNotices = new Map();
      if (pendingNotices && typeof pendingNotices === "object") {
        for (const [key, item] of Object.entries(pendingNotices)) {
          if (
            !item ||
            typeof item !== "object" ||
            typeof item.text !== "string" ||
            !Number.isFinite(Number(item.dueAt))
          ) {
            continue;
          }
          this.pendingNotices.set(key, {
            text: item.text,
            level: item.level === "success" ? "success" : "warn",
            dueAt: Number(item.dueAt),
          });
        }
      }
      this.syncSlots = new Map();
      if (syncSlots && typeof syncSlots === "object") {
        for (const [key, item] of Object.entries(syncSlots)) {
          if (!item || typeof item !== "object") continue;
          this.syncSlots.set(key, {
            value: item.value,
            rev: Number(item.rev) || 0,
            updatedAt: Number(item.updatedAt) || 0,
          });
        }
      }
      if (!this.syncSlots.has("notes")) {
        this.syncSlots.set("notes", {
          value: this.notes,
          rev: this.notesUpdatedAt > 0 ? 1 : 0,
          updatedAt: this.notesUpdatedAt,
        });
      }
      if (!this.syncSlots.has("characters")) {
        this.syncSlots.set("characters", {
          value: this.characters,
          rev: this.characters.length ? 1 : 0,
          updatedAt: 0,
        });
      }
    });

    // 心跳由 DO 处理，用于刷新 lastSeen 并清理掉线连接

  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/init") {
      return this.init(request);
    }

    if (url.pathname === "/meta") {
      return Response.json({
        exists: Boolean(this.gmToken),
        rev: this.rev,
        bridgeOnline: this.hasSealHost(),
      });
    }

    // Worker 上传素材后回调通知，主持人端收到后再刷新全资源统计
    if (url.pathname === "/storage-changed" && request.method === "POST") {
      this.notifyStorageChanged();
      return Response.json({ ok: true });
    }

    // 供 Worker 校验素材读写凭证；只返回角色，不回传凭证本身
    if (url.pathname === "/verify" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const token = body?.token;
      let role = null;
      if (typeof token === "string" && token) {
        if (token === this.gmToken) role = "gm";
        else if (token === this.playerToken) role = "player";
      }
      return Response.json({ role });
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }

    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1]);
    const clientIp = String(
      request.headers.get("x-cueboard-client-ip") ?? "",
    ).trim();
    pair[1].serializeAttachment({
      pid: null,
      authed: false,
      ip: clientIp,
      connectionId: crypto.randomUUID(),
    });

    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async init(request) {
    if (this.gmToken) {
      return Response.json({ ok: false, error: "房间已初始化" }, { status: 409 });
    }
    const body = await request.json().catch(() => null);
    const gmToken = body?.gmToken;
    const playerToken = body?.playerToken;
    if (typeof gmToken !== "string" || typeof playerToken !== "string") {
      return Response.json({ ok: false, error: "缺少凭证" }, { status: 400 });
    }

    this.gmToken = gmToken;
    this.playerToken = playerToken;
    await this.state.storage.put({
      [KEY.gmToken]: gmToken,
      [KEY.playerToken]: playerToken,
      [KEY.rev]: 0,
    });
    return Response.json({ ok: true });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string") {
      this.sendError(ws, "invalid_message", "只接受文本消息");
      return;
    }

    // 纯文本心跳：刷新最后活跃时间，并顺手清理已掉线的 socket
    if (message === "ping") {
      this.touch(ws);
      if (this.pruneStale()) {
        this.broadcastPresence();
      }
      try {
        ws.send("pong");
      } catch {
        // 连接已断开
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      this.sendError(ws, "invalid_json", "消息不是合法 JSON");
      return;
    }

    const att = ws.deserializeAttachment() || {};

    // 未认证的连接只允许 hello
    if (!att.authed) {
      if (msg.t !== TYPES.hello) {
        this.sendError(ws, "unauthorized", "请先发送 hello");
        ws.close(CLOSE.unauthorized, "hello required");
        return;
      }
      await this.handleHello(ws, msg);
      return;
    }

    this.touch(ws);

    if (!this.allow(att.pid, msg.t)) {
      this.sendError(ws, "rate_limited", "消息过于频繁");
      return;
    }

    const bytes = new TextEncoder().encode(message).byteLength;

    switch (msg.t) {
      case TYPES.stagePublish:
        await this.handleStagePublish(ws, att, msg, bytes);
        break;
      case TYPES.rollPublish:
        await this.handleRollPublish(ws, att, msg);
        break;
      case TYPES.command:
        await this.handleCommand(ws, att, msg);
        break;
      case TYPES.characters:
        await this.handleLegacyCharacters(ws, att);
        break;
      case TYPES.charactersSave:
        await this.handleCharactersSave(ws, att, msg);
        break;
      case TYPES.bind:
        await this.handleBind(ws, att, msg);
        break;
      case TYPES.clues:
        await this.handleClues(ws, att, msg);
        break;
      case TYPES.scSend:
        await this.handleScSend(ws, att, msg);
        break;
      case TYPES.scClear:
        await this.handleScClear(ws, att);
        break;
      case TYPES.cmdSend:
        await this.handleCmdSend(ws, att, msg);
        break;
      case TYPES.cmdClear:
        await this.handleCmdClear(ws, att);
        break;
      case TYPES.view:
        await this.handleView(ws, att, msg);
        break;
      case TYPES.viewport:
        await this.handleViewport(ws, att, msg);
        break;
      case TYPES.profileName:
        this.handleProfileName(ws, att, msg);
        break;
      case TYPES.whiteboardPublish:
        await this.handleWhiteboardPublish(ws, att, msg);
        break;
      case TYPES.whiteboardUpdate:
        await this.handleWhiteboardUpdate(ws, att, msg);
        break;
      case TYPES.rollsClear:
        await this.handleRollsClear(ws, att);
        break;
      case TYPES.ping:
        if (this.pruneStale()) {
          this.broadcastPresence();
        }
        this.send(ws, {
          t: TYPES.pong,
          rev: this.rev,
          ...(Number.isFinite(msg.ts) ? { ts: msg.ts } : {}),
        });
        break;
      case TYPES.latency:
        this.handleLatency(ws, msg);
        break;
      case TYPES.voiceJoin:
        this.handleVoiceJoin(ws, att);
        break;
      case TYPES.voiceLeave:
        this.handleVoiceLeave(ws);
        break;
      case TYPES.voiceMic:
        this.handleVoiceMic(ws, att, msg);
        break;
      case TYPES.voiceIssue:
        this.handleVoiceIssue(ws, att, msg);
        break;
      case TYPES.voiceSignal:
        this.handleVoiceSignal(ws, att, msg);
        break;
      case TYPES.voiceStats:
        this.handleVoiceStats(ws, msg);
        break;
      case TYPES.voiceIce:
        await this.handleVoiceIce(ws);
        break;
      case TYPES.audioState:
        await this.handleAudioState(ws, att, msg);
        break;
      case TYPES.notesSet:
        await this.handleNotesSet(ws, att, msg);
        break;
      case TYPES.syncSet:
        await this.handleSyncSet(ws, att, msg);
        break;
      case TYPES.assetCache:
        this.handleAssetCache(ws, att, msg);
        break;
      case TYPES.sealStatus:
        this.handleSealStatus(ws, msg);
        break;
      case TYPES.sealResult:
        await this.handleSealResult(ws, att, msg);
        break;
      default:
        this.sendError(ws, "unknown_type", `未知消息类型: ${String(msg.t)}`);
    }
  }

  async handleHello(ws, msg) {
    const token = typeof msg.token === "string" ? msg.token : "";
    let role = null;
    if (token && token === this.gmToken) {
      role = "gm";
    } else if (token && token === this.playerToken) {
      role = "player";
    }
    if (!role) {
      ws.close(CLOSE.unauthorized, "invalid token");
      return;
    }

    const name =
      String(msg.name ?? "")
        .trim()
        .slice(0, LIMITS.maxNameLength) || (role === "gm" ? "GM" : "玩家");
    const att = ws.deserializeAttachment() || {};
    const clientIp = normalizeClientIp(att.ip);
    let pid;
    if (role === "player" && clientIp) {
      pid = await playerIdFromIp(clientIp);
    } else {
      const rawId = typeof msg.id === "string" ? msg.id.trim() : "";
      pid = /^[a-zA-Z0-9-]{8,64}$/.test(rawId)
        ? rawId
        : crypto.randomUUID();
    }
    const pendingKey =
      role === "gm" ? "gm" : role === "player" ? `player:${pid}` : "";
    // 断线后在延迟播报窗口内重连：取消待播报的掉线提醒，并按未离开处理进房提醒
    const resumedFromDrop = pendingKey
      ? await this.cancelPendingNotice(pendingKey)
      : false;
    // 同一玩家可能因刷新/重连短暂保留旧连接，检测到已有连接时不重复播报进房
    const returning = resumedFromDrop || this.hasConnection(ws, pid, role);
    // 主持人多端（gm_hub / 网页）任一连接在线即视为在线，不重复播报连接变化
    const returningGm = role === "gm" && this.hasRoleConnection(ws, "gm");
    // 玩家仍叫默认名且未绑定角色时，等其提交名称后再播报，避免出现“玩家 进入了房间”
    const hasBinding = role === "player" && Boolean(this.bindings[pid]);
    const announceNow =
      role === "player" &&
      !returning &&
      (hasBinding || (name !== "玩家" && name.length > 0));
    ws.serializeAttachment({
      pid,
      name,
      role,
      authed: true,
      ip: typeof att.ip === "string" ? att.ip : "",
      connectionId:
        typeof att.connectionId === "string" && att.connectionId
          ? att.connectionId
          : crypto.randomUUID(),
      lastSeen: Date.now(),
      latency: null,
      voice: false,
      voicePath: null,
      mic: false,
      lastVoiceIssueKind: "",
      lastVoiceIssueAt: 0,
      joinedAnnounced: role !== "player" ? true : returning ? true : announceNow,
      cachedBytes: 0,
      sealOnline: false,
      sealSynced: false,
    });

    const stage = (await this.state.storage.get(KEY.stage)) ?? null;
    this.send(ws, {
      t: TYPES.welcome,
      rev: this.rev,
      stage,
      hasWhiteboard: Boolean(this.whiteboard),
      rolls: this.rolls,
      characters: this.characters,
      clues: this.cluesFor(role),
      you: {
        id: pid,
        name: this.bindings[pid] ?? name,
        role,
        character: this.bindings[pid] ?? null,
      },
      players: this.players(),
      sync: this.syncSnapshots(role),
      ...(role === "gm" ? { playerToken: this.playerToken } : {}),
    });
    this.send(ws, { t: TYPES.view, view: this.view });
    if (role === "gm") {
      this.send(ws, {
        t: TYPES.notes,
        text: this.notes,
        updatedAt: this.notesUpdatedAt,
      });
    }
    // 主持人端重连时补发当前剧情快照，确保本地 gm_hub 项目能同步线上最新图层
    if (stage && role === "gm") {
      this.send(ws, { t: TYPES.stage, rev: this.rev, stage });
    }
    if (this.viewport) {
      this.send(ws, {
        t: TYPES.viewport,
        x: this.viewport.x,
        y: this.viewport.y,
      });
    }
    if (this.whiteboard) {
      this.send(ws, { t: TYPES.whiteboard, ...this.whiteboard });
    }
    if (this.audioState) {
      this.send(ws, { t: TYPES.audioState, ...this.audioState });
    }
    if (this.scRequest && Date.now() - this.scRequest.at < SC_TTL_MS) {
      this.send(ws, { t: TYPES.sc, ...this.scRequest });
    }
    if (this.cmdRequest && Date.now() - this.cmdRequest.at < SC_TTL_MS) {
      this.send(ws, { t: TYPES.cmd, ...this.cmdRequest });
    }
    this.broadcastPresence();
    if (role === "player" && announceNow) {
      this.broadcastNotice(
        `${this.participantName({ role, pid, name })} 进入了房间`,
        { level: "success", exclude: ws },
      );
    }
    if (role === "gm" && !returningGm && this.gmInterrupted) {
      // 主持人此前是异常断线，重连后补发恢复提醒
      this.gmInterrupted = false;
      await this.state.storage.delete(KEY.gmInterrupted);
      this.broadcastNotice("主持人已重新连接", { level: "success" });
    }
  }

  async handleStagePublish(ws, att, msg, bytes) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有 GM 可以发布剧情");
      return;
    }
    if (bytes > LIMITS.stageBytes) {
      this.sendError(ws, "too_large", "剧情快照超出大小上限");
      ws.close(CLOSE.tooLarge, "stage too large");
      return;
    }
    const invalid = validateStage(msg.stage);
    if (invalid) {
      this.sendError(ws, "invalid_stage", invalid);
      return;
    }

    this.rev += 1;
    await this.state.storage.put({ [KEY.rev]: this.rev, [KEY.stage]: msg.stage });
    this.broadcast({ t: TYPES.stage, rev: this.rev, stage: msg.stage });
  }

  /** gm_hub 本地骰子结果也进公开 roll feed，网页与其他客户端都能看到 */
  async handleRollPublish(ws, att, msg) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有 GM 可以发布骰点");
      return;
    }
    const text = String(msg.text ?? "")
      .trim()
      .slice(0, LIMITS.maxRollTextLength);
    if (!text) {
      this.sendError(ws, "invalid_roll", "骰点内容为空");
      return;
    }
    const roll = {
      id: crypto.randomUUID(),
      playerId: att.pid,
      name: att.name || "GM",
      at: Date.now(),
      detail: text,
    };
    this.rolls.push(roll);
    if (this.rolls.length > 50) {
      this.rolls.shift();
    }
    await this.state.storage.put(KEY.rolls, this.rolls);
    this.broadcast({ t: TYPES.roll, roll });
  }

  /** 指令防抖：同一连接在防抖窗口内的后续指令返回 true，由调用方忽略 */
  shouldDebounceCommand(key) {
    const now = Date.now();
    const last = this.commandDebounce.get(key);
    if (last !== undefined && now - last < COMMAND_DEBOUNCE_MS) {
      return true;
    }
    if (this.commandDebounce.size > 200) {
      for (const [item, at] of this.commandDebounce) {
        if (now - at >= COMMAND_DEBOUNCE_MS) this.commandDebounce.delete(item);
      }
    }
    this.commandDebounce.set(key, now);
    return false;
  }

  /** 网页输入的骰点/检定/插件指令统一转给海豹执行 */
  async handleCommand(ws, att, msg) {
    const isGm = att.role === "gm";
    const text = String(msg.text ?? "").trim().slice(0, 300);
    if (!text) {
      this.sendError(ws, "invalid_command", "指令为空");
      return;
    }
    if (!this.hasSealHost()) {
      this.sendError(ws, "seal_offline", "海豹未连接，无法执行指令");
      return;
    }
    let pid = att.pid;
    let name = att.name || (isGm ? "GM" : "玩家");
    let card = null;
    const boundName = this.bindings[att.pid];
    if (!isGm) {
      const targetPid =
        typeof msg.targetPid === "string" ? msg.targetPid.trim() : "";
      if (targetPid && targetPid !== att.pid) {
        this.sendError(ws, "forbidden", "只能对自己执行指令");
        return;
      }
      if (boundName) {
        name = boundName;
        card = this.characters.find((item) => item.name === boundName) ?? null;
      }
    } else {
      name = att.name || "GM";
      const targetPid =
        typeof msg.targetPid === "string" ? msg.targetPid.trim() : "";
      if (targetPid) {
        const targetName = this.bindings[targetPid];
        const targetCharacter = targetName
          ? this.characters.find((item) => item.name === targetName) ?? null
          : null;
        if (!targetName || !targetCharacter) {
          this.sendError(ws, "not_bound", "目标玩家尚未绑定角色卡");
          return;
        }
        pid = targetPid;
        name = targetName;
        card = targetCharacter;
      }
    }
    if (
      this.shouldDebounceCommand(
        att.connectionId ? `conn:${att.connectionId}` : `${att.role}:${att.pid}`,
      )
    ) {
      return;
    }
    this.requestSeal(
      { type: "command", text, name, card, role: att.role },
      { ws, pid, name },
    );
  }

  async pushRoll(roll) {
    this.rolls.push(roll);
    if (this.rolls.length > 50) {
      this.rolls.shift();
    }
    await this.state.storage.put(KEY.rolls, this.rolls);
    this.broadcast({ t: TYPES.roll, roll });
  }

  /** 旧的外部角色卡同步通道（骰娘/Q 群）：网页已改为原生管理，不再接收 */
  async handleLegacyCharacters(ws, att) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有 GM 可以同步角色卡");
      return;
    }
    this.sendError(
      ws,
      "legacy_characters",
      "角色卡已改由网页主持人面板维护，外部同步已停用",
    );
  }

  /** 网页主持人面板保存角色卡：房间服务端作为唯一数据源 */
  async handleCharactersSave(ws, att, msg) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有 GM 可以同步角色卡");
      return;
    }
    const invalid = validateCharacters(msg.characters);
    if (invalid) {
      this.sendError(ws, "invalid_characters", invalid);
      return;
    }
    await this.commitSyncSlot("characters", msg.characters);
  }

  async handleBind(ws, att, msg) {
    const name = String(msg.name ?? "").trim().slice(0, 32);

    if (!name) {
      delete this.bindings[att.pid];
      await this.persistBindings();
      this.broadcastPresence();
      this.send(ws, { t: TYPES.bound, character: null });
      return;
    }

    const exists = this.characters.some((item) => item.name === name);
    if (!exists) {
      this.sendError(ws, "character_not_found", "角色卡不存在");
      return;
    }
    const owner = Object.entries(this.bindings).find(
      ([pid, value]) => value === name && pid !== att.pid,
    );
    if (owner) {
      this.sendError(ws, "character_taken", "该角色已被其他人绑定");
      return;
    }

    this.bindings[att.pid] = name;
    await this.persistBindings();
    this.broadcastPresence();
    this.send(ws, { t: TYPES.bound, character: name });
    // 未填名称直接绑定角色的玩家，在绑定成功时补发进房提醒
    if (att.role === "player" && att.joinedAnnounced === false) {
      ws.serializeAttachment({ ...att, joinedAnnounced: true });
      this.broadcastNotice(`${name} 进入了房间`, {
        level: "success",
        exclude: ws,
      });
    }
  }

  async handleClues(ws, att, msg) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有 GM 可以发布资料");
      return;
    }
    const invalid = validateClues(msg.clues);
    if (invalid) {
      this.sendError(ws, "invalid_clues", invalid);
      return;
    }
    this.clues = msg.clues;
    await this.state.storage.put(KEY.clues, this.clues);
    this.broadcastClues();
  }

  /** 理智检定由 GM 主动下发，玩家端只看到一条待触发的提示 */
  async handleScSend(ws, att, msg) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有 GM 可以下发理智检定");
      return;
    }
    const loss = normalizeScLoss(msg.loss ?? "0/1");
    if (!loss) {
      this.sendError(
        ws,
        "invalid_sc",
        "理智损失公式无效，例：1、0/1、1/d4",
      );
      return;
    }
    this.scRequest = {
      id: crypto.randomUUID(),
      at: Date.now(),
      by: att.name,
      loss,
    };
    await this.state.storage.put(KEY.scRequest, this.scRequest);
    this.broadcast({ t: TYPES.sc, ...this.scRequest });
  }

  /** 主持人清除本次理智检定下发 */
  async handleScClear(ws, att) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有 GM 可以清除理智检定");
      return;
    }
    this.scRequest = null;
    await this.state.storage.delete(KEY.scRequest);
    this.broadcast({ t: TYPES.scClear });
  }

  /** 主持人下发指令给指定玩家或全体，玩家点击后再作为自己发给海豹 */
  async handleCmdSend(ws, att, msg) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有 GM 可以下发指令");
      return;
    }
    const command = String(msg.command ?? "").trim().slice(0, 300);
    if (!command) {
      this.sendError(ws, "invalid_command", "指令为空");
      return;
    }
    const targetPid =
      typeof msg.targetPid === "string" && msg.targetPid.trim()
        ? msg.targetPid.trim().slice(0, 64)
        : null;
    this.cmdRequest = {
      id: crypto.randomUUID(),
      at: Date.now(),
      by: att.name,
      command,
      targetPid,
    };
    await this.state.storage.put(KEY.cmdRequest, this.cmdRequest);
    this.broadcast({ t: TYPES.cmd, ...this.cmdRequest });
  }

  async handleCmdClear(ws, att) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有 GM 可以清除指令下发");
      return;
    }
    this.cmdRequest = null;
    await this.state.storage.delete(KEY.cmdRequest);
    this.broadcast({ t: TYPES.cmdClear });
  }

  /** 主持人清空公开 roll feed（全局） */
  async handleRollsClear(ws, att) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有 GM 可以清空骰点记录");
      return;
    }
    this.rolls = [];
    await this.state.storage.put(KEY.rolls, []);
    this.broadcast({ t: TYPES.rollsCleared });
  }

  whiteboardKey() {
    return `whiteboard/${this.state.id.toString()}/scene.json`;
  }

  async loadWhiteboard() {
    try {
      if (!this.env?.ASSETS) return null;
      const object = await this.env.ASSETS.get(this.whiteboardKey());
      if (!object) return null;
      const data = JSON.parse(await object.text());
      if (!data || !Array.isArray(data.elements)) return null;
      return {
        rev: Number(data.rev) || 0,
        elements: data.elements,
        appState:
          data.appState && typeof data.appState === "object"
            ? data.appState
            : {},
        files: Array.isArray(data.files) ? data.files : [],
        updatedAt: Number(data.updatedAt) || 0,
      };
    } catch {
      return null;
    }
  }

  async persistWhiteboard() {
    if (!this.whiteboard || !this.env?.ASSETS) return;
    await this.env.ASSETS.put(
      this.whiteboardKey(),
      JSON.stringify(this.whiteboard),
      { httpMetadata: { contentType: "application/json" } },
    );
  }

  sanitizeWhiteboardAppState(raw) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const key of WHITEBOARD_APP_STATE_KEYS) {
      if (raw[key] === undefined) continue;
      try {
        out[key] = JSON.parse(JSON.stringify(raw[key]));
      } catch {
        // 忽略无法序列化的字段
      }
    }
    return out;
  }

  sanitizeWhiteboardFiles(raw) {
    if (raw == null) return { files: [] };
    if (!Array.isArray(raw)) return { error: "files 必须是数组" };
    if (raw.length > WHITEBOARD_MAX_FILES) {
      return { error: "白板文件数量过多" };
    }
    const files = [];
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { error: "白板文件条目无效" };
      }
      const id = typeof item.id === "string" ? item.id : "";
      const hash = typeof item.hash === "string" ? item.hash : "";
      const mimeType =
        typeof item.mimeType === "string" && item.mimeType
          ? item.mimeType.slice(0, 64)
          : "application/octet-stream";
      if (!id || !HASH_RE.test(hash)) {
        return { error: "白板文件缺少 id 或 hash" };
      }
      files.push({
        id,
        hash,
        mimeType,
        created: Number.isFinite(item.created) ? item.created : Date.now(),
        version: Number.isFinite(item.version) ? item.version : 1,
      });
    }
    return { files };
  }

  sanitizeWhiteboardElements(raw) {
    if (!Array.isArray(raw)) return { error: "elements 必须是数组" };
    if (raw.length > WHITEBOARD_MAX_ELEMENTS) {
      return { error: `白板元素超过 ${WHITEBOARD_MAX_ELEMENTS}` };
    }
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { error: "白板元素条目无效" };
      }
      if (typeof item.id !== "string" || !item.id) {
        return { error: "白板元素缺少 id" };
      }
      if (typeof item.type !== "string" || !item.type) {
        return { error: "白板元素缺少 type" };
      }
    }
    try {
      if (JSON.stringify(raw).length > WHITEBOARD_MAX_BYTES) {
        return { error: "白板元素数据过大" };
      }
    } catch {
      return { error: "白板元素无法序列化" };
    }
    return { elements: raw };
  }

  /** GM 更新可编辑全部；玩家只能移动绑定给自己的 token */
  ownerMatches(element, att) {
    const owner = element?.customData?.cueboardOwner;
    if (!owner || typeof owner !== "object") return false;
    if (owner.pid && owner.pid === att.pid) return true;
    if (owner.character && this.bindings[att.pid] === owner.character) {
      return true;
    }
    return false;
  }

  async handleView(ws, att, msg) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有 GM 可以切换视图");
      return;
    }
    const view = msg.view === "whiteboard" ? "whiteboard" : "stage";
    this.view = view;
    await this.state.storage.put(KEY.view, view);
    this.broadcast({ t: TYPES.view, view });
  }

  async handleViewport(ws, att, msg) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有 GM 可以同步白板视图");
      return;
    }
    const x = Number(msg.x);
    const y = Number(msg.y);
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      Math.abs(x) > 1e9 ||
      Math.abs(y) > 1e9
    ) {
      return;
    }
    if (
      this.viewport &&
      Math.abs(this.viewport.x - x) < 0.01 &&
      Math.abs(this.viewport.y - y) < 0.01
    ) {
      return;
    }
    this.viewport = { x, y };
    await this.state.storage.put(KEY.viewport, this.viewport);
    this.broadcast({ t: TYPES.viewport, x, y });
  }

  async handleWhiteboardPublish(ws, att, msg) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有 GM 可以发布白板");
      return;
    }
    const elementsResult = this.sanitizeWhiteboardElements(msg.elements);
    if (elementsResult.error) {
      this.sendError(ws, "invalid_whiteboard", elementsResult.error);
      return;
    }
    const filesResult = this.sanitizeWhiteboardFiles(msg.files);
    if (filesResult.error) {
      this.sendError(ws, "invalid_whiteboard", filesResult.error);
      return;
    }
    this.whiteboard = {
      rev: (this.whiteboard?.rev || 0) + 1,
      elements: elementsResult.elements,
      appState: this.sanitizeWhiteboardAppState(msg.appState),
      files: filesResult.files,
      updatedAt: Date.now(),
    };
    await this.persistWhiteboard();
    this.broadcast({ t: TYPES.whiteboard, ...this.whiteboard });
  }

  async handleWhiteboardUpdate(ws, att, msg) {
    const elementsResult = this.sanitizeWhiteboardElements(msg.elements);
    if (elementsResult.error) {
      this.sendError(ws, "invalid_whiteboard", elementsResult.error);
      return;
    }
    const incoming = elementsResult.elements;

    if (att.role === "gm") {
      if (!this.whiteboard) {
        this.whiteboard = {
          rev: 0,
          elements: [],
          appState: {},
          files: [],
          updatedAt: 0,
        };
      }
      const map = new Map(
        this.whiteboard.elements.map((item) => [item.id, item]),
      );
      for (const item of incoming) {
        map.set(item.id, item);
      }
      let elements = [...map.values()];
      if (Array.isArray(msg.order)) {
        const known = new Set(map.keys());
        const ordered = [];
        const used = new Set();
        for (const id of msg.order) {
          if (typeof id !== "string" || !known.has(id) || used.has(id)) {
            continue;
          }
          ordered.push(map.get(id));
          used.add(id);
        }
        for (const item of elements) {
          if (!used.has(item.id)) ordered.push(item);
        }
        elements = ordered;
      }
      const appPatch = this.sanitizeWhiteboardAppState(msg.appState);
      Object.assign(this.whiteboard.appState, appPatch);
      const filesResult = this.sanitizeWhiteboardFiles(msg.files);
      if (filesResult.error) {
        this.sendError(ws, "invalid_whiteboard", filesResult.error);
        return;
      }
      const fileMap = new Map(
        this.whiteboard.files.map((item) => [item.id, item]),
      );
      for (const file of filesResult.files) {
        fileMap.set(file.id, file);
      }
      this.whiteboard.files = [...fileMap.values()];
      this.whiteboard.elements = elements;
      this.whiteboard.rev += 1;
      this.whiteboard.updatedAt = Date.now();
      await this.persistWhiteboard();
      this.broadcast({
        t: TYPES.whiteboardUpdate,
        rev: this.whiteboard.rev,
        elements: incoming,
        ...(Array.isArray(msg.order) ? { order: msg.order } : {}),
        ...(Object.keys(appPatch).length ? { appState: appPatch } : {}),
        ...(filesResult.files.length ? { files: filesResult.files } : {}),
      });
      return;
    }

    // 玩家只能移动已绑定的 token
    if (!this.whiteboard) return;
    const stored = new Map(
      this.whiteboard.elements.map((item) => [item.id, item]),
    );
    const applied = [];
    for (const item of incoming) {
      const current = stored.get(item.id);
      if (!current || !this.ownerMatches(current, att)) continue;
      if (item.isDeleted) continue;
      const merged = {
        ...current,
        x: Number.isFinite(item.x) ? item.x : current.x,
        y: Number.isFinite(item.y) ? item.y : current.y,
        version: Number.isInteger(item.version)
          ? Math.max(Number(current.version) || 0, item.version)
          : current.version,
        versionNonce: Number.isInteger(item.versionNonce)
          ? item.versionNonce
          : current.versionNonce,
        updated: Number.isFinite(item.updated)
          ? item.updated
          : current.updated,
      };
      stored.set(item.id, merged);
      applied.push(merged);
    }
    if (!applied.length) return;
    this.whiteboard.elements = [...stored.values()];
    this.whiteboard.rev += 1;
    this.whiteboard.updatedAt = Date.now();
    await this.persistWhiteboard();
    this.broadcast({
      t: TYPES.whiteboardUpdate,
      rev: this.whiteboard.rev,
      elements: applied,
    });
  }

  /** 当前连接中声明了本机海豹桥在线的 GM 主持人端 */
  sealHostSocket() {
    const now = Date.now();
    for (const socket of this.state.getWebSockets()) {
      if (socket.readyState !== 1) continue;
      const att = socket.deserializeAttachment();
      if (!att?.authed || att.role !== "gm" || !att.sealOnline) continue;
      if (att.lastSeen && now - att.lastSeen > ONLINE_TTL_MS) continue;
      return socket;
    }
    return null;
  }

  hasSealHost() {
    return Boolean(this.sealHostSocket());
  }

  /** 主持人端上报本机海豹插件桥是否在线 */
  handleSealStatus(ws, msg) {
    const att = ws.deserializeAttachment();
    if (!att?.authed || att.role !== "gm") return;
    const online = msg.online === true;
    if (online) {
      const firstSync = !att.sealSynced;
      ws.serializeAttachment({ ...att, sealOnline: true, sealSynced: true });
      if (firstSync) this.sendCardsSync(ws);
      this.pumpSealQueue();
      return;
    }
    if (!att.sealOnline && !att.sealSynced) return;
    ws.serializeAttachment({ ...att, sealOnline: false, sealSynced: false });
  }

  sendCardsSync(host) {
    if (!host || host.readyState !== 1) return;
    this.send(host, {
      t: TYPES.sealRequest,
      event: {
        eventId: crypto.randomUUID(),
        type: "cards:sync",
        cards: this.characters,
      },
    });
  }

  markCardsChanged() {
    const host = this.sealHostSocket();
    if (host) this.sendCardsSync(host);
  }

  requestSeal(event, pendingInfo) {
    if (!this.sealHostSocket()) return false;
    this.sealQueue.push({ event, pendingInfo });
    this.pumpSealQueue();
    return true;
  }

  /** 逐个派发海豹请求，只有上一个返回结果或超时后才发下一个 */
  pumpSealQueue() {
    if (this.sealActive || !this.sealQueue.length) return;
    const host = this.sealHostSocket();
    if (!host) return;
    const job = this.sealQueue.shift();
    const requestId = crypto.randomUUID();
    const timer = setTimeout(
      () => this.expireSealRequest(requestId),
      BRIDGE_RESULT_TIMEOUT_MS,
    );
    this.sealActive = { requestId, job, timer };
    this.send(host, {
      t: TYPES.sealRequest,
      event: { ...job.event, eventId: crypto.randomUUID(), requestId },
    });
  }

  expireSealRequest(requestId) {
    const active = this.sealActive;
    if (!active || active.requestId !== requestId) return;
    this.sealActive = null;
    if (active.timer) clearTimeout(active.timer);
    const pending = active.job.pendingInfo;
    this.sendError(pending.ws, "bridge_timeout", "海豹未返回结果");
    this.pumpSealQueue();
  }

  /** 主持人端回传本机海豹执行结果 */
  async handleSealResult(ws, att, msg) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有主持人端可以回传海豹结果");
      return;
    }
    const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
    const active = this.sealActive;
    if (!active || !requestId || active.requestId !== requestId) return;
    this.sealActive = null;
    if (active.timer) clearTimeout(active.timer);
    try {
      await this.applySealResult(active.job.pendingInfo, msg);
    } finally {
      this.pumpSealQueue();
    }
  }

  async applySealResult(pending, msg) {
    if (msg.ok !== true) {
      this.sendError(
        pending.ws,
        "seal_error",
        String(msg.error || "海豹执行失败").slice(0, 120),
      );
      return;
    }

    const result = msg.result;
    const rawReplies = Array.isArray(result?.replies)
      ? result.replies
      : typeof result?.text === "string"
        ? [result.text]
        : [];
    const replies = rawReplies
      .filter((item) => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 6);
    const updates =
      result?.updates &&
      typeof result.updates === "object" &&
      !Array.isArray(result.updates)
        ? result.updates
        : null;
    if (updates) {
      const character = this.characters.find(
        (item) => item.name === pending.name,
      );
      if (character) {
        let changed = false;
        const merge = (source, target, max) => {
          if (!source || typeof source !== "object" || Array.isArray(source)) {
            return target;
          }
          let next = target;
          for (const [key, value] of Object.entries(source)) {
            if (
              !key ||
              key.length > 32 ||
              !Number.isInteger(value) ||
              value < 0 ||
              value > max ||
              next[key] === value
            ) {
              continue;
            }
            if (next === target) next = { ...target };
            next[key] = value;
            changed = true;
          }
          return next;
        };
        const attributes = merge(
          updates.attributes,
          character.attributes ?? {},
          999,
        );
        const skills = merge(updates.skills, character.skills ?? {}, 99);
        if (changed) {
          character.attributes = attributes;
          character.skills = skills;
          await this.state.storage.put(KEY.characters, this.characters);
          this.broadcast({ t: TYPES.characters, characters: this.characters });
          this.markCardsChanged();
        }
      }
    }
    if (!replies.length) {
      this.sendError(pending.ws, "seal_empty", "骰娘没有返回内容");
      return;
    }
    const looksLikeDice = replies.some((reply) =>
      /(检定|掷骰|骰点|出值|挑战值|D20|d20|D100|d100|掷出|投掷)/.test(reply),
    );
    for (const reply of replies) {
      await this.pushRoll({
        id: crypto.randomUUID(),
        playerId: pending.pid,
        name: "骰娘",
        at: Date.now(),
        detail: reply.slice(0, 1000),
        source: (result?.dice || looksLikeDice) ? "seal-dice" : "seal",
      });
    }
  }

  /** 玩家只拿可见线索，避免未公开资料出现在客户端 */
  cluesFor(role) {
    return role === "gm"
      ? this.clues
      : this.clues.filter((item) => item.visible);
  }

  broadcastClues() {
    for (const socket of this.state.getWebSockets()) {
      const att = socket.deserializeAttachment();
      if (!att?.authed) continue;
      this.send(socket, {
        t: TYPES.clues,
        clues: this.cluesFor(att.role),
      });
    }
  }

  async persistBindings() {
    await this.state.storage.put(KEY.bindings, this.bindings);
  }

  async webSocketClose(ws, code, _reason, wasClean) {
    const abnormal =
      staleSockets.has(ws) ||
      errorSockets.has(ws) ||
      wasClean === false ||
      code === 1006 ||
      code === 4001 ||
      code === 4408;
    await this.notifyParticipantLeave(ws, abnormal);
    // 关闭中的 socket 可能还留在 getWebSockets 里，广播时主动排除
    this.broadcastPresence(ws);
  }

  async webSocketError(ws) {
    errorSockets.add(ws);
    await this.notifyParticipantLeave(ws, true);
    try {
      ws.close(1011, "socket error");
    } catch {
      // 已断开
    }
    this.broadcastPresence(ws);
  }

  allow(pid, type = "") {
    const slot = Math.floor(Date.now() / 1000);
    const highFrequency =
      type === TYPES.voiceSignal ||
      type === TYPES.voiceStats ||
      type === TYPES.latency ||
      type === TYPES.viewport ||
      type === TYPES.whiteboardUpdate;
    const limit = highFrequency
      ? LIMITS.highFrequencyMessagesPerSecond
      : LIMITS.messagesPerSecond;
    const key = `${pid}:${highFrequency ? "h" : "n"}`;
    const entry = this.rate.get(key);
    if (!entry || entry.slot !== slot) {
      this.rate.set(key, { slot, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= limit;
  }

  /** 刷新连接的最后活跃时间，供在线列表判断是否掉线 */
  touch(ws) {
    const att = ws.deserializeAttachment();
    if (!att?.authed) return;
    ws.serializeAttachment({ ...att, lastSeen: Date.now() });
  }

  /** GM 端同步 BGM 播放状态；玩家端据此从 R2 拉取音频本地同步播放 */
  async handleAudioState(ws, att, msg) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有 GM 可以同步 BGM 状态");
      return;
    }
    const trackId =
      typeof msg.trackId === "string" ? msg.trackId.trim().slice(0, 64) : "";
    const name =
      typeof msg.name === "string" ? msg.name.trim().slice(0, 120) : "";
    const rawHash =
      typeof msg.assetHash === "string" ? msg.assetHash.trim() : "";
    const assetHash = HASH_RE.test(rawHash) ? rawHash : "";
    const playing = msg.playing === true;
    const rawPos = Number(msg.positionMs);
    const positionMs = Number.isFinite(rawPos)
      ? Math.max(0, Math.min(86_400_000, Math.round(rawPos)))
      : 0;
    const loop = msg.loop !== false;
    const rawVolume = Number(msg.volume);
    const volume = Number.isFinite(rawVolume)
      ? Math.max(0, Math.min(1, rawVolume))
      : 0.15;
    const restEnabled = msg.restEnabled !== false;
    const rawRestPlayedMs = Number(msg.restPlayedMs);
    const restPlayedMs =
      Number.isFinite(rawRestPlayedMs) && rawRestPlayedMs > 0
        ? Math.min(86_400_000, Math.round(rawRestPlayedMs))
        : 0;
    // 节拍与循环区间：用于玩家端按 gm_hub 的循环点做无接缝交叉淡化
    const rawBpm = Number(msg.bpm);
    const bpm =
      Number.isFinite(rawBpm) && rawBpm > 0 && rawBpm <= 400
        ? Math.round(rawBpm * 100) / 100
        : 0;
    const rawLoopStart = Number(msg.loopStartMs);
    const loopStartMs =
      Number.isFinite(rawLoopStart) && rawLoopStart >= 0
        ? Math.min(86_400_000, Math.round(rawLoopStart))
        : 0;
    const rawLoopEnd = Number(msg.loopEndMs);
    const loopEndMs =
      Number.isFinite(rawLoopEnd) && rawLoopEnd > 0
        ? Math.min(86_400_000, Math.round(rawLoopEnd))
        : 0;
    const preload = [];
    if (Array.isArray(msg.preload)) {
      for (const item of msg.preload.slice(0, 4)) {
        if (!item || typeof item !== "object") continue;
        const hash =
          typeof item.assetHash === "string" ? item.assetHash.trim() : "";
        if (!HASH_RE.test(hash)) continue;
        preload.push({
          assetHash: hash,
          name: typeof item.name === "string" ? item.name.trim().slice(0, 120) : "",
        });
      }
    }
    const state = {
      trackId,
      name,
      assetHash,
      playing,
      positionMs,
      loop,
      volume,
      restEnabled,
      restPlayedMs,
      preload,
      ...(bpm > 0 ? { bpm } : {}),
      ...(loopStartMs > 0 ? { loopStartMs } : {}),
      ...(loopEndMs > loopStartMs ? { loopEndMs } : {}),
      at: Date.now(),
    };
    this.audioState = state;
    await this.state.storage.put(KEY.audioState, state);
    this.broadcast({ t: TYPES.audioState, ...state });
  }

  /** 主持人备注持久化并同步给所有 GM 连接（网页主持人端与 gm_hub） */
  async handleNotesSet(ws, att, msg) {
    if (att.role !== "gm") {
      this.sendError(ws, "forbidden", "只有主持人可以修改备注");
      return;
    }
    if (typeof msg.text !== "string") {
      this.sendError(ws, "invalid_notes", "备注内容无效");
      return;
    }
    if (msg.text.length > LIMITS.maxNotesLength) {
      this.sendError(
        ws,
        "too_large",
        `备注超过 ${LIMITS.maxNotesLength} 字`,
      );
      return;
    }
    await this.commitSyncSlot("notes", msg.text);
  }

  syncSnapshots(role) {
    const snapshots = {};
    for (const [key, config] of Object.entries(SYNC_SLOT_CONFIG)) {
      if (!config.roles.includes(role)) continue;
      const slot = this.syncSlots.get(key);
      if (!slot) continue;
      snapshots[key] = {
        value: slot.value,
        rev: slot.rev,
        updatedAt: slot.updatedAt,
      };
    }
    return snapshots;
  }

  async persistSyncSlots() {
    const object = {};
    for (const [key, slot] of this.syncSlots) {
      object[key] = slot;
    }
    await this.state.storage.put(KEY.syncSlots, object);
  }

  broadcastSyncSlot(key) {
    const config = SYNC_SLOT_CONFIG[key];
    const slot = this.syncSlots.get(key);
    if (!config || !slot) return;
    const payload = {
      t: TYPES.sync,
      key,
      value: slot.value,
      rev: slot.rev,
      updatedAt: slot.updatedAt,
    };
    for (const socket of this.state.getWebSockets()) {
      if (socket.readyState !== 1) continue;
      const att = socket.deserializeAttachment();
      if (!att?.authed || !config.roles.includes(att.role)) continue;
      this.send(socket, payload);
    }
  }

  async commitSyncSlot(key, value) {
    const config = SYNC_SLOT_CONFIG[key];
    if (!config) return;
    const slot = this.syncSlots.get(key);
    if (slot && JSON.stringify(slot.value) === JSON.stringify(value)) {
      this.broadcastSyncSlot(key);
      return;
    }
    const rev = (slot?.rev ?? 0) + 1;
    const updatedAt = Date.now();
    this.syncSlots.set(key, { value, rev, updatedAt });
    await this.persistSyncSlots();
    await config.apply.call(this, value, updatedAt);
  }

  /** 双向同步标准入口：可编辑共享字段统一走 sync:set / sync */
  async handleSyncSet(ws, att, msg) {
    const key = typeof msg.key === "string" ? msg.key : "";
    const config = SYNC_SLOT_CONFIG[key];
    if (!config) {
      this.sendError(ws, "invalid_sync_key", "未知同步项");
      return;
    }
    if (!config.roles.includes(att.role)) {
      this.sendError(ws, "forbidden", "无权修改该同步项");
      return;
    }
    const invalid = config.validate ? config.validate(msg.value) : null;
    if (invalid) {
      this.sendError(ws, "invalid_sync_value", invalid);
      return;
    }
    const slot = this.syncSlots.get(key);
    if (slot && JSON.stringify(slot.value) === JSON.stringify(msg.value)) {
      this.send(ws, { t: TYPES.sync, key, ...slot });
      return;
    }
    await this.commitSyncSlot(key, msg.value);
  }

  /** 玩家上报本地已缓存资源体积，供主持人资源清单展示 */
  handleAssetCache(ws, att, msg) {
    if (att.role !== "player") return;
    const raw = Number(msg.bytes);
    if (!Number.isFinite(raw) || raw < 0) return;
    const bytes = Math.min(10 * 1024 * 1024 * 1024, Math.round(raw));
    if (att.cachedBytes === bytes) return;
    ws.serializeAttachment({ ...att, cachedBytes: bytes });
    this.broadcastPresence();
  }

  notifyStorageChanged() {
    for (const socket of this.state.getWebSockets()) {
      if (socket.readyState !== 1) continue;
      const att = socket.deserializeAttachment();
      if (!att?.authed || att.role !== "gm") continue;
      this.send(socket, { t: TYPES.storageChanged, at: Date.now() });
    }
  }

  broadcastNotes() {
    const payload = {
      t: TYPES.notes,
      text: this.notes,
      updatedAt: this.notesUpdatedAt,
    };
    for (const socket of this.state.getWebSockets()) {
      if (socket.readyState !== 1) continue;
      const att = socket.deserializeAttachment();
      if (!att?.authed || att.role !== "gm") continue;
      this.send(socket, payload);
    }
  }

  /** 玩家填写/修改房间内显示名称；首次确定名称时补发进房提醒 */
  handleProfileName(ws, att, msg) {
    const name = String(msg.name ?? "").trim().slice(0, LIMITS.maxNameLength);
    if (!name) {
      this.sendError(ws, "invalid_name", "名称不能为空");
      return;
    }
    const changed = att.name !== name;
    const needAnnounce = att.role === "player" && att.joinedAnnounced === false;
    if (!changed && !needAnnounce) return;
    const next = {
      ...att,
      name,
      ...(needAnnounce ? { joinedAnnounced: true } : {}),
    };
    ws.serializeAttachment(next);
    this.broadcastPresence();
    if (needAnnounce) {
      this.broadcastNotice(`${this.participantName(next)} 进入了房间`, {
        level: "success",
        exclude: ws,
      });
    }
  }

  handleVoiceJoin(ws) {
    const att = ws.deserializeAttachment();
    if (!att?.authed) return;
    if (att.voice) return;
    ws.serializeAttachment({ ...att, voice: true, voicePath: null });
    this.broadcastPresence();
  }

  handleVoiceLeave(ws) {
    const att = ws.deserializeAttachment();
    if (!att?.authed) return;
    if (!att.voice && !att.voicePath) return;
    ws.serializeAttachment({ ...att, voice: false, voicePath: null, mic: false });
    this.broadcastPresence();
  }

  /** 麦克风开关经全局 notice 标准播报，避免各端各自推断状态 */
  handleVoiceMic(ws, att, msg) {
    if (!att?.authed || !att.voice) return;
    const on = msg.on === true;
    if (Boolean(att.mic) === on) return;
    ws.serializeAttachment({ ...att, mic: on });
    this.broadcastNotice(
      `${this.participantName(att)} ${on ? "打开了麦克风" : "关闭了麦克风"}`,
      { level: on ? "success" : "info", exclude: ws },
    );
  }

  /** 客户端上报音频链路异常：对端连接失败、麦克风或系统/窗口音频中断 */
  handleVoiceIssue(ws, att, msg) {
    if (!att?.authed || !att.voice) return;
    const kind = typeof msg.kind === "string" ? msg.kind : "";
    const details = {
      "peer-failed": "语音连接异常，正在重连",
      "mic-lost": "麦克风已断开",
      "system-lost":
        msg.source === "window" ? "窗口音频采集中断" : "系统音频采集中断",
    };
    const detail = details[kind];
    if (!detail) return;
    const issueKey =
      kind === "system-lost" ? `${kind}:${String(msg.source || "system")}` : kind;
    const now = Date.now();
    if (
      att.lastVoiceIssueKind === issueKey &&
      typeof att.lastVoiceIssueAt === "number" &&
      now - att.lastVoiceIssueAt < VOICE_ISSUE_COOLDOWN_MS
    ) {
      return;
    }
    const patch = {
      ...att,
      lastVoiceIssueKind: issueKey,
      lastVoiceIssueAt: now,
    };
    if (kind === "mic-lost") patch.mic = false;
    ws.serializeAttachment(patch);
    this.broadcastNotice(`${this.participantName(att)} ${detail}`, {
      level: "warn",
    });
  }

  /** 在语音成员之间转发 WebRTC 协商数据，服务端不解析也不中转媒体 */
  handleVoiceSignal(ws, att, msg) {
    const to = typeof msg.to === "string" ? msg.to : "";
    const data = msg.data;
    if (!to || to === att.pid) return;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const payload = { t: TYPES.voiceSignal, from: att.pid, data };
    for (const socket of this.state.getWebSockets()) {
      if (socket === ws || socket.readyState !== 1) continue;
      const peer = socket.deserializeAttachment();
      if (!peer?.authed || peer.pid !== to || !peer.voice) continue;
      this.send(socket, payload);
    }
  }

  /** 记录客户端上报的语音连接路径：打洞、中转或云端转发 */
  handleVoiceStats(ws, msg) {
    const att = ws.deserializeAttachment();
    if (!att?.authed || !att.voice) return;
    const path =
      msg.path === "relay" || msg.path === "p2p" || msg.path === "cloud"
        ? msg.path
        : null;
    if ((att.voicePath ?? null) === path) return;
    ws.serializeAttachment({ ...att, voicePath: path });
    this.broadcastPresence();
  }

  async handleVoiceIce(ws) {
    const iceServers = await this.iceServers();
    this.send(ws, { t: TYPES.voiceIce, iceServers });
  }

  /** 优先用 Cloudflare Realtime TURN 生成短期凭证，失败时退回 STUN */
  async iceServers() {
    const now = Date.now();
    if (this.iceCache && this.iceCache.expiresAt > now) {
      return this.iceCache.iceServers;
    }
    const env = this.env || {};
    let iceServers = [{ urls: DEFAULT_STUN_URLS }];
    let expiresAt = now + ICE_FALLBACK_CACHE_MS;
    const keyId = typeof env.TURN_KEY_ID === "string" ? env.TURN_KEY_ID.trim() : "";
    const keyToken =
      typeof env.TURN_KEY_API_TOKEN === "string"
        ? env.TURN_KEY_API_TOKEN.trim()
        : "";
    if (keyId && keyToken) {
      // 已配置 TURN 时失败只缓存 1 分钟，避免凭证错误长期占位
      expiresAt = now + 60 * 1000;
      try {
        const response = await fetch(
          `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${keyToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
          },
        );
        if (response.ok) {
          const data = await response.json();
          if (Array.isArray(data?.iceServers) && data.iceServers.length > 0) {
            iceServers = data.iceServers;
            expiresAt = now + (TURN_TTL_SECONDS - 3600) * 1000;
          }
        }
      } catch {
        // 凭证获取失败时先退回 STUN，稍后重试
      }
    }
    const staticUrls =
      typeof env.TURN_URLS === "string"
        ? env.TURN_URLS.split(",")
            .map((item) => item.trim())
            .filter(Boolean)
        : [];
    if (staticUrls.length && env.TURN_USERNAME && env.TURN_CREDENTIAL) {
      iceServers = [
        ...iceServers,
        {
          urls: staticUrls,
          username: String(env.TURN_USERNAME),
          credential: String(env.TURN_CREDENTIAL),
        },
      ];
    }
    this.iceCache = { iceServers, expiresAt };
    return iceServers;
  }

  /** 记录客户端上报的往返延迟并同步在线列表；短时波动不广播，只在持续掉线时提醒 */
  handleLatency(ws, msg) {
    const raw = Number(msg.rtt);
    if (!Number.isFinite(raw)) return;
    const att = ws.deserializeAttachment();
    if (!att?.authed) return;
    const latency = Math.max(0, Math.min(60_000, Math.round(raw)));
    ws.serializeAttachment({ ...att, latency });
    this.broadcastPresence();
  }

  /** 关闭超过心跳时限仍未活跃的连接；返回是否清理过 */
  pruneStale() {
    const now = Date.now();
    let removed = false;
    for (const socket of this.state.getWebSockets()) {
      const att = socket.deserializeAttachment();
      if (!att?.authed) continue;
      if (now - (Number(att.lastSeen) || 0) <= ONLINE_TTL_MS) continue;
      staleSockets.add(socket);
      try {
        socket.close(4408, "heartbeat timeout");
      } catch {
        // 已断开
      }
      removed = true;
    }
    return removed;
  }

  players(exclude = null) {
    const list = [];
    const byKey = new Map();
    const now = Date.now();
    for (const socket of this.state.getWebSockets()) {
      // 关闭中的连接不应再计入在线人数
      if (socket === exclude || socket.readyState !== 1) continue;
      const att = socket.deserializeAttachment();
      if (!att?.authed) continue;
      // 超过心跳时限的连接直接隐藏，等待下一轮 ping 清理
      if (att.lastSeen && now - att.lastSeen > ONLINE_TTL_MS) continue;
      // 同一身份可能因重连/热更新短暂保留多个 socket，只显示一条；
      // 主持人端 gm_hub 与网页主持人共用主持人身份，统一合并为一条
      const key = att.role === "gm" ? "gm" : `${att.role}:${att.pid}`;
      const latency = typeof att.latency === "number" ? att.latency : null;
      const voice = Boolean(att.voice);
      const voicePath = typeof att.voicePath === "string" ? att.voicePath : null;
      const existing = byKey.get(key);
      if (existing) {
        // 合并多端的状态，避免丢掉语音与延迟信息
        if (existing.latency == null && latency != null) existing.latency = latency;
        if (!existing.voice && voice) {
          existing.voice = true;
          existing.voicePath = voicePath;
          // 主持人可能有 gm_hub 与网页两个连接，语音代表必须指向真正加入语音的连接 pid
          if (att.role === "gm") existing.id = att.pid;
        } else if (
          existing.voice &&
          existing.voicePath == null &&
          voicePath != null
        ) {
          existing.voicePath = voicePath;
        }
        continue;
      }
      const entry = {
        id: att.pid,
        name:
          att.role === "gm"
            ? "主持人"
            : this.bindings[att.pid] ?? att.name,
        role: att.role,
        online: true,
        character:
          att.role === "gm" ? null : this.bindings[att.pid] ?? null,
        latency,
        voice,
        voicePath,
        ...(att.role === "player"
          ? {
              cachedBytes:
                Number.isFinite(Number(att.cachedBytes)) &&
                Number(att.cachedBytes) > 0
                  ? Math.round(Number(att.cachedBytes))
                  : 0,
            }
          : {}),
      };
      byKey.set(key, entry);
      list.push(entry);
    }
    return list;
  }

  broadcastPresence(exclude = null) {
    this.broadcast({ t: TYPES.presence, players: this.players(exclude) });
  }

  /** 连接展示名：主持人统一为“主持人”，玩家优先用绑定角色名 */
  participantName(att) {
    if (!att) return "玩家";
    if (att.role === "gm") return "主持人";
    return this.bindings[att.pid] || att.name || "玩家";
  }

  /** 是否存在同身份的其他活跃连接，用于避免重连/多标签重复播报 */
  hasConnection(ws, pid, role) {
    if (ws) {
      try {
        const current = ws.deserializeAttachment?.();
        if (
          current?.authed &&
          current.pid === pid &&
          current.role === role
        ) {
          return true;
        }
      } catch {
        // 忽略不可读附件
      }
    }
    for (const socket of this.state.getWebSockets()) {
      if (socket === ws || socket.readyState !== 1) continue;
      const other = socket.deserializeAttachment();
      if (other?.authed && other.pid === pid && other.role === role) {
        return true;
      }
    }
    return false;
  }

  /** 是否存在指定角色的其他活跃连接（主持人多端共用在线状态） */
  hasRoleConnection(ws, role) {
    for (const socket of this.state.getWebSockets()) {
      if (socket === ws || socket.readyState !== 1) continue;
      const other = socket.deserializeAttachment();
      if (other?.authed && other.role === role) return true;
    }
    return false;
  }

  /** 持久化待播报的断线提醒 */
  async persistPendingNotices() {
    if (!this.pendingNotices.size) {
      await this.state.storage.delete(KEY.pendingNotices);
      return;
    }
    const object = {};
    for (const [key, item] of this.pendingNotices) object[key] = item;
    await this.state.storage.put(KEY.pendingNotices, object);
  }

  /** 安排延迟掉线提醒；窗口内重连会取消，避免网络波动刷屏 */
  async schedulePendingNotice(key, item) {
    this.pendingNotices.set(key, item);
    await this.persistPendingNotices();
    const next = Math.min(
      ...[...this.pendingNotices.values()].map((entry) => entry.dueAt),
    );
    const current = await this.state.storage.getAlarm();
    if (current === null || next < current || current <= Date.now()) {
      await this.state.storage.setAlarm(next);
    }
  }

  async cancelPendingNotice(key) {
    if (!this.pendingNotices.has(key)) return false;
    this.pendingNotices.delete(key);
    await this.persistPendingNotices();
    return true;
  }

  /** DO alarm：触发已到期的掉线提醒 */
  async alarm() {
    const now = Date.now();
    let next = Infinity;
    let changed = false;
    for (const [key, item] of [...this.pendingNotices.entries()]) {
      if (item.dueAt > now) {
        next = Math.min(next, item.dueAt);
        continue;
      }
      this.pendingNotices.delete(key);
      changed = true;
      if (key === "gm") {
        this.gmInterrupted = true;
        await this.state.storage.put(KEY.gmInterrupted, true);
      }
      this.broadcastNotice(item.text, { level: item.level || "warn" });
    }
    if (changed) await this.persistPendingNotices();
    if (next < Infinity) {
      await this.state.storage.setAlarm(next);
    } else {
      await this.state.storage.deleteAlarm();
    }
  }

  /** 连接断开播报：正常离开立即提醒，异常断线延迟确认后提醒 */
  async notifyParticipantLeave(ws, abnormal = false) {
    if (leaveAnnouncedSockets.has(ws)) return;
    let att = null;
    try {
      att = ws.deserializeAttachment();
    } catch {
      att = null;
    }
    if (!att?.authed) return;
    if (att.role === "gm") {
      // 主持人多端任一连接断开都不提醒；正常关闭也不提醒，避免热重载误报
      if (this.hasRoleConnection(ws, "gm")) return;
      if (!abnormal) return;
      leaveAnnouncedSockets.add(ws);
      await this.schedulePendingNotice("gm", {
        text: "主持人网络异常，连接已中断",
        level: "warn",
        dueAt: Date.now() + NETWORK_DROP_NOTICE_DELAY_MS,
      });
      return;
    }
    if (att.role !== "player") return;
    // 还没播报过进入的玩家（如仍停留在名称弹窗）离开时不播报
    if (att.joinedAnnounced === false) return;
    for (const socket of this.state.getWebSockets()) {
      if (socket === ws || socket.readyState !== 1) continue;
      const other = socket.deserializeAttachment();
      if (
        other?.authed &&
        other.role === "player" &&
        other.pid === att.pid
      ) {
        return;
      }
    }
    leaveAnnouncedSockets.add(ws);
    const label = this.participantName(att);
    if (abnormal) {
      // 网络异常延迟播报：快速重连时不提醒
      await this.schedulePendingNotice(`player:${att.pid}`, {
        text: `${label} 网络异常掉线`,
        level: "warn",
        dueAt: Date.now() + NETWORK_DROP_NOTICE_DELAY_MS,
      });
      return;
    }
    this.broadcastNotice(`${label} 离开了房间`, {
      level: "warn",
      exclude: ws,
    });
  }

  /** 全局顶部提示标准：客户端顶部 Toast 队列统一消费 notice 广播 */
  broadcastNotice(text, options = {}) {
    const content = String(text ?? "").trim().slice(0, 200);
    if (!content) return;
    const levels = ["info", "success", "warn", "error"];
    const level = levels.includes(options.level) ? options.level : "info";
    const payload = {
      t: TYPES.notice,
      id: crypto.randomUUID(),
      level,
      text: content,
      at: Date.now(),
    };
    const exclude = options.exclude ?? null;
    for (const socket of this.state.getWebSockets()) {
      if (socket === exclude || socket.readyState !== 1) continue;
      const att = socket.deserializeAttachment();
      if (!att?.authed) continue;
      this.send(socket, payload);
    }
  }

  broadcast(payload) {
    const text = JSON.stringify(payload);
    for (const socket of this.state.getWebSockets()) {
      try {
        socket.send(text);
      } catch {
        // 连接已断开，等 close 回调统一处理
      }
    }
  }

  send(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // 忽略发送失败
    }
  }

  sendError(ws, code, message) {
    this.send(ws, { t: TYPES.error, code, message });
  }
}
