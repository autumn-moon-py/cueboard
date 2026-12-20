// 资源加载策略：代码里改 DEFAULT_ASSET_POLICY，或启动时用命令行/环境变量/URL 覆盖
export type AssetLoadPolicy = "lazy" | "eager";

// 默认懒加载：只加载当前显示的图片和第一首 BGM，其余按需加载
export const DEFAULT_ASSET_POLICY: AssetLoadPolicy = "lazy";

function parsePolicy(value: unknown): AssetLoadPolicy | null {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text) return null;
  if (text === "eager" || text === "full" || text === "all" || text === "1") {
    return "eager";
  }
  if (text === "lazy" || text === "on-demand" || text === "ondemand" || text === "0") {
    return "lazy";
  }
  return null;
}

function detectAssetPolicy(): AssetLoadPolicy {
  if (typeof window === "undefined") return DEFAULT_ASSET_POLICY;
  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = parsePolicy(
      params.get("assetPolicy") ?? params.get("assets"),
    );
    if (fromQuery) return fromQuery;
    const fromDesktop = parsePolicy(window.cueboardDesktop?.assetPolicy);
    if (fromDesktop) return fromDesktop;
  } catch {
    // 读取配置失败时使用默认策略
  }
  return DEFAULT_ASSET_POLICY;
}

export const ASSET_POLICY: AssetLoadPolicy = detectAssetPolicy();
