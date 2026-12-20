// 免费额度探针：1 GM + N 玩家，测广播延迟、消息体量、R2 读写。
// 用法：
//   npx wrangler dev --port 8787
//   node scripts/probe.mjs [--url http://127.0.0.1:8787] [--clients 5]
//                           [--rounds 30] [--payload-bytes 12000]
//                           [--asset-bytes 200000] [--interval 150]

const args = parseArgs(process.argv.slice(2));
const BASE = args.url ?? "http://127.0.0.1:8787";
const ROOM = args.room ?? `probe-${Date.now()}`;
const CLIENTS = Number(args.clients ?? 5);
const ROUNDS = Number(args.rounds ?? 30);
const PAYLOAD_BYTES = Number(args["payload-bytes"] ?? 12_000);
const ASSET_BYTES = Number(args["asset-bytes"] ?? 200_000);
const INTERVAL_MS = Number(args.interval ?? 150);
const BIG_BYTES = Number(args["big-bytes"] ?? 900_000);

const WS_BASE = BASE.replace(/^http/, "ws");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = "true";
    }
  }
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// getRandomValues 单次上限 65536 字节，分块填充
function randomBytes(length) {
  const buffer = new Uint8Array(length);
  for (let offset = 0; offset < length; offset += 65_536) {
    crypto.getRandomValues(
      buffer.subarray(offset, Math.min(length, offset + 65_536)),
    );
  }
  return buffer;
}

function connect(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/ws?room=${encodeURIComponent(ROOM)}`);
    const timer = setTimeout(() => reject(new Error(`${name} 连接超时`)), 8000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      ws.send(JSON.stringify({ t: "hello", name }));
      resolve(ws);
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`${name} 连接失败，检查 wrangler dev 是否在 ${BASE}`));
    });
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[index];
}

async function main() {
  console.log(`房间 ${ROOM} | 1 GM + ${CLIENTS} 玩家 | ${ROUNDS} 次发布 | 载荷 ${(PAYLOAD_BYTES / 1024).toFixed(1)} KB`);

  await fetch(`${BASE}/reset?room=${encodeURIComponent(ROOM)}`).catch(() => null);
  const gm = await connect("gm");
  const players = await Promise.all(
    Array.from({ length: CLIENTS }, (_, i) => connect(`p${i + 1}`)),
  );

  const latencies = [];
  let received = 0;
  const waiters = [];

  const onPlayerMessage = (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.t !== "relay") return;
    const body = JSON.parse(msg.data);
    if (body.t !== "stage") return;
    received += 1;
    if (typeof body.sentAt === "number") {
      latencies.push(Date.now() - body.sentAt);
    }
    if (waiters.length) waiters.shift()();
  };
  players.forEach((ws) => ws.addEventListener("message", onPlayerMessage));

  // 阶段一：GM 连续发布剧情快照
  const started = Date.now();
  for (let round = 1; round <= ROUNDS; round += 1) {
    const stage = JSON.stringify({
      t: "stage",
      round,
      sentAt: Date.now(),
      items: "x".repeat(Math.max(0, PAYLOAD_BYTES - 60)),
    });
    gm.send(stage);
    await sleep(INTERVAL_MS);
  }

  // 等待最后一批广播落地
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && latencies.length < ROUNDS * CLIENTS) {
    await sleep(50);
  }
  const stageElapsed = Date.now() - started;

  // 阶段二：玩家掷骰，测反向单发
  players.forEach((ws, i) => ws.send(JSON.stringify({ t: "roll", player: i + 1, expr: "1d100" })));
  await sleep(300);

  // 阶段三：单条大消息（对应全量快照）
  const bigAccepted = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 5000);
    const ws = new WebSocket(`${WS_BASE}/ws?room=${encodeURIComponent(ROOM)}`);
    ws.addEventListener("open", () => ws.send(JSON.stringify({ t: "big", items: "y".repeat(BIG_BYTES) })));
    ws.addEventListener("message", () => {
      // welcome 也会来，等 1.2s 没有 close 视为已接收
    });
    ws.addEventListener("close", () => {
      clearTimeout(timer);
      resolve(false);
    });
    setTimeout(() => {
      clearTimeout(timer);
      ws.close();
      resolve(true);
    }, 1200);
  });

  // 阶段四：R2 上传下载
  const assetStarted = Date.now();
  const asset = randomBytes(ASSET_BYTES);
  const hash = `probe-${Date.now()}`;
  const putRes = await fetch(`${BASE}/asset/${hash}`, { method: "PUT", body: asset });
  const putJson = await putRes.json();
  const getStarted = Date.now();
  const getRes = await fetch(`${BASE}/asset/${hash}`);
  const got = new Uint8Array(await getRes.arrayBuffer());
  const downloadMs = Date.now() - getStarted;
  const assetOk = got.byteLength === ASSET_BYTES;

  const stats = await (await fetch(`${BASE}/stats?room=${encodeURIComponent(ROOM)}`)).json();

  gm.close();
  players.forEach((ws) => ws.close());

  const sorted = [...latencies].sort((a, b) => a - b);
  const p50 = percentile(sorted, 0.5);
  const p95 = percentile(sorted, 0.95);
  const max = sorted.length ? sorted[sorted.length - 1] : 0;
  const expected = ROUNDS * CLIENTS;

  printReport({
    stats,
    stageElapsed,
    expected,
    received,
    p50,
    p95,
    max,
    bigAccepted,
    putJson,
    downloadMs,
    assetOk,
    assetBytes: ASSET_BYTES,
  });
  process.exit(0);
}

function printReport(r) {
  const lines = [];
  lines.push("");
  lines.push("—— 结果 ——");
  lines.push(`广播到达      ${r.received}/${r.expected} 条`);
  lines.push(`端到端延迟    p50 ${r.p50} ms | p95 ${r.p95} ms | max ${r.max} ms`);
  lines.push(`发布吞吐      ${(r.expected / (r.stageElapsed / 1000)).toFixed(1)} 条/秒（含 ${INTERVAL_MS}ms 间隔）`);
  lines.push(`大消息 900KB  ${r.bigAccepted ? "已接收" : "被拒绝或断开"}`);
  lines.push(
    `R2 上传       ${(r.putJson?.bytes / 1024).toFixed(0)} KB / ${r.putJson?.ms ?? "-"} ms | 下载 ${(
      r.assetBytes / 1024
    ).toFixed(0)} KB / ${r.downloadMs} ms | 校验 ${r.assetOk ? "一致" : "不一致"}`,
  );
  lines.push("");
  lines.push("—— DO 计数 ——");
  lines.push(
    `入站 ${r.stats.messagesIn} 条 / ${(r.stats.bytesIn / 1024).toFixed(0)} KB | 出站 ${r.stats.messagesOut} 条 / ${(
      r.stats.bytesOut / 1024
    ).toFixed(0)} KB`,
  );
  lines.push(`连接数 ${r.stats.connections} | 在线 socket ${r.stats.openSockets}`);

  // 按 4 小时一场粗算请求量：发布 120 次/小时 + 掷骰 240 次/小时 + 心跳 6 人 × 4 次/分钟
  const heartbeatPerHour = 6 * 4 * 60;
  const sessionRequests = (120 + 240 + heartbeatPerHour) * 4;
  lines.push("");
  lines.push("—— 免费额度换算（单场 4 小时，6 人）——");
  lines.push(`预计 DO 请求  ${sessionRequests.toLocaleString()} 次/场（含心跳 ${heartbeatPerHour * 4} 次）`);
  lines.push("免费上限      100,000 请求/天 | 13,000 GB-s/天 | 5 GB 存储（SQLite 后端）");
  lines.push("R2 免费       10 GB 存储 | 100 万次 A 类/月 | 1000 万次 B 类/月");
  console.log(lines.join("\n"));
}

main().catch((error) => {
  console.error(`探针失败：${error.message}`);
  process.exit(1);
});
