# Kikoeta 歌词回写改造方案（适配最新源码）

> 背景：上游 `Number178/kikoeru-express` 在 PR #136 的评审中要求「按最新源码重做、补单测与 changelog」，
> 并指出回写文件应复用现成的文件编辑接口。本文记录这次改造的目标、取舍与接口约定。

## 1. 背景与目标

- Kikoeta（音声播放器）在客户端完成 AI 歌词翻译后，希望把歌词直接写回音轨同目录，避免用户手动搬运文件。
- 旧 PR 基于两年前的 JS 源码实现了独立的 `PUT /api/media/kikoeta-lyrics/:id` 专用接口。
- 最新源码已重构为 TypeScript（`src/`）、媒体库抽象（本地 / OpenList 远程只读）和通用文件管理（`/api/files/:id/*`），
  上游希望**不再新增写文件接口**，而是扩展已有歌词保存接口 `POST /api/media/save-lrc/:id`。

目标：

1. 回写走 `save-lrc`，不新增路由（`test/contract/routes.manifest.json` 不变）。
2. 默认关闭；管理员在后台显式开启，可选「仅账号验证」或「账号 + 16 位密钥」。站点未开启用户验证时没有账号可校验，强制使用 16 位密钥验证。
3. 只允许写作品根目录的 `kikoeta.lrc/<源文件名>.kikoeta.lrc`，独占创建、不改写现有歌词；写入后只把作品标记为回传歌词，不改动 AI / 本地字幕标签。
4. 已有 vtt 保存行为保持兼容。

## 2. 方案取舍

| 方案 | 结论 | 原因 |
| --- | --- | --- |
| 新增专用回写接口（旧 PR） | 放弃 | 上游明确要求复用现成文件编辑能力；新增接口还要重复实现路径校验、本地库判定、错误映射 |
| 复用 `POST /api/files/:id/upload` | 放弃 | multipart 上传无法表达「音轨同名」语义，冲突时会自动改名，且失败原因难以映射成稳定错误码 |
| 扩展 `POST /api/media/save-lrc/:id` | 采用 | 已经是「把歌词写进作品目录」的唯一入口，路径/本地库校验现成；只需补原始文本写入与回写规则 |

## 3. 接口约定

`POST /api/media/save-lrc/:id`（请求体 JSON）：

| 字段 | 说明 |
| --- | --- |
| `writePath` | 作品内相对路径；`normalizeWorkRelPath` 统一校验（拒绝绝对路径、`..`、控制字符） |
| `lrc` | 编辑页的歌词行数组，仅在 `.vtt` 时使用，由后端序列化为 WebVTT |
| `content` | 原始歌词文本（UTF-8），`.lrc` / `.kikoeta.lrc` 必填 |

行为矩阵：

| `writePath` 后缀 | 行为 |
| --- | --- |
| `.vtt` | 沿用原逻辑：`lrc` 行数组 → WebVTT，覆盖写入 |
| `.lrc` | `content` 原样写入，覆盖写入 |
| `kikoeta.lrc/<源文件名>.kikoeta.lrc` | 回写：校验开关/密钥 → 自动创建 `kikoeta.lrc` 文件夹 → 临时文件 + `link()` 独占发布 → 只标记回传歌词 |

回写错误码（响应体 `{ code }`）：

| HTTP | code | 场景 |
| --- | --- | --- |
| 404 | `writeback_disabled` | 后台未开启回写 |
| 401 | `login_required` | 站点开启鉴权但未登录 |
| 403 | `role_forbidden` | 登录用户不是 `user` / `administrator` |
| 503 | `writeback_unconfigured` | 要求密钥但后台没设密钥 |
| 403 | `key_invalid` | `X-Kikoeru-Writeback-Key` 不匹配 |
| 409 | `lyrics_conflict` | 同名歌词已存在且内容不同 |
| 404 | `source_unavailable` | 作品目录不存在，或 `kikoeta.lrc` 位置被普通文件占用 |
| 503 | `directory_unwritable` | 目录只读、磁盘满等 |
| 400 | `invalid_request` | 路径非法 / 缺 `content` / 文件名超长 |
| 413 | — | 正文超过全局 5MB body 限制（`entity.too.large`，统一返回纯文本错误对象） |

幂等：同名歌词内容完全相同时返回 200 + `{ result: true, unchanged: true }`，客户端可安全重试。

`kikoeta.lrc` 是回写保留目录：任何首段为 `kikoeta.lrc`、或以 `.kikoeta.lrc` 结尾但不符合上述路径规则的请求一律返回 400，避免被普通 `.lrc` 保存分支接受而绕过开关/密钥校验。

鉴权规则（`checkWritebackAccess`）：

| 站点用户验证 | 回写验证方式 | 要求 |
| --- | --- | --- |
| 未开启 | 强制密钥 | 必须配置密钥且请求携带正确 `X-Kikoeru-Writeback-Key`；未配置 503，缺失/错误 403。不存在「无需验证」的分支。 |
| 开启 | `account` | 登录账号属于 `user` / `administrator`。 |
| 开启 | `account_and_key` | 账号与密钥必须同时满足；只带密钥未登录返回 401。 |

## 4. 配置与能力探测

`config.json` 新增（由后台写入，不存明文密钥）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `kikoetaWritebackEnabled` | `false` | 是否允许外部客户端回写 |
| `kikoetaWritebackAuth` | `'account'` | `account`＝仅账号；`account_and_key`＝账号 + 密钥；站点未开启用户验证时服务端固定按 `account_and_key` 保存并生效 |
| `kikoetaWritebackKeyHash` | `''` | 密钥的 sha256（hex），后台只回 `hasKey` |

管理接口：

- `GET /api/config/admin` 返回 `kikoetaWriteback: { enabled, hasKey, authMode }`，并从 `config` 中剔除三个字段；站点未开启用户验证时 `authMode` 固定回 `account_and_key`；
- `PUT /api/config/admin` 接受 `kikoetaWriteback: { enabled, authMode, key? }`；`key` 留空表示沿用旧密钥；
  站点未开启用户验证时强制按 `account_and_key` 保存，开启回写但没有任何密钥返回 400；
  站点开启鉴权且选择 `account_and_key` 时同样必须已有密钥。

客户端探测：`GET /api/config/shared` 的 `sharedConfig.kikoetaWriteback` 返回
`{ enabled, authentication: 'key' | 'account' | 'account_and_key' }`：站点未开鉴权时恒为 `key`（只校验密钥），
不额外占用接口；`none` 仅用于兼容未升级的旧服务端。

## 5. 歌词状态与识别

- `t_work.lyric_status` 由固定标签位组成：`ai`、`local`、`writeback`，按 `ai_local_writeback` 顺序用下划线连接；更新单个标签位时保留其它位。
- 「回传歌词」标签（`writeback`）由作品根目录下是否存在 `kikoeta.lrc` 文件夹推导；扫描时与本地字幕一起用 `updateWorkScanLyricStatus` 一次性更新，避免先后写入互相覆盖。
- 回写成功后只标记 `writeback`（`updateWorkWritebackLyricStatus`），不改动 `ai` / `local`；AI 标签仍只由翻译任务维护。
- `isContainLyric` 不再把 `.kikoeta.lrc` 算作本地字幕，避免回写歌词把作品误标为「有本地字幕」。
- `lyricMatchName` 先剥离 `.kikoeta.lrc` 再匹配音轨名，播放器（`query-lrc` / `check-lrc`）能自动选中回写歌词。

## 6. 测试与覆盖

- `test/unit/kikoetaWriteback.test.ts`：密钥格式/hash/比较、开关与鉴权矩阵（含未开启用户验证时强制密钥、要求密钥时只有密钥没有账号返回 401）、能力探测返回 `key`。
- `test/unit/kikoetaLyrics.test.ts`：路径规则（`kikoeta.lrc/<源文件名>.kikoeta.lrc`）、写入/幂等/冲突/同名目录/内容字节保真（BOM/CRLF/NUL/emoji）/符号链接逃逸/临时文件清理失败、`isContainLyric` 忽略回写文件、`isContainWritebackLyric` 识别文件夹。
- `test/routes/media-writeback.test.ts`：未开鉴权站点下强制密钥（未配置 503、缺失/错误 403、正确 200）、404/400/409/413 全链路、保留目录旁路拦截、并发写入、`.vtt`、`.lrc` 兼容。
- `test/routes/media-writeback-auth.test.ts`：401、账号验证、账号+密钥（503/403/200）、后台密钥必填校验。
- `test/routes/config-writeback.test.ts`：后台状态返回不泄露 hash、非法提交回滚、密钥只存 hash。
- `test/unit/dbMetadata.test.ts`：`updateWorkWritebackLyricStatus` / `updateWorkScanLyricStatus` 的标签位组合与保留。
- 覆盖率（`node --test --experimental-test-coverage` 限定本轮改动文件）：`src/auth/kikoetaWriteback.ts` 行/分支/函数均 100%；`src/filesystem/kikoetaLyrics.ts` 行 100%、函数 100%、分支 91.7%（未覆盖的只剩 `stat` 非 ENOENT 异常重抛等平台分支）。

## 7. 前端（另开 PR）

管理后台的「保存到音轨目录 / 密钥验证」开关由 `kikoeru-quasar` 单独提交（另一个仓库），
后端只提供上表中的状态与配置字段，不依赖前端补丁文件。

## 8. 未纳入本次改动

- 不做远程媒体库回写（`requireLocalRoot` 直接 501，与现有 `save-lrc` 一致）。
- 不提供逐作品的回写开关，只保留站点级开关。
- 不改 `t_translate_task` 流程：回写歌词与本地翻译任务相互独立。
