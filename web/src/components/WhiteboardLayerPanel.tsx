import React, { useEffect, useMemo, useRef, useState } from "react";

import type {
  LayerDropTarget,
  LayerElementMeta,
  LayerNode,
  LayerPanelHost,
} from "../whiteboard/layers";

function randomId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

const TYPE_BADGES: Record<string, string> = {
  rectangle: "矩",
  diamond: "菱",
  ellipse: "圆",
  arrow: "箭",
  line: "线",
  freedraw: "笔",
  text: "文",
  image: "图",
  frame: "框",
  magicframe: "框",
  embeddable: "嵌",
  iframe: "网",
};

const ROW_HEIGHT = 28;
/** 超过这个行数才启用窗口化渲染 */
const VIRTUALIZE_THRESHOLD = 150;
const OVERSCAN = 8;
const SCROLL_STORAGE_KEY = "excalidraw-layers-scroll";

export const EyeIcon = ({ off, partial }: { off: boolean; partial?: boolean }) => (
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
    {off ? (
      <path
        d="M3 3l18 18M10.6 10.6a2 2 0 002.8 2.8M6.6 6.6C4.6 7.9 3 10 2 12c2 4 6 7 10 7 1.7 0 3.3-.5 4.7-1.3M9.9 5.2A11 11 0 0112 5c4 0 8 3 10 7-.7 1.3-1.6 2.5-2.7 3.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    ) : partial ? (
      <>
        <path
          d="M2 12c2-4 6-7 10-7s8 3 10 7c-2 4-6 7-10 7s-8-3-10-7z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
        />
        {/* 部分可见：实心瞳孔 */}
        <path d="M12 9a3 3 0 000 6 3 3 0 000-6z" fill="currentColor" />
      </>
    ) : (
      <path
        d="M2 12c2-4 6-7 10-7s8 3 10 7c-2 4-6 7-10 7s-8-3-10-7z M12 9a3 3 0 100 6 3 3 0 000-6z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
    )}
  </svg>
);

export const LockIcon = ({
  locked,
  partial,
}: {
  locked: boolean;
  partial?: boolean;
}) => (
  <svg
    viewBox="0 0 24 24"
    width="15"
    height="15"
    aria-hidden="true"
    opacity={partial ? 0.5 : 1}
  >
    <rect
      x="5"
      y="11"
      width="14"
      height="9"
      rx="2"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
    />
    {locked ? (
      <path
        d="M8 11V8a4 4 0 018 0v3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
    ) : partial ? (
      <path
        d="M8 11V8a4 4 0 016.9-2.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeDasharray="2 2"
      />
    ) : (
      <path
        d="M8 11V8a4 4 0 016.9-2.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
    )}
  </svg>
);

export const ChevronIcon = ({ collapsed }: { collapsed: boolean }) => (
  <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
    <path
      d={collapsed ? "M9 6l6 6-6 6" : "M6 9l6 6 6-6"}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

// 自上而下取第一个被选中的图层，并带上祖先链
const findSelectedLayer = (
  nodes: LayerNode[],
  selectedElementIds: Record<string, boolean>,
  ancestors: LayerNode[] = [],
): { node: LayerNode; ancestors: LayerNode[] } | null => {
  for (const node of nodes) {
    if (node.elementIds.some((id) => selectedElementIds[id])) {
      return { node, ancestors };
    }
    const found = findSelectedLayer(node.children, selectedElementIds, [
      ...ancestors,
      node,
    ]);
    if (found) {
      return found;
    }
  }
  return null;
};

const findSiblings = (
  tree: LayerNode[],
  nodeId: string,
): LayerNode[] | null => {
  if (tree.some((node) => node.id === nodeId)) {
    return tree;
  }
  for (const node of tree) {
    const found = findSiblings(node.children, nodeId);
    if (found) {
      return found;
    }
  }
  return null;
};

const unionElementIds = (nodes: LayerNode[]): string[] =>
  nodes.flatMap((node) => node.elementIds);

type DropPosition = "above" | "below" | "inside";

type MenuState = {
  x: number;
  y: number;
  node: LayerNode;
  view: "main" | "frames";
};

type EyeMenuState = {
  x: number;
  y: number;
  node: LayerNode;
};

type VisibleRow = { node: LayerNode; depth: number };

export const WhiteboardLayerPanel: React.FC<{
  host: LayerPanelHost;
  /** 筛选栏右侧的额外按钮 */
  toolbar?: React.ReactNode;
}> = ({ host, toolbar }) => {
  const { elements, appState, setAppState } = host;

  // 折叠状态随白板文件保存在 appState.collapsedLayerGroups
  const collapsed = useMemo(
    () => appState.collapsedLayerGroups ?? {},
    [appState.collapsedLayerGroups],
  );

  const [editingId, setEditingId] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [eyeMenu, setEyeMenu] = useState<EyeMenuState | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    id: string;
    position: DropPosition;
  } | null>(null);
  const [dragging, setDragging] = useState(false);
  // 搜索
  const [query, setQuery] = useState("");
  // 列表滚动（窗口化 + 记忆位置）
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);

  const draggingNodesRef = useRef<LayerNode[]>([]);
  const preserveGroupIdsRef = useRef<string[]>([]);
  const lastSelectedIdRef = useRef<string | null>(null);
  const focusedIdRef = useRef<string | null>(null);
  const hoverExpandRef = useRef<{ id: string; timer: number } | null>(null);
  const pendingFocusRef = useRef<string | null>(null);
  const pendingRevealRef = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollSaveRef = useRef<number | null>(null);

  const elementById = useMemo(
    () => new Map(elements.map((element) => [element.id, element])),
    [elements],
  );
  const tree = host.tree;
  const nodeById = useMemo(() => {
    const map = new Map<string, LayerNode>();
    const walk = (nodes: LayerNode[]) => {
      for (const node of nodes) {
        map.set(node.id, node);
        walk(node.children);
      }
    };
    walk(tree);
    return map;
  }, [tree]);

  const filtering = query.trim() !== "";

  // 搜索时保留命中节点及其祖先，命中项自动展开
  const filteredTree = useMemo(() => {
    if (!filtering) {
      return tree;
    }
    const needle = query.trim().toLowerCase();
    const match = (node: LayerNode) => node.name.toLowerCase().includes(needle);
    const filterNode = (node: LayerNode): LayerNode | null => {
      const children = node.children
        .map(filterNode)
        .filter((child): child is LayerNode => child !== null);
      if (match(node) || children.length) {
        return { ...node, children };
      }
      return null;
    };
    return tree
      .map(filterNode)
      .filter((node): node is LayerNode => node !== null);
  }, [tree, filtering, query]);

  const visibleRows = useMemo<VisibleRow[]>(() => {
    const rows: VisibleRow[] = [];
    const walk = (nodes: LayerNode[], depth: number) => {
      for (const node of nodes) {
        rows.push({ node, depth });
        // 过滤时强制展开，方便看到所有命中项
        if (!filtering && collapsed[node.id]) {
          continue;
        }
        walk(node.children, depth + 1);
      }
    };
    walk(filteredTree, 0);
    return rows;
  }, [filteredTree, collapsed, filtering]);

  const virtualize = visibleRows.length > VIRTUALIZE_THRESHOLD;
  const windowStart = virtualize
    ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN)
    : 0;
  const windowEnd = virtualize
    ? Math.min(
        visibleRows.length,
        Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + OVERSCAN,
      )
    : visibleRows.length;
  const renderedRows = visibleRows.slice(windowStart, windowEnd);

  const isFullySelected = (node: LayerNode) =>
    node.elementIds.length > 0 &&
    node.elementIds.every((id) => appState.selectedElementIds[id]);

  // 只在“最外层被整体选中”的行上显示高亮，避免选中子层时父级一片亮
  const isSelected = (node: LayerNode) => {
    // 空分组没有元素，直接按分组选中状态高亮
    if (node.kind === "group" && node.elementIds.length === 0) {
      return !!appState.selectedGroupIds[node.id];
    }
    // 画框这类“选中容器本身”的情况也要高亮
    if (!isFullySelected(node) && !appState.selectedElementIds[node.id]) {
      return false;
    }
    let parent = node.parentId ? nodeById.get(node.parentId) : null;
    while (parent) {
      if (isFullySelected(parent) || appState.selectedElementIds[parent.id]) {
        return false;
      }
      parent = parent.parentId ? nodeById.get(parent.parentId) ?? null : null;
    }
    return true;
  };

  const badgeOf = (node: LayerNode, element?: LayerElementMeta) => {
    if (node.kind === "group") {
      return "组";
    }
    if (node.kind === "frame") {
      return "框";
    }
    return element ? TYPE_BADGES[element.type] ?? "元" : "元";
  };

  const toast = host.toast;

  const applySelection = (nodes: LayerNode[], mode: "replace" | "add") => {
    const selectedElementIds: Record<string, boolean> =
      mode === "add" ? { ...appState.selectedElementIds } : {};
    const selectedGroupIds: Record<string, boolean> =
      mode === "add" ? { ...appState.selectedGroupIds } : {};
    for (const node of nodes) {
      for (const id of node.elementIds) {
        selectedElementIds[id] = true;
      }
      if (node.kind === "group") {
        selectedGroupIds[node.id] = true;
      }
    }
    setAppState({ selectedElementIds, selectedGroupIds });
  };

  const toggleNodeSelection = (node: LayerNode) => {
    if (isFullySelected(node)) {
      const selectedElementIds = { ...appState.selectedElementIds };
      for (const id of node.elementIds) {
        delete selectedElementIds[id];
      }
      const selectedGroupIds = { ...appState.selectedGroupIds };
      delete selectedGroupIds[node.id];
      setAppState({ selectedElementIds, selectedGroupIds });
      return;
    }
    applySelection([node], "add");
  };

  // 把画布视图中心移到该图层（保持当前缩放）
  const centerOnNode = (node: LayerNode) => {
    host.scrollToContent(node.id);
  };

  const handleSelect = (node: LayerNode, event: React.MouseEvent) => {
    const additive = event.ctrlKey || event.metaKey;
    if (event.shiftKey && lastSelectedIdRef.current) {
      const from = visibleRows.findIndex(
        (row) => row.node.id === lastSelectedIdRef.current,
      );
      const to = visibleRows.findIndex((row) => row.node.id === node.id);
      if (from !== -1 && to !== -1) {
        const [start, end] = from < to ? [from, to] : [to, from];
        applySelection(
          visibleRows.slice(start, end + 1).map((row) => row.node),
          additive ? "add" : "replace",
        );
        lastSelectedIdRef.current = node.id;
        return;
      }
    }
    if (additive) {
      toggleNodeSelection(node);
    } else {
      applySelection([node], "replace");
      centerOnNode(node);
    }
    lastSelectedIdRef.current = node.id;
  };

  // 折叠
  const updateCollapsed = (id: string, value: boolean) => {
    setAppState((prev) => ({
      collapsedLayerGroups: { ...prev.collapsedLayerGroups, [id]: value },
    }));
  };

  const setCollapsedRecursive = (node: LayerNode, value: boolean) => {
    const entries: Record<string, boolean> = {};
    const walk = (current: LayerNode) => {
      if (current.children.length) {
        entries[current.id] = value;
      }
      current.children.forEach(walk);
    };
    walk(node);
    if (!Object.keys(entries).length) {
      return;
    }
    setAppState((prev) => ({
      collapsedLayerGroups: { ...prev.collapsedLayerGroups, ...entries },
    }));
  };

  const expandAll = () => setAppState({ collapsedLayerGroups: {} });

  const collapseAll = () => {
    const entries: Record<string, boolean> = {};
    const walk = (nodes: LayerNode[]) => {
      for (const node of nodes) {
        if (node.children.length) {
          entries[node.id] = true;
        }
        walk(node.children);
      }
    };
    walk(tree);
    setAppState((prev) => ({
      collapsedLayerGroups: { ...prev.collapsedLayerGroups, ...entries },
    }));
  };

  const resetFilters = () => {
    setQuery("");
  };

  // 可见性 / 锁定
  const toggleHidden = (node: LayerNode) => {
    void host.command({
      type: "set-hidden",
      ids: node.elementIds,
      hidden: !node.hidden,
    });
  };

  const toggleLocked = (node: LayerNode) => {
    void host.command({
      type: "set-locked",
      ids: node.elementIds,
      locked: !node.locked,
    });
  };

  // F2：对当前选中图层进入重命名编辑态
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "F2" || event.repeat) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (editingId) {
        return;
      }
      const found = findSelectedLayer(tree, appState.selectedElementIds);
      if (!found) {
        return;
      }
      event.preventDefault();
      if (found.ancestors.length) {
        const entries: Record<string, boolean> = {};
        for (const ancestor of found.ancestors) {
          entries[ancestor.id] = false;
        }
        setAppState((prev) => ({
          collapsedLayerGroups: { ...prev.collapsedLayerGroups, ...entries },
        }));
      }
      setEditingId(found.node.id);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tree, appState.selectedElementIds, editingId, setAppState]);

  // 分组名称存在 appState.groupNames（随文件导出），其余元素写在自身字段上
  const commitRename = (node: LayerNode, value: string) => {
    if (node.kind !== "group") {
      void host.command({ type: "rename", id: node.id, name: value });
      return;
    }
    const trimmed = value.trim();
    const groupNames = { ...appState.groupNames };
    if (trimmed) {
      groupNames[node.id] = trimmed;
    } else {
      delete groupNames[node.id];
    }
    setAppState({ groupNames });
  };

  const toggleIndependent = (node: LayerNode) => {
    if (node.kind !== "group") {
      return;
    }
    const independentGroups = { ...(appState.independentGroups ?? {}) };
    if (independentGroups[node.id]) {
      delete independentGroups[node.id];
    } else {
      independentGroups[node.id] = true;
    }
    setAppState({ independentGroups });
  };

  const handleDelete = (node: LayerNode) => {
    // 空分组没有元素，删掉分组记录即可
    if (node.kind === "group" && node.elementIds.length === 0) {
      const groupNames = { ...appState.groupNames };
      delete groupNames[node.id];
      const emptyLayerGroups = { ...appState.emptyLayerGroups };
      delete emptyLayerGroups[node.id];
      const independentGroups = { ...(appState.independentGroups ?? {}) };
      delete independentGroups[node.id];
      setAppState({
        groupNames,
        emptyLayerGroups,
        independentGroups,
        selectedGroupIds: {},
      });
      return;
    }
    const lockedCount = node.elementIds.filter(
      (id) => elementById.get(id)?.locked,
    ).length;
    const deletable = node.elementIds.filter(
      (id) => !elementById.get(id)?.locked,
    );
    if (!deletable.length) {
      toast("图层已锁定，无法删除");
      return;
    }
    void host.command({ type: "delete", ids: deletable });
    if (node.kind === "group" && lockedCount === 0) {
      const independentGroups = { ...(appState.independentGroups ?? {}) };
      delete independentGroups[node.id];
      setAppState({
        selectedElementIds: {},
        selectedGroupIds: {},
        independentGroups,
      });
    } else {
      setAppState({ selectedElementIds: {}, selectedGroupIds: {} });
    }
    if (lockedCount) {
      toast(`已跳过 ${lockedCount} 个锁定元素`);
    }
  };

  const anchorOf = (node: LayerNode, position: "above" | "below") => {
    const indexById = new Map(
      elements.map((element, index) => [element.id, index]),
    );
    let best = node.elementIds[0];
    for (const id of node.elementIds) {
      const current = indexById.get(id) ?? -1;
      const bestIndex = indexById.get(best) ?? -1;
      if (position === "above" ? current > bestIndex : current < bestIndex) {
        best = id;
      }
    }
    return best;
  };

  const moveSibling = (
    node: LayerNode,
    direction: "up" | "down" | "top" | "bottom",
  ) => {
    if (node.locked) {
      toast("图层已锁定，无法移动");
      return;
    }
    const siblings = findSiblings(tree, node.id);
    if (!siblings) {
      return;
    }
    const index = siblings.findIndex((sibling) => sibling.id === node.id);
    let target: LayerNode | undefined;
    let position: "above" | "below" = "above";
    if (direction === "up") {
      target = siblings[index - 1];
      position = "above";
    } else if (direction === "down") {
      target = siblings[index + 1];
      position = "below";
    } else if (direction === "top") {
      target = siblings[0];
      position = "above";
    } else {
      target = siblings[siblings.length - 1];
      position = "below";
    }
    if (!target || target.id === node.id) {
      return;
    }
    void host.command({
      type: "move",
      ids: node.elementIds,
      anchorId: anchorOf(target, position),
      position,
    });
  };

  // 目标行对应的“落点归属”
  const destinationFor = (
    target: LayerNode,
    position: DropPosition,
  ): LayerDropTarget => {
    const parentOf = (id: string | null) =>
      id ? nodeById.get(id) ?? null : null;

    // 分组成员链：最内层在前
    const chainOf = (node: LayerNode): string[] => {
      const chain: string[] = [];
      let current: LayerNode | null = node;
      while (current && current.kind === "group") {
        chain.push(current.id);
        current = parentOf(current.parentId);
      }
      return chain;
    };

    const frameOf = (node: LayerNode | null): string | null => {
      let current = node;
      while (current) {
        if (current.kind === "frame") {
          return current.id;
        }
        current = parentOf(current.parentId);
      }
      return null;
    };

    if (position === "inside") {
      if (target.kind === "group") {
        return {
          groupChain: chainOf(target),
          frameId: frameOf(target),
          anchor: { id: anchorOf(target, "above"), position: "above" },
        };
      }
      return {
        groupChain: [],
        frameId: target.id,
        anchor: { id: anchorOf(target, "above"), position: "above" },
      };
    }

    const parent = parentOf(target.parentId);
    return {
      groupChain: parent?.kind === "group" ? chainOf(parent) : [],
      frameId:
        parent?.kind === "frame" ? parent.id : parent ? frameOf(parent) : null,
      anchor: { id: anchorOf(target, position), position },
    };
  };

  const nodesToDrag = (node: LayerNode): LayerNode[] => {
    const candidates = (() => {
      if (!isFullySelected(node) && !isSelected(node)) {
        return [node];
      }
      const selectedRows = visibleRows
        .filter((row) => isFullySelected(row.node))
        .map((row) => row.node);
      if (!selectedRows.length) {
        return [node];
      }
      const selectedIds = new Set(selectedRows.map((row) => row.id));
      // 只拖最外层的选中行，避免父子重复移动
      const topRows = selectedRows.filter((row) => {
        let parent = row.parentId ? nodeById.get(row.parentId) : null;
        while (parent) {
          if (selectedIds.has(parent.id)) {
            return false;
          }
          parent = parent.parentId
            ? nodeById.get(parent.parentId) ?? null
            : null;
        }
        return true;
      });
      return topRows.length ? topRows : [node];
    })();
    return candidates.filter((candidate) => !candidate.locked);
  };

  const resolveDropPosition = (
    node: LayerNode,
    clientY: number,
    rect: DOMRect,
  ): DropPosition => {
    // 空分组也要能接收“放入内部”
    if (node.children.length > 0 || node.kind === "group") {
      const ratio = (clientY - rect.top) / rect.height;
      if (ratio < 0.28) {
        return "above";
      }
      if (ratio > 0.72) {
        return "below";
      }
      return "inside";
    }
    return clientY < rect.top + rect.height / 2 ? "above" : "below";
  };

  const canDrop = (target: LayerNode, position: DropPosition): boolean => {
    const draggingNodes = draggingNodesRef.current;
    if (!draggingNodes.length) {
      return false;
    }
    if (draggingNodes.some((node) => node.id === target.id)) {
      return false;
    }
    // 不能拖到自己的子级上（否则会形成环）
    const draggingIds = new Set(draggingNodes.map((node) => node.id));
    let ancestor = target.parentId ? nodeById.get(target.parentId) : null;
    while (ancestor) {
      if (draggingIds.has(ancestor.id)) {
        return false;
      }
      ancestor = ancestor.parentId
        ? nodeById.get(ancestor.parentId) ?? null
        : null;
    }
    // 画框只能放在顶层，且不能塞进分组/画框
    if (draggingNodes.some((node) => node.kind === "frame")) {
      return position !== "inside" && target.parentId === null;
    }
    return true;
  };

  // 拖动的分组自身及其内部子组，重排后需要保留
  const collectPreservedGroupIds = (nodes: LayerNode[]): string[] => {
    const ids = new Set<string>();
    const walk = (node: LayerNode) => {
      if (node.kind === "group") {
        ids.add(node.id);
      }
      node.children.forEach(walk);
    };
    nodes.forEach(walk);
    return Array.from(ids);
  };

  const clearHoverExpand = () => {
    if (!hoverExpandRef.current) {
      return;
    }
    window.clearTimeout(hoverExpandRef.current.timer);
    hoverExpandRef.current = null;
  };

  const commitDrop = (target: LayerNode, position: DropPosition) => {
    const draggingNodes = draggingNodesRef.current;
    clearHoverExpand();
    if (!draggingNodes.length || !canDrop(target, position)) {
      draggingNodesRef.current = [];
      preserveGroupIdsRef.current = [];
      setDropTarget(null);
      setDragging(false);
      return;
    }
    draggingNodesRef.current = [];
    setDropTarget(null);
    setDragging(false);
    const ids = unionElementIds(draggingNodes);
    if (!ids.length) {
      return;
    }
    void host.command({
      type: "move-to-layer",
      ids,
      target: {
        ...destinationFor(target, position),
        preserveGroupIds: preserveGroupIdsRef.current,
      },
    });
    preserveGroupIdsRef.current = [];
    setAppState({
      selectedElementIds: Object.fromEntries(ids.map((id) => [id, true])),
      selectedGroupIds: {},
    });
  };

  const commitDropToBack = () => {
    const draggingNodes = draggingNodesRef.current;
    clearHoverExpand();
    draggingNodesRef.current = [];
    setDropTarget(null);
    setDragging(false);
    const ids = unionElementIds(draggingNodes);
    if (!ids.length) {
      preserveGroupIdsRef.current = [];
      return;
    }
    void host.command({
      type: "move-to-layer",
      ids,
      target: {
        groupChain: [],
        frameId: null,
        preserveGroupIds: preserveGroupIdsRef.current,
        anchor: null,
      },
    });
    preserveGroupIdsRef.current = [];
  };

  // 右键菜单动作
  const selectedCount = Object.keys(appState.selectedElementIds).length;
  const frames = useMemo(
    () => tree.filter((node) => node.kind === "frame"),
    [tree],
  );

  const handleDuplicate = async (node: LayerNode) => {
    const { newIds = [] } = await host.command({
      type: "duplicate",
      ids: node.elementIds,
    });
    if (!newIds.length) {
      return;
    }
    setAppState({
      selectedElementIds: Object.fromEntries(newIds.map((id) => [id, true])),
      selectedGroupIds: {},
    });
  };

  const handleDuplicateSelection = async () => {
    const ids = Object.keys(appState.selectedElementIds).filter(
      (id) => !elementById.get(id)?.isDeleted,
    );
    if (!ids.length) {
      toast("先选中要复制的图层");
      return;
    }
    const { newIds = [] } = await host.command({ type: "duplicate", ids });
    if (!newIds.length) {
      return;
    }
    setAppState({
      selectedElementIds: Object.fromEntries(newIds.map((id) => [id, true])),
      selectedGroupIds: {},
    });
  };

  const handleGroup = async () => {
    if (selectedCount === 0) {
      // 未选中任何图层：创建一个空分组容器，之后可把图层拖进去
      const groupId = randomId();

      setAppState((prev) => ({
        groupNames: { ...prev.groupNames, [groupId]: "新建分组" },
        emptyLayerGroups: { ...prev.emptyLayerGroups, [groupId]: true },
      }));
      setEditingId(groupId);
      return;
    }
    if (selectedCount < 2) {
      toast("至少选中两个元素才能编组");
      return;
    }
    const { groupId } = await host.command({
      type: "group",
      ids: Object.keys(appState.selectedElementIds),
    });
    if (groupId) {
      setAppState({ selectedGroupIds: { [groupId]: true } });
    }
  };

  const handleUngroup = (node: LayerNode) => {
    void host.command({ type: "ungroup", groupId: node.id });
    const groupNames = { ...appState.groupNames };
    delete groupNames[node.id];
    const emptyLayerGroups = { ...appState.emptyLayerGroups };
    delete emptyLayerGroups[node.id];
    const independentGroups = { ...(appState.independentGroups ?? {}) };
    delete independentGroups[node.id];
    setAppState({
      groupNames,
      emptyLayerGroups,
      independentGroups,
      selectedGroupIds: {},
    });
  };

  const handleRemoveFromGroup = (node: LayerNode) => {
    const parent = node.parentId ? nodeById.get(node.parentId) : null;
    if (!parent || parent.kind !== "group") {
      return;
    }
    void host.command({
      type: "remove-from-group",
      ids: node.elementIds,
      groupId: parent.id,
    });
  };

  // 滚动：窗口化 + 记忆 + 键盘定位
  useEffect(() => {
    const list = listRef.current;
    if (!list) {
      return;
    }
    const observer = new ResizeObserver(() => {
      setViewportHeight(list.clientHeight);
    });
    observer.observe(list);
    setViewportHeight(list.clientHeight);
    const stored = Number(window.localStorage.getItem(SCROLL_STORAGE_KEY));
    if (Number.isFinite(stored) && stored > 0) {
      list.scrollTop = stored;
      setScrollTop(stored);
    }
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (scrollSaveRef.current) {
        window.clearTimeout(scrollSaveRef.current);
      }
    };
  }, []);

  const handleScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const list = event.currentTarget;
    setScrollTop(list.scrollTop);
    if (scrollSaveRef.current) {
      window.clearTimeout(scrollSaveRef.current);
    }
    scrollSaveRef.current = window.setTimeout(() => {
      window.localStorage.setItem(SCROLL_STORAGE_KEY, String(list.scrollTop));
    }, 200);
  };

  const scrollRowIntoView = (index: number) => {
    const list = listRef.current;
    if (!list) {
      return;
    }
    const top = index * ROW_HEIGHT;
    if (top < list.scrollTop) {
      list.scrollTop = top;
    } else if (top + ROW_HEIGHT > list.scrollTop + list.clientHeight) {
      list.scrollTop = top + ROW_HEIGHT - list.clientHeight;
    }
  };

  const focusRow = (index: number) => {
    const row = visibleRows[index];
    if (!row) {
      return;
    }
    focusedIdRef.current = row.node.id;
    scrollRowIntoView(index);
    pendingFocusRef.current = row.node.id;
    // 行已渲染时立即聚焦；否则等窗口化渲染完成后由 effect 补上
    const rendered = listRef.current?.querySelector<HTMLElement>(
      `[data-layer-id="${row.node.id}"]`,
    );
    if (rendered) {
      pendingFocusRef.current = null;
      rendered.focus({ preventScroll: true });
    }
  };

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) {
      return;
    }
    const target = listRef.current?.querySelector<HTMLElement>(
      `[data-layer-id="${pending}"]`,
    );
    if (!target) {
      return;
    }
    pendingFocusRef.current = null;
    target.focus({ preventScroll: true });
  });

  const handleListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (
      target.tagName === "INPUT" ||
      target.tagName === "SELECT" ||
      target.tagName === "TEXTAREA"
    ) {
      return;
    }
    // Ctrl+J / ⌘+J：复制选中图层（与右键菜单保持一致）
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "j"
    ) {
      void handleDuplicateSelection();
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (!visibleRows.length) {
      return;
    }
    const focusedIndex = focusedIdRef.current
      ? visibleRows.findIndex((row) => row.node.id === focusedIdRef.current)
      : -1;
    const currentIndex = focusedIndex >= 0 ? focusedIndex : 0;
    const current = visibleRows[currentIndex].node;
    const selectRange = (from: number, to: number) => {
      const [start, end] = from < to ? [from, to] : [to, from];
      applySelection(
        visibleRows.slice(start, end + 1).map((row) => row.node),
        "replace",
      );
    };
    const moveTo = (index: number) => {
      const next = Math.min(Math.max(index, 0), visibleRows.length - 1);
      applySelection([visibleRows[next].node], "replace");
      lastSelectedIdRef.current = visibleRows[next].node.id;
      centerOnNode(visibleRows[next].node);
      focusRow(next);
    };

    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp": {
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const next = Math.min(
          Math.max(currentIndex + delta, 0),
          visibleRows.length - 1,
        );
        if (event.shiftKey) {
          selectRange(currentIndex, next);
          focusedIdRef.current = visibleRows[next].node.id;
          focusRow(next);
        } else {
          moveTo(next);
        }
        break;
      }
      case "Home":
      case "End":
        moveTo(event.key === "Home" ? 0 : visibleRows.length - 1);
        break;
      case "ArrowRight": {
        if (current.children.length) {
          if (collapsed[current.id]) {
            updateCollapsed(current.id, false);
          } else if (currentIndex + 1 < visibleRows.length) {
            moveTo(currentIndex + 1);
          }
        }
        break;
      }
      case "ArrowLeft": {
        if (current.children.length && !collapsed[current.id]) {
          updateCollapsed(current.id, true);
        } else if (current.parentId) {
          const parentIndex = visibleRows.findIndex(
            (row) => row.node.id === current.parentId,
          );
          if (parentIndex >= 0) {
            moveTo(parentIndex);
          }
        }
        break;
      }
      case " ":
      case "Spacebar":
        toggleHidden(current);
        break;
      case "Delete":
      case "Backspace":
        handleDelete(current);
        break;
      case "Enter":
      case "F2":
        setEditingId(current.id);
        break;
      case "Escape":
        if (filtering) {
          resetFilters();
        } else {
          target.blur();
        }
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  // 画布上选中图层时，面板自动展开祖先并滚到对应行
  const selectionSignature = useMemo(
    () => Object.keys(appState.selectedElementIds).sort().join(","),
    [appState.selectedElementIds],
  );
  const latestRef = useRef({
    tree,
    collapsed,
    collapsedLayerGroups: appState.collapsedLayerGroups,
    visibleRows,
    filtering,
    selectedGroupIds: appState.selectedGroupIds,
  });
  latestRef.current = {
    tree,
    collapsed,
    collapsedLayerGroups: appState.collapsedLayerGroups,
    visibleRows,
    filtering,
    selectedGroupIds: appState.selectedGroupIds,
  };
  useEffect(() => {
    if (!selectionSignature) {
      return;
    }
    const latest = latestRef.current;
    const found = findSelectedLayer(
      latest.tree,
      Object.fromEntries(
        selectionSignature.split(",").map((id) => [id, true]),
      ) as Record<string, boolean>,
    );
    if (!found) {
      return;
    }
    // 需要展开的节点：祖先 + 自身（自身是画框/正在编辑的组时才展开，
    // 整组被选中时不展开，和 PS 行为一致）
    const expandTargets = [
      ...found.ancestors,
      ...(found.node.children.length > 0 &&
      !latest.selectedGroupIds[found.node.id]
        ? [found.node]
        : []),
    ].filter((node) => latest.collapsed[node.id]);
    if (expandTargets.length) {
      const next = { ...latest.collapsedLayerGroups };
      for (const node of expandTargets) {
        next[node.id] = false;
      }
      setAppState({ collapsedLayerGroups: next });
      pendingRevealRef.current = found.node.id;
      return;
    }
    if (latest.filtering) {
      return;
    }
    const index = latest.visibleRows.findIndex(
      (row) => row.node.id === found.node.id,
    );
    if (index >= 0) {
      scrollRowIntoView(index);
    }
    // 只在选中集合变化时触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionSignature]);

  // 展开祖先后的下一帧再把对应行滚进视野
  useEffect(() => {
    const pending = pendingRevealRef.current;
    if (!pending) {
      return;
    }
    const index = visibleRows.findIndex((row) => row.node.id === pending);
    if (index < 0) {
      return;
    }
    pendingRevealRef.current = null;
    scrollRowIntoView(index);
  });

  const renderRow = (node: LayerNode, depth: number): React.ReactNode => {
    const hasChildren = node.children.length > 0;
    const isCollapsed = !!collapsed[node.id];
    const element = elementById.get(node.id);
    const selected = isSelected(node);
    const isDropTarget = dropTarget?.id === node.id;

    return (
      <div
        key={node.id}
        data-layer-id={node.id}
        tabIndex={-1}
        className={[
          "layer-row",
          selected ? "is-selected" : "",
          node.hidden ? "is-hidden" : "",
          node.locked ? "is-locked" : "",
          isDropTarget && dropTarget?.position === "above"
            ? "is-drop-above"
            : "",
          isDropTarget && dropTarget?.position === "below"
            ? "is-drop-below"
            : "",
          isDropTarget && dropTarget?.position === "inside"
            ? "is-drop-inside"
            : "",
        ]
          .filter(Boolean)
          .join(" ")}
        style={{ paddingLeft: 4 + depth * 14 }}
        draggable={editingId !== node.id && !node.locked}
        onFocus={() => {
          focusedIdRef.current = node.id;
        }}
        onDragStart={(event) => {
          if (node.locked || editingId === node.id) {
            event.preventDefault();
            return;
          }
          const nodes = nodesToDrag(node);
          if (!nodes.length) {
            event.preventDefault();
            return;
          }
          draggingNodesRef.current = nodes;
          preserveGroupIdsRef.current = collectPreservedGroupIds(nodes);
          setDragging(true);
          setDropTarget(null);
          event.dataTransfer.effectAllowed = "move";
          if (!nodes.every((candidate) => isFullySelected(candidate))) {
            applySelection(nodes, "replace");
          }
        }}
        onDragEnd={() => {
          clearHoverExpand();
          draggingNodesRef.current = [];
          preserveGroupIdsRef.current = [];
          setDropTarget(null);
          setDragging(false);
        }}
        onDragOver={(event) => {
          if (!draggingNodesRef.current.length) {
            return;
          }
          const position = resolveDropPosition(
            node,
            event.clientY,
            event.currentTarget.getBoundingClientRect(),
          );
          if (!canDrop(node, position)) {
            if (dropTarget?.id === node.id) {
              setDropTarget(null);
            }
            clearHoverExpand();
            return;
          }
          event.preventDefault();
          if (dropTarget?.id !== node.id || dropTarget?.position !== position) {
            setDropTarget({ id: node.id, position });
          }
          // 拖到折叠的分组上停留一会儿自动展开
          if (
            node.children.length &&
            collapsed[node.id] &&
            hoverExpandRef.current?.id !== node.id
          ) {
            clearHoverExpand();
            hoverExpandRef.current = {
              id: node.id,
              timer: window.setTimeout(() => {
                updateCollapsed(node.id, false);
                hoverExpandRef.current = null;
              }, 500),
            };
          } else if (!collapsed[node.id]) {
            clearHoverExpand();
          }
        }}
        onDrop={(event) => {
          event.preventDefault();
          const position = resolveDropPosition(
            node,
            event.clientY,
            event.currentTarget.getBoundingClientRect(),
          );
          commitDrop(node, position);
        }}
        onClick={(event) => {
          if (editingId === node.id) {
            return;
          }
          event.currentTarget.focus({ preventScroll: true });
          handleSelect(node, event);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu({ x: event.clientX, y: event.clientY, node, view: "main" });
        }}
      >
        {hasChildren ? (
          <button
            type="button"
            className="layer-row__chevron"
            title={
              isCollapsed ? "展开（Alt 连子组一起）" : "折叠（Alt 连子组一起）"
            }
            onClick={(event) => {
              event.stopPropagation();
              if (event.altKey) {
                setCollapsedRecursive(node, !isCollapsed);
              } else {
                updateCollapsed(node.id, !isCollapsed);
              }
            }}
          >
            <ChevronIcon collapsed={isCollapsed} />
          </button>
        ) : (
          <span className="layer-row__chevron is-empty" aria-hidden="true" />
        )}
        <button
          type="button"
          className={[
            "layer-row__eye",
            node.partiallyHidden ? "is-partial" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          title={
            node.hidden
              ? "显示（Alt：只显示此层）"
              : node.partiallyHidden
              ? "部分隐藏（点击全部隐藏）"
              : "隐藏（Alt：只显示此层）"
          }
          onClick={(event) => {
            event.stopPropagation();
            if (event.altKey) {
              void host.command({
                type: "solo-hidden",
                ids: node.elementIds,
              });
              return;
            }
            toggleHidden(node);
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setEyeMenu({ x: event.clientX, y: event.clientY, node });
          }}
        >
          <EyeIcon off={node.hidden} partial={node.partiallyHidden} />
        </button>
        <span className={`layer-row__badge layer-row__badge--${node.kind}`}>
          {badgeOf(node, element)}
        </span>
        {editingId === node.id ? (
          <input
            className="layer-row__name-input"
            defaultValue={node.name}
            autoFocus
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              // 重命名时不触发画布全局快捷键
              event.stopPropagation();
              if (event.key === "Enter") {
                commitRename(node, event.currentTarget.value);
                setEditingId(null);
              } else if (event.key === "Escape") {
                setEditingId(null);
              }
            }}
            onBlur={(event) => {
              commitRename(node, event.target.value);
              setEditingId(null);
            }}
          />
        ) : (
          <span
            className="layer-row__name"
            title={node.name}
            onDoubleClick={(event) => {
              event.stopPropagation();
              setEditingId(node.id);
            }}
          >
            {node.name}
          </span>
        )}
        {node.kind === "group" &&
          (appState.independentGroups ?? {})[node.id] && (
            <span className="layer-row__flag" title="独立移动">
              独
            </span>
          )}
        <button
          type="button"
          className={[
            "layer-row__lock",
            node.partiallyLocked ? "is-partial" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          title={
            node.locked
              ? "解锁"
              : node.partiallyLocked
              ? "部分锁定（点击全部锁定）"
              : "锁定"
          }
          onClick={(event) => {
            event.stopPropagation();
            toggleLocked(node);
          }}
        >
          <LockIcon locked={node.locked} partial={node.partiallyLocked} />
        </button>
      </div>
    );
  };

  return (
    <div className="layer-panel">
      <div className="layer-panel__filters">
        <input
          type="search"
          className="layer-panel__search"
          value={query}
          placeholder="搜索图层"
          onChange={(event) => setQuery(event.target.value)}
          // 输入框内的按键不再冒泡到画布的全局快捷键（否则输入 r/q 会切换工具）
          onKeyDown={(event) => event.stopPropagation()}
        />
        {filtering ? (
          <button
            type="button"
            className="layer-panel__clear"
            onClick={resetFilters}
            title="清除搜索"
          >
            清除
          </button>
        ) : null}
        {toolbar ? <div className="layer-panel__toolbar">{toolbar}</div> : null}
      </div>

      <div
        ref={listRef}
        className="layer-panel__list"
        tabIndex={0}
        onScroll={handleScroll}
        onKeyDown={handleListKeyDown}
        onClick={(event) => {
          if (event.target === event.currentTarget) {
            setAppState({ selectedElementIds: {}, selectedGroupIds: {} });
          }
        }}
        onDragOver={(event) => {
          // 拖拽到列表上下边缘时自动滚动
          const list = listRef.current;
          if (!list || !draggingNodesRef.current.length) {
            return;
          }
          const rect = list.getBoundingClientRect();
          if (event.clientY < rect.top + 36) {
            list.scrollTop -= 20;
          } else if (event.clientY > rect.bottom - 36) {
            list.scrollTop += 20;
          }
        }}
      >
        {visibleRows.length === 0 ? (
          <div className="layer-panel__empty">
            {filtering ? "没有匹配的图层" : "画布还没有内容"}
          </div>
        ) : null}
        {virtualize ? (
          <div
            style={{
              height: windowStart * ROW_HEIGHT,
              flex: "0 0 auto",
            }}
          />
        ) : null}
        {renderedRows.map((row) => renderRow(row.node, row.depth))}
        {virtualize ? (
          <div
            style={{
              height: (visibleRows.length - windowEnd) * ROW_HEIGHT,
              flex: "0 0 auto",
            }}
          />
        ) : null}
        <div
          className={["layer-panel__dropzone", dragging ? "is-active" : ""]
            .filter(Boolean)
            .join(" ")}
          onDragOver={(event) => {
            if (draggingNodesRef.current.length) {
              event.preventDefault();
              setDropTarget(null);
            }
          }}
          onDrop={(event) => {
            event.preventDefault();
            commitDropToBack();
          }}
        >
          {dragging ? "拖到这里移到最底层" : ""}
        </div>
      </div>

      <div className="layer-panel__actions">
        <button
          type="button"
          onClick={handleGroup}
          title="用选中元素新建分组；未选中时创建空分组（Ctrl+G）"
        >
          新建组
        </button>
        <span className="layer-panel__actions-spacer" />
        <button type="button" onClick={expandAll} title="展开全部分组">
          展开
        </button>
        <button type="button" onClick={collapseAll} title="折叠全部分组">
          折叠
        </button>
      </div>

      {menu ? (
        <>
          <div className="layer-menu__backdrop" onClick={() => setMenu(null)} />
          <div
            className="layer-menu"
            style={{ left: menu.x, top: menu.y }}
            onContextMenu={(event) => event.preventDefault()}
          >
            {menu.view === "frames" ? (
              <>
                <button
                  type="button"
                  onClick={() => setMenu({ ...menu, view: "main" })}
                >
                  ← 返回
                </button>
                <div className="layer-menu__separator" />
                {frames.length === 0 ? (
                  <button type="button" disabled>
                    画布中没有画框
                  </button>
                ) : (
                  frames.map((frame) => (
                    <button
                      key={frame.id}
                      type="button"
                      onClick={() => {
                        void host.command({
                          type: "move-to-frame",
                          ids: menu.node.elementIds,
                          frameId: frame.id,
                        });
                        setMenu(null);
                      }}
                    >
                      {frame.name}
                    </button>
                  ))
                )}
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setEditingId(menu.node.id);
                    setMenu(null);
                  }}
                >
                  重命名<span className="layer-menu__shortcut">F2</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void handleDuplicate(menu.node);
                    setMenu(null);
                  }}
                >
                  复制<span className="layer-menu__shortcut">Ctrl+J</span>
                </button>
                <button
                  type="button"
                  disabled={selectedCount === 1}
                  onClick={() => {
                    void handleGroup();
                    setMenu(null);
                  }}
                >
                  编组<span className="layer-menu__shortcut">Ctrl+G</span>
                </button>
                <button
                  type="button"
                  disabled={menu.node.kind !== "group"}
                  onClick={() => {
                    handleUngroup(menu.node);
                    setMenu(null);
                  }}
                >
                  解组
                  <span className="layer-menu__shortcut">Ctrl+Shift+G</span>
                </button>
                <button
                  type="button"
                  disabled={
                    !menu.node.parentId ||
                    nodeById.get(menu.node.parentId)?.kind !== "group"
                  }
                  onClick={() => {
                    handleRemoveFromGroup(menu.node);
                    setMenu(null);
                  }}
                >
                  移出组
                </button>
                {menu.node.kind === "group" && (
                  <button
                    type="button"
                    title="常规选中与移动只作用于命中对象，不自动带动整个编组"
                    onClick={() => {
                      toggleIndependent(menu.node);
                      setMenu(null);
                    }}
                  >
                    {(appState.independentGroups ?? {})[menu.node.id]
                      ? "✓ 独立移动"
                      : "独立移动"}
                  </button>
                )}
                <button
                  type="button"
                  disabled={frames.length === 0 || menu.node.kind === "frame"}
                  onClick={() => setMenu({ ...menu, view: "frames" })}
                >
                  移入画框<span className="layer-menu__shortcut">›</span>
                </button>
                <div className="layer-menu__separator" />
                <button
                  type="button"
                  disabled={menu.node.locked}
                  onClick={() => {
                    moveSibling(menu.node, "up");
                    setMenu(null);
                  }}
                >
                  上移<span className="layer-menu__shortcut">Ctrl+]</span>
                </button>
                <button
                  type="button"
                  disabled={menu.node.locked}
                  onClick={() => {
                    moveSibling(menu.node, "down");
                    setMenu(null);
                  }}
                >
                  下移<span className="layer-menu__shortcut">Ctrl+[</span>
                </button>
                <button
                  type="button"
                  disabled={menu.node.locked}
                  onClick={() => {
                    moveSibling(menu.node, "top");
                    setMenu(null);
                  }}
                >
                  置顶
                  <span className="layer-menu__shortcut">Ctrl+Shift+]</span>
                </button>
                <button
                  type="button"
                  disabled={menu.node.locked}
                  onClick={() => {
                    moveSibling(menu.node, "bottom");
                    setMenu(null);
                  }}
                >
                  置底
                  <span className="layer-menu__shortcut">Ctrl+Shift+[</span>
                </button>
                <div className="layer-menu__separator" />
                <button
                  type="button"
                  onClick={() => {
                    void host.command({
                      type: "solo-hidden",
                      ids: menu.node.elementIds,
                    });
                    setMenu(null);
                  }}
                >
                  只显示此层
                </button>
                <button
                  type="button"
                  className="is-danger"
                  onClick={() => {
                    handleDelete(menu.node);
                    setMenu(null);
                  }}
                >
                  删除<span className="layer-menu__shortcut">Delete</span>
                </button>
              </>
            )}
          </div>
        </>
      ) : null}

      {eyeMenu ? (
        <>
          <div
            className="layer-menu__backdrop"
            onClick={() => setEyeMenu(null)}
          />
          <div
            className="layer-menu"
            style={{ left: eyeMenu.x, top: eyeMenu.y }}
            onContextMenu={(event) => event.preventDefault()}
          >
            <button
              type="button"
              onClick={() => {
                void host.command({
                  type: "solo-hidden",
                  ids: eyeMenu.node.elementIds,
                });
                setEyeMenu(null);
              }}
            >
              只显示此层
            </button>
            <button
              type="button"
              onClick={() => {
                void host.command({
                  type: "set-hidden",
                  ids: eyeMenu.node.elementIds,
                  hidden: true,
                });
                setEyeMenu(null);
              }}
            >
              隐藏此层
            </button>
            <div className="layer-menu__separator" />
            <button
              type="button"
              onClick={() => {
                void host.command({ type: "set-all-hidden", hidden: false });
                setEyeMenu(null);
              }}
            >
              显示全部图层
            </button>
            <button
              type="button"
              onClick={() => {
                void host.command({ type: "set-all-hidden", hidden: true });
                setEyeMenu(null);
              }}
            >
              隐藏全部图层
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
};
