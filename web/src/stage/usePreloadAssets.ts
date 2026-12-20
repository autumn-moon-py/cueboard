import { useEffect, useMemo, useRef, useState } from "react";

import {
  ASSET_POLICY,
  type AssetLoadPolicy,
} from "../assets/policy";
import { recordLoadedAsset } from "../assets/resourceTracker";
import type { Stage } from "../room/types";
import { isStageImageLoaded, markStageImageLoaded } from "./imageCache";

// 同一张图片的预加载合并：避免预加载与后台预热重复创建 Image
const preloadingImages = new Map<string, Promise<boolean>>();

function preloadImageUrl(url: string): Promise<boolean> {
  if (!url) return Promise.resolve(false);
  if (isStageImageLoaded(url)) return Promise.resolve(true);
  const pending = preloadingImages.get(url);
  if (pending) return pending;
  const task = new Promise<boolean>((resolve) => {
    const image = new Image();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (ok) {
        markStageImageLoaded(url);
        recordLoadedAsset(url);
      }
      resolve(ok);
    };
    image.onload = () => finish(true);
    image.onerror = () => finish(false);
    image.src = url;
    if (image.decode) {
      void image.decode().then(
        () => finish(true),
        () => finish(false),
      );
    }
  });
  preloadingImages.set(url, task);
  void task.finally(() => {
    if (preloadingImages.get(url) === task) preloadingImages.delete(url);
  });
  return task;
}

// 预加载图片并返回进度；urls 需保持引用稳定
export function usePreloadUrls(urls: string[]) {
  const settledRef = useRef<Set<string>>(new Set());
  const [settled, setSettled] = useState(0);

  useEffect(() => {
    if (!urls.length) {
      return;
    }
    let cancelled = false;
    const mark = (url: string) => {
      if (cancelled || settledRef.current.has(url)) return;
      settledRef.current.add(url);
      setSettled(settledRef.current.size);
    };

    for (const url of urls) {
      if (settledRef.current.has(url)) continue;
      void preloadImageUrl(url).then(() => mark(url));
    }
    return () => {
      cancelled = true;
    };
  }, [urls]);

  const loaded = urls.filter((url) => settledRef.current.has(url)).length;
  return { loaded, total: urls.length, settled };
}

// 后台预热图片：延迟启动、限制并发并让出主线程，懒加载策略下避免切换图片时才等待下载与解码
export function useWarmAssets(
  urls: string[],
  options: {
    enabled?: boolean;
    delayMs?: number;
    concurrency?: number;
  } = {},
) {
  const { enabled = true, delayMs = 600, concurrency = 2 } = options;
  const urlsKey = urls.join("|");

  useEffect(() => {
    if (!enabled || !urlsKey) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const queue = urls.filter((url) => url && !isStageImageLoaded(url));
      if (!queue.length) return;
      let index = 0;
      const worker = async () => {
        while (!cancelled) {
          const current = index;
          index += 1;
          if (current >= queue.length) return;
          await preloadImageUrl(queue[current]);
          // 每张之间让出主线程，避免连续解码或网络回调卡住交互
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, 30);
          });
        }
      };
      const count = Math.min(Math.max(1, concurrency), queue.length);
      for (let i = 0; i < count; i += 1) {
        void worker();
      }
    }, delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlsKey, enabled, delayMs, concurrency]);
}

// 默认懒加载只预加载当前可见图片；eager 策略仍预加载全部图层（含隐藏）
export function usePreloadAssets(
  stage: Stage | null,
  policy: AssetLoadPolicy = ASSET_POLICY,
) {
  const urls = useMemo(() => {
    if (!stage) return [];
    const unique = new Set<string>();
    for (const item of stage.items) {
      if (item.type !== "image" || !item.assetUrl) continue;
      if (policy === "lazy" && item.visible === false) continue;
      unique.add(item.assetUrl);
    }
    return Array.from(unique);
  }, [stage, policy]);

  return usePreloadUrls(urls);
}
