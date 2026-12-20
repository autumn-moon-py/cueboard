// 全局顶部提示标准：服务端 notice 广播与本地操作提示统一进入同一队列，由 ToastStack 渲染
export type ToastLevel = "info" | "success" | "warn" | "error";

export type ToastItem = {
  id: string;
  level: ToastLevel;
  text: string;
  durationMs: number;
};

export type ToastOptions = {
  level?: ToastLevel;
  durationMs?: number;
};

const MAX_VISIBLE = 4;
const LEVELS: ToastLevel[] = ["info", "success", "warn", "error"];

let items: ToastItem[] = [];
let seq = 0;
const timers = new Map<string, number>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getToasts(): ToastItem[] {
  return items;
}

export function dismissToast(id: string): void {
  const timer = timers.get(id);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    timers.delete(id);
  }
  const next = items.filter((item) => item.id !== id);
  if (next.length === items.length) return;
  items = next;
  emit();
}

export function showToast(text: string, options: ToastOptions = {}): string {
  const content = String(text ?? "").trim();
  if (!content) return "";
  const requested = options.level ?? "info";
  const level = LEVELS.includes(requested) ? requested : "info";
  const durationMs =
    typeof options.durationMs === "number" && options.durationMs > 0
      ? options.durationMs
      : level === "error"
        ? 4500
        : 3200;
  // 相同提示尚未消失时只刷新停留时间，避免刷屏叠加
  const existing = items.find(
    (item) => item.level === level && item.text === content,
  );
  if (existing) {
    const timer = timers.get(existing.id);
    if (timer !== undefined) window.clearTimeout(timer);
    timers.set(
      existing.id,
      window.setTimeout(() => dismissToast(existing.id), durationMs),
    );
    return existing.id;
  }
  const id = `toast-${Date.now()}-${(seq += 1)}`;
  const next = [...items, { id, level, text: content, durationMs }];
  while (next.length > MAX_VISIBLE) {
    const dropped = next.shift();
    if (!dropped) break;
    const timer = timers.get(dropped.id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timers.delete(dropped.id);
    }
  }
  items = next;
  timers.set(
    id,
    window.setTimeout(() => dismissToast(id), durationMs),
  );
  emit();
  return id;
}
