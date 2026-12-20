// 主持人端本地日志：控制台镜像到文件，内存保留最近记录用于导出
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const MAX_MEMORY = 4000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
let logFile = "";
let memory = [];
let pending = [];

function scrub(text) {
  return String(text ?? "").replace(/([?&]token=)[^&\s]+/gi, "$1***");
}

function safeStringify(value) {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack || value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatLine(level, scope, message) {
  return `[${new Date().toISOString()}] [${String(level || "INFO").toUpperCase()}] [${scope}] ${scrub(message)}`;
}

function init(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return;
  }
  const target = path.join(dir, "cueboard-host.log");
  try {
    if (fs.existsSync(target) && fs.statSync(target).size > MAX_FILE_BYTES) {
      const prev = `${target}.prev`;
      if (fs.existsSync(prev)) fs.unlinkSync(prev);
      fs.renameSync(target, prev);
    }
  } catch {
    // 轮转失败不影响继续写入
  }
  logFile = target;
  if (pending.length) {
    try {
      fs.appendFileSync(logFile, `${pending.join(os.EOL)}${os.EOL}`, "utf8");
    } catch {
      // 忽略写盘失败
    }
    pending = [];
  }
}

function write(level, scope, message) {
  const line = formatLine(level, scope, message);
  memory.push(line);
  if (memory.length > MAX_MEMORY) {
    memory = memory.slice(-MAX_MEMORY);
  }
  if (!logFile) {
    pending.push(line);
    if (pending.length > MAX_MEMORY) pending = pending.slice(-MAX_MEMORY);
    return;
  }
  try {
    fs.appendFileSync(logFile, `${line}${os.EOL}`, "utf8");
  } catch {
    // 忽略写盘失败
  }
}

// 接管 console.*：保留原终端输出，同时落盘，便于统一收集主进程与转写桥日志
function captureConsole() {
  for (const method of ["log", "info", "warn", "error"]) {
    const original = console[method].bind(console);
    console[method] = (...args) => {
      original(...args);
      const text = args.map((item) => safeStringify(item)).join(" ");
      const level = method === "error" ? "ERROR" : method === "warn" ? "WARN" : "INFO";
      write(level, "main", text);
    };
  }
}

function readFileContent() {
  if (!logFile) return "";
  try {
    return fs.readFileSync(logFile, "utf8");
  } catch {
    return "";
  }
}

function buildExport(extraLines = []) {
  const header = [
    "CueboardHost 日志导出",
    `导出时间: ${new Date().toISOString()}`,
    `平台: ${process.platform} ${process.arch}`,
    `Electron: ${process.versions.electron}  Chromium: ${process.versions.chrome}  Node: ${process.versions.node}`,
    ...extraLines,
    "=".repeat(60),
    "",
  ].join(os.EOL);
  const body = readFileContent() || memory.join(os.EOL);
  return scrub(`${header}${body}${body.endsWith("\n") ? "" : os.EOL}`);
}

// 导出成功后清理内存与当前日志文件，下次导出只包含新增日志
function clear() {
  memory = [];
  pending = [];
  if (!logFile) return;
  try {
    fs.writeFileSync(logFile, "", "utf8");
  } catch {
    // 清理失败不影响后续写入
  }
}

module.exports = {
  init,
  write,
  captureConsole,
  buildExport,
  clear,
  scrub,
};
