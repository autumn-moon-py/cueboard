export type StageItem = {
  id: string;
  name?: string;
  type: "image" | "text";
  visible?: boolean;
  x: number;
  y: number;
  scale: number;
  rotation: number;
  opacity?: number;
  depth?: number;
  baseWidth?: number;
  baseHeight?: number;
  text?: string | null;
  textFontSize?: number | null;
  textColorValue?: number | null;
  preserveAspect?: boolean;
  isBackground?: boolean;
  stretchToFill?: boolean;
  assetUrl?: string | null;
  assetHash?: string;
};

export type StageLayerTransform = {
  x: number;
  y: number;
  scale: number;
  rotation: number;
};

export type StageLayerNode = {
  id: string;
  type: "group" | "image" | "text";
  name: string;
  visible: boolean;
  locked?: boolean;
  opacity?: number;
  transform?: StageLayerTransform;
  children?: StageLayerNode[];
  asset?: string;
  assetHash?: string;
  width?: number;
  height?: number;
  stretchToFill?: boolean;
  text?: string;
  fontSize?: number;
  textColorValue?: number;
};

export type FlowMessage = {
  id: string;
  text: string;
  colorValue?: number | null;
};

export type StageAudioTrack = {
  id: string;
  name: string;
  asset?: string;
  assetHash?: string;
  tags?: string[];
  synced?: boolean;
  bpm?: number | null;
  loopStartMs?: number | null;
  loopEndMs?: number | null;
};

export type StageAudio = {
  tracks: StageAudioTrack[];
  currentTrackId?: string | null;
  loop?: boolean;
  volume?: number;
  restEnabled?: boolean;
};

export type Stage = {
  canvas: { width: number; height: number };
  outputScaleMode: "contain" | "stretch";
  flowMessages?: FlowMessage[];
  items: StageItem[];
  name?: string;
  layers?: StageLayerNode[];
  collapsedLayerGroups?: string[];
  audio?: StageAudio;
};

export type VoicePath = "p2p" | "relay" | "cloud" | null;

export type Player = {
  id: string;
  name: string;
  role: "gm" | "player";
  online: boolean;
  character?: string | null;
  latency?: number | null;
  voice?: boolean;
  voicePath?: VoicePath;
  cachedBytes?: number | null;
};

export type VoiceSignalData = {
  type: "offer" | "answer" | "candidate";
  sdp?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
};

export type SyncedAudioPreload = {
  assetHash: string;
  name?: string;
};

export type SyncedAudioState = {
  trackId: string;
  name?: string;
  assetHash: string;
  playing: boolean;
  positionMs: number;
  loop: boolean;
  volume: number;
  restEnabled?: boolean;
  restPlayedMs?: number;
  bpm?: number | null;
  loopStartMs?: number | null;
  loopEndMs?: number | null;
  preload?: SyncedAudioPreload[];
  at?: number;
};

export type SealEvent = {
  eventId?: string;
  type: string;
  requestId?: string;
  roomId?: string;
  [key: string]: unknown;
};

export type Roll = {
  id: string;
  playerId: string;
  name: string;
  at: number;
  expr?: string;
  total?: number;
  detail: string;
  level?: string;
  source?: string;
};

export type CardSystem = "coc7" | "soulhunter";

export type Character = {
  name: string;
  system?: CardSystem;
  playerName?: string;
  userId?: string;
  groupId?: string;
  attributes?: Record<string, number>;
  skills?: Record<string, number>;
  derived?: Record<string, number>;
};

export type Clue = {
  id: string;
  title: string;
  text?: string;
  visible: boolean;
  createdAt?: number;
};

export type RoomView = "stage" | "whiteboard";

export type CmdRequest = {
  id: string;
  at: number;
  by?: string;
  command: string;
  targetPid?: string | null;
};

export type WhiteboardElement = {
  id: string;
  type: string;
  [key: string]: unknown;
};

export type WhiteboardAppState = Record<string, unknown>;

export type WhiteboardFile = {
  id: string;
  hash: string;
  mimeType: string;
  created?: number;
  version?: number;
};

export type WhiteboardScene = {
  rev: number;
  elements: WhiteboardElement[];
  appState: WhiteboardAppState;
  files: WhiteboardFile[];
};

export type ServerMessage =
  | {
      t: "welcome";
      rev: number;
      stage: Stage | null;
      hasWhiteboard?: boolean;
      rolls: Roll[];
      characters: Character[];
      clues: Clue[];
      you: {
        id: string;
        name: string;
        role: "gm" | "player";
        character?: string | null;
      };
      players: Player[];
      playerToken?: string;
      sync?: Record<
        string,
        { value: unknown; rev: number; updatedAt: number }
      >;
    }
  | { t: "stage"; rev: number; stage: Stage }
  | { t: "presence"; players: Player[] }
  | { t: "notes"; text: string; updatedAt: number }
  | {
      t: "sync";
      key: string;
      value: unknown;
      rev: number;
      updatedAt: number;
    }
  | { t: "storage:changed"; at?: number }
  | {
      t: "notice";
      id?: string;
      level?: "info" | "success" | "warn" | "error";
      text: string;
      at?: number;
    }
  | { t: "seal:request"; event: SealEvent }
  | { t: "voice:signal"; from: string; data: VoiceSignalData }
  | { t: "voice:ice"; iceServers: RTCIceServer[] }
  | ({ t: "audio:state" } & SyncedAudioState)
  | { t: "characters"; characters: Character[] }
  | { t: "clues"; clues: Clue[] }
  | { t: "sc"; id: string; at: number; by?: string; loss?: string }
  | { t: "sc:clear" }
  | ({ t: "cmd" } & CmdRequest)
  | { t: "cmd:clear" }
  | { t: "view"; view: RoomView }
  | { t: "viewport"; x: number; y: number }
  | {
      t: "whiteboard";
      rev: number;
      elements: WhiteboardElement[];
      appState: WhiteboardAppState;
      files: WhiteboardFile[];
      updatedAt?: number;
    }
  | {
      t: "whiteboard:update";
      rev: number;
      elements: WhiteboardElement[];
      order?: string[];
      appState?: WhiteboardAppState;
      files?: WhiteboardFile[];
    }
  | { t: "rolls:cleared" }
  | { t: "bound"; character: string | null }
  | { t: "roll"; roll: Roll }
  | { t: "error"; code: string; message: string }
  | { t: "pong"; rev: number; ts?: number };
