import { useEffect, useRef, useState } from "react";

type TranscriptItem = {
  id: number | string;
  time: string;
  text: string;
};

function bridgeEventsUrl(): string {
  const configured = import.meta.env.VITE_TRANSCRIPT_BRIDGE as
    | string
    | undefined;
  if (configured) return configured;
  // 主持人桌面端从远端域名加载页面时，转写桥始终在本机回环
  if (typeof window !== "undefined" && window.cueboardDesktop) {
    return "http://127.0.0.1:8766/events";
  }
  const host = window.location.hostname || "127.0.0.1";
  return `http://${host}:8766/events`;
}

type TranscriptConn = "connecting" | "open" | "closed";

const CONN_TEXT: Record<TranscriptConn, string> = {
  connecting: "连接中",
  open: "已连接",
  closed: "未连接",
};

export function TranscriptPanel() {
  const [items, setItems] = useState<TranscriptItem[]>([]);
  const [connStatus, setConnStatus] = useState<TranscriptConn>("connecting");
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let source: EventSource | null = null;
    let retryTimer: number | null = null;
    let disposed = false;

    const connect = () => {
      if (disposed) return;
      setConnStatus("connecting");
      source = new EventSource(bridgeEventsUrl());
      source.onopen = () => setConnStatus("open");
      source.addEventListener("snapshot", (event) => {
        setConnStatus("open");
        try {
          const parsed = JSON.parse((event as MessageEvent).data);
          if (Array.isArray(parsed)) setItems(parsed as TranscriptItem[]);
        } catch {
          // 忽略无效数据
        }
      });
      source.addEventListener("reset", () => setItems([]));
      source.addEventListener("utterance", (event) => {
        setConnStatus("open");
        try {
          const item = JSON.parse((event as MessageEvent).data) as TranscriptItem;
          if (!item || typeof item.text !== "string") return;
          setItems((previous) => [...previous, item]);
        } catch {
          // 忽略无效数据
        }
      });
      source.onerror = () => {
        setConnStatus("closed");
        source?.close();
        source = null;
        if (disposed || retryTimer !== null) return;
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          connect();
        }, 1500);
      };
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      source?.close();
    };
  }, []);

  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [items.length]);

  return (
    <div className="transcript-panel">
      <div className="transcript-status">
        <span className={`dot ${connStatus}`} />
        <span>转写后端 {CONN_TEXT[connStatus]}</span>
      </div>
      <div className="transcript-list" ref={listRef}>
        {items.length === 0 && <div className="dice-empty">暂无转写</div>}
        {items.map((item) => (
          <div className="transcript-item" key={item.id}>
            <span className="transcript-time">{item.time}</span>
            <span className="transcript-text">{item.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
