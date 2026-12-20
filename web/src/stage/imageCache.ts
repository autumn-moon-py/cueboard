// 记录已成功加载的舞台图片 URL，供懒加载切换时复用
const loadedStageImages = new Set<string>();

export function markStageImageLoaded(url?: string | null): void {
  if (url) loadedStageImages.add(url);
}

export function isStageImageLoaded(url?: string | null): boolean {
  return Boolean(url && loadedStageImages.has(url));
}
