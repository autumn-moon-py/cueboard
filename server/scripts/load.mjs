// 6 人（1 GM + 5 玩家）发布延迟测试。
// 用法：node scripts/load.mjs [https://room.subrecovery.top] [--rounds 20] [--bytes 12000]

const args = process.argv.slice(2);
const BASE = args.find((a) => a.startsWith("http")) ?? "http://127.0.0.1:8788";
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? Number(args[index + 1]) : fallback;
};
const ROUNDS = flag("rounds", 20);
const PLAYERS = flag("players", 5);
const BYTES = flag("bytes", 12_000);
const INTERVAL = flag("interval", 150);

const WS_BASE = BASE.replace(/^http/, "ws");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function wire(ws) {
  const queue = [];
  const waiters = [];
  ws.addEventListener("message", (event) => {
    const raw = typeof event.data === "string" ? event.data : "";
    let msg = raw;
    try {
      msg = JSON.parse(raw);
    } catch {
      // pong
    }
    const waiter = waiters.shift();
    if (waiter) waiter(msg);
    else queue.push(msg);
  });
  return {
    ws,
    send(payload) {
      ws.send(typeof payload === "string" ? payload : JSON.stringify(payload));
    },
    next(timeoutMs = 5000) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("等待超时")), timeoutMs);
        waiters.push((msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    },
    async nextOf(type, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const remain = deadline - Date.now();
        if (remain <= 0) throw new Error(`等待 ${type} 超时`);
        const msg = await this.next(remain);
        if (msg === "pong" && type === "pong") return msg;
        if (msg?.t === type) return msg;
      }
    },
  };
}

function open(roomId, label) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/ws?room=${roomId}`);
    const timer = setTimeout(() => reject(new Error(`${label} 连接超时`)), 8000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(wire(ws));
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`${label} 连接失败`));
    });
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
}

async function main() {
  const created = await (await fetch(`${BASE}/api/rooms`, { method: "POST" })).json();
  const roomId = created.roomId;
  console.log(`房间 ${roomId} | 1 GM + ${PLAYERS} 玩家 | ${ROUNDS} 次发布 | ${(BYTES / 1024).toFixed(0)}KB`);

  const connectStart = Date.now();
  const gm = await open(roomId, "gm");
  gm.send({ t: "hello", token: created.gmToken, name: "GM" });
  await gm.nextOf("welcome");

  const players = await Promise.all(
    Array.from({ length: PLAYERS }, (_, i) => open(roomId, `p${i + 1}`)),
  );
  await Promise.all(
    players.map(async (client, i) => {
      client.send({ t: "hello", token: created.playerToken, name: `玩家${i + 1}` });
      await client.nextOf("welcome");
    }),
  );
  const connectMs = Date.now() - connectStart;

  const latencies = [];
  let received = 0;
  players.forEach((client) => {
    client.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.t !== "stage") return;
      received += 1;
      latencies.push(Date.now() - msg.stage.sentAt);
    });
  });

  const stageOf = (round, bytes) => ({
    t: "stage:publish",
    stage: {
      canvas: { width: 1920, height: 1080 },
      outputScaleMode: "stretch",
      sentAt: Date.now(),
      items: [
        {
          id: `n${round}`,
          type: "text",
          x: 100,
          y: 100,
          scale: 1,
          rotation: 0,
          opacity: 1,
          text: `第 ${round} 次发布`,
          textFontSize: 48,
          textColorValue: 0xffffffff,
          pad: "x".repeat(Math.max(0, bytes - 300)),
        },
      ],
    },
  });

  const started = Date.now();
  for (let round = 1; round <= ROUNDS; round += 1) {
    gm.send(stageOf(round, BYTES));
    await sleep(INTERVAL);
  }
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && received < ROUNDS * PLAYERS) {
    await sleep(50);
  }
  const elapsed = Date.now() - started;

  // 单条大快照
  const bigStart = Date.now();
  gm.send(stageOf(ROUNDS + 1, 880_000));
  let bigOk = false;
  try {
    await Promise.race([
      new Promise((resolve) => {
        const check = () => (received > ROUNDS * PLAYERS ? resolve() : setTimeout(check, 50));
        check();
      }),
      sleep(6000),
    ]);
    bigOk = received > ROUNDS * PLAYERS;
  } catch {
    bigOk = false;
  }
  const bigMs = Date.now() - bigStart;

  const sorted = [...latencies].sort((a, b) => a - b);
  console.log("");
  console.log(`建立连接      ${connectMs} ms（6 人）`);
  console.log(`到达          ${received}/${ROUNDS * PLAYERS}`);
  console.log(`延迟          p50 ${percentile(sorted, 0.5)} ms | p95 ${percentile(sorted, 0.95)} ms | max ${sorted.at(-1) ?? 0} ms`);
  console.log(`吞吐          ${(ROUNDS * PLAYERS / (elapsed / 1000)).toFixed(1)} 条/秒`);
  console.log(`880KB 快照    ${bigOk ? "已广播" : "未确认"}（${bigMs} ms）`);

  gm.ws.close();
  players.forEach((client) => client.ws.close());
  process.exit(0);
}

main().catch((error) => {
  console.error(`压测失败：${error.message}`);
  process.exit(1);
});
