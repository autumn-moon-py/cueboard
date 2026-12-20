// 房间服务冒烟测试：建房、三人加入、发布、越权、快照、心跳。
// 用法：
//   npx wrangler dev --port 8788
//   node scripts/smoke.mjs [http://127.0.0.1:8788]

const BASE = process.argv[2] ?? "http://127.0.0.1:8788";
const WS_BASE = BASE.replace(/^http/, "ws");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}

function wire(ws) {
  const queue = [];
  const waiters = [];
  ws.addEventListener("message", (event) => {
    const raw = typeof event.data === "string" ? event.data : "";
    let msg = raw;
    try {
      msg = JSON.parse(raw);
    } catch {
      // 保留原始文本，例如心跳的 pong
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
    next(timeoutMs = 4000) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const waiter = (msg) => {
          clearTimeout(timer);
          resolve(msg);
        };
        const timer = setTimeout(() => {
          // 超时后必须摘掉等待者，否则它会把下一条消息吃掉
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error("等待消息超时"));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    async nextOf(type, timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const remain = deadline - Date.now();
        if (remain <= 0) throw new Error(`等待 ${type} 超时`);
        const msg = await this.next(remain);
        if (msg === "pong" && type === "pong") return msg;
        if (msg?.t === type) return msg;
      }
    },
    close() {
      ws.close();
    },
  };
}

function open(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/ws?room=${encodeURIComponent(ROOM_ID)}`);
    const timer = setTimeout(() => reject(new Error(`${name} 连接超时`)), 5000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(wire(ws));
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`${name} 连接失败`));
    });
  });
}

function waitClose(ws, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    ws.addEventListener("close", (event) => {
      clearTimeout(timer);
      resolve(event.code);
    });
  });
}

// presence 会在多人加入时连续下发，等到人数达标为止
async function waitPresence(client, count, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remain = deadline - Date.now();
    if (remain <= 0) throw new Error("等待 presence 超时");
    const msg = await client.next(remain);
    if (msg?.t === "presence" && (msg.players?.length ?? 0) >= count) {
      return msg;
    }
  }
}

async function waitPresenceWhere(client, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remain = deadline - Date.now();
    if (remain <= 0) throw new Error("等待 presence 超时");
    const msg = await client.next(remain);
    if (msg?.t === "presence" && predicate(msg.players ?? [])) {
      return msg;
    }
  }
}

// 主持人端收到的海豹事件（由本机插件桥执行后回传结果）
async function waitSealEvent(client, timeoutMs = 4000) {
  const msg = await client.nextOf("seal:request", timeoutMs);
  return msg.event;
}

async function waitRoll(client, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remain = deadline - Date.now();
    if (remain <= 0) throw new Error("等待 roll 超时");
    const msg = await client.next(remain);
    if (msg?.t === "roll" && predicate(msg.roll)) {
      return msg;
    }
  }
}

const stage = {
  canvas: { width: 1920, height: 1080 },
  outputScaleMode: "stretch",
  items: [
    { id: "n1", type: "image", x: 0, y: 0, assetUrl: "/asset/n1" },
    { id: "n2", type: "text", x: 100, y: 200, text: "第一幕" },
  ],
};

let ROOM_ID = "";

async function main() {
  const created = await (
    await fetch(`${BASE}/api/rooms`, { method: "POST" })
  ).json();
  ROOM_ID = created.roomId;
  check(
    "建房返回房间号与两套凭证",
    Boolean(created.ok && ROOM_ID && created.gmToken && created.playerToken),
    ROOM_ID,
  );

  const meta = await (await fetch(`${BASE}/api/rooms/${ROOM_ID}`)).json();
  check("房间可查询且 rev 为 0", meta.exists === true && meta.rev === 0);

  const gm = await open("gm");
  gm.send({ t: "hello", token: created.gmToken, name: "主持人" });
  const gmWelcome = await gm.nextOf("welcome");
  check(
    "GM 收到 welcome 且角色正确",
    gmWelcome.you?.role === "gm" && gmWelcome.rev === 0,
  );

  const p1 = await open("p1");
  p1.send({
    t: "hello",
    token: created.playerToken,
    name: "玩家一",
    id: "smoke-player-1",
  });
  const p1Welcome = await p1.nextOf("welcome");
  check("玩家收到 welcome 且角色正确", p1Welcome.you?.role === "player");

  const p2 = await open("p2");
  p2.send({ t: "hello", token: created.playerToken, name: "玩家二" });
  await p2.nextOf("welcome");

  const presence = await waitPresence(gm, 3);
  check("在线列表包含三人", presence.players?.length === 3);

  // 关闭连接后在线人数应立即回落，不能把关闭中的 socket 算进去
  const temp = await open("temp");
  temp.send({ t: "hello", token: created.playerToken, name: "临时" });
  await temp.nextOf("welcome");
  await waitPresence(gm, 4);
  temp.close();
  const presenceAfterClose = await waitPresenceWhere(
    gm,
    (players) => players.length === 3,
  );
  check("连接关闭后在线数回落", presenceAfterClose.players.length === 3);

  // 同一身份因热更新/重连保留多个 socket 时，在线列表只保留一条
  const dup = await open("dup");
  dup.send({
    t: "hello",
    token: created.playerToken,
    name: "玩家一",
    id: "smoke-player-1",
  });
  await dup.nextOf("welcome");
  const presenceDup = await gm.nextOf("presence");
  check(
    "同一身份多连接只算一个在线",
    presenceDup.players?.length === 3 &&
      new Set(presenceDup.players.map((player) => player.id)).size === 3,
  );
  dup.close();

  gm.send({ t: "stage:publish", stage });
  const stageAtP1 = await p1.nextOf("stage");
  const stageAtP2 = await p2.nextOf("stage");
  check(
    "剧情广播到两名玩家且 rev 递增",
    stageAtP1.rev === 1 && stageAtP2.stage.items.length === 2,
  );

  p1.send({ t: "stage:publish", stage });
  const forbidden = await p1.nextOf("error");
  check("玩家发布剧情被拒绝", forbidden.code === "forbidden");

  const late = await open("late");
  late.send({ t: "hello", token: created.playerToken, name: "迟到" });
  const lateWelcome = await late.nextOf("welcome");
  check(
    "晚加入拿到全量剧情",
    lateWelcome.rev === 1 && lateWelcome.stage?.items?.length === 2,
  );

  p1.send("ping");
  const pong = await p1.nextOf("pong");
  check("心跳得到 pong", pong === "pong" || pong?.t === "pong");

  const bad = await open("bad");
  bad.send({ t: "hello", token: "invalid", name: "冒充" });
  const badCode = await waitClose(bad.ws);
  check("无效凭证被关闭连接", badCode === 4401, `close=${badCode}`);

  // 素材读写
  const assetBytes = new Uint8Array(1024).fill(7);
  const hash = crypto.randomUUID().replaceAll("-", "") + "abcd";
  const putRes = await fetch(`${BASE}/asset/${ROOM_ID}/${hash}`, {
    method: "PUT",
    headers: {
      "x-gm-token": created.gmToken,
      "content-type": "image/png",
    },
    body: assetBytes,
  });
  const putData = await putRes.json();
  check("GM 上传素材成功", putRes.ok && putData.bytes === 1024);

  const getRes = await fetch(
    `${BASE}/asset/${ROOM_ID}/${hash}?token=${created.playerToken}`,
  );
  const got = new Uint8Array(await getRes.arrayBuffer());
  check("玩家凭证可读取素材", getRes.ok && got.length === 1024 && got[0] === 7);

  const denyRead = await fetch(`${BASE}/asset/${ROOM_ID}/${hash}?token=bad`);
  check("无效凭证读取素材被拒", denyRead.status === 403);

  const denyPut = await fetch(`${BASE}/asset/${ROOM_ID}/${hash}`, {
    method: "PUT",
    headers: { "x-gm-token": created.playerToken },
    body: assetBytes,
  });
  check("玩家上传素材被拒", denyPut.status === 403);

  // 角色卡
  gm.send({
    t: "characters:save",
    characters: [
      {
        name: "测试调查员",
        playerName: "玩家一",
        userId: "QQ:smoke-1",
        groupId: "QQ-Group:smoke",
        skills: { 侦查: 70, 聆听: 45 },
        attributes: { STR: 60, 理智: 60 },
      },
    ],
  });
  const chars = await p1.nextOf("characters");
  check(
    "GM 同步角色卡并广播",
    chars.characters?.[0]?.name === "测试调查员",
  );

  p1.send({ t: "characters:save", characters: [] });
  const charDenied = await p1.nextOf("error");
  check("玩家同步角色卡被拒绝", charDenied.code === "forbidden");

  gm.send({ t: "characters", characters: [] });
  const legacyDenied = await gm.nextOf("error");
  check(
    "旧外部角色卡同步通道已停用",
    legacyDenied.code === "legacy_characters",
  );

  gm.send({
    t: "characters:save",
    characters: [{ name: "重名卡" }, { name: "重名卡" }],
  });
  const charDup = await gm.nextOf("error");
  check("角色名重复被拒绝", charDup.code === "invalid_characters");

  // 角色绑定
  p1.send({ t: "character:bind", name: "测试调查员" });
  const bound = await p1.nextOf("bound");
  check("玩家绑定角色卡", bound.character === "测试调查员");

  const presenceBound = await waitPresenceWhere(gm, (players) =>
    players.some((player) => player.character === "测试调查员"),
  );
  check(
    "在线列表带出绑定角色且改用角色名",
    presenceBound.players.some(
      (player) =>
        player.character === "测试调查员" && player.name === "测试调查员",
    ),
  );

  p2.send({ t: "character:bind", name: "测试调查员" });
  const taken = await p2.nextOf("error");
  check("同一角色不能被两人绑定", taken.code === "character_taken");

  // 资料/线索
  const clues = [
    {
      id: "clue-1",
      title: "报纸剪报",
      text: "七伏市昨夜停电",
      visible: true,
      createdAt: Date.now(),
    },
    {
      id: "clue-2",
      title: "GM 备注",
      text: "先不公开",
      visible: false,
      createdAt: Date.now(),
    },
  ];
  gm.send({ t: "clues", clues });
  const gmClues = await gm.nextOf("clues");
  const p1Clues = await p1.nextOf("clues");
  check("GM 收到全部线索", gmClues.clues?.length === 2);
  check(
    "玩家只收到公开线索",
    p1Clues.clues?.length === 1 && p1Clues.clues[0].id === "clue-1",
  );

  p2.send({ t: "clues", clues: [] });
  const clueDenied = await p2.nextOf("error");
  check("玩家发布线索被拒绝", clueDenied.code === "forbidden");

  const clueLate = await open("clue-late");
  clueLate.send({ t: "hello", token: created.playerToken, name: "晚到" });
  const clueLateWelcome = await clueLate.nextOf("welcome");
  check(
    "晚加入 welcome 带公开线索",
    clueLateWelcome.clues?.length === 1 &&
      clueLateWelcome.clues[0].title === "报纸剪报",
  );

  gm.send({ t: "sc:send", loss: "1" });
  const scAtPlayer = await p1.nextOf("sc");
  check(
    "GM 下发理智检定并规范化损失公式",
    typeof scAtPlayer.id === "string" &&
      scAtPlayer.id.length > 0 &&
      scAtPlayer.loss === "0/1",
    `loss=${scAtPlayer.loss}`,
  );

  gm.send({ t: "sc:send", loss: "abc/def" });
  const scInvalid = await gm.nextOf("error");
  check("非法 SC 损失公式被拒绝", scInvalid.code === "invalid_sc");

  p1.send({ t: "sc:send", loss: "0/1" });
  const scDenied = await p1.nextOf("error");
  check("玩家下发理智检定被拒绝", scDenied.code === "forbidden");

  gm.send({ t: "roll:publish", text: "掷出了 d6=4" });
  const gmFeed = await waitRoll(p1, (roll) => roll.detail === "掷出了 d6=4");
  check("GM 本地骰点写入公开 feed", gmFeed.roll.name === "主持人");

  p1.send({ t: "roll:publish", text: "伪造" });
  const publishDenied = await p1.nextOf("error");
  check("玩家发布骰点被拒绝", publishDenied.code === "forbidden");

  const rollLate = await open("roll-late");
  rollLate.send({
    t: "hello",
    token: created.playerToken,
    name: "晚到",
  });
  const rollLateWelcome = await rollLate.nextOf("welcome");
  check(
    "晚加入 welcome 带上最近骰点",
    rollLateWelcome.rolls?.some((roll) => roll.detail === "掷出了 d6=4"),
  );

  gm.send({ t: "sc:clear" });
  const scCleared = await p1.nextOf("sc:clear");
  check("GM 清除理智检定下发", scCleared.t === "sc:clear");

  gm.send({ t: "rolls:clear" });
  const rollsCleared = await p1.nextOf("rolls:cleared");
  check("GM 清空公开 roll feed", rollsCleared.t === "rolls:cleared");

  p1.send({ t: "rolls:clear" });
  const clearDenied = await p1.nextOf("error");
  check("玩家清空 roll feed 被拒绝", clearDenied.code === "forbidden");

  const emptyLate = await open("empty-late");
  emptyLate.send({
    t: "hello",
    token: created.playerToken,
    name: "清空后加入",
  });
  const emptyWelcome = await emptyLate.nextOf("welcome");
  check(
    "清空后晚加入没有历史骰点",
    (emptyWelcome.rolls ?? []).length === 0,
  );

  p1.close();
  await new Promise((resolve) => setTimeout(resolve, 300));

  const again = await open("again");
  again.send({
    t: "hello",
    token: created.playerToken,
    name: "玩家一",
    id: "smoke-player-1",
  });
  const againWelcome = await again.nextOf("welcome");
  check(
    "重连恢复角色绑定与角色名",
    againWelcome.you.character === "测试调查员" &&
      againWelcome.you.name === "测试调查员",
  );

  again.close();

  // 海豹桥接：长轮询取事件、回传结果
  const bridgeRoom = await (
    await fetch(`${BASE}/api/rooms`, { method: "POST" })
  ).json();
  const bridgeMeta0 = await (
    await fetch(`${BASE}/api/rooms/${bridgeRoom.roomId}`)
  ).json();
  check("新房间桥接初始离线", bridgeMeta0.bridgeOnline === false);

  ROOM_ID = bridgeRoom.roomId;
  const bGm = await open("bridge-gm");
  bGm.send({ t: "hello", token: bridgeRoom.gmToken, name: "桥接GM" });
  await bGm.nextOf("welcome");
  const bP = await open("bridge-player");
  bP.send({
    t: "hello",
    token: bridgeRoom.playerToken,
    name: "桥接玩家",
    id: "smoke-bridge-p1",
  });
  await bP.nextOf("welcome");

  bGm.send({ t: "seal:status", online: true });
  const firstSync = await waitSealEvent(bGm);
  check(
    "主持人端上线后收到角色卡同步",
    firstSync?.type === "cards:sync",
  );
  const bridgeMeta1 = await (
    await fetch(`${BASE}/api/rooms/${bridgeRoom.roomId}`)
  ).json();
  check("主持人端上报海豹桥在线", bridgeMeta1.bridgeOnline === true);

  bGm.send({
    t: "characters:save",
    characters: [
      {
        name: "桥接员",
        attributes: { 理智: 60, 力量: 50 },
        skills: { 侦查: 70 },
      },
    ],
  });
  await bP.nextOf("characters");
  const cardSync = await waitSealEvent(bGm);
  check(
    "角色卡变更推送 cards:sync",
    cardSync?.type === "cards:sync" &&
      cardSync.cards?.[0]?.name === "桥接员",
  );

  bP.send({ t: "character:bind", name: "桥接员" });
  await bP.nextOf("bound");

  // 网页指令统一转给海豹：自定义掷骰
  bP.send({ t: "command", text: ".r 2d6+3" });
  const exprEvent = await waitSealEvent(bGm);
  check(
    "主持人端收到网页指令事件",
    exprEvent?.type === "command" && exprEvent.text === ".r 2d6+3",
  );
  bGm.send({
    t: "seal:result",
    requestId: exprEvent.requestId,
    ok: true,
    result: { replies: ["掷出了 2d6+3=9"], dice: true },
  });
  const bridgeExprRoll = await bP.nextOf("roll");
  check(
    "海豹回传结果广播到房间",
    bridgeExprRoll.roll.name === "骰娘" &&
      bridgeExprRoll.roll.detail === "掷出了 2d6+3=9" &&
      bridgeExprRoll.roll.source === "seal-dice",
  );

  // 指令回传的卡片更新写回房间角色卡
  await new Promise((resolve) => setTimeout(resolve, 600));
  bP.send({ t: "command", text: ".sc 1/1" });
  const scEvent = await waitSealEvent(bGm);
  check(
    "主持人端收到理智检定指令",
    scEvent?.type === "command" && scEvent.text === ".sc 1/1",
  );
  bGm.send({
    t: "seal:result",
    requestId: scEvent.requestId,
    ok: true,
    result: {
      replies: ["理智检定 失败，理智 -1（60 → 59）"],
      updates: { attributes: { 理智: 59 } },
    },
  });
  const bridgeScChars = await bP.nextOf("characters");
  const bridgeScRoll = await bP.nextOf("roll");
  check(
    "指令结果与卡片更新写回房间",
    bridgeScRoll.roll.name === "骰娘" &&
      bridgeScChars.characters?.[0]?.attributes?.理智 === 59,
  );

  bGm.close();
  bP.close();
  ROOM_ID = created.roomId;

  gm.close();
  p1.close();
  p2.close();
  late.close();
  clueLate.close();
  rollLate.close();
  emptyLate.close();

  const failed = results.filter((r) => !r.ok);
  console.log("");
  console.log(`共 ${results.length} 项，失败 ${failed.length} 项`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error(`冒烟测试失败：${error.message}`);
  process.exit(1);
});
