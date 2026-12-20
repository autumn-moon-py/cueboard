import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";

import type { Stage, StageLayerNode } from "../room/types";
import {
  canMoveStageNode,
  findStageNode,
  insertStageNode,
  moveStageNode,
  nextStageNodeId,
  removeStageNode,
  renameStageNode,
  stageWithLayers,
  toggleStageNodeLocked,
  toggleStageNodeVisibility,
  updateStageNode,
} from "../stage/project";
import { ChevronIcon, EyeIcon, LockIcon } from "./WhiteboardLayerPanel";

type UploadResult = {
  assetHash: string;
  width?: number;
  height?: number;
};

type Props = {
  roomId?: string;
  stage: Stage;
  onStageUpdate: (stage: Stage) => void;
  onUploadAsset: (
    file: File,
    hints?: { width?: number; height?: number; scale?: number },
  ) => Promise<UploadResult>;
  onNotify: (message: string) => void;
};

const COLLAPSED_STORAGE_PREFIX = "cueboard:stage-layer-collapsed:";

function loadCollapsed(roomId?: string): Record<string, boolean> | null {
  if (!roomId) return null;
  try {
    const raw = localStorage.getItem(COLLAPSED_STORAGE_PREFIX + roomId);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return collapseMap(parsed.filter((id): id is string => typeof id === "string"));
  } catch {
    return null;
  }
}

function saveCollapsed(roomId: string | undefined, map: Record<string, boolean>) {
  if (!roomId) return;
  try {
    const ids = Object.keys(map).filter((id) => map[id]);
    localStorage.setItem(COLLAPSED_STORAGE_PREFIX + roomId, JSON.stringify(ids));
  } catch {
    // 本地存储不可用时忽略
  }
}

type FileTask =
  | { mode: "relink"; nodeId: string }
  | { mode: "add"; targetId: string | null };

function collapseMap(list: string[] | undefined): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  for (const id of list ?? []) map[id] = true;
  return map;
}

// 直接使用源文件里的图层名，不再用完整文本内容代替
function displayNodeName(node: StageLayerNode): string {
  const name = (node.name ?? "").trim();
  if (name) return name;
  if (node.type === "group") return "分组";
  if (node.type === "image") return "图片";
  return "文字";
}

export function StageLayerPanel({
  roomId,
  stage,
  onStageUpdate,
  onUploadAsset,
  onNotify,
}: Props) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(
    () => loadCollapsed(roomId) ?? collapseMap(stage.collapsedLayerGroups),
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{
    nodeId: string;
    x: number;
    y: number;
  } | null>(null);
  const [textEdit, setTextEdit] = useState<{
    nodeId: string;
    value: string;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileTaskRef = useRef<FileTask | null>(null);
  const stageRef = useRef(stage);
  stageRef.current = stage;

  const collapsedSignature = (stage.collapsedLayerGroups ?? []).join("|");
  const collapsedSignatureRef = useRef(collapsedSignature);
  useEffect(() => {
    if (collapsedSignatureRef.current === collapsedSignature) return;
    collapsedSignatureRef.current = collapsedSignature;
    const next = collapseMap(stage.collapsedLayerGroups);
    setCollapsed(next);
    saveCollapsed(roomId, next);
    // 仅在新导入项目时重置折叠状态，普通舞台广播保持当前折叠状态
  }, [collapsedSignature, roomId, stage.collapsedLayerGroups]);

  // 折叠状态按房间持久化，切换页签或重开页面后保持不变
  useEffect(() => {
    saveCollapsed(roomId, collapsed);
  }, [collapsed, roomId]);

  const layers = stage.layers ?? [];
  const rows = useMemo(() => {
    const list: Array<{ node: StageLayerNode; depth: number }> = [];
    const walk = (nodes: StageLayerNode[], depth: number) => {
      for (const node of nodes) {
        list.push({ node, depth });
        if (node.type === "group" && !collapsed[node.id]) {
          walk(node.children ?? [], depth + 1);
        }
      }
    };
    walk(layers, 0);
    return list;
  }, [layers, collapsed]);

  const applyLayers = (next: StageLayerNode[]) => {
    const current = stageRef.current;
    const currentLayers = current.layers ?? [];
    if (next === currentLayers) return;
    onStageUpdate(stageWithLayers(current, next));
  };

  const toggleCollapse = (id: string) => {
    setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const expandAll = () => setCollapsed({});
  const collapseAll = () => {
    const map: Record<string, boolean> = {};
    const walk = (nodes: StageLayerNode[]) => {
      for (const node of nodes) {
        if (node.type === "group" && node.children?.length) map[node.id] = true;
        if (node.children?.length) walk(node.children);
      }
    };
    walk(stageRef.current.layers ?? []);
    setCollapsed(map);
  };

  const commitRename = (nodeId: string, value: string) => {
    setEditingId(null);
    const name = value.trim();
    if (!name) return;
    const current = stageRef.current;
    const node = findStageNode(current.layers ?? [], nodeId);
    if (!node || node.name === name) return;
    onStageUpdate(renameStageNode(current, nodeId, name));
  };

  const addGroup = (targetId: string | null) => {
    setMenu(null);
    const current = stageRef.current.layers ?? [];
    const id = nextStageNodeId(current, "group");
    const node: StageLayerNode = {
      id,
      type: "group",
      name: "分组",
      visible: true,
      locked: false,
      opacity: 1,
      transform: { x: 0, y: 0, scale: 1, rotation: 0 },
      children: [],
    };
    applyLayers(insertStageNode(current, targetId, node));
    setSelectedId(id);
  };

  const addText = (targetId: string | null) => {
    setMenu(null);
    const current = stageRef.current.layers ?? [];
    const id = nextStageNodeId(current, "text");
    const content = "新建文字";
    const fontSize = 34;
    const width = Math.max(20, content.length * fontSize + 4);
    const height = fontSize + 2;
    const canvas = stageRef.current.canvas;
    const node: StageLayerNode = {
      id,
      type: "text",
      name: "文字",
      visible: true,
      locked: false,
      opacity: 1,
      transform: {
        x: (canvas.width - width) / 2,
        y: (canvas.height - height) / 2,
        scale: 1,
        rotation: 0,
      },
      text: content,
      fontSize,
      textColorValue: 0xffffffff,
    };
    applyLayers(insertStageNode(current, targetId, node));
    setSelectedId(id);
    setTextEdit({ nodeId: id, value: content });
  };

  const openFilePicker = (task: FileTask) => {
    setMenu(null);
    fileTaskRef.current = task;
    fileInputRef.current?.click();
  };

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    const task = fileTaskRef.current;
    fileTaskRef.current = null;
    if (!file || !task) return;
    try {
      if (task.mode === "relink") {
        const node = findStageNode(stageRef.current.layers ?? [], task.nodeId);
        const uploaded = await onUploadAsset(file, {
          width: node?.width,
          height: node?.height,
          scale: node?.transform?.scale ?? 1,
        });
        const current = stageRef.current.layers ?? [];
        applyLayers(
          updateStageNode(current, task.nodeId, (item) => ({
            ...item,
            asset: file.name,
            assetHash: uploaded.assetHash,
            ...(item.width == null && uploaded.width
              ? { width: uploaded.width }
              : {}),
            ...(item.height == null && uploaded.height
              ? { height: uploaded.height }
              : {}),
          })),
        );
        return;
      }
      const uploaded = await onUploadAsset(file);
      const width = uploaded.width ?? 220;
      const height = uploaded.height ?? 140;
      const canvas = stageRef.current.canvas;
      const current = stageRef.current.layers ?? [];
      const id = nextStageNodeId(current, "img");
      const node: StageLayerNode = {
        id,
        type: "image",
        name: file.name.replace(/\.[^.]+$/, ""),
        visible: true,
        locked: false,
        opacity: 1,
        transform: {
          x: (canvas.width - width) / 2,
          y: (canvas.height - height) / 2,
          scale: 1,
          rotation: 0,
        },
        asset: file.name,
        assetHash: uploaded.assetHash,
        width,
        height,
      };
      applyLayers(insertStageNode(current, task.targetId, node));
      setSelectedId(id);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "素材上传失败");
    }
  };

  const deleteNode = (node: StageLayerNode) => {
    setMenu(null);
    const label = displayNodeName(node);
    if (!window.confirm(`删除图层「${label}」？`)) return;
    const current = stageRef.current.layers ?? [];
    applyLayers(removeStageNode(current, node.id));
    if (selectedId === node.id) setSelectedId(null);
  };

  const menuNode = menu ? findStageNode(layers, menu.nodeId) : null;

  return (
    <div className="layer-panel stage-layer-panel">
      <input
        ref={fileInputRef}
        className="stage-layer-file"
        type="file"
        accept="image/*"
        onChange={handleFileChange}
      />
      <div className="layer-panel__list">
        {rows.length === 0 ? (
          <div className="layer-panel__empty">剧情还没有图层</div>
        ) : (
          rows.map(({ node, depth }) => {
            const isGroup = node.type === "group";
            const hasChildren = isGroup && Boolean(node.children?.length);
            const isCollapsed = isGroup && Boolean(collapsed[node.id]);
            const missing = node.type === "image" && !node.assetHash;
            const label = displayNodeName(node);
            const rowClass = [
              "layer-row",
              selectedId === node.id ? "is-selected" : "",
              node.visible ? "" : "is-hidden",
              node.locked ? "is-locked" : "",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <div
                key={node.id}
                className={rowClass}
                data-stage-layer-id={node.id}
                style={{ paddingLeft: 6 + depth * 14 }}
                onClick={() => setSelectedId(node.id)}
                onDoubleClick={() => {
                  if (node.type === "text") {
                    setTextEdit({ nodeId: node.id, value: node.text ?? "" });
                  } else if (hasChildren) {
                    toggleCollapse(node.id);
                  }
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setMenu({
                    nodeId: node.id,
                    x: event.clientX,
                    y: event.clientY,
                  });
                }}
              >
                {hasChildren ? (
                  <button
                    type="button"
                    className="layer-row__chevron"
                    title={isCollapsed ? "展开" : "折叠"}
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleCollapse(node.id);
                    }}
                  >
                    <ChevronIcon collapsed={isCollapsed} />
                  </button>
                ) : (
                  <span className="layer-row__chevron is-empty" aria-hidden="true" />
                )}
                <button
                  type="button"
                  className="layer-row__eye"
                  title={node.visible ? "隐藏" : "显示"}
                  onClick={(event) => {
                    event.stopPropagation();
                    applyLayers(
                      toggleStageNodeVisibility(
                        stageRef.current.layers ?? [],
                        node.id,
                      ),
                    );
                  }}
                >
                  <EyeIcon off={!node.visible} />
                </button>
                <span
                  className={`layer-row__badge${
                    isGroup ? " layer-row__badge--group" : ""
                  }`}
                >
                  {isGroup ? "组" : node.type === "text" ? "文" : "图"}
                </span>
                {editingId === node.id ? (
                  <input
                    className="layer-row__name-input"
                    defaultValue={node.name}
                    autoFocus
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => {
                      event.stopPropagation();
                      if (event.key === "Enter") {
                        commitRename(node.id, event.currentTarget.value);
                      } else if (event.key === "Escape") {
                        setEditingId(null);
                      }
                    }}
                    onBlur={(event) => {
                      if (editingId === node.id) {
                        commitRename(node.id, event.target.value);
                      }
                    }}
                  />
                ) : (
                  <span className="layer-row__name" title={label}>
                    {label}
                  </span>
                )}
                {missing && (
                  <button
                    type="button"
                    className="layer-row__flag is-missing"
                    title="选择素材"
                    onClick={(event) => {
                      event.stopPropagation();
                      openFilePicker({ mode: "relink", nodeId: node.id });
                    }}
                  >
                    缺
                  </button>
                )}
                <button
                  type="button"
                  className="layer-row__lock"
                  title={node.locked ? "解锁" : "锁定"}
                  onClick={(event) => {
                    event.stopPropagation();
                    applyLayers(
                      toggleStageNodeLocked(
                        stageRef.current.layers ?? [],
                        node.id,
                      ),
                    );
                  }}
                >
                  <LockIcon locked={Boolean(node.locked)} />
                </button>
                <button
                  type="button"
                  className="layer-row__more"
                  title="更多操作"
                  onClick={(event) => {
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    setMenu({
                      nodeId: node.id,
                      x: rect.left,
                      y: rect.bottom,
                    });
                  }}
                >
                  ⋯
                </button>
              </div>
            );
          })
        )}
      </div>

      <div className="layer-panel__actions">
        <button type="button" onClick={() => addGroup(null)}>
          新建组
        </button>
        <button type="button" onClick={() => addText(null)}>
          新建文字
        </button>
        <span className="layer-panel__actions-spacer" />
        <button type="button" onClick={expandAll}>
          展开
        </button>
        <button type="button" onClick={collapseAll}>
          折叠
        </button>
      </div>

      {menu && menuNode ? (
        <>
          <div
            className="layer-menu__backdrop"
            onClick={() => setMenu(null)}
          />
          <div
            className="layer-menu"
            style={{ left: menu.x, top: menu.y }}
            onContextMenu={(event) => event.preventDefault()}
          >
            <button
              type="button"
              onClick={() => {
                setEditingId(menuNode.id);
                setMenu(null);
              }}
            >
              重命名
            </button>
            {menuNode.type === "text" && (
              <button
                type="button"
                onClick={() => {
                  setMenu(null);
                  setTextEdit({
                    nodeId: menuNode.id,
                    value: menuNode.text ?? "",
                  });
                }}
              >
                编辑文字
              </button>
            )}
            <div className="layer-menu__separator" />
            <button type="button" onClick={() => addText(menuNode.id)}>
              添加文字
            </button>
            <button type="button" onClick={() => addGroup(menuNode.id)}>
              添加分组
            </button>
            <button
              type="button"
              onClick={() =>
                openFilePicker({ mode: "add", targetId: menuNode.id })
              }
            >
              添加图片
            </button>
            {menuNode.type === "image" && (
              <button
                type="button"
                onClick={() =>
                  openFilePicker({ mode: "relink", nodeId: menuNode.id })
                }
              >
                选择素材
              </button>
            )}
            <div className="layer-menu__separator" />
            <button
              type="button"
              disabled={!canMoveStageNode(layers, menuNode.id, -1)}
              onClick={() => {
                setMenu(null);
                applyLayers(
                  moveStageNode(
                    stageRef.current.layers ?? [],
                    menuNode.id,
                    -1,
                  ),
                );
              }}
            >
              上移
            </button>
            <button
              type="button"
              disabled={!canMoveStageNode(layers, menuNode.id, 1)}
              onClick={() => {
                setMenu(null);
                applyLayers(
                  moveStageNode(
                    stageRef.current.layers ?? [],
                    menuNode.id,
                    1,
                  ),
                );
              }}
            >
              下移
            </button>
            <div className="layer-menu__separator" />
            <button
              type="button"
              className="is-danger"
              onClick={() => deleteNode(menuNode)}
            >
              删除
            </button>
          </div>
        </>
      ) : null}

      {textEdit && (
        <div className="modal-backdrop" onClick={() => setTextEdit(null)}>
          <div
            className="modal-card stage-text-card"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="modal-head">
              <span>编辑文字</span>
              <button type="button" onClick={() => setTextEdit(null)}>
                ×
              </button>
            </div>
            <div className="modal-body">
              <textarea
                className="stage-text-area"
                autoFocus
                rows={6}
                value={textEdit.value}
                onChange={(event) =>
                  setTextEdit({ nodeId: textEdit.nodeId, value: event.target.value })
                }
              />
            </div>
            <div className="modal-foot">
              <button
                type="button"
                className="ghost"
                onClick={() => setTextEdit(null)}
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  const { nodeId, value } = textEdit;
                  setTextEdit(null);
                  const current = stageRef.current.layers ?? [];
                  applyLayers(
                    updateStageNode(current, nodeId, (node) => ({
                      ...node,
                      text: value,
                    })),
                  );
                }}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
