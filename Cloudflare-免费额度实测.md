# Cloudflare 免费额度实测

- 关联方案：`跑团会话台-整体技术方案.md`
- 探针代码：`cloudflare-probe/`（Worker + DO + R2 与压测脚本）
- 正式部署：`https://room.subrecovery.top`（Worker `cueboard-room`，DO 使用 SQLite 后端，R2 桶 `cueboard-assets`）

## 结论

免费额度可行。1 GM + 5 玩家的房间可以稳定运行在 0 元成本内，但需满足前提：

1. 必须绑定自定义域名。`*.workers.dev` 的 WebSocket 握手在大陆网络下会被持续丢弃，普通 HTTP 正常；换自定义域后立即可用。
2. R2 需要先启用“R2 Paid”订阅（价格 0，仅超出免费额度计费）。

## 实测数据（1 GM + 5 玩家，6 并发连接）

| 项目 | 结果 |
| --- | --- |
| 广播到达 | 100/100 |
| 端到端延迟 | p50 333ms / p95 506ms / max 660ms（跨境链路） |
| 900KB 单条消息 | 真实环境可接受 |
| R2 200KB | 上传 366ms / 下载 699ms / 内容一致 |
| DO 入站 | 32 条（20 发布 + 6 加入 + 6 骰点） |

## 账号与网络事实

- 账号未开通 Workers Paid，DO 仍正常创建与广播，SQLite 后端可用（需配置 `new_sqlite_classes`）。
- R2 订阅为 `r2_paid`，价格 0，状态已开通。
- 同域名普通 GET 稳定返回 200；带 `Upgrade: websocket` 的 `*.workers.dev` 请求超时或 TCP 失败，绑定自定义域后 WebSocket 正常。

## 额度换算（单场 4 小时、6 人）

- DO 请求约 7,200 次/场（心跳 30 秒时其中约 2,880 次），免费上限 100,000 次/天，余量充足。
- 素材按 1,000 张、每张 200KB 估算约 200MB，远低于 R2 10GB。
- 延迟预算：p95 506ms 加 250ms 去抖约 0.75 秒，满足 1 秒内可见；去抖不宜再放大。

## 当前约束与配置

- 消息上限：全量快照 900KB，增量 256KB；心跳 30 秒。
- 部署必须绑定自有域名，`workers.dev` 只用于临时调试。
- 数据保留：R2 `cueboard-assets` 未设置自动过期（仅保留默认未完成分片 7 天中止规则）；房间状态、白板场景、BGM 与素材长期保留。
- 需要长期保留的数据：DO 房间状态（剧情/图层/角色/线索/备注/骰点等）与 R2 对象，不再依赖过期规则。
- 当前部署命令：在 `server/` 执行 `npm run deploy`，`wrangler.jsonc` 的 assets 指向 `../web/dist`，同时发布 Worker 与前端静态资源。
- TURN 使用 Cloudflare Realtime TURN，凭证通过 Worker 环境变量 `TURN_KEY_ID`、`TURN_KEY_API_TOKEN` 下发，失败时回退 STUN。

## 待观察项

- 单帧 1MiB 精确边界。
- 连续 4 小时以上运行与 DO 休眠/唤醒。
- 移动网络与不同运营商下的连通性。
