# 服务器能力探测接口 `/api/caniuse`

> 客户端（含 iOS）用它判断服务器是否支持某个功能/接口。辅助接口，与版本号无关。

## 为什么需要它

只靠 `GET /api/version` 的版本号判断「某功能是否可用」不够可靠：接口可能被移植、回退，或用不同分支按需编译；版本号相同不代表能力相同。因此提供显式的能力查询。

## 请求

```
GET /api/caniuse?apiName=waveform
GET /api/caniuse?apiName=waveform&apiName=loudnorm_version_2     # 重复传参
GET /api/caniuse?apiName=waveform,loudnorm_version_2             # 逗号分隔
```

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `apiName` | 是 | 一个或多个能力名。可重复传参或逗号分隔；大小写不敏感。 |

## 响应

| 状态码 | body |
| --- | --- |
| 200 | `{"results":[{"apiName":"waveform","supported":true},{"apiName":"foo","supported":false}]}` |
| 400 | 一个都没传 / 全为空 / 参数校验失败 |

规则：

- 按**首次出现顺序**去重（大小写不敏感），回显客户端传入的原始写法；
- 不认识的能力返回 `supported:false`（不是错误）；
- 只读查询，无副作用。

## 当前支持的能力

**能力清单与含义以代码为准**：见 `src/routes/caniuse.ts` 的 `SUPPORTED_CAPABILITIES`。每个能力在该文件中都带有注释，写明它的含义、相关接口/实现位置（若有专门文档也会点名）。

新增能力时，在 `SUPPORTED_CAPABILITIES` 里加名字，并在同文件用注释写清含义与对应实现，确保接口确实可用。本文档只描述框架与用法，不再逐条罗列能力，避免和代码注释重复、过期。

### 示例：扫描日志增量 (`scan_log_delta`)

`scan_log_delta` 表示服务器通过 Socket.IO 下发的扫描事件是**增量**而不是全量快照：

- `SCAN_MAIN_LOGS` / `SCAN_RESULTS` / `SCAN_FAILED_TASKS` 携带单条 `[entry]` 且带 `append: true`；
- `SCAN_TASKS` 新增/更新为 `{ tasks: [task], append: true }`，删除为 `{ tasks: [], removed: [rjcode] }`；
- `SCAN_INIT_STATE` 仍会回放一份有上限的快照（mainLogs/results 各 1000、failedTasks 200、单任务日志 100）。

客户端探测到 `supported === true` 时按 `append` / `removed` 追加/删除；为 `false` 时按旧行为把 `SCAN_*` 数组当成全量快照替换。服务端实现见 `src/filesystem/scannerLogger.ts` 与 `src/filesystem/workScanQueue.ts`，前端参考 kikoeru-quasar 的 `Scanner.vue`（同时兼容两种语义）。

### 示例：播放列表 (`playlists`)

`playlists` 表示服务器提供作品级私有播放列表：

- `GET/POST /api/playlists`、`GET/PUT/DELETE /api/playlists/:id`；
- 成员：`POST /api/playlists/:id/works`、`DELETE /api/playlists/:id/works/:workId`、`PUT /api/playlists/:id/works/order`；
- 自定义封面：`GET/POST/DELETE /api/playlists/:id/cover`（4:3、JPEG/PNG/WebP、≤5MB）。

列表只保存作品引用，不保存 track，也不提供列表级播放/自动连播。客户端探测到 `true` 时显示「我的收藏 → 播放列表」tab 与作品页入口；`false` 时隐藏这些入口。实现见 `src/routes/playlists.ts`、`src/database/playlistStore.ts`、`src/filesystem/playlistCover.ts`。

## 客户端用法建议

- 在真正调用某能力对应的接口前探测一次，可一次批量传多个能力名。
- `supported === true` 才走对应接口；为 `false` 时降级到兼容路径（旧接口、阻塞式调用，或干脆不展示该功能）。
- 能力会随服务器版本增删，客户端以运行时响应为准，不要照抄某个时间点的能力列表。
