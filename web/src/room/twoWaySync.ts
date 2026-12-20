// 双向同步标准（TwoWaySyncSlot）
// 所有可双向编辑的共享字段统一走「同步槽」模型：
// - 本地修改立即乐观生效，去抖后发送 { t: "sync:set", key, value, baseRev }
// - 服务端持有权威序列：单调递增 rev + updatedAt，按权限广播 { t: "sync", key, value, rev, updatedAt }
// - 客户端统一用 TwoWaySyncSlot 处理本地脏标记、回显抑制、远端覆盖、断线重发与版本追赶
// - 服务端保留 legacy 消息桥接旧端（如 notes / notes:set、characters / characters:save）
// - 白板/图层等需要领域合并的数据保留各自合并器，但沿用相同的 rev/baseRev 与回显抑制约定
export type SyncSnapshot<T> = {
  value: T;
  rev: number;
  updatedAt: number;
};

export type SyncSetMessage = {
  t: "sync:set";
  key: string;
  value: unknown;
  baseRev: number;
};

export type TwoWaySyncSlotOptions<T> = {
  key: string;
  equals: (a: T, b: T) => boolean;
  serialize?: (value: T) => string;
  debounceMs?: number;
  send: (message: SyncSetMessage) => void;
  onValue: (value: T) => void;
};

export function parseSyncSnapshot<T>(raw: unknown): SyncSnapshot<T> | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  if (!("value" in item)) return null;
  const rev = Number(item.rev);
  const updatedAt = Number(item.updatedAt);
  return {
    value: item.value as T,
    rev: Number.isFinite(rev) ? rev : 0,
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
  };
}

export class TwoWaySyncSlot<T> {
  private value: T;
  private rev = 0;
  private dirty = false;
  private timer: number | null = null;
  private lastSent = "";
  private pendingSerialized: string | null = null;
  private pendingBaseRev = 0;
  private readonly options: TwoWaySyncSlotOptions<T>;
  private readonly equals: (a: T, b: T) => boolean;
  private readonly serialize: (value: T) => string;
  private readonly debounceMs: number;

  constructor(options: TwoWaySyncSlotOptions<T>, initial: T) {
    this.options = options;
    this.equals = options.equals;
    this.serialize =
      options.serialize ??
      ((value: T) => JSON.stringify(value ?? null));
    this.debounceMs = options.debounceMs ?? 300;
    this.value = initial;
    this.lastSent = this.serialize(initial);
  }

  /** 本地立即生效并安排提交（常规用户编辑入口） */
  setLocal(next: T): void {
    if (this.equals(this.value, next)) return;
    this.value = next;
    this.options.onValue(next);
    this.dirty = true;
    this.schedule();
  }

  /** 强制以当前本地值覆盖房间（用于本地缓存迁移到空房间） */
  commitLocal(): void {
    this.dirty = true;
    this.flush();
  }

  /** 应用服务端快照；本地有未提交修改时保留本地并按最新 rev 重发 */
  handleRemote(
    snapshot: SyncSnapshot<T>,
    options?: { initial?: boolean },
  ): void {
    if (this.dirty) {
      this.rev = Math.max(this.rev, snapshot.rev);
      this.schedule();
      return;
    }
    const incoming = this.serialize(snapshot.value);
    if (this.pendingSerialized !== null) {
      if (incoming === this.pendingSerialized) {
        // 收到自己的提交回显
        this.rev = Math.max(this.rev, snapshot.rev);
        this.pendingSerialized = null;
        return;
      }
      if (snapshot.rev <= this.pendingBaseRev) {
        if (options?.initial) {
          // 重连全量快照仍未包含待确认提交，说明断线期间未送达，重新提交
          this.rev = Math.max(this.rev, snapshot.rev);
          this.dirty = true;
          this.flush();
        }
        // 提交前产生的旧快照或 legacy 桥接消息，忽略以免覆盖刚提交的本地值
        return;
      }
      // 服务端已有更新的写入，按 LWW 接受远端
      this.pendingSerialized = null;
    }
    this.rev = Math.max(this.rev, snapshot.rev);
    if (this.equals(this.value, snapshot.value)) {
      this.lastSent = incoming;
      return;
    }
    this.value = snapshot.value;
    this.lastSent = incoming;
    this.options.onValue(snapshot.value);
  }

  /** 重连或切换房间时重置槽状态 */
  reset(local: T): void {
    this.clearTimer();
    this.value = local;
    this.rev = 0;
    this.dirty = false;
    this.lastSent = this.serialize(local);
    this.pendingSerialized = null;
    this.pendingBaseRev = 0;
  }

  dispose(): void {
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.debounceMs);
  }

  private flush(): void {
    if (!this.dirty) return;
    this.clearTimer();
    this.dirty = false;
    this.lastSent = this.serialize(this.value);
    this.pendingSerialized = this.lastSent;
    this.pendingBaseRev = this.rev;
    this.options.send({
      t: "sync:set",
      key: this.options.key,
      value: this.value,
      baseRev: this.rev,
    });
  }
}
