// 一个房间的 Durable Object：WebSocket 广播 + 消息计数。
// 使用 SQLite 后端（免费计划要求 new_sqlite_classes），并采用 Hibernation API。
export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.rev = 0;
    // 指标只放内存：压测期间不会休眠，足够准确；生产实现应改为定期落盘。
    this.metrics = this.emptyMetrics();
  }

  emptyMetrics() {
    return {
      messagesIn: 0,
      bytesIn: 0,
      messagesOut: 0,
      bytesOut: 0,
      connections: 0,
      openedAt: Date.now(),
    };
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/stats") {
      return Response.json({
        ...this.metrics,
        rev: this.rev,
        openSockets: this.state.getWebSockets().length,
        uptimeMs: Date.now() - this.metrics.openedAt,
      });
    }

    if (url.pathname === "/reset") {
      this.rev = 0;
      this.metrics = this.emptyMetrics();
      return Response.json({ ok: true });
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }

    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1]);
    this.metrics.connections++;
    pair[1].send(JSON.stringify({ t: "welcome", rev: this.rev, at: Date.now() }));

    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws, message) {
    const text = typeof message === "string" ? message : "";
    const bytes = new TextEncoder().encode(text).byteLength;

    this.metrics.messagesIn++;
    this.metrics.bytesIn += bytes;
    this.rev++;

    // 房间内广播（不回声给发送者，便于测量 GM -> 玩家的单向延迟）
    const payload = JSON.stringify({ t: "relay", rev: this.rev, data: text });
    for (const peer of this.state.getWebSockets()) {
      if (peer === ws) {
        continue;
      }
      peer.send(payload);
      this.metrics.messagesOut++;
      this.metrics.bytesOut += payload.length;
    }
  }

  async webSocketClose(ws, code) {
    this.metrics.connections = Math.max(0, this.metrics.connections - 1);
    try {
      ws.close(code, "closed");
    } catch {
      // 连接可能已经断开
    }
  }
}
