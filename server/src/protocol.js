// 房间协议的最小集合。字段命名刻意贴近 gm_hub 的 SyncRenderPayload，
// 避免服务端与 gm_hub 之间再做一层字段翻译。
export const TYPES = {
  hello: "hello",
  welcome: "welcome",
  profileName: "profile:name",
  stage: "stage",
  stagePublish: "stage:publish",
  presence: "presence",
  characters: "characters",
  charactersSave: "characters:save",
  bind: "character:bind",
  bound: "bound",
  clues: "clues",
  scSend: "sc:send",
  sc: "sc",
  scClear: "sc:clear",
  cmdSend: "cmd:send",
  cmd: "cmd",
  cmdClear: "cmd:clear",
  view: "view",
  viewport: "viewport",
  whiteboard: "whiteboard",
  whiteboardPublish: "whiteboard:publish",
  whiteboardUpdate: "whiteboard:update",
  rollsClear: "rolls:clear",
  rollsCleared: "rolls:cleared",
  rollPublish: "roll:publish",
  roll: "roll",
  command: "command",
  ping: "ping",
  pong: "pong",
  latency: "latency",
  voiceJoin: "voice:join",
  voiceLeave: "voice:leave",
  voiceMic: "voice:mic",
  voiceIssue: "voice:issue",
  voiceSignal: "voice:signal",
  voiceStats: "voice:stats",
  voiceIce: "voice:ice",
  audioState: "audio:state",
  notes: "notes",
  notesSet: "notes:set",
  sync: "sync",
  syncSet: "sync:set",
  assetCache: "asset:cache",
  storageChanged: "storage:changed",
  notice: "notice",
  sealStatus: "seal:status",
  sealRequest: "seal:request",
  sealResult: "seal:result",
  error: "error",
};

export const LIMITS = {
  // 增量与普通消息
  messageBytes: 256 * 1024,
  // 全量剧情快照：实测 900KB 在真实环境可用，1MiB 单帧是上限
  stageBytes: 900 * 1024,
  maxStageItems: 2000,
  maxFlowMessages: 100,
  maxFlowTextLength: 500,
  maxClues: 100,
  maxClueTitleLength: 60,
  maxClueTextLength: 4000,
  maxScLossLength: 40,
  maxRollTextLength: 300,
  maxNotesLength: 60000,
  messagesPerSecond: 20,
  // 语音信令、白板增量与视口同步属于合法高频消息，单独放宽
  highFrequencyMessagesPerSecond: 160,
  maxNameLength: 24,
};

export const CLOSE = {
  unauthorized: 4401,
  tooLarge: 4409,
  rateLimited: 4429,
};

// 返回 null 表示通过，否则返回可读的错误原因
export function validateCharacters(list) {
  if (!Array.isArray(list)) {
    return "characters 必须是数组";
  }
  if (list.length > 16) {
    return "角色数量超过 16";
  }
  const names = new Set();
  for (const item of list) {
    if (!item || typeof item !== "object") {
      return "角色条目无效";
    }
    if (typeof item.name !== "string" || !item.name.trim()) {
      return "角色缺少名字";
    }
    const name = item.name.trim();
    if (name.length > LIMITS.maxNameLength) {
      return `角色名超过 ${LIMITS.maxNameLength} 字`;
    }
    if (names.has(name)) {
      return "角色名重复";
    }
    names.add(name);
    const attributes = item.attributes;
    if (attributes != null) {
      if (typeof attributes !== "object" || Array.isArray(attributes)) {
        return "attributes 必须是对象";
      }
      const entries = Object.entries(attributes);
      if (entries.length > 64) {
        return "属性数量过多";
      }
      for (const [, value] of entries) {
        if (!Number.isInteger(value) || value < 0 || value > 999) {
          return "属性值需为 0-999 的整数";
        }
      }
    }
    const skills = item.skills;
    if (skills != null) {
      if (typeof skills !== "object" || Array.isArray(skills)) {
        return "skills 必须是对象";
      }
      const entries = Object.entries(skills);
      if (entries.length > 200) {
        return "技能数量过多";
      }
      for (const [, value] of entries) {
        if (!Number.isInteger(value) || value < 0 || value > 99) {
          return "技能值需为 0-99 的整数";
        }
      }
    }
  }
  return null;
}

// 返回 null 表示通过，否则返回可读的错误原因
export function validateStage(stage) {
  if (!stage || typeof stage !== "object" || Array.isArray(stage)) {
    return "stage 必须是对象";
  }
  const canvas = stage.canvas;
  if (
    !canvas ||
    !Number.isFinite(canvas.width) ||
    !Number.isFinite(canvas.height) ||
    canvas.width <= 0 ||
    canvas.height <= 0
  ) {
    return "stage.canvas 无效";
  }
  if (
    stage.outputScaleMode !== "contain" &&
    stage.outputScaleMode !== "stretch"
  ) {
    return "stage.outputScaleMode 无效";
  }
  if (!Array.isArray(stage.items)) {
    return "stage.items 必须是数组";
  }
  if (stage.items.length > LIMITS.maxStageItems) {
    return `stage.items 超过 ${LIMITS.maxStageItems}`;
  }
  for (const item of stage.items) {
    if (!item || typeof item.id !== "string" || typeof item.type !== "string") {
      return "stage.items 存在缺少 id 或 type 的条目";
    }
  }
  if (stage.flowMessages !== undefined) {
    const flow = stage.flowMessages;
    if (!Array.isArray(flow)) {
      return "stage.flowMessages 必须是数组";
    }
    if (flow.length > LIMITS.maxFlowMessages) {
      return `stage.flowMessages 超过 ${LIMITS.maxFlowMessages}`;
    }
    for (const item of flow) {
      if (
        !item ||
        typeof item.id !== "string" ||
        typeof item.text !== "string"
      ) {
        return "stage.flowMessages 存在缺少 id 或 text 的条目";
      }
      if (item.text.length > LIMITS.maxFlowTextLength) {
        return `飘字文本超过 ${LIMITS.maxFlowTextLength} 字`;
      }
      if (item.colorValue != null && !Number.isInteger(item.colorValue)) {
        return "飘字颜色无效";
      }
    }
  }
  return null;
}

// 线索由 GM 整表提交，服务端只做上限与字段类型校验
export function validateClues(list) {
  if (!Array.isArray(list)) {
    return "clues 必须是数组";
  }
  if (list.length > LIMITS.maxClues) {
    return `线索数量超过 ${LIMITS.maxClues}`;
  }
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return "线索条目无效";
    }
    if (typeof item.id !== "string" || !item.id) {
      return "线索缺少 id";
    }
    if (item.title != null && typeof item.title !== "string") {
      return "线索标题必须是字符串";
    }
    if (
      typeof item.title === "string" &&
      item.title.length > LIMITS.maxClueTitleLength
    ) {
      return `线索标题超过 ${LIMITS.maxClueTitleLength} 字`;
    }
    if (item.text != null && typeof item.text !== "string") {
      return "线索正文必须是字符串";
    }
    if (
      typeof item.text === "string" &&
      item.text.length > LIMITS.maxClueTextLength
    ) {
      return `线索正文超过 ${LIMITS.maxClueTextLength} 字`;
    }
    if (typeof item.visible !== "boolean") {
      return "线索缺少可见性";
    }
    if (item.createdAt != null && !Number.isFinite(item.createdAt)) {
      return "线索时间无效";
    }
  }
  return null;
}
