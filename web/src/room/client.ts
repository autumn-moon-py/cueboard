import type { ServerMessage } from "./types";

export type ConnStatus = "connecting" | "open" | "closed";

const HEARTBEAT_MS = 10_000;
const HEARTBEAT_TIMEOUT_MS = 35_000;
const RETRY_MAX_MS = 5_000;

type Options = {
  server: string;
  roomId: string;
  token: string;
  name: string;
  onStatus: (status: ConnStatus) => void;
  onMessage: (message: ServerMessage) => void;
  /** 凭证无效等不可恢复错误：停止自动重连并提示用户 */
  onFatal?: (message: string) => void;
};

// 玩家身份按标签页固定：重连/刷新能恢复绑定，GM 与玩家同浏览器也不会串号
function readPlayerId(): string {
  const pattern = /^[a-zA-Z0-9-]{8,64}$/;
  try {
    const existing = sessionStorage.getItem("cueboard:player-id");
    if (existing && pattern.test(existing)) {
      return existing;
    }
    const id = crypto.randomUUID();
    sessionStorage.setItem("cueboard:player-id", id);
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

// 房间客户端：负责凭证握手、心跳与断线重连。
// 重连成功后服务端会重发全量 welcome，本地无需保留增量状态。
export class RoomClient {
  private ws: WebSocket | null = null;
  private disposed = false;
  private retry = 0;
  private retryTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private lastAliveAt = 0;
  private pendingPingAt = 0;

  constructor(private readonly options: Options) {}

  connect() {
    this.disposed = false;
    this.open();
  }

  send(payload: unknown) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }
    ws.send(typeof payload === "string" ? payload : JSON.stringify(payload));
  }

  dispose() {
    this.disposed = true;
    this.clearRetry();
    this.stopHeartbeat();
    this.ws?.close();
    this.ws = null;
  }

  private open() {
    this.options.onStatus("connecting");
    const base = this.options.server.replace(/^http/, "ws").replace(/\/$/, "");
    const url = `${base}/ws?room=${encodeURIComponent(this.options.roomId)}`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.addEventListener("open", () => {
      this.retry = 0;
      this.lastAliveAt = Date.now();
      console.info("[room] WebSocket 已连接");
      this.options.onStatus("open");
      ws.send(
        JSON.stringify({
          t: "hello",
          token: this.options.token,
          name: this.options.name,
          id: readPlayerId(),
        }),
      );
      this.sendPing();
      this.startHeartbeat();
    });

    ws.addEventListener("message", (event) => {
      this.lastAliveAt = Date.now();
      const raw = typeof event.data === "string" ? event.data : "";
      if (raw === "pong") {
        return;
      }
      let msg: unknown;
      try {
        msg = JSON.parse(raw);
      } catch {
        // 忽略无法解析的消息
        return;
      }
      if (msg && typeof msg === "object" && (msg as { t?: string }).t === "pong") {
        this.handlePong((msg as { ts?: number }).ts);
        return;
      }
      this.options.onMessage(msg as ServerMessage);
    });

    ws.addEventListener("close", (event) => {
      this.stopHeartbeat();
      if (this.ws !== ws) {
        return;
      }
      this.ws = null;
      this.options.onStatus("closed");
      if (event.code === 4401) {
        const reason = event.reason || "invalid token";
        console.error(`[room] 凭证无效，停止重连: ${reason}`);
        this.options.onFatal?.("房间凭证无效，请在 gm_hub 重新新建房间或更新房间配置");
        return;
      }
      console.warn(
        `[room] 连接断开 code=${event.code} reason=${event.reason || ""}`,
      );
      this.scheduleRetry();
    });

    ws.addEventListener("error", () => {
      // close 事件会紧随其后，统一在那里重连
    });
  }

  private scheduleRetry() {
    if (this.disposed || this.retryTimer !== null) {
      return;
    }
    this.retry = Math.min(this.retry + 1, 5);
    const delay = Math.min(this.retry * 1_000, RETRY_MAX_MS);
    console.info(`[room] ${delay}ms 后重连（第 ${this.retry} 次）`);
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (!this.disposed) {
        this.open();
      }
    }, delay);
  }

  private clearRetry() {
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (Date.now() - this.lastAliveAt > HEARTBEAT_TIMEOUT_MS) {
        console.warn("[room] 心跳超时，主动断开");
        // 4001 让服务端识别为网络异常断开而非正常离开
        ws.close(4001, "heartbeat timeout");
        return;
      }
      this.sendPing();
    }, HEARTBEAT_MS);
  }

  // 心跳携带时间戳，pong 回显后算出往返延迟并上报给服务端
  private sendPing() {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const ts = Date.now();
    this.pendingPingAt = ts;
    ws.send(JSON.stringify({ t: "ping", ts }));
  }

  private handlePong(ts?: unknown) {
    const sentAt =
      typeof ts === "number" && Number.isFinite(ts) ? ts : this.pendingPingAt;
    if (!sentAt) return;
    this.pendingPingAt = 0;
    const rtt = Math.max(0, Math.min(60_000, Math.round(Date.now() - sentAt)));
    this.send({ t: "latency", rtt });
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
