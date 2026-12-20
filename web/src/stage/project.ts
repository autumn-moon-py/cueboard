// 舞台图层树操作与拍平
import type { Stage, StageItem, StageLayerNode } from "../room/types";

function isStageBackgroundGroup(node: StageLayerNode): boolean {
  return node.type === "group" && node.id === "group_background";
}

function isStagePreserveAspectGroup(node: StageLayerNode): boolean {
  if (node.type !== "group") return false;
  if (node.id === "group_npc" || node.id === "group_player") return true;
  const name = node.name.trim();
  return name.toUpperCase() === "NPC" || name === "玩家";
}

// 与 gm_hub 的 renderList 保持一致：自底向上绘制，分组只承担显隐/透明度继承
function flattenStageLayers(layers: StageLayerNode[]): StageItem[] {
  const output: StageItem[] = [];

  const collect = (
    node: StageLayerNode,
    parentVisible: boolean,
    parentPreserveAspect: boolean,
    parentIsBackground: boolean,
    parentX: number,
    parentY: number,
    parentScale: number,
    parentRotation: number,
    parentOpacity: number,
    depth: number,
  ) => {
    const visible = parentVisible && node.visible;
    const isContainer = node.type === "group";
    const transform = node.transform ?? {
      x: 0,
      y: 0,
      scale: 1,
      rotation: 0,
    };
    const currentScale = isContainer
      ? parentScale
      : parentScale * transform.scale;
    const currentRotation = isContainer
      ? parentRotation
      : parentRotation + transform.rotation;
    const localX = isContainer ? 0 : transform.x * parentScale;
    const localY = isContainer ? 0 : transform.y * parentScale;
    const cos = Math.cos(parentRotation);
    const sin = Math.sin(parentRotation);
    const currentX = parentX + localX * cos - localY * sin;
    const currentY = parentY + localX * sin + localY * cos;
    const opacity = Math.min(
      1,
      Math.max(0, parentOpacity * (node.opacity ?? 1)),
    );
    const preserveAspect =
      parentPreserveAspect || isStagePreserveAspectGroup(node);
    const isBackground =
      parentIsBackground || isStageBackgroundGroup(node);

    if (!isContainer) {
      if (node.type === "image") {
        output.push({
          id: node.id,
          name: node.name,
          type: "image",
          visible,
          x: currentX,
          y: currentY,
          scale: currentScale,
          rotation: currentRotation,
          opacity,
          depth,
          baseWidth: node.width ?? 220,
          baseHeight: node.height ?? 140,
          preserveAspect,
          isBackground,
          stretchToFill: node.stretchToFill === true,
          ...(node.assetHash ? { assetHash: node.assetHash } : {}),
        });
      } else {
        output.push({
          id: node.id,
          name: node.name,
          type: "text",
          visible,
          x: currentX,
          y: currentY,
          scale: currentScale,
          rotation: currentRotation,
          opacity,
          depth,
          text: node.text ?? node.name ?? "",
          textFontSize: node.fontSize ?? 34,
          textColorValue: node.textColorValue ?? 0xffffffff,
          preserveAspect,
          isBackground,
        });
      }
    }

    const children = node.children ?? [];
    for (let i = children.length - 1; i >= 0; i -= 1) {
      collect(
        children[i],
        visible,
        preserveAspect,
        isBackground,
        currentX,
        currentY,
        currentScale,
        currentRotation,
        opacity,
        depth + 1,
      );
    }
  };

  for (let i = layers.length - 1; i >= 0; i -= 1) {
    collect(layers[i], true, false, false, 0, 0, 1, 0, 1, 1);
  }
  return output;
}

export function stageWithLayers(
  stage: Stage,
  layers: StageLayerNode[],
): Stage {
  return {
    ...stage,
    layers,
    items: flattenStageLayers(layers),
  };
}

// 仅修改图层元数据（如重命名）时保持已拍平的 items 不变，避免剧情窗口整层重渲染
export function renameStageNode(stage: Stage, id: string, name: string): Stage {
  return {
    ...stage,
    layers: updateStageNode(stage.layers ?? [], id, (node) => ({
      ...node,
      name,
    })),
  };
}

export function resolveStageAssetUrls(
  stage: Stage,
  server: string,
  roomId: string,
  token: string,
): Stage {
  if (!stage.items.some((item) => item.type === "image" && item.assetHash && !item.assetUrl)) {
    return stage;
  }
  const items = stage.items.map((item) => {
    if (item.type !== "image" || item.assetUrl || !item.assetHash) {
      return item;
    }
    return {
      ...item,
      assetUrl: `${server}/asset/${roomId}/${item.assetHash}?token=${encodeURIComponent(token)}`,
    };
  });
  return { ...stage, items };
}

export function findStageNode(
  layers: StageLayerNode[],
  id: string,
): StageLayerNode | null {
  for (const node of layers) {
    if (node.id === id) return node;
    if (node.children?.length) {
      const found = findStageNode(node.children, id);
      if (found) return found;
    }
  }
  return null;
}

export function updateStageNode(
  layers: StageLayerNode[],
  id: string,
  updater: (node: StageLayerNode) => StageLayerNode,
): StageLayerNode[] {
  let changed = false;
  const next = layers.map((node) => {
    if (node.id === id) {
      changed = true;
      return updater(node);
    }
    if (node.children?.length) {
      const children = updateStageNode(node.children, id, updater);
      if (children !== node.children) {
        changed = true;
        return { ...node, children };
      }
    }
    return node;
  });
  return changed ? next : layers;
}

export function removeStageNode(
  layers: StageLayerNode[],
  id: string,
): StageLayerNode[] {
  let changed = false;
  const next: StageLayerNode[] = [];
  for (const node of layers) {
    if (node.id === id) {
      changed = true;
      continue;
    }
    if (node.children?.length) {
      const children = removeStageNode(node.children, id);
      if (children !== node.children) {
        changed = true;
        next.push({ ...node, children });
        continue;
      }
    }
    next.push(node);
  }
  return changed ? next : layers;
}

// 目标是分组则加入组内，否则追加到目标所在父级的末尾；目标为空时追加到顶层
export function insertStageNode(
  layers: StageLayerNode[],
  targetId: string | null,
  newNode: StageLayerNode,
): StageLayerNode[] {
  const target = targetId ? findStageNode(layers, targetId) : null;
  if (target?.type === "group") {
    const appendIntoGroup = (list: StageLayerNode[]): StageLayerNode[] => {
      let changed = false;
      const next = list.map((node) => {
        if (node.id === targetId) {
          changed = true;
          return { ...node, children: [...(node.children ?? []), newNode] };
        }
        if (node.children?.length) {
          const children = appendIntoGroup(node.children);
          if (children !== node.children) {
            changed = true;
            return { ...node, children };
          }
        }
        return node;
      });
      return changed ? next : list;
    };
    return appendIntoGroup(layers);
  }

  if (!targetId) {
    return [...layers, newNode];
  }

  const appendToParent = (
    list: StageLayerNode[],
  ): StageLayerNode[] | null => {
    if (list.some((node) => node.id === targetId)) {
      return [...list, newNode];
    }
    for (let i = 0; i < list.length; i += 1) {
      const node = list[i];
      if (!node.children?.length) continue;
      const children = appendToParent(node.children);
      if (children) {
        const next = [...list];
        next[i] = { ...node, children };
        return next;
      }
    }
    return null;
  };
  return appendToParent(layers) ?? [...layers, newNode];
}

export function moveStageNode(
  layers: StageLayerNode[],
  id: string,
  delta: -1 | 1,
): StageLayerNode[] {
  const moveInList = (list: StageLayerNode[]): StageLayerNode[] => {
    const index = list.findIndex((node) => node.id === id);
    if (index >= 0) {
      const to = index + delta;
      if (to < 0 || to >= list.length) return list;
      const next = [...list];
      const [item] = next.splice(index, 1);
      next.splice(to, 0, item);
      return next;
    }
    let changed = false;
    const next = list.map((node) => {
      if (!node.children?.length) return node;
      const children = moveInList(node.children);
      if (children !== node.children) {
        changed = true;
        return { ...node, children };
      }
      return node;
    });
    return changed ? next : list;
  };
  return moveInList(layers);
}

export function canMoveStageNode(
  layers: StageLayerNode[],
  id: string,
  delta: -1 | 1,
): boolean {
  const find = (
    list: StageLayerNode[],
  ): { index: number; count: number } | null => {
    const index = list.findIndex((node) => node.id === id);
    if (index >= 0) return { index, count: list.length };
    for (const node of list) {
      if (node.children?.length) {
        const found = find(node.children);
        if (found) return found;
      }
    }
    return null;
  };
  const info = find(layers);
  if (!info) return false;
  const to = info.index + delta;
  return to >= 0 && to < info.count;
}

export function nextStageNodeId(
  layers: StageLayerNode[],
  prefix: string,
): string {
  const used = new Set<number>();
  const walk = (nodes: StageLayerNode[]) => {
    for (const node of nodes) {
      if (node.id.startsWith(`${prefix}_`)) {
        const num = Number(node.id.slice(prefix.length + 1));
        if (Number.isInteger(num) && num > 0) used.add(num);
      }
      if (node.children?.length) walk(node.children);
    }
  };
  walk(layers);
  let next = 1;
  while (used.has(next)) next += 1;
  return `${prefix}_${next}`;
}

function isBackgroundImageDescendant(
  layers: StageLayerNode[],
  id: string,
): boolean {
  let result = false;
  const walk = (nodes: StageLayerNode[], insideBackground: boolean) => {
    for (const node of nodes) {
      const bg = insideBackground || isStageBackgroundGroup(node);
      if (node.id === id) {
        result = bg && node.type === "image";
        return;
      }
      if (node.children?.length) walk(node.children, bg);
    }
  };
  walk(layers, false);
  return result;
}

function treeContainsNode(node: StageLayerNode, id: string): boolean {
  if (node.id === id) return true;
  return Boolean(node.children?.some((child) => treeContainsNode(child, id)));
}

// 背景组图片互斥显示：打开一张时隐藏其他背景图并展开其祖先分组
export function toggleStageNodeVisibility(
  layers: StageLayerNode[],
  id: string,
): StageLayerNode[] {
  const target = findStageNode(layers, id);
  if (!target) return layers;
  if (
    target.type === "image" &&
    !target.visible &&
    isBackgroundImageDescendant(layers, id)
  ) {
    const apply = (
      list: StageLayerNode[],
      insideBackground: boolean,
    ): StageLayerNode[] => {
      let changed = false;
      const next = list.map((node) => {
        const bg = insideBackground || isStageBackgroundGroup(node);
        let updated = node;
        if (node.children?.length) {
          const children = apply(node.children, bg);
          if (children !== node.children) {
            updated = { ...updated, children };
          }
        }
        if (bg) {
          if (node.type === "image") {
            const visible = node.id === id;
            if (updated.visible !== visible) {
              updated = { ...updated, visible };
            }
          } else if (node.type === "group") {
            if (!node.visible && treeContainsNode(node, id)) {
              updated = { ...updated, visible: true };
            }
          }
        }
        if (updated !== node) changed = true;
        return updated;
      });
      return changed ? next : list;
    };
    return apply(layers, false);
  }
  return updateStageNode(layers, id, (node) => ({
    ...node,
    visible: !node.visible,
  }));
}

export function toggleStageNodeLocked(
  layers: StageLayerNode[],
  id: string,
): StageLayerNode[] {
  return updateStageNode(layers, id, (node) => ({
    ...node,
    locked: !node.locked,
  }));
}
