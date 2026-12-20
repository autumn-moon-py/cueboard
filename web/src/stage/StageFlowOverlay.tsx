import { useEffect, useRef } from "react";

import type { FlowMessage } from "../room/types";
import { argbToCss } from "./color";

// 骰子输出区：覆盖在剧情与白板之上，滚动显示最近结果
export function StageFlowOverlay({ messages }: { messages: FlowMessage[] }) {
  const listRef = useRef<HTMLDivElement>(null);
  const signature = messages.map((item) => item.id).join("|");

  useEffect(() => {
    const element = listRef.current;
    if (element) {
      element.scrollTop = element.scrollHeight;
    }
  }, [signature]);

  if (!messages.length) return null;

  return (
    <div className="stage-flow">
      <div className="stage-flow-list" ref={listRef}>
        {messages.map((item) => (
          <div
            key={item.id}
            className="stage-flow-item"
            style={{ color: argbToCss(item.colorValue) }}
          >
            {item.text}
          </div>
        ))}
      </div>
    </div>
  );
}
