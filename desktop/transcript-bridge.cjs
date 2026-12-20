// 将 ttrpg-notes 的 ASR 实时 SSE 转写桥接给 Cueboard 网页（带 CORS）
const http = require("node:http");
const { URL } = require("node:url");

const MAX_ITEMS = 1000;

function formatTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

// 桥统一决定输出到转写面板的文本、时间与顺序
function normalizeUtterance(raw) {
  if (!raw || typeof raw !== "object") return null;
  const content = String(raw.final_text ?? raw.text ?? raw.raw_text ?? "").trim();
  if (!content) return null;
  const speaker = String(raw.speaker_name ?? raw.speaker ?? "").trim();
  const numericId = Number(raw.id);
  return {
    id: Number.isFinite(numericId) ? numericId : `${raw.t_start ?? 0}:${content}`,
    time: formatTime(raw.t_start),
    text: speaker ? `${speaker}：${content}` : content,
  };
}

function startTranscriptBridge({ asrBase, port, label = "transcript" }) {
  const clients = new Set();
  let buffer = [];
  let seenIds = new Set();
  let asrConnected = false;
  let reconnectTimer = null;
  let lastAsrError = "";

  function corsHeaders() {
    return {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-cache",
    };
  }

  function sseWrite(res, event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function broadcast(event, data) {
    for (const res of clients) {
      try {
        sseWrite(res, event, data);
      } catch {
        clients.delete(res);
      }
    }
  }

  function handleSseBlock(block) {
    let event = "message";
    const dataLines = [];
    let sawData = false;
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        const value = line.slice(5);
        dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
        sawData = true;
      }
    }
    if (!sawData || event === "empty" || event === "done") return;
    let parsed;
    try {
      parsed = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }
    const item = normalizeUtterance(parsed);
    if (!item) return;
    if (seenIds.has(item.id)) return;
    seenIds.add(item.id);
    buffer.push(item);
    if (buffer.length > MAX_ITEMS) buffer = buffer.slice(-MAX_ITEMS);
    broadcast("utterance", item);
  }

  function resetBuffer() {
    buffer = [];
    seenIds = new Set();
    broadcast("reset", {});
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectAsr();
    }, 1500);
  }

  function connectAsr() {
    let url;
    try {
      url = new URL("/events", `${asrBase}/`);
    } catch (error) {
      console.log(`[${label}] ASR 地址无效: ${String(error)}`);
      scheduleReconnect();
      return;
    }
    const req = http.get(
      url,
      { headers: { Accept: "text/event-stream", Connection: "keep-alive" } },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          const message = `HTTP ${res.statusCode}`;
          if (lastAsrError !== message) {
            lastAsrError = message;
            console.log(`[${label}] 连接 ASR 失败: ${message}`);
          }
          scheduleReconnect();
          return;
        }
        asrConnected = true;
        lastAsrError = "";
        resetBuffer();
        console.log(`[${label}] 已连接 ASR: ${url}`);
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          raw += chunk;
          let index = raw.indexOf("\n\n");
          while (index >= 0) {
            const block = raw.slice(0, index);
            raw = raw.slice(index + 2);
            handleSseBlock(block);
            index = raw.indexOf("\n\n");
          }
        });
        res.on("end", () => {
          asrConnected = false;
          scheduleReconnect();
        });
        res.on("error", () => {
          asrConnected = false;
          scheduleReconnect();
        });
      },
    );
    req.on("error", (error) => {
      asrConnected = false;
      const message = String(error?.code || error?.message || error);
      if (lastAsrError !== message) {
        lastAsrError = message;
        console.log(`[${label}] ASR 未就绪，等待重连: ${message}`);
      }
      scheduleReconnect();
    });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }
    if (url.pathname === "/status") {
      res.writeHead(200, {
        ...corsHeaders(),
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(
        JSON.stringify({
          ok: true,
          asr: asrConnected,
          clients: clients.size,
          count: buffer.length,
        }),
      );
      return;
    }
    if (url.pathname === "/events") {
      res.writeHead(200, {
        ...corsHeaders(),
        "Content-Type": "text/event-stream; charset=utf-8",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write("retry: 1500\n\n");
      sseWrite(res, "snapshot", buffer);
      clients.add(res);
      const ping = setInterval(() => {
        try {
          res.write(": ping\n\n");
        } catch {
          // 连接断开后由 close 事件清理
        }
      }, 15000);
      req.on("close", () => {
        clearInterval(ping);
        clients.delete(res);
      });
      return;
    }
    res.writeHead(200, {
      ...corsHeaders(),
      "Content-Type": "text/plain; charset=utf-8",
    });
    res.end("asr-bridge\n");
  });

  server.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
      console.log(`[${label}] 端口 ${port} 已被占用，跳过内置转写桥`);
      return;
    }
    console.error(`[${label}] 监听失败: ${error.message}`);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`[${label}] 监听 http://127.0.0.1:${port}/events -> ${asrBase}/events`);
    connectAsr();
  });

  return server;
}

module.exports = { startTranscriptBridge };
