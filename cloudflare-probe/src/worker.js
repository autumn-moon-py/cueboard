import { Room } from "./room.js";

export { Room };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // WebSocket 入口：按 room 参数路由到对应的 DO
    if (url.pathname === "/ws") {
      const room = url.searchParams.get("room") || "default";
      const stub = env.ROOM.get(env.ROOM.idFromName(room));
      return stub.fetch(request);
    }

    // R2 读写：模拟素材上传与下载
    if (url.pathname.startsWith("/asset/")) {
      const key = url.pathname.slice("/asset/".length);
      if (!key) {
        return new Response("missing key", { status: 400 });
      }

      if (request.method === "PUT") {
        const body = await request.arrayBuffer();
        const started = Date.now();
        await env.ASSETS.put(key, body);
        return Response.json({
          ok: true,
          key,
          bytes: body.byteLength,
          ms: Date.now() - started,
        });
      }

      if (request.method === "GET") {
        const object = await env.ASSETS.get(key);
        if (!object) {
          return new Response("not found", { status: 404 });
        }
        return new Response(object.body, {
          headers: {
            "content-type":
              object.httpMetadata?.contentType || "application/octet-stream",
          },
        });
      }

      return new Response("method not allowed", { status: 405 });
    }

    if (url.pathname === "/stats") {
      const room = url.searchParams.get("room") || "default";
      const stub = env.ROOM.get(env.ROOM.idFromName(room));
      return stub.fetch("https://do/stats");
    }

    if (url.pathname === "/reset") {
      const room = url.searchParams.get("room") || "default";
      const stub = env.ROOM.get(env.ROOM.idFromName(room));
      return stub.fetch("https://do/reset");
    }

    return Response.json({
      ok: true,
      usage: {
        websocket: "GET /ws?room=test",
        asset: "PUT|GET /asset/:key",
        stats: "GET /stats?room=test",
      },
    });
  },
};
