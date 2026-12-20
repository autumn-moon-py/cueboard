// 诊断：以玩家身份连接房间，打印 welcome 里的画面摘要
// 用法：node scripts/inspect.mjs <server> <roomId> <token>
const [, , BASE, ROOM, TOKEN] = process.argv;

function main() {
  const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/ws?room=${ROOM}`);
  const timer = setTimeout(() => {
    console.log("超时：未收到 welcome");
    process.exit(2);
  }, 8000);

  ws.addEventListener("open", () => {
    ws.send(JSON.stringify({ t: "hello", token: TOKEN, name: "诊断" }));
  });

  ws.addEventListener("message", (event) => {
    const raw = String(event.data);
    if (raw === "pong") return;
    const msg = JSON.parse(raw);
    if (msg.t !== "welcome") return;
    clearTimeout(timer);
    const stage = msg.stage;
    console.log(`rev=${msg.rev} role=${msg.you?.role} players=${msg.players?.length}`);
    if (!stage) {
      console.log("stage=null（服务端没有画面）");
    } else {
      const items = stage.items ?? [];
      const withUrl = items.filter((i) => i.type === "image" && i.assetUrl).length;
      const visible = items.filter((i) => i.visible !== false);
      console.log(`items=${items.length} imageWithUrl=${withUrl} visible=${visible.length}`);
      console.log(`canvas=${stage.canvas?.width}x${stage.canvas?.height} mode=${stage.outputScaleMode}`);
      for (const item of visible.slice(0, 5)) {
        console.log(
          ` - ${item.id} ${item.type} visible=${item.visible} url=${item.assetUrl ? item.assetUrl.slice(0, 80) : "null"}`,
        );
      }
    }
    ws.close();
    process.exit(0);
  });

  ws.addEventListener("error", () => {
    clearTimeout(timer);
    console.log("连接失败");
    process.exit(1);
  });
}

main();
