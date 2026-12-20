// 玩家端已加载资源体积统计：按资源哈希去重，图片用 HEAD 取大小，音频直接用 Blob 大小
type Listener = (bytes: number) => void;

const loadedHashes = new Set<string>();
const listeners = new Set<Listener>();
let loadedBytes = 0;

function hashFromAssetUrl(url: string): string {
  const match = /\/asset\/[^/]+\/([a-f0-9]{16,64})(?:[/?#]|$)/i.exec(url);
  return match ? match[1].toLowerCase() : "";
}

async function fetchAssetSize(url: string): Promise<number> {
  try {
    const response = await fetch(url, { method: "HEAD" });
    if (!response.ok) return 0;
    const length = Number(response.headers.get("content-length"));
    return Number.isFinite(length) && length > 0 ? length : 0;
  } catch {
    return 0;
  }
}

export function recordLoadedAsset(
  url: string | null | undefined,
  knownBytes?: number,
): void {
  if (!url) return;
  const hash = hashFromAssetUrl(url);
  if (!hash || loadedHashes.has(hash)) return;
  loadedHashes.add(hash);
  const add = (bytes: number) => {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    loadedBytes += bytes;
    for (const listener of listeners) {
      listener(loadedBytes);
    }
  };
  if (typeof knownBytes === "number" && knownBytes > 0) {
    add(knownBytes);
    return;
  }
  void fetchAssetSize(url).then(add);
}

export function getLoadedAssetBytes(): number {
  return loadedBytes;
}

export function subscribeLoadedAssetBytes(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetLoadedAssetBytes(): void {
  loadedHashes.clear();
  loadedBytes = 0;
  for (const listener of listeners) {
    listener(loadedBytes);
  }
}
