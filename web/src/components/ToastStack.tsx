import { useEffect, useState } from "react";

import {
  dismissToast,
  getToasts,
  subscribeToasts,
  type ToastItem,
} from "../ui/toast";

// 顶部全局提示容器：按队列展示，点击可提前关闭
export function ToastStack() {
  const [toasts, setToasts] = useState<ToastItem[]>(() => getToasts());

  useEffect(() => {
    setToasts(getToasts());
    return subscribeToasts(() => setToasts(getToasts()));
  }, []);

  if (!toasts.length) return null;
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((item) => (
        <button
          key={item.id}
          type="button"
          className={`toast-item ${item.level}`}
          onClick={() => dismissToast(item.id)}
        >
          {item.text}
        </button>
      ))}
    </div>
  );
}
