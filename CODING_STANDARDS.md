# 项目代码规范

适用于 Cueboard（`web/`、`server/`、`desktop/`、`bridge/`）以及配套 gm_hub（`D:/project/flutter/gm_hub`）。新增功能与改造旧逻辑均以本规范为准。

## 1. 通用约定

- 对话、注释、文档统一使用简体中文；注释只写“为什么/约束”，不复述代码字面逻辑。
- 不输出 emoji；界面文案使用克制的中文短句。
- 只做需求相关的改动；不顺手重构无关模块、不新增无用抽象。
- 前端 React/TypeScript 与 Node 脚本使用双引号、分号；提交前必须通过 `tsc --noEmit`（`npm run build` 内置）与 `node --check`。
- Flutter 项目统一使用 `fvm flutter`；Flutter 项目不新增测试。
- Windows 下涉及 PowerShell 的命令统一用 `pwsh` 执行；Node 相关命令先补 PATH：`$env:Path="D:\develop\node;"+$env:Path`。
- 未经用户明确授权不执行任何 git 写操作；只读查询不受限。

## 2. 双向数据同步标准（TwoWaySyncSlot）

房间内“GM 与其他端都可编辑、需要双向保持一致”的共享字段，统一使用同步槽协议，不再各自手写去抖、回显判断与断线重发。

### 2.1 协议

| 方向 | 消息 | 说明 |
| --- | --- | --- |
| 客户端 → 服务端 | `{ t: "sync:set", key, value, baseRev }` | 提交某同步槽的新值；`baseRev` 为提交方最后见到的 `rev` |
| 服务端 → 客户端 | `{ t: "sync", key, value, rev, updatedAt }` | 权威广播；`rev` 单调递增，`updatedAt` 为服务端写入时间 |
| 服务端 → 客户端 | `welcome.sync[key] = { value, rev, updatedAt }` | 进房/重连时的全量快照，按角色过滤 |

- 冲突策略：服务端单点序列化，`rev` 由服务端生成；并发提交按到达顺序生效（LWW）。客户端本地未提交的修改优先保留并按最新 `rev` 重发。
- 权限：每个槽在服务端 `SYNC_SLOT_CONFIG` 中声明 `roles`，无权限直接 `error`。
- 校验：`validate(value)` 返回错误文案或 `null`；不合法不落库。
- 幂等：值与当前槽一致时不递增 `rev`，仅回发当前快照。
- 持久化：DO 存储 `KEY.syncSlots`；首次初始化时对缺失槽用旧字段（如 `notes`、`characters`）合成，保证老房间平滑升级。

### 2.2 服务端接入步骤

1. 在 `server/src/protocol.js` 的 `TYPES` 中按需补充消息类型（同步槽本身复用 `sync` / `sync:set`，无需新增）。
2. 在 `server/src/room.js` 的 `SYNC_SLOT_CONFIG` 注册槽：`roles`、可选 `validate`、`apply(value, updatedAt)`。`apply` 内必须：
   - 写回该字段原有持久化键（兼容旧读路径）；
   - 调用 `this.broadcastSyncSlot(key)`；
   - 如旧端仍依赖独立消息，再桥接 `this.broadcastNotes()` / `this.broadcast({ t: TYPES.characters, ... })` 等 legacy 广播。
3. 构造函数的 `blockConcurrencyWhile` 中为新增槽补充缺失时的合成逻辑。
4. `welcome` 已统一通过 `syncSnapshots(role)` 下发，无需为槽单独加字段。
5. 旧入口（如 `notes:set`、`characters:save`）保留为 legacy 桥接，内部改为调用 `commitSyncSlot(key, value)`，不再直接写存储与广播。

### 2.3 客户端接入步骤（Web）

统一使用 `web/src/room/twoWaySync.ts` 的 `TwoWaySyncSlot<T>`：

```ts
const slot = new TwoWaySyncSlot<string>(
  {
    key: "notes",
    equals: (a, b) => a === b,
    debounceMs: 300,
    send: (message) => clientRef.current?.send(message),
    onValue: (value) => {
      // 写入 React 状态与本地缓存
    },
  },
  initialValue,
);
```

- 本地编辑只调用 `slot.setLocal(next)`，立即乐观更新，去抖后发送 `sync:set`。
- 收到 `welcome.sync[key]`、`sync` 广播或 legacy 桥接消息时，统一构造 `{ value, rev, updatedAt }` 调 `slot.handleRemote(...)`；`welcome` 全量快照必须传 `{ initial: true }`，用于在重连时重发断线期间未被服务端确认的本地提交。
- 首次连接房间且服务端为空、本地有缓存时，调 `slot.commitLocal()` 完成缓存迁移。
- `dispose()`：房间切换或组件卸载时清理定时器；重连时 `reset(local)` 清除 `rev`、脏标记与待确认状态。
- 禁止在业务组件里再手写 `lastSentRef`、回显判断或独立去抖定时器。
- 槽的回显抑制规则由 `TwoWaySyncSlot` 保证：等待回显期间忽略 `rev <= baseRev` 的旧快照/legacy 消息，匹配到自己的 `pendingSerialized` 后清除等待状态。

### 2.4 gm_hub 端约定

- 订阅本地状态变化后，经 `sync:set` 发送并携带 `baseRev`；收到 `welcome.sync[key]` 或 `sync` 广播时更新本地 `rev`。
- 本地离线/未就绪期间的修改标记为脏，连上房间后优先以本地为准回传。
- 继续处理 legacy 消息（如 `notes`），保证与旧版服务端或网页端互通。

### 2.5 当前已接入的同步槽

| key | 角色 | 值类型 | 说明 |
| --- | --- | --- | --- |
| `notes` | GM | `string` | GM 备注；同时桥接 legacy `notes` / `notes:set` |
| `characters` | GM | `Character[]` | 角色卡列表；同时桥接 legacy `characters` / `characters:save` |

### 2.6 不纳入同步槽的共享数据

以下数据需要领域合并或高频状态同步，保留各自实现，但沿用同一约定（服务端权威 `rev`、客户端忽略旧 `rev` 回显、增量合并）：

- `stage`：整份剧情快照，`stage:publish` + `rev`；
- 白板：`whiteboard:update` 增量元素合并，`whiteboard:publish` 整场景覆盖；
- `clues` / `rolls` / `audio:state`：单写者（GM / gm_hub）状态广播，不需要客户端回写。

## 3. 全局顶部提示标准（notice / ToastStack）

需要让房间内所有客户端都看到的顶部提示，统一走服务端 `notice` 广播；本地操作提示也统一调用同一个 `showToast`，不再各自维护单条 notice 状态。

### 3.1 协议

| 方向 | 消息 | 说明 |
| --- | --- | --- |
| 服务端 → 客户端 | `{ t: "notice", id, level, text, at }` | `level` 取 `info` / `success` / `warn` / `error`；广播给所有已认证连接 |

### 3.2 服务端用法

- 统一调用 `this.broadcastNotice(text, { level, exclude })`；`exclude` 用于跳过触发者自身（如进房、开关麦克风），避免自己收到自己的提醒。
- 已接入的事件：玩家进入房间（同身份已有活跃连接时不重复播报；默认名“玩家”且未绑定角色时延后到 `profile:name` / `character:bind` 再补发）、玩家离开房间（`webSocketClose` / `webSocketError`，全部连接断开且已播报过进入才播报）、麦克风打开/关闭（`voice:mic` → `handleVoiceMic`）。
- 网络异常：延迟波动只更新在线列表的延迟数值，不广播；异常断线（连接附件 `staleSockets`、`errorSockets`、心跳超时 4408、客户端心跳超时 4001、`wasClean === false`、1006）进入 15 秒延迟确认（`NETWORK_DROP_NOTICE_DELAY_MS`，通过 DO `alarm` + `pendingNotices` 持久化）：窗口内重连直接取消待播报提醒且不播报重新进房，持续掉线才播报玩家“网络异常掉线”或主持人“主持人网络异常，连接已中断”并持久化 `gmInterrupted`，主持人重连后补发“主持人已重新连接”。正常关闭立即播报玩家“离开了房间”；主持人多端仍有在线连接或正常关闭不播报异常，避免热重载误报。
- 音频链路异常：客户端通过 `{ t: "voice:issue", kind, source? }` 上报，`kind` 取 `peer-failed`（WebRTC/声网对端连接失败，客户端等待 12 秒仍未恢复才上报）、`mic-lost`（麦克风音轨 ended）、`system-lost`（`source: "system"` 系统音频或 `source: "window"` 窗口音频采集中断）；服务端校验已加入语音、同类 15 秒冷却后按 `notice` 标准播报。
- 语音链路约谈：声网模式下玩家使用 SDK 麦克风与 3A；主持人改用本地处理链路（麦克风 + 系统/窗口音频混合后作为自定义轨发布，保留 BGM 自研 AEC）；声网 `user-published` 已由 SDK `track.play()` 播放，通知上层时传 `{ playback: false, reference: false }`，禁止网页侧再创建 `<audio>` 重复播放远端音频。
- 其他可复用该标准的事件：玩家名称/角色绑定变更提示、录音开始/结束、白板或剧情同步失败、房间即将满员等；凡是“需要全体可见的一次性通知”都走 `notice`，不要新增自定义提示消息类型。

### 3.3 客户端用法（Web）

- 统一入口：`web/src/ui/toast.ts` 的 `showToast(text, { level, durationMs })`；渲染容器为 `web/src/components/ToastStack.tsx`。
- 相同文案+级别未消失时只刷新停留时间，最多同时显示 4 条，错误提示默认停留 4.5 秒，其余 3.2 秒，点击可提前关闭。
- `App.tsx` 在 `case "notice"` 中把服务端广播转成 `showToast(message.text, { level: message.level })`；本地错误与组件回调（`onNotify`）同样使用 `showToast`，不再维护 `notice` / `error` 单条状态。
- 新增需要全局提示的功能时只调用 `showToast`，不要直接操作 DOM 或在局部组件重复写 toast。

## 4. 状态刷新与缓存规范

- 面板打开不得主动拉取可缓存的服务端统计；数据由进房时拉一次 + 服务端事件驱动刷新（回调式更新）。
- 例：房间全资源体积 `GET /api/storage?room=` 只在 GM 进入/重连房间时拉取一次；资源写入成功后服务端向 GM 广播 `{ t: "storage:changed" }`，前端去抖后刷新并缓存，打开面板直接读缓存。
- 玩家端上报数据同样去抖并做值去重（如 `asset:cache` 上报已缓存体积），服务端写连接附件并随在线列表广播。
- 高频状态（计时、进度）在组件内按需刷新，不触发服务端请求。

## 5. 消息协议与命名

- 消息统一为 `{ t: "..." }`，类型名在 `server/src/protocol.js` 的 `TYPES` 与 `web/src/room/types.ts` 的 `ServerMessage` 中成对维护。
- 新增或修改消息必须同步检查：`server/src/room.js` 分发、`web/src/App.tsx` 消息处理、`web/src/room/client.ts` 发送封装（如有）。
- 服务端校验失败统一走 `sendError(ws, code, message)`，不要在业务分支直接抛异常。

## 6. 桌面端与降级

- 桌面能力统一挂在 `window.cueboardDesktop`（`desktop/preload.cjs` 暴露），类型声明在 `web/src/vite-env.d.ts`。
- 网页端访问桌面能力必须使用可选链并在不可用时给出可用的网页回退路径（如录制：桌面端优先捕获本窗口，网页端回退 `getDisplayMedia`）。
- 主进程新增 IPC 用 `cueboard:` 前缀；导航/刷新前清理子进程与采集资源。
- 录制落盘约定：主持人桌面端通过 `cueboard:recording-begin` / `recording-chunk` / `recording-finish` 分块追加写入 `下载/CueboardRecordings/`，而不是只缓存在渲染进程内存；停止后 `recording-transcode` 调用 ffmpeg（优先 `CUEBOARD_FFMPEG`，否则从 PATH 查找）转码为 H.264 + AAC 的 MP4（`libx264 -preset veryfast -crf 23` + `aac 128k` + `faststart`），成功后删除原始 WebM，失败则保留 WebM 并返回路径。网页端在支持 File System Access API 时用 `showSaveFilePicker` + `createWritable` 同样分块落盘，不支持时才回退内存 Blob 下载。

## 7. 构建与检查

```powershell
# 前端类型检查 + 构建
$env:Path="D:\develop\node;"+$env:Path
cd D:\project\web\Cueboard\web
npm run build

# 服务端与桌面端语法检查
cd D:\project\web\Cueboard
node --check server/src/protocol.js
node --check server/src/room.js
node --check server/src/worker.js
node --check desktop/main.cjs
node --check desktop/preload.cjs

# gm_hub
$env:Path="D:\project\flutter\gm_hub\.fvm\flutter_sdk\bin;C:\ProgramData\chocolatey\bin;D:\develop\node;"+$env:Path
cd D:\project\flutter\gm_hub
fvm flutter analyze
```

## 8. 界面约定

- 顶部状态栏：连接状态、语音入口、GM 的“主持”入口（打开主持人面板）、录制中醒目标识与正计时。
- 顶部全局提示：居中层叠展示 `ToastStack`，服务端事件与本地操作提示样式、级别统一。
- 主持人面板（`HostModal`）：全资源体积、房间号与玩家端链接复制、录制控制（含实时写入路径、转码进度、结果）、玩家资源清单（含各玩家已缓存体积）、诊断日志导出。
- 状态面板（`StatusModal`）保留连接/在线详情与延迟链路；玩家端显示已加载资源体积，GM 端显示缓存的房间全资源体积。
- 弹窗统一 `modal-backdrop` + `modal-card` 结构，支持 `Escape` 关闭；新样式类添加在 `web/src/styles.css` 末尾并保持深色侧栏配色。
