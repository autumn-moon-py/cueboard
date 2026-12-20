// 开发用：新建房间并以 GM 身份发布一屏示例剧情，打印可直接打开的链接。
// 用法：
//   npx wrangler dev --port 8788
//   npm run dev --prefix ../web
//   node scripts/demo.mjs

const BASE = process.env.ROOM_SERVER ?? "http://127.0.0.1:8788";
const WEB = process.env.WEB_BASE ?? "http://localhost:5173";

const stage = {
  canvas: { width: 1920, height: 1080 },
  outputScaleMode: "stretch",
  items: [
    {
      id: "title",
      name: "标题",
      type: "text",
      x: 220,
      y: 200,
      scale: 1,
      rotation: 0,
      opacity: 1,
      text: "第一幕 · 雨夜",
      textFontSize: 84,
      textColorValue: 0xffffffff,
    },
    {
      id: "subtitle",
      name: "副标题",
      type: "text",
      x: 224,
      y: 330,
      scale: 1,
      rotation: 0,
      opacity: 1,
      text: "Web 剧情页 · 渲染校验",
      textFontSize: 40,
      textColorValue: 0xff8fd3ff,
    },
    {
      id: "rotated",
      name: "旋转文本",
      type: "text",
      x: 1420,
      y: 260,
      scale: 1,
      rotation: 0.22,
      opacity: 1,
      text: "旋转 12.6°",
      textFontSize: 34,
      textColorValue: 0xffffd08a,
    },
    {
      id: "rev",
      name: "角标",
      type: "text",
      x: 224,
      y: 920,
      scale: 1,
      rotation: 0,
      opacity: 0.8,
      text: "REV 1",
      textFontSize: 22,
      textColorValue: 0xff5f7285,
    },
  ],
};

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
    send(payload) {
      ws.send(JSON.stringify(payload));
    },
    async nextOf(type, timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const remain = deadline - Date.now();
        if (remain <= 0) throw new Error(`等待 ${type} 超时`);
        const msg = queue.length
          ? queue.shift()
          : await new Promise((resolve, reject) => {
              const timer = setTimeout(
                () => reject(new Error(`等待 ${type} 超时`)),
                remain,
              );
              waiters.push((m) => {
                clearTimeout(timer);
                resolve(m);
              });
            });
        if (msg?.t === type) return msg;
      }
    },
  };
}

async function main() {
  const created = await (await fetch(`${BASE}/api/rooms`, { method: "POST" })).json();
  if (!created.ok) throw new Error("建房失败");

  const ws = new WebSocket(
    `${BASE.replace(/^http/, "ws")}/ws?room=${created.roomId}`,
  );
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("连接失败")), {
      once: true,
    });
  });

  const client = wire(ws);
  client.send({ t: "hello", token: created.gmToken, name: "GM" });
  await client.nextOf("welcome");
  client.send({ t: "stage:publish", stage });
  await client.nextOf("stage");
  ws.close();

  const player = `${WEB}/r/${created.roomId}?token=${created.playerToken}&${new URLSearchParams({ name: "玩家" })}`;
  const gm = `${WEB}/r/${created.roomId}?token=${created.gmToken}&${new URLSearchParams({ name: "GM" })}`;
  console.log(`房间号 ${created.roomId}`);
  console.log(`玩家页 ${player}`);
  console.log(`GM 页  ${gm}`);
}

main().catch((error) => {
  console.error(`示例发布失败：${error.message}`);
  process.exit(1);
});
