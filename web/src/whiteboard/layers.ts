export type LayerNodeKind = "element" | "group" | "frame";

export type LayerNode = {
  id: string;
  kind: LayerNodeKind;
  name: string;
  hidden: boolean;
  partiallyHidden: boolean;
  locked: boolean;
  partiallyLocked: boolean;
  elementIds: string[];
  zKey: number;
  children: LayerNode[];
  parentId: string | null;
};

export type LayerElementMeta = {
  id: string;
  type: string;
  locked?: boolean;
  hidden?: boolean;
  isDeleted?: boolean;
};

export type LayerPanelAppState = {
  selectedElementIds: Record<string, boolean>;
  selectedGroupIds: Record<string, boolean>;
  groupNames: Record<string, string>;
  collapsedLayerGroups: Record<string, boolean>;
  emptyLayerGroups: Record<string, boolean>;
  independentGroups: Record<string, boolean>;
};

export type LayerDropTarget = {
  groupChain: string[];
  frameId: string | null;
  preserveGroupIds?: string[];
  anchor: { id: string; position: "above" | "below" } | null;
};

export type LayerCommand =
  | { type: "set-hidden"; ids: string[]; hidden: boolean }
  | { type: "set-locked"; ids: string[]; locked: boolean }
  | { type: "set-all-hidden"; hidden: boolean }
  | { type: "solo-hidden"; ids: string[] }
  | { type: "rename"; id: string; name: string }
  | { type: "delete"; ids: string[] }
  | {
      type: "move";
      ids: string[];
      anchorId: string;
      position: "above" | "below";
    }
  | { type: "move-to-layer"; ids: string[]; target: LayerDropTarget }
  | { type: "group"; ids: string[] }
  | { type: "ungroup"; groupId: string }
  | { type: "remove-from-group"; ids: string[]; groupId: string }
  | { type: "move-to-frame"; ids: string[]; frameId: string }
  | { type: "duplicate"; ids: string[] };

export type LayerCommandResult = {
  newIds?: string[];
  groupId?: string;
};

export type TokenOwner = {
  pid?: string;
  name?: string;
  character?: string | null;
};

export type LayerSelection = {
  count: number;
  owner: TokenOwner | null;
};

export type LayerSnapshot = {
  tree: LayerNode[];
  elements: LayerElementMeta[];
  appState: LayerPanelAppState;
  selection: LayerSelection;
};

export type LayerPanelHost = {
  tree: LayerNode[];
  elements: LayerElementMeta[];
  appState: LayerPanelAppState;
  setAppState: (
    patch:
      | Partial<LayerPanelAppState>
      | ((prev: LayerPanelAppState) => Partial<LayerPanelAppState>),
  ) => void;
  toast: (message: string) => void;
  scrollToContent: (elementId: string) => void;
  command: (command: LayerCommand) => Promise<LayerCommandResult>;
};
