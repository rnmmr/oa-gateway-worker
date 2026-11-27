import type { OaRecord } from "./models.js";

export type OaEvent =
  | { type: "created"; oa: OaRecord }
  | { type: "sent"; oa: OaRecord }
  | { type: "responded"; oa: OaRecord }
  | { type: "expired"; oa: OaRecord }
  | { type: "cancelled"; oa: OaRecord }
  | { type: "failed"; oa: OaRecord };

export type OaListener = (ev: OaEvent) => void;

/**
 * 进程内事件总线：WebSocket 订阅、日志、过期清扫都挂在这里。
 * 不承担持久化职责——事件只是推送信号，状态以 Storage 为准。
 */
export class EventBus {
  private listeners = new Set<OaListener>();
  private history: OaEvent[] = [];

  subscribe(fn: OaListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** 最近 N 条事件（供新连接的 WS 客户端回放） */
  replay(): OaEvent[] {
    return [...this.history];
  }

  emit(ev: OaEvent): void {
    this.history.push(ev);
    if (this.history.length > 200) this.history.shift();
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch (err) {
        // 监听器异常不影响主流程
        console.error("[eventbus] listener error:", err);
      }
    }
  }
}