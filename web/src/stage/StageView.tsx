import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { ASSET_POLICY } from "../assets/policy";
import { recordLoadedAsset } from "../assets/resourceTracker";
import type { Stage, StageItem } from "../room/types";
import { argbToCss } from "./color";
import { isStageImageLoaded, markStageImageLoaded } from "./imageCache";

type Metrics = {
  scaleX: number;
  scaleY: number;
  uniform: number;
  offsetX: number;
  offsetY: number;
};

// 与 gm_hub 输出窗口一致的画布缩放：contain 时等比并居中，stretch 时分别拉伸
function computeMetrics(
  width: number,
  height: number,
  stage: Stage,
): Metrics {
  const canvasWidth = stage.canvas.width > 0 ? stage.canvas.width : 1;
  const canvasHeight = stage.canvas.height > 0 ? stage.canvas.height : 1;
  const rawScaleX = width / canvasWidth;
  const rawScaleY = height / canvasHeight;
  const uniform = Math.min(rawScaleX, rawScaleY);

  if (stage.outputScaleMode === "contain") {
    return {
      scaleX: uniform,
      scaleY: uniform,
      uniform,
      offsetX: (width - canvasWidth * uniform) / 2,
      offsetY: (height - canvasHeight * uniform) / 2,
    };
  }
  return {
    scaleX: rawScaleX,
    scaleY: rawScaleY,
    uniform,
    offsetX: 0,
    offsetY: 0,
  };
}

const FADE_MS = 350;

function isRenderable(item: StageItem) {
  if (!Number.isFinite(item.x) || !Number.isFinite(item.y)) return false;
  if (!Number.isFinite(item.scale) || item.scale <= 0) return false;
  if (item.type === "image") {
    const w = item.baseWidth ?? 0;
    const h = item.baseHeight ?? 0;
    return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0;
  }
  return true;
}

function StageItemView({
  item,
  metrics,
}: {
  item: StageItem;
  metrics: Metrics;
}) {
  const imgRef = useRef<HTMLImageElement>(null);
  const [imageReady, setImageReady] = useState(false);

  useEffect(() => {
    const image = imgRef.current;
    // 命中缓存时图片可能在监听绑定前就已完成，load 事件不会再触发
    if (image && image.complete && image.naturalWidth > 0) {
      markStageImageLoaded(item.assetUrl);
      recordLoadedAsset(item.assetUrl);
      setImageReady(true);
      return;
    }
    setImageReady(false);
  }, [item.assetUrl]);

  const left = metrics.offsetX + item.x * metrics.scaleX;
  const top = metrics.offsetY + item.y * metrics.scaleY;
  const opacity = Math.min(
    1,
    Math.max(0, item.visible === false ? 0 : (item.opacity ?? 1)),
  );
  const rotation = item.rotation ?? 0;
  const transition = `opacity ${FADE_MS}ms ease`;

  if (item.type === "text") {
    // 与 gm_hub 输出窗口一致：字号和边距按画布缩放后的物理尺寸计算，
    // 外层 scale 只负责图层自身缩放，避免网页端字号被放大。
    const baseFontSize = Math.min(256, Math.max(8, item.textFontSize ?? 34));
    const fontSize = baseFontSize * metrics.uniform;
    return (
      <div
        className="stage-layer"
        data-stage-item={item.id}
        style={{ left, top, opacity, transition }}
      >
        <div
          style={{
            transform: `rotate(${rotation}rad) scale(${item.scale})`,
            transformOrigin: "center",
          }}
        >
          <div
            className="stage-text"
            style={{
              fontSize,
              padding: `${metrics.uniform}px ${metrics.uniform * 2}px`,
              color: argbToCss(item.textColorValue),
            }}
          >
            {item.text || item.name || ""}
          </div>
        </div>
      </div>
    );
  }

  if (!item.assetUrl) {
    return null;
  }

  const width =
    (item.baseWidth ?? 220) *
    item.scale *
    (item.preserveAspect ? metrics.uniform : metrics.scaleX);
  const height =
    (item.baseHeight ?? 140) *
    item.scale *
    (item.preserveAspect ? metrics.uniform : metrics.scaleY);
  const objectFit =
    item.isBackground || item.stretchToFill ? "fill" : "contain";

  return (
    <div
      className="stage-layer"
      data-stage-item={item.id}
      style={{ left, top, width, height, opacity, transition }}
    >
      <div
        style={{
          width: "100%",
          height: "100%",
          transform: `rotate(${rotation}rad)`,
          transformOrigin: "center",
        }}
      >
        <img
          ref={imgRef}
          className="stage-image"
          src={item.assetUrl}
          alt=""
          draggable={false}
          onLoad={() => {
            markStageImageLoaded(item.assetUrl);
            recordLoadedAsset(item.assetUrl);
            setImageReady(true);
          }}
          style={{
            objectFit,
            opacity: imageReady ? 1 : 0,
            transition,
          }}
        />
      </div>
    </div>
  );
}

export function StageView({ stage }: { stage: Stage }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });

  const measure = useCallback(() => {
    const element = containerRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    setSize((prev) =>
      prev.width === rect.width && prev.height === rect.height
        ? prev
        : { width: rect.width, height: rect.height },
    );
  }, []);

  useLayoutEffect(() => {
    measure();
    const element = containerRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [measure]);

  const metrics = computeMetrics(size.width, size.height, stage);
  const lazy = ASSET_POLICY === "lazy";
  const renderableItems = useMemo(
    () => stage.items.filter(isRenderable),
    [stage.items],
  );
  const incomingItems = useMemo(
    () =>
      lazy
        ? renderableItems.filter((item) => item.visible !== false)
        : renderableItems,
    [renderableItems, lazy],
  );
  const incomingKey = useMemo(
    () => (lazy ? JSON.stringify(incomingItems) : ""),
    [incomingItems, lazy],
  );
  const [displayItems, setDisplayItems] = useState<StageItem[]>(incomingItems);
  const displayItemsRef = useRef(displayItems);
  displayItemsRef.current = displayItems;
  const incomingRef = useRef(incomingItems);
  incomingRef.current = incomingItems;

  // 懒加载切换：新图层图片加载完成前保留旧图层，避免先隐藏造成空窗
  useEffect(() => {
    if (!lazy) return;
    const next = incomingRef.current;
    const pendingUrls = Array.from(
      new Set(
        next
          .filter(
            (item) =>
              item.type === "image" &&
              item.assetUrl &&
              !isStageImageLoaded(item.assetUrl),
          )
          .map((item) => item.assetUrl as string),
      ),
    );
    if (!pendingUrls.length) {
      setDisplayItems(next);
      return;
    }
    const nextIds = new Set(next.map((item) => item.id));
    const retained = displayItemsRef.current.filter(
      (old) =>
        old.type === "image" &&
        old.visible !== false &&
        old.assetUrl &&
        !nextIds.has(old.id) &&
        isStageImageLoaded(old.assetUrl),
    );
    setDisplayItems([...next, ...retained]);
    let cancelled = false;
    let remaining = pendingUrls.length;
    const settleOne = () => {
      remaining -= 1;
      if (remaining > 0 || cancelled) return;
      requestAnimationFrame(() => {
        if (!cancelled) setDisplayItems(incomingRef.current);
      });
    };
    for (const url of pendingUrls) {
      const image = new Image();
      let settled = false;
      const settle = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (ok) {
          markStageImageLoaded(url);
          recordLoadedAsset(url);
        }
        settleOne();
      };
      image.onload = () => settle(true);
      image.onerror = () => settle(false);
      image.src = url;
      if (image.decode) {
        void image.decode().then(
          () => settle(true),
          () => settle(false),
        );
      }
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incomingKey, lazy]);

  const items = lazy ? displayItems : renderableItems;

  return (
    <div className="stage" ref={containerRef}>
      {items.map((item) => (
        <StageItemView key={item.id} item={item} metrics={metrics} />
      ))}
    </div>
  );
}
