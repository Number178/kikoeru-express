# Kikoeta 歌词回写改造方案（基于作品文件接口）

> 背景：上游 `Number178/kikoeru-express` 在 PR #140 的评审中明确指出：
> 1. `POST /api/media/save-lrc/:id` 是旧时期没有文件接口时的妥协，不再扩展它，也不新增专用回写接口，直接复用现有 `/api/files/:id/*`。
> 2. 写入位置必须由用户决定，不再强制写入固定子目录 `kikoeta.lrc/` 或 `.kikoeta.lrc` 后缀；外部客户端可提供默认路径，但用户必须能自行修改。
> 3. 写回的歌词就是普通本地歌词文件，不再新增 `writeback` 歌词类型，也不改动 `db.ts` 扩展状态位。
> 4. 不再专门为歌词回写新增配置项、16 位密钥及独立鉴权逻辑；如收紧权限，统一加在 `/api/files/:id/*` 上。

## 1. 服务端改动范围

服务端不新增路由、不修改 `save-lrc` / `config` / `db.ts` / `lyric_status`，仅在现有作品文件管理接口 `/api/files/:id/*` 上做两项通用增强：

1. **上传冲突策略（`POST /api/files/:id/upload`）**：
   - 增加可选表单字段 `onConflict`：`rename`（默认，保持旧行为）/ `overwrite`（覆盖同名普通文件，拒绝覆盖目录与符号链接）/ `error`（同名时记入 `errors`，不修改原文件）。
   - 非法值返回 HTTP 400。
   - 上传成功后仍沿用 `finalizeChange` 自动重扫 `memo.isContainLyric`、`t_work.lyric_status`（`local`）与 `t_track`，客户端无需额外触发扫描。
2. **文件写接口用户级权限开关（`t_user.allow_file_write`、`src/routes/credentials.ts`、`src/routes/workFiles.ts`）**：
   - 未开启 `config.auth` 时不做任何写入校验，全部写接口默认放行。
   - 开启 `config.auth` 时按每个用户的 `t_user.allow_file_write` 开关实时校验：`administrator` 用户默认允许（可自行关闭），其他用户（`user` / `guest`）默认拒绝（可通过 `PUT /api/credentials/user/file-write` 自行开关，`admin` 也可修改任意用户）。
   - `GET /api/auth/me` 与 `GET /api/credentials/users` 暴露 `allowFileWrite` 字段；`POST /api/credentials/user` 支持可选 `allowFileWrite`；`GET /api/files/:id/tree` 返回的 `writable` 同时反映本地可写与当前用户写入开关。
   - `requireWorkFileWritePermission` 置于 `uploadMiddleware` 之前，避免未授权请求先落盘临时文件；只读接口（`download`、`content`）保持不变。

## 2. 外部客户端（Kikoeta）接入约定

1. **能力探测**：请求 `GET /api/caniuse?apiName=work_files` 确认 `supported: true`；再请求 `GET /api/files/:id/tree` 检查 `writable: true`（远程只读库直接跳过或提示）。
2. **路径由用户决定**：在客户端展示目标作品的目录树，允许用户自行选择写入目录与文件名（可预填默认位置如音轨所在目录 + `<音轨名>.lrc`，但必须可改）。
3. **写入文件**：目标子目录不存在时先调用 `POST /api/files/:id/mkdir`，再调用 `POST /api/files/:id/upload` 上传普通 `.lrc` 文件，按用户意图选择 `onConflict`（`rename` / `overwrite` / `error`）。
4. **状态同步**：`upload` 响应返回时服务端已完成 `memo`、`lyric_status=local` 与 `t_track` 对账，普通 `.lrc` 可立即被 `query-lrc` / `check-lrc` 匹配。

## 3. 回退与清理内容

- 删除旧回写专用文件：`src/auth/kikoetaWriteback.ts`、`src/filesystem/kikoetaLyrics.ts` 及对应 5 个测试文件。
- 还原 `src/app.ts`、`src/config.ts`、`src/routes/config.ts`、`src/routes/media.ts`、`src/database/db.ts`、`src/database/schema.ts`、`src/routes/metadata.ts`、`src/filesystem/utils.ts`、`src/filesystem/workScanQueue.ts`、`test/routes/media-lyric.test.ts`、`test/unit/dbMetadata.test.ts` 与 `.ai/knownledge/服务器总体架构.md` 至基线 `3e524e4`。
- `kikoeru-quasar` 同步撤回设置页「Kikoeta 歌词回写」配置卡片与「回传歌词」标签筛选。

## 4. 测试覆盖

- `test/routes/workFiles.test.ts`：
  - 上传普通 `.lrc` 后自动更新 `memo.isContainLyric = true`、`lyric_status = 'local'`、`t_track` 并可被 `GET /api/media/query-lrc/:id/:seq` 匹配；
  - `onConflict` 的 `rename` / `error` / `overwrite`（含同名目录拒绝覆盖）与非法值 400 校验。
- `test/routes/workFiles-auth.test.ts`：
  - 开启 `auth: true` 时，`admin` 默认 `allowFileWrite: true` 可写，关闭后立即返回 403 且 `tree.writable=false`；`user`/`guest` 默认关闭、可读，自行开启后可写、关闭后被拒，非 `admin` 改他人返回 403；覆盖 `users` 列表、创建参数校验与不存在用户 404。
- `test/routes/workFiles.test.ts`：
  - 额外覆盖 `auth: false` 时即使 `admin.allow_file_write` 为 `false`，写接口仍全部放行。
