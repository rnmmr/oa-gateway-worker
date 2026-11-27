/**
 * OaSession Durable Object：单个 OA 的实时会话。
 *
 * 解决无状态 Worker 无法维持 WS 连接：
 * - 每个 OA 一个 DO（idFromName(oa_id)），WebSocket 直连
 * - Worker 处理响应后 POST 通知 DO 推送
 * - setAlarm() 秒级精确超时（Cron 最快 1 分钟）
 */

import type { Env } from "./env.js";
import { D1Storage } from "./storage.js";

export class OaSession implements DurableObject {
  private state: DurableObjectState;
  private env: Env;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const oaId = url.searchParams.get("oa_id");
    if (!oaId) return new Response("oa_id required", { status: 400 });

    if (request.method === "POST") {
      await this.notify(oaId);
      return Response.json({ ok: true });
    }

    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      const rec = await new D1Storage(this.env.DB).get(oaId);
      if (!rec) return Response.json({ error: "not_found" }, { status: 404 });
      return Response.json(payload(rec));
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.state.acceptWebSocket(server);
    await this.state.storage.put("oa_id", oaId);

    const rec = await new D1Storage(this.env.DB).get(oaId);
    if (!rec) {
      server.send(JSON.stringify({ event: "oa.not_found", oa_id: oaId }));
      server.close(1000, "not found");
    } else if (isTerminal(rec.status)) {
      server.send(JSON.stringify(payload(rec)));
      server.close(1000, "terminal");
    } else {
      const ttl = new Date(rec.expires_at).getTime() - Date.now();
      const maxTtl = 2_147_483_000;
      if (Number.isFinite(ttl) && ttl > 0) {
        await this.state.storage.setAlarm(Date.now() + Math.min(ttl + 1000, maxTtl));
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === "ping") ws.send(JSON.stringify({ event: "pong" }));
  }

  async webSocketClose(): Promise<void> {
    // no-op
  }

  private async notify(oaId: string): Promise<void> {
    const rec = await new D1Storage(this.env.DB).get(oaId);
    if (!rec || !isTerminal(rec.status)) return;
    for (const ws of this.state.getWebSockets()) {
      try {
        ws.send(JSON.stringify(payload(rec)));
        ws.close(1000, "terminal");
      } catch {
        /* closed */
      }
    }
  }

  async alarm(): Promise<void> {
    const oaId = (await this.state.storage.get<string>("oa_id")) ?? "";
    const sockets = this.state.getWebSockets();
    const storage = new D1Storage(this.env.DB);

    const rec = await storage.get(oaId);
    if (!rec) {
      for (const ws of sockets) ws.close(1000, "gone");
      return;
    }
    if (isTerminal(rec.status)) {
      for (const ws of sockets) {
        ws.send(JSON.stringify(payload(rec)));
        ws.close(1000, "terminal");
      }
      return;
    }
    const expired = await storage.transition(oaId, "SENT", "EXPIRED");
    const finalRec = expired ?? (await storage.get(oaId));
    if (finalRec) {
      for (const ws of sockets) {
        ws.send(JSON.stringify(payload(finalRec)));
        ws.close(1000, "expired");
      }
    }
  }
}

function isTerminal(s: string): boolean {
  return s === "RESPONDED" || s === "EXPIRED" || s === "CANCELLED" || s === "FAILED";
}

function payload(rec: {
  oa_id: string;
  status: string;
  response?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    event: `oa.${rec.status.toLowerCase()}`,
    oa_id: rec.oa_id,
    status: rec.status,
    response: rec.response,
  };
}