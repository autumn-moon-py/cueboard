import { Room } from "./room.js";

export { Room };

const ROOM_ID_RE = /^[a-z0-9]{16,32}$/;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,HEAD,POST,OPTIONS",
  "access-control-allow-headers": "content-type, x-gm-token",
  "access-control-expose-headers": "Content-Length",
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS },
  });
}

function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function roomStub(env, roomId) {
  // 新房间优先落到亚太东北（仅首次 get 生效，已有房间不会迁移）
  return env.ROOM.get(env.ROOM.idFromName(roomId), { locationHint: "apac-ne" });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    // 建房：可指定房间号，未指定时随机生成
    if (url.pathname === "/api/rooms" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const requestedRoomId =
        typeof body?.roomId === "string" ? body.roomId.trim() : "";
      if (requestedRoomId && !ROOM_ID_RE.test(requestedRoomId)) {
        return json({ ok: false, error: "房间号格式无效" }, 400);
      }
      const roomId = requestedRoomId || randomHex(10);
      const gmToken = randomHex(24);
      const playerToken = randomHex(24);
      const res = await roomStub(env, roomId).fetch("https://do/init", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ gmToken, playerToken }),
      });
      if (!res.ok) {
        if (res.status === 409) {
          return json({ ok: false, error: "房间号已存在" }, 409);
        }
        return json({ ok: false, error: "建房失败" }, 500);
      }
      return json({ ok: true, roomId, gmToken, playerToken });
    }

    const roomMatch = url.pathname.match(/^\/api\/rooms\/([a-z0-9]+)$/);
    if (roomMatch && request.method === "GET") {
      const roomId = roomMatch[1];
      if (!ROOM_ID_RE.test(roomId)) {
        return json({ ok: false, error: "房间号格式无效" }, 400);
      }
      const res = await roomStub(env, roomId).fetch("https://do/meta");
      const meta = await res.json();
      return json({ ok: true, roomId, ...meta });
    }

    // WebSocket 入口；凭证在 hello 消息里校验
    if (url.pathname === "/ws") {
      const roomId = url.searchParams.get("room") ?? "";
      if (!ROOM_ID_RE.test(roomId)) {
        return json({ ok: false, error: "房间号格式无效" }, 400);
      }
      const clientIp = (request.headers.get("cf-connecting-ip") ?? "").trim();
      if (!clientIp) {
        return roomStub(env, roomId).fetch(request);
      }
      // 把真实客户端 IP 透传给房间 DO，玩家身份按 IP 去重
      const headers = new Headers(request.headers);
      headers.set("x-cueboard-client-ip", clientIp);
      return roomStub(env, roomId).fetch(new Request(request, { headers }));
    }

    // 线上资源体积统计；?room= 时只统计该房间前缀，否则统计整桶
    if (url.pathname === "/api/storage" && request.method === "GET") {
      const room = (url.searchParams.get("room") ?? "").trim();
      if (room && !ROOM_ID_RE.test(room)) {
        return json({ ok: false, error: "房间号格式无效" }, 400);
      }
      return handleStorageStats(env, room);
    }

    // 语音链路平台配置：由 Worker 环境变量统一决定，所有客户端拿到同一平台
    if (url.pathname === "/api/voice/config" && request.method === "GET") {
      const roomId = (url.searchParams.get("room") ?? "").trim();
      if (roomId && !ROOM_ID_RE.test(roomId)) {
        return json({ ok: false, error: "房间号格式无效" }, 400);
      }
      return handleVoiceConfig(env, roomId);
    }

    // 素材上传与读取：GM 写入，房间成员读取
    if (url.pathname.startsWith("/asset/")) {
      return handleAsset(request, env, url, ctx);
    }

    return json({ ok: true, service: "cueboard-room" });
  },
};

// 声网临时 Token 通常与频道名绑定，未单独配置 AGORA_CHANNEL 时按房间号作为频道名
function handleVoiceConfig(env, roomId) {
  const provider = String(env.VOICE_PROVIDER ?? "cf").trim().toLowerCase();
  const agora = {
    appId: typeof env.AGORA_APP_ID === "string" ? env.AGORA_APP_ID.trim() : "",
    token: typeof env.AGORA_TOKEN === "string" ? env.AGORA_TOKEN.trim() : "",
    channel:
      (typeof env.AGORA_CHANNEL === "string" ? env.AGORA_CHANNEL.trim() : "") ||
      roomId,
  };
  if (provider === "agora" && agora.appId && agora.token && agora.channel) {
    return json({ ok: true, provider: "agora", agora });
  }
  return json({ ok: true, provider: "cf" });
}

const STORAGE_STATS_TTL_MS = 15 * 1000;
const storageStatsCache = new Map();

async function handleStorageStats(env, room = "") {
  const prefix = room ? `${room}/` : "";
  const cacheKey = room || "*";
  const now = Date.now();
  const cached = storageStatsCache.get(cacheKey);
  if (cached && now - cached.at < STORAGE_STATS_TTL_MS) {
    return json(cached.value);
  }
  try {
    let bytes = 0;
    let objects = 0;
    let cursor;
    for (let pageIndex = 0; pageIndex < 200; pageIndex += 1) {
      const page = await env.ASSETS.list({
        limit: 1000,
        ...(prefix ? { prefix } : {}),
        ...(cursor ? { cursor } : {}),
      });
      for (const object of page.objects ?? []) {
        bytes += Number(object.size) || 0;
        objects += 1;
      }
      if (!page.truncated || !page.cursor) break;
      cursor = page.cursor;
    }
    const value = { ok: true, bytes, objects, ...(room ? { room } : {}), updatedAt: now };
    storageStatsCache.set(cacheKey, { at: now, value });
    return json(value);
  } catch {
    return json({ ok: false, error: "资源体积统计失败" }, 500);
  }
}

const HASH_RE = /^[a-f0-9]{16,64}$/;

async function verifyRole(env, roomId, token) {
  if (!token) return null;
  const res = await roomStub(env, roomId).fetch("https://do/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data.role ?? null;
}

// 素材缓存键不含 token，鉴权通过后才读缓存
const ASSET_CACHE_ORIGIN = "https://cueboard-asset-cache.internal";

async function handleAsset(request, env, url, ctx) {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 3) {
    return json({ ok: false, error: "素材路径无效" }, 400);
  }
  const [, roomId, hash] = parts;
  if (!ROOM_ID_RE.test(roomId) || !HASH_RE.test(hash)) {
    return json({ ok: false, error: "素材路径无效" }, 400);
  }

  if (request.method === "PUT") {
    const token = request.headers.get("x-gm-token") ?? "";
    if ((await verifyRole(env, roomId, token)) !== "gm") {
      return json({ ok: false, error: "无权上传素材" }, 403);
    }
    const body = await request.arrayBuffer();
    if (!body.byteLength) {
      return json({ ok: false, error: "素材为空" }, 400);
    }
    await env.ASSETS.put(`${roomId}/${hash}`, body, {
      httpMetadata: {
        contentType:
          request.headers.get("content-type") || "application/octet-stream",
      },
    });
    // 资源变化后清统计缓存并回调房间 DO，让主持人端只按事件刷新全资源体积
    storageStatsCache.delete(roomId);
    storageStatsCache.delete("*");
    try {
      await roomStub(env, roomId).fetch("https://do/storage-changed", {
        method: "POST",
      });
    } catch {
      // 通知失败不影响上传
    }
    return json({ ok: true, bytes: body.byteLength });
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ ok: false, error: "不支持的方法" }, 405);
  }

  const role = await verifyRole(
    env,
    roomId,
    url.searchParams.get("token") ?? "",
  );
  if (role !== "gm" && role !== "player") {
    return json({ ok: false, error: "无权读取素材" }, 403);
  }

  const key = `${roomId}/${hash}`;
  const cache = caches.default;
  const cacheKey = new Request(`${ASSET_CACHE_ORIGIN}/${key}`, {
    method: "GET",
  });
  const rangeHeader = request.headers.get("range");

  // 整文件 GET 优先命中边缘缓存，避免每次都回 R2
  if (request.method === "GET" && !rangeHeader) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const hit = new Response(cached.body, cached);
      hit.headers.set("x-cueboard-cache", "hit");
      return hit;
    }
  }

  if (request.method === "HEAD") {
    const object = await env.ASSETS.head(key);
    if (!object) {
      return json({ ok: false, error: "素材不存在" }, 404);
    }
    return new Response(null, {
      status: 200,
      headers: {
        ...CORS,
        "content-type":
          object.httpMetadata?.contentType || "application/octet-stream",
        "cache-control": "public, max-age=31536000, immutable",
        "accept-ranges": "bytes",
        "content-length": String(object.size),
      },
    });
  }

  let object;
  try {
    object = rangeHeader
      ? await env.ASSETS.get(key, { range: request.headers })
      : await env.ASSETS.get(key);
  } catch (err) {
    // 区间越界（R2 错误码 10039）返回 416
    if (String(err?.message ?? err).includes("(10039)")) {
      const head = await env.ASSETS.head(key);
      if (!head) {
        return json({ ok: false, error: "素材不存在" }, 404);
      }
      return new Response(null, {
        status: 416,
        headers: { ...CORS, "content-range": `bytes */${head.size}` },
      });
    }
    throw err;
  }
  if (!object) {
    return json({ ok: false, error: "素材不存在" }, 404);
  }

  const headers = {
    ...CORS,
    "content-type":
      object.httpMetadata?.contentType || "application/octet-stream",
    "cache-control": "public, max-age=31536000, immutable",
    "accept-ranges": "bytes",
  };

  const range = object.range;
  const partial =
    Boolean(rangeHeader) &&
    Boolean(range) &&
    (range.offset > 0 || range.length < object.size);
  if (partial) {
    return new Response(object.body, {
      status: 206,
      headers: {
        ...headers,
        "content-range": `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`,
        "content-length": String(range.length),
      },
    });
  }

  headers["content-length"] = String(object.size);
  const response = new Response(object.body, { status: 200, headers });
  if (ctx) {
    ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
  }
  return response;
}
