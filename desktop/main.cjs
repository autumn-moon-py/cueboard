const {
  app,
  BrowserWindow,
  Menu,
  desktopCapturer,
  dialog,
  ipcMain,
  screen,
  session,
} = require("electron");
const { spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const logger = require("./logger.cjs");
const { startTranscriptBridge } = require("./transcript-bridge.cjs");

logger.captureConsole();
process.on("uncaughtException", (error) => {
  console.error("[main] uncaughtException:", error?.stack || error);
});
process.on("unhandledRejection", (reason) => {
  console.error("[main] unhandledRejection:", reason?.stack || reason);
});

function displayUrl(url) {
  try {
    const parsed = new URL(String(url));
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(url || "");
  }
}

const DEFAULT_URL = "https://room.subrecovery.top";

// 资源加载策略：默认懒加载，可用 --asset-policy=eager 或 CUEBOARD_ASSET_POLICY=eager 覆盖
function resolveAssetPolicy() {
  const eqArg = process.argv.find((item) => /^--asset-?policy=/i.test(item));
  const index = process.argv.findIndex((item) =>
    /^--asset-?policy$/i.test(item),
  );
  const argValue = eqArg
    ? eqArg.slice(eqArg.indexOf("=") + 1)
    : index >= 0
      ? process.argv[index + 1] || ""
      : "";
  const value = String(argValue || process.env.CUEBOARD_ASSET_POLICY || "")
    .trim()
    .toLowerCase();
  return ["eager", "full", "all", "1"].includes(value) ? "eager" : "lazy";
}

const ASSET_POLICY = resolveAssetPolicy();
const GM_HUB_GATEWAY = (
  process.env.CUEBOARD_GM_HUB || "http://127.0.0.1:45873"
).replace(/\/+$/, "");
const HOST_BRIDGE_PORT =
  Number(process.env.CUEBOARD_HOST_BRIDGE_PORT || 8769) || 8769;
const ASR_PORT = Number(process.env.CUEBOARD_ASR_PORT || 8765) || 8765;
const TRANSCRIPT_PORT =
  Number(process.env.CUEBOARD_TRANSCRIPT_PORT || 8766) || 8766;

// 命令行显式传入的 URL 优先级最高，其次环境变量，都没有时交由 gm_hub 自动发现
function resolveExplicitUrl() {
  const argUrl = process.argv.find((item) => /^https?:\/\//i.test(item));
  if (argUrl) return argUrl;
  return (process.env.CUEBOARD_URL || "").trim();
}

function createWindow(url) {
  const win = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 960,
    minHeight: 600,
    title: "Cueboard 主持人端",
    backgroundColor: "#182028",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  const wc = win.webContents;
  wc.on("console-message", (details) => {
    const text = details?.message;
    if (!text) return;
    const rawLevel = details?.level;
    const severity =
      rawLevel === "error"
        ? "ERROR"
        : rawLevel === "warning"
          ? "WARN"
          : "INFO";
    const source = details?.sourceId;
    const lineNo = details?.lineNumber;
    logger.write(
      severity,
      "web",
      source ? `${text} (${source}:${lineNo})` : text,
    );
  });
  wc.on("did-start-navigation", (details) => {
    if (!details?.isMainFrame) return;
    // 页面刷新或跳转时停止旧的窗口音频捕获，避免残留进程
    stopWindowAudioCapture();
    stopBgmReferenceCapture();
    console.log(`[web] 开始导航: ${displayUrl(details.url)}`);
  });
  wc.on("did-finish-load", () => {
    console.log(`[web] 页面加载完成: ${displayUrl(wc.getURL())}`);
  });
  wc.on("did-fail-load", (event, code, desc, failedUrl, isMainFrame) => {
    const main = event?.isMainFrame ?? isMainFrame;
    if (!main) return;
    const errorCode = event?.errorCode ?? code;
    const errorDesc = event?.errorDescription ?? desc;
    const url = event?.validatedURL ?? failedUrl;
    console.warn(
      `[web] 页面加载失败 code=${errorCode} ${errorDesc} ${displayUrl(url)}`,
    );
  });
  wc.on("render-process-gone", (_event, details) => {
    console.error(
      `[web] 渲染进程退出 reason=${details?.reason} exitCode=${details?.exitCode}`,
    );
  });
  wc.on("unresponsive", () => {
    console.warn("[web] 页面无响应");
  });
  console.log(`[window] 加载页面: ${displayUrl(url)}`);
  win.loadURL(url);
  win.on("closed", () => {
    if (!BrowserWindow.getAllWindows().length) app.quit();
  });
  startWebHotReload(win, url);
  return win;
}

// 热重载：轮询线上首页内容，检测到网页新版本后自动刷新窗口
// 设置 CUEBOARD_HOT_RELOAD=0 可关闭
function startWebHotReload(win, url) {
  if (process.env.CUEBOARD_HOT_RELOAD === "0") return;
  if (!/^https?:\/\//i.test(url)) return;
  let lastHash = "";
  let lastError = "";
  let checking = false;
  let stopped = false;
  const check = async () => {
    if (stopped || checking || win.isDestroyed()) return;
    checking = true;
    try {
      const response = await fetch(url, {
        cache: "no-store",
        headers: { "cache-control": "no-cache" },
      });
      if (!response.ok) return;
      const text = await response.text();
      const hash = createHash("sha256").update(text).digest("hex");
      lastError = "";
      if (!lastHash) {
        lastHash = hash;
        return;
      }
      if (hash !== lastHash) {
        lastHash = hash;
        console.log("[hot-reload] 检测到网页更新，刷新窗口");
        if (!win.isDestroyed()) win.webContents.reloadIgnoringCache();
      }
    } catch (error) {
      const message = String(error?.message || error);
      if (message !== lastError) {
        lastError = message;
        console.warn(`[hot-reload] 检查网页更新失败: ${message}`);
      }
    } finally {
      checking = false;
    }
  };
  void check();
  const timer = setInterval(() => void check(), 8000);
  win.on("closed", () => {
    stopped = true;
    clearInterval(timer);
  });
}

// 自动发现 gm_hub 的当前房间配置并加载 GM 页：本地环回免鉴权，不抢占显式 URL
function startGmHubDiscovery(win) {
  if (process.env.CUEBOARD_DISCOVER === "0") return;
  let lastUrl = "";
  let lastError = "";
  let stopped = false;
  const poll = async () => {
    if (stopped || win.isDestroyed()) return;
    try {
      const response = await fetch(
        `${GM_HUB_GATEWAY}/v1/room?secrets=true`,
        { signal: AbortSignal.timeout(1500) },
      );
      if (!response.ok) return;
      const body = await response.json();
      lastError = "";
      const gmUrl =
        body?.ok === true && typeof body?.data?.gmUrl === "string"
          ? body.data.gmUrl
          : "";
      if (!/^https?:\/\//i.test(gmUrl) || gmUrl === lastUrl) return;
      lastUrl = gmUrl;
      if (!win.isDestroyed()) win.loadURL(gmUrl);
      console.log(`[discover] 已跟随 gm_hub 房间: ${displayUrl(gmUrl)}`);
    } catch (error) {
      const message = String(error?.code || error?.message || error);
      if (message !== lastError) {
        lastError = message;
        console.log(`[discover] gm_hub 未就绪，等待发现: ${message}`);
      }
    }
  };
  void poll();
  const timer = setInterval(() => void poll(), 2000);
  win.on("closed", () => {
    stopped = true;
    clearInterval(timer);
  });
}

// 本机控制接口：供 gm_hub 自动发现主持人端是否已启动
function startHostBridgeServer() {
  const server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url || "/", `http://127.0.0.1:${HOST_BRIDGE_PORT}`);
    } catch {
      writeJson(res, 400, { ok: false, error: "bad request" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/host/health") {
      writeJson(res, 200, {
        ok: true,
        service: "cueboard-host",
        version: 1,
        port: HOST_BRIDGE_PORT,
      });
      return;
    }
    writeJson(res, 404, { ok: false, error: "not found" });
  });
  server.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
      console.log(`[host-bridge] 端口 ${HOST_BRIDGE_PORT} 已被占用，跳过`);
      return;
    }
    console.error(`[host-bridge] 监听失败: ${error.message}`);
  });
  server.listen(HOST_BRIDGE_PORT, "127.0.0.1", () => {
    console.log(`[host-bridge] 监听 127.0.0.1:${HOST_BRIDGE_PORT}`);
  });
  return server;
}

function resolveTtrpgDir() {
  const candidates = [];
  if (process.env.CUEBOARD_TTRPG_DIR) {
    candidates.push(process.env.CUEBOARD_TTRPG_DIR);
  }
  // 开发态目录同级：Cueboard/desktop -> web/ttrpg-notes
  candidates.push(path.resolve(__dirname, "..", "..", "ttrpg-notes"));
  candidates.push("D:\\project\\web\\ttrpg-notes");
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, "live.py"))) return dir;
    } catch {
      // 忽略不可访问的候选目录
    }
  }
  return "";
}

function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (open) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(600, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

let asrChild = null;

// 本机 8765 未运行且存在 ttrpg-notes 时，由主持人端托管 ASR 子进程
async function ensureAsrStarted() {
  if (process.env.CUEBOARD_ASR === "0") return;
  if (asrChild || (await isPortOpen(ASR_PORT))) return;
  const dir = resolveTtrpgDir();
  if (!dir) {
    console.log("[asr] 未找到 ttrpg-notes，跳过转写后端托管");
    return;
  }
  const python = path.join(dir, ".venv", "Scripts", "python.exe");
  if (!fs.existsSync(python)) {
    console.log(`[asr] 未找到虚拟环境: ${python}`);
    return;
  }
  const args = [
    "live.py",
    "--port",
    String(ASR_PORT),
    "--rulebook",
    process.env.CUEBOARD_ASR_RULEBOOK || "coc7",
    "--input",
    process.env.CUEBOARD_ASR_INPUT || "cueboard",
    "--no-browser",
  ];
  if (process.env.CUEBOARD_ASR_MODULE) {
    args.push("--module", process.env.CUEBOARD_ASR_MODULE);
  }
  if (process.env.CUEBOARD_ASR_PROFILE) {
    args.push("--profile", process.env.CUEBOARD_ASR_PROFILE);
  }
  asrChild = spawn(python, args, {
    cwd: dir,
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env,
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8",
      LLM_DISABLED: process.env.LLM_DISABLED || "1",
    },
  });
  asrChild.on("error", (error) => {
    console.error(`[asr] 启动失败: ${error.message}`);
    asrChild = null;
  });
  asrChild.on("exit", (code) => {
    console.log(`[asr] 进程退出: ${code}`);
    asrChild = null;
  });
  console.log(`[asr] 已拉起转写后端: ${dir}`);
}

// 允许桌面端直接播放语音并自动恢复音频上下文
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

// 将每个说话人的 16k PCM 以 NDJSON 对外提供，供 ttrpg-notes 等外部转写项目消费
const voiceClients = new Set();

function broadcastVoice(payload) {
  if (voiceClients.size === 0) return;
  const line = `${JSON.stringify(payload)}\n`;
  for (const socket of voiceClients) {
    if (socket.destroyed || !socket.writable) continue;
    // 慢客户端直接丢帧，避免内存堆积影响主持人端
    if (socket.writableLength > 4 * 1024 * 1024) continue;
    try {
      socket.write(line);
    } catch {
      voiceClients.delete(socket);
    }
  }
}

function startVoiceStreamServer() {
  const port = Number(process.env.CUEBOARD_VOICE_STREAM_PORT || 8767) || 8767;
  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    voiceClients.add(socket);
    try {
      socket.write(
        `${JSON.stringify({ type: "hello", service: "cueboard-voice-stream", version: 1, sampleRate: 16000, format: "s16le-mono" })}\n`,
      );
    } catch {
      // 忽略写入失败
    }
    socket.on("data", () => {});
    const remove = () => voiceClients.delete(socket);
    socket.on("close", remove);
    socket.on("error", remove);
  });
  server.on("error", (error) => {
    console.error(`[voice-stream] 监听失败: ${error.message}`);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`[voice-stream] 监听 127.0.0.1:${port}`);
  });
  return server;
}

// 本机海豹插件桥：只监听 127.0.0.1，免鉴权。
// 海豹插件自动发现后长轮询取事件并回传结果，房间号随事件下发，切换房间无需重新绑定。
const SEAL_POLL_WAIT_MS = 20_000;
const SEAL_OFFLINE_GRACE_MS = 10_000;
const SEAL_EXEC_TIMEOUT_MS = 13_000;
const sealBridge = {
  port: 0,
  queue: [],
  waiter: null,
  pollActive: false,
  lastSeen: 0,
  pending: new Map(),
};

function writeJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function sealBridgeOnline() {
  if (sealBridge.pollActive) return true;
  return Date.now() - sealBridge.lastSeen < SEAL_OFFLINE_GRACE_MS;
}

function enqueueSealEvent(event) {
  if (sealBridge.waiter) {
    const finish = sealBridge.waiter;
    sealBridge.waiter = null;
    finish(event);
    return;
  }
  sealBridge.queue.push(event);
}

function handleSealEvents(req, res) {
  sealBridge.lastSeen = Date.now();
  if (sealBridge.queue.length > 0) {
    const event = sealBridge.queue.shift();
    sealBridge.lastSeen = Date.now();
    writeJson(res, 200, { ok: true, event });
    return;
  }
  if (sealBridge.waiter) {
    const previous = sealBridge.waiter;
    sealBridge.waiter = null;
    previous(null);
  }
  let settled = false;
  const finish = (event) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (sealBridge.waiter === finish) sealBridge.waiter = null;
    sealBridge.pollActive = false;
    if (event) {
      // 事件刚交给插件，刷新活跃时间，避免插件执行期间被误判离线
      sealBridge.lastSeen = Date.now();
      writeJson(res, 200, { ok: true, event });
    } else {
      res.writeHead(204);
      res.end();
    }
  };
  const timer = setTimeout(() => finish(null), SEAL_POLL_WAIT_MS);
  sealBridge.waiter = finish;
  sealBridge.pollActive = true;
  req.on("close", () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (sealBridge.waiter === finish) sealBridge.waiter = null;
    sealBridge.pollActive = false;
  });
}

function handleSealResult(req, res) {
  sealBridge.lastSeen = Date.now();
  const chunks = [];
  let size = 0;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > 1024 * 1024) {
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on("error", () => {});
  req.on("end", () => {
    let body = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      body = null;
    }
    if (!body || typeof body.eventId !== "string") {
      writeJson(res, 400, { ok: false, error: "invalid payload" });
      return;
    }
    const pending = sealBridge.pending.get(body.eventId);
    if (pending) {
      sealBridge.pending.delete(body.eventId);
      clearTimeout(pending.timer);
      pending.resolve(body);
    }
    writeJson(res, 200, { ok: true });
  });
}

function startSealBridgeServer() {
  const port = Number(process.env.CUEBOARD_SEAL_BRIDGE_PORT || 8768) || 8768;
  sealBridge.port = port;
  const server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    } catch {
      writeJson(res, 400, { ok: false, error: "bad request" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/seal/health") {
      sealBridge.lastSeen = Date.now();
      writeJson(res, 200, {
        ok: true,
        service: "cueboard-host-seal",
        version: 1,
        port,
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/seal/events") {
      handleSealEvents(req, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/seal/result") {
      handleSealResult(req, res);
      return;
    }
    writeJson(res, 404, { ok: false, error: "not found" });
  });
  server.on("error", (error) => {
    console.error(`[seal-bridge] 监听失败: ${error.message}`);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`[seal-bridge] 监听 127.0.0.1:${port}`);
  });
  return server;
}

ipcMain.handle("cueboard:seal-status", () => ({
  online: sealBridgeOnline(),
  port: sealBridge.port,
}));

ipcMain.handle("cueboard:seal-exec", (_event, raw) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "桥接事件无效" };
  }
  if (!sealBridgeOnline()) {
    return { ok: false, error: "本机海豹插件未连接" };
  }
  const eventId =
    typeof raw.eventId === "string" && raw.eventId ? raw.eventId : randomUUID();
  const event = { ...raw, eventId };
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      sealBridge.pending.delete(eventId);
      const index = sealBridge.queue.indexOf(event);
      if (index >= 0) sealBridge.queue.splice(index, 1);
      resolve({ ok: false, error: "本机海豹未返回结果" });
    }, SEAL_EXEC_TIMEOUT_MS);
    sealBridge.pending.set(eventId, {
      timer,
      resolve: (body) => resolve(body),
    });
    enqueueSealEvent(event);
  });
});

ipcMain.on("cueboard:asset-policy", (event) => {
  event.returnValue = ASSET_POLICY;
});

// 窗口音频捕获辅助程序（application-loopback，MIT）：按窗口进程单独采集音频
function windowAudioBinDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "bin", "win32-x64")
    : path.join(__dirname, "bin", "win32-x64");
}

let windowAudioChild = null;
let windowAudioOwner = null;
let windowAudioRelease = null;

function stopWindowAudioCapture() {
  if (windowAudioRelease) {
    windowAudioRelease();
    windowAudioRelease = null;
  }
  const child = windowAudioChild;
  windowAudioChild = null;
  windowAudioOwner = null;
  if (!child) return;
  try {
    child.kill();
  } catch {
    // 已退出
  }
}

// ProcessList.exe 按系统代码页输出窗口标题，优先按 GBK 解码
function decodeSystemText(buffer) {
  try {
    return new TextDecoder("gbk").decode(buffer);
  } catch {
    return buffer.toString("utf8");
  }
}

function listDesktopWindows() {
  if (process.platform !== "win32") {
    return Promise.resolve({ ok: false, error: "窗口音频仅支持 Windows" });
  }
  const exe = path.join(windowAudioBinDir(), "ProcessList.exe");
  if (!fs.existsSync(exe)) {
    return Promise.resolve({ ok: false, error: "缺少窗口列表工具" });
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    timer = setTimeout(() => {
      try {
        child?.kill();
      } catch {
        // 已退出
      }
      finish({ ok: false, error: "获取窗口列表超时" });
    }, 5000);
    try {
      child = spawn(exe, [], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (error) {
      finish({ ok: false, error: String(error?.message || error) });
      return;
    }
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("error", (error) => {
      finish({ ok: false, error: String(error?.message || error) });
    });
    child.on("close", () => {
      const text = decodeSystemText(Buffer.concat(chunks));
      const selfPid = String(process.pid);
      const seenPid = new Set();
      const windows = [];
      for (const line of text.split(/\r?\n/)) {
        const match = /^(\d+);(\d+);(.*)$/.exec(line.trim());
        if (!match) continue;
        const [, pid, , rawTitle] = match;
        const title = rawTitle.trim();
        // 过滤自身窗口与同一进程的重复条目
        if (!title || pid === selfPid || seenPid.has(pid)) continue;
        seenPid.add(pid);
        windows.push({ pid, title: title.slice(0, 100) });
      }
      finish({ ok: true, windows });
    });
  });
}

ipcMain.handle("cueboard:window-audio-list", () => listDesktopWindows());

ipcMain.handle("cueboard:window-audio-start", (event, payload) => {
  if (process.platform !== "win32") {
    return { ok: false, error: "窗口音频仅支持 Windows" };
  }
  const pid = String(payload?.pid ?? "").trim();
  if (!/^\d+$/.test(pid) || Number(pid) <= 0 || Number(pid) > 0xffffffff) {
    return { ok: false, error: "窗口进程无效" };
  }
  const exe = path.join(windowAudioBinDir(), "ApplicationLoopback.exe");
  if (!fs.existsSync(exe)) {
    return { ok: false, error: "缺少窗口音频工具" };
  }
  stopWindowAudioCapture();
  const sender = event.sender;
  let child;
  try {
    // 辅助程序用 getchar 等待退出，stdin 保持打开才能持续采集
    child = spawn(exe, [pid], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
  windowAudioChild = child;
  windowAudioOwner = sender;
  const onDestroyed = () => {
    if (windowAudioOwner === sender) stopWindowAudioCapture();
  };
  sender.once("destroyed", onDestroyed);
  windowAudioRelease = () => {
    if (!sender.isDestroyed()) sender.removeListener("destroyed", onDestroyed);
  };
  child.stdout.on("data", (chunk) => {
    if (windowAudioChild !== child || sender.isDestroyed()) return;
    sender.send("cueboard:window-audio-data", chunk);
  });
  child.stderr.on("data", (chunk) => {
    const text = String(chunk).trim();
    if (text) console.warn(`[window-audio] ${text}`);
  });
  child.on("error", (error) => {
    console.error(`[window-audio] 启动失败: ${error.message}`);
    if (windowAudioChild !== child) return;
    stopWindowAudioCapture();
    if (!sender.isDestroyed()) {
      sender.send("cueboard:window-audio-end", { message: "窗口音频启动失败" });
    }
  });
  child.on("close", (code) => {
    if (windowAudioChild !== child) return;
    windowAudioChild = null;
    windowAudioOwner = null;
    if (windowAudioRelease) {
      windowAudioRelease();
      windowAudioRelease = null;
    }
    console.log(`[window-audio] 捕获结束 code=${code} pid=${pid}`);
    if (!sender.isDestroyed()) {
      sender.send("cueboard:window-audio-end", { message: "窗口音频已结束" });
    }
  });
  console.log(`[window-audio] 开始捕获窗口进程 pid=${pid}`);
  return { ok: true, pid };
});

ipcMain.handle("cueboard:window-audio-stop", () => {
  stopWindowAudioCapture();
  return { ok: true };
});

// 主持人端自研 AEC 的 BGM 参考：回环采集 gm_hub 进程实际播放的音频
let bgmRefChild = null;
let bgmRefOwner = null;
let bgmRefRelease = null;

function stopBgmReferenceCapture() {
  if (bgmRefRelease) {
    bgmRefRelease();
    bgmRefRelease = null;
  }
  const child = bgmRefChild;
  bgmRefChild = null;
  bgmRefOwner = null;
  if (!child) return;
  try {
    child.kill();
  } catch {
    // 已退出
  }
}

async function resolveGmHubPid() {
  try {
    const response = await fetch(`${GM_HUB_GATEWAY}/v1/health`, {
      signal: AbortSignal.timeout(1200),
    });
    if (response.ok) {
      const body = await response.json();
      const pid = Number(body?.data?.pid ?? body?.pid ?? 0);
      if (Number.isInteger(pid) && pid > 0) return String(pid);
    }
  } catch {
    // 网关未就绪时退回窗口标题匹配
  }
  const listed = await listDesktopWindows();
  if (listed?.ok) {
    const match = (listed.windows || []).find((item) =>
      /gm_hub/i.test(item.title),
    );
    if (match?.pid) return String(match.pid);
  }
  return "";
}

ipcMain.handle("cueboard:bgm-ref-start", async (event) => {
  if (process.platform !== "win32") {
    return { ok: false, error: "BGM 参考采集仅支持 Windows" };
  }
  const exe = path.join(windowAudioBinDir(), "ApplicationLoopback.exe");
  if (!fs.existsSync(exe)) {
    return { ok: false, error: "缺少音频采集工具" };
  }
  const pid = await resolveGmHubPid();
  if (!pid) {
    return { ok: false, error: "未找到 gm_hub 进程" };
  }
  stopBgmReferenceCapture();
  const sender = event.sender;
  let child;
  try {
    child = spawn(exe, [pid], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
  bgmRefChild = child;
  bgmRefOwner = sender;
  const onDestroyed = () => {
    if (bgmRefOwner === sender) stopBgmReferenceCapture();
  };
  sender.once("destroyed", onDestroyed);
  bgmRefRelease = () => {
    if (!sender.isDestroyed()) sender.removeListener("destroyed", onDestroyed);
  };
  child.stdout.on("data", (chunk) => {
    if (bgmRefChild !== child || sender.isDestroyed()) return;
    sender.send("cueboard:bgm-ref-data", chunk);
  });
  child.stderr.on("data", (chunk) => {
    const text = String(chunk).trim();
    if (text) console.warn(`[bgm-ref] ${text}`);
  });
  child.on("error", (error) => {
    console.error(`[bgm-ref] 启动失败: ${error.message}`);
    if (bgmRefChild !== child) return;
    stopBgmReferenceCapture();
    if (!sender.isDestroyed()) {
      sender.send("cueboard:bgm-ref-end", { message: "BGM 参考采集失败" });
    }
  });
  child.on("close", (code) => {
    if (bgmRefChild !== child) return;
    bgmRefChild = null;
    bgmRefOwner = null;
    if (bgmRefRelease) {
      bgmRefRelease();
      bgmRefRelease = null;
    }
    console.log(`[bgm-ref] 捕获结束 code=${code} pid=${pid}`);
    if (!sender.isDestroyed()) {
      sender.send("cueboard:bgm-ref-end", { message: "BGM 参考采集已结束" });
    }
  });
  console.log(`[bgm-ref] 开始采集 gm_hub 参考音频 pid=${pid}`);
  return { ok: true, pid };
});

ipcMain.handle("cueboard:bgm-ref-stop", () => {
  stopBgmReferenceCapture();
  return { ok: true };
});

// 网页录制：给渲染进程返回当前主持人窗口的 desktopCapturer 源 ID
ipcMain.handle("cueboard:recording-window-source", (event) => {
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    const sourceId = win?.getMediaSourceId?.();
    if (sourceId) return { ok: true, sourceId };
  } catch {
    // 忽略获取失败，由页面回退到 getDisplayMedia
  }
  return { ok: false };
});

// 录制文件会话：分块直接追加写盘避免闪退丢录像，停止后由 ffmpeg 转码为 MP4
const recordingSessions = new Map();
let recordingSessionSeq = 0;

function recordingDir() {
  let base = "";
  try {
    base = app.getPath("downloads");
  } catch {
    base = "";
  }
  if (!base) base = app.getPath("userData");
  return path.join(base, "CueboardRecordings");
}

function recordingStamp(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function uniqueRecordingPath(dir, base, ext) {
  let filePath = path.join(dir, `${base}.${ext}`);
  let index = 2;
  while (fs.existsSync(filePath)) {
    filePath = path.join(dir, `${base}-${index}.${ext}`);
    index += 1;
  }
  return filePath;
}

function toChunkBuffer(data) {
  if (!data) return null;
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

// 优先用环境变量指定 ffmpeg，否则按 PATH 查找可执行文件
function resolveFfmpeg() {
  const configured = String(process.env.CUEBOARD_FFMPEG || "").trim();
  if (configured && fs.existsSync(configured)) return configured;
  const common =
    process.platform === "win32"
      ? [
          path.join("C:\\ProgramData\\chocolatey\\bin", "ffmpeg.exe"),
          path.join("C:\\ffmpeg\\bin", "ffmpeg.exe"),
        ]
      : [];
  for (const candidate of common) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // 继续查找
    }
  }
  const dirs = String(process.env.PATH || "")
    .split(path.delimiter)
    .filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ""] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `ffmpeg${ext}`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // 继续查找
      }
    }
  }
  return "ffmpeg";
}

function closeRecordingSessions() {
  for (const session of recordingSessions.values()) {
    try {
      if (!session.finished) {
        session.stream.end();
        session.finished = true;
      }
    } catch {
      // 忽略退出时的关闭失败
    }
  }
  recordingSessions.clear();
}

ipcMain.handle("cueboard:recording-begin", (_event, options = {}) => {
  try {
    const ext = options?.ext === "mp4" ? "mp4" : "webm";
    const roomPart =
      String(options?.roomId || "room")
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 32) || "room";
    const dir = recordingDir();
    fs.mkdirSync(dir, { recursive: true });
    const filePath = uniqueRecordingPath(
      dir,
      `cueboard-${roomPart}-${recordingStamp(new Date())}`,
      ext,
    );
    const stream = fs.createWriteStream(filePath, { flags: "w" });
    const id = `rec-${Date.now()}-${(recordingSessionSeq += 1)}`;
    const session = {
      id,
      path: filePath,
      stream,
      bytes: 0,
      error: "",
      finished: false,
    };
    stream.on("error", (error) => {
      session.error = String(error?.message || error);
      console.error(`[record] 写入失败: ${session.error}`);
    });
    recordingSessions.set(id, session);
    console.log(`[record] 开始写入: ${filePath}`);
    return { ok: true, id, path: filePath, dir };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
});

ipcMain.on("cueboard:recording-chunk", (_event, payload) => {
  if (!payload || typeof payload !== "object") return;
  const session = recordingSessions.get(payload.id);
  if (!session || session.finished || session.error) return;
  const buffer = toChunkBuffer(payload.data);
  if (!buffer || !buffer.byteLength || buffer.byteLength > 64 * 1024 * 1024) {
    return;
  }
  try {
    session.bytes += buffer.byteLength;
    session.stream.write(buffer);
  } catch (error) {
    session.error = String(error?.message || error);
    console.error(`[record] 追加写入失败: ${session.error}`);
  }
});

ipcMain.handle("cueboard:recording-finish", async (_event, payload = {}) => {
  const session = recordingSessions.get(payload?.id);
  if (!session) {
    return { ok: false, error: "录制会话不存在" };
  }
  if (session.finished) {
    return {
      ok: !session.error,
      path: session.path,
      bytes: session.bytes,
      error: session.error || undefined,
    };
  }
  if (!session.error) {
    await new Promise((resolve) => {
      let done = false;
      const settle = () => {
        if (done) return;
        done = true;
        resolve();
      };
      session.stream.once("error", settle);
      session.stream.end(settle);
    });
  }
  session.finished = true;
  console.log(
    `[record] 写入结束: ${session.path} bytes=${session.bytes}${session.error ? ` error=${session.error}` : ""}`,
  );
  return {
    ok: !session.error,
    path: session.path,
    bytes: session.bytes,
    error: session.error || undefined,
  };
});

ipcMain.handle("cueboard:recording-abort", async (_event, payload = {}) => {
  const session = recordingSessions.get(payload?.id);
  if (!session) return { ok: true };
  recordingSessions.delete(session.id);
  try {
    if (!session.finished) {
      session.finished = true;
      session.stream.destroy();
    }
  } catch {
    // 忽略
  }
  try {
    fs.rmSync(session.path, { force: true });
  } catch {
    // 忽略清理失败
  }
  return { ok: true };
});

// 停止录制后把 WebM 转为 H.264 + AAC 的 MP4，便于通用播放器直接打开
ipcMain.handle("cueboard:recording-transcode", async (event, payload = {}) => {
  const session = recordingSessions.get(payload?.id);
  if (!session) {
    return { ok: false, error: "录制会话不存在" };
  }
  const inputPath = session.path;
  if (/\.mp4$/i.test(inputPath)) {
    recordingSessions.delete(session.id);
    return { ok: true, path: inputPath, transcoded: false };
  }
  const outputPath = inputPath.replace(/\.[^.]+$/i, ".mp4");
  const durationMs = Number(payload?.durationMs) || 0;
  const ffmpeg = resolveFfmpeg();
  const args = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    inputPath,
    "-map",
    "0:v:0?",
    "-map",
    "0:a:0?",
    "-vf",
    "scale=trunc(iw/2)*2:trunc(ih/2)*2",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    "-progress",
    "pipe:1",
    "-nostats",
    outputPath,
  ];
  const result = await new Promise((resolve) => {
    let child;
    let settled = false;
    let stderr = "";
    let lastPercent = -1;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      child = spawn(ffmpeg, args, { windowsHide: true });
    } catch (error) {
      finish({
        ok: false,
        path: inputPath,
        error: `无法启动 ffmpeg：${String(error?.message || error)}`,
      });
      return;
    }
    let stdoutBuffer = "";
    child.stdout.on("data", (chunk) => {
      stdoutBuffer += String(chunk);
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      let elapsedMs = 0;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        const timeMatch = /^out_time=(\d+):(\d+):([\d.]+)$/.exec(line);
        if (timeMatch) {
          elapsedMs =
            (Number(timeMatch[1]) * 3600 +
              Number(timeMatch[2]) * 60 +
              Number(timeMatch[3])) *
            1000;
          continue;
        }
        const microsMatch = /^out_time_(?:us|ms)=(\d+)$/.exec(line);
        if (microsMatch) {
          elapsedMs = Number(microsMatch[1]) / 1000;
        }
      }
      if (!elapsedMs || durationMs <= 0) return;
      const percent = Math.min(
        99,
        Math.max(0, Math.round((elapsedMs / durationMs) * 100)),
      );
      if (percent === lastPercent) return;
      lastPercent = percent;
      try {
        if (!event.sender.isDestroyed()) {
          event.sender.send("cueboard:recording-transcode-progress", {
            id: session.id,
            percent,
          });
        }
      } catch {
        // 页面已关闭
      }
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 4000) stderr += String(chunk);
    });
    child.on("error", (error) => {
      finish({
        ok: false,
        path: inputPath,
        error:
          error?.code === "ENOENT"
            ? "未找到 ffmpeg"
            : String(error?.message || error),
      });
    });
    child.on("close", (code) => {
      let valid = false;
      try {
        valid = code === 0 && fs.statSync(outputPath).size > 0;
      } catch {
        valid = false;
      }
      if (valid) {
        try {
          fs.rmSync(inputPath, { force: true });
        } catch {
          // 原始文件删除失败不影响 MP4 可用
        }
        finish({ ok: true, path: outputPath, transcoded: true });
        return;
      }
      try {
        fs.rmSync(outputPath, { force: true });
      } catch {
        // 清理失败忽略
      }
      const reason =
        stderr.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" ") ||
        `ffmpeg 退出码 ${code}`;
      finish({ ok: false, path: inputPath, error: reason });
    });
  });
  recordingSessions.delete(session.id);
  if (result.ok) {
    console.log(`[record] 转码完成: ${result.path}`);
  } else {
    console.warn(`[record] 转码失败，保留原文件 ${inputPath}: ${result.error}`);
  }
  return result;
});

ipcMain.on("cueboard:log", (_event, payload) => {
  if (!payload || typeof payload !== "object") return;
  const level = String(payload.level || "INFO").toUpperCase().slice(0, 8);
  const message = String(payload.message ?? "").slice(0, 4000);
  if (!message) return;
  logger.write(level, "web", message);
});

ipcMain.handle("cueboard:logs-export", async () => {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace("T", "-")
    .slice(0, 15);
  const defaultPath = path.join(
    app.getPath("downloads"),
    `CueboardHost-log-${stamp}.log`,
  );
  const result = await dialog.showSaveDialog({
    title: "导出主持人端日志",
    defaultPath,
    filters: [{ name: "日志文件", extensions: ["log", "txt"] }],
  });
  if (result.canceled || !result.filePath) {
    return { ok: false, canceled: true };
  }
  try {
    const win = BrowserWindow.getAllWindows()[0] ?? null;
    const pageUrl =
      win && !win.isDestroyed() ? win.webContents.getURL() : "";
    const context = [
      `当前页面: ${displayUrl(pageUrl)}`,
      `gm_hub Gateway: ${GM_HUB_GATEWAY}`,
      `端口: host=${HOST_BRIDGE_PORT} transcript=${TRANSCRIPT_PORT} asr=${ASR_PORT} voice=${process.env.CUEBOARD_VOICE_STREAM_PORT || 8767} seal=${process.env.CUEBOARD_SEAL_BRIDGE_PORT || 8768}`,
      `ASR 子进程: ${asrChild?.pid ?? "无"}`,
    ];
    fs.writeFileSync(
      result.filePath,
      logger.buildExport(context),
      "utf8",
    );
    // 导出后清空内部日志，避免下次导出重复包含历史内容
    logger.clear();
    console.log(`[host] 日志已导出: ${result.filePath}`);
    return { ok: true, path: result.filePath };
  } catch (error) {
    console.error(`[host] 导出日志失败: ${error?.message || error}`);
    return { ok: false, error: String(error?.message || error) };
  }
});

ipcMain.on("cueboard:voice-audio", (_event, payload) => {
  if (!payload || typeof payload.pcm !== "string" || !payload.pcm) return;
  broadcastVoice({
    type: "audio",
    id: String(payload.id || "").slice(0, 64),
    name: String(payload.name || "").slice(0, 120),
    role: payload.role === "gm" ? "gm" : "player",
    pcm: payload.pcm,
  });
});

ipcMain.on("cueboard:voice-end", (_event, payload) => {
  broadcastVoice({ type: "end", id: String(payload?.id || "").slice(0, 64) });
});
// 联调时按需开启远程调试端口
if (process.env.CUEBOARD_DEBUG_PORT) {
  app.commandLine.appendSwitch(
    "remote-debugging-port",
    process.env.CUEBOARD_DEBUG_PORT,
  );
}

app.whenReady().then(() => {
  logger.init(path.join(app.getPath("userData"), "logs"));
  console.log(
    `[host] 启动 CueboardHost version=${app.getVersion()} platform=${process.platform} electron=${process.versions.electron} chromium=${process.versions.chrome}`,
  );
  console.log(
    `[host] 配置 gm_hub=${GM_HUB_GATEWAY} host=${HOST_BRIDGE_PORT} transcript=${TRANSCRIPT_PORT} asr=${ASR_PORT} assetPolicy=${ASSET_POLICY}`,
  );
  const ses = session.defaultSession;
  const allowedPermissions = new Set([
    "media",
    "display-capture",
    "audioCapture",
    "videoCapture",
  ]);
  ses.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(allowedPermissions.has(permission));
  });
  ses.setPermissionCheckHandler((_webContents, permission) =>
    allowedPermissions.has(permission),
  );
  // 系统声音通过 Electron 的 Windows 回环采集；仅请求音频时不再附带屏幕画面
  ses.setDisplayMediaRequestHandler((request, callback) => {
    if (request && request.videoRequested === false) {
      callback({ audio: "loopback" });
      return;
    }
    // 录制时优先捕获主持人窗口本身，找不到再退回主显示器，并附带系统回环音频
    const target =
      BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const targetId = target?.getMediaSourceId?.();
    const pickWindowSource = () =>
      desktopCapturer
        .getSources({
          types: ["window"],
          thumbnailSize: { width: 0, height: 0 },
        })
        .then((sources) =>
          targetId ? sources.find((item) => item.id === targetId) ?? null : null,
        )
        .catch(() => null);
    const pickScreenSource = () =>
      desktopCapturer
        .getSources({ types: ["screen"] })
        .then((sources) => {
          if (!sources.length) return null;
          const primary = screen.getPrimaryDisplay();
          return (
            sources.find((item) => item.display_id === String(primary.id)) ??
            sources[0]
          );
        })
        .catch(() => null);
    pickWindowSource()
      .then((winSource) => winSource ?? pickScreenSource())
      .then((source) =>
        callback(source ? { video: source, audio: "loopback" } : {}),
      )
      .catch(() => callback({}));
  });
  Menu.setApplicationMenu(null);
  startVoiceStreamServer();
  startSealBridgeServer();
  startHostBridgeServer();
  startTranscriptBridge({
    asrBase: `http://127.0.0.1:${ASR_PORT}`,
    port: TRANSCRIPT_PORT,
  });
  void ensureAsrStarted();
  const explicitUrl = resolveExplicitUrl();
  const win = createWindow(explicitUrl || DEFAULT_URL);
  if (!explicitUrl) startGmHubDiscovery(win);
});

app.on("before-quit", () => {
  closeRecordingSessions();
  stopWindowAudioCapture();
  stopBgmReferenceCapture();
  if (asrChild) {
    try {
      asrChild.kill();
    } catch {
      // 忽略退出时的清理失败
    }
    asrChild = null;
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    const explicitUrl = resolveExplicitUrl();
    const win = createWindow(explicitUrl || DEFAULT_URL);
    if (!explicitUrl) startGmHubDiscovery(win);
  }
});
