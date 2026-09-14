# rootFolder 能力升级改造方案（接入 OpenList 远程媒体库）

> 状态：**待审核（v4）** — 本文档仅为方案与清单，**未改动任何代码**
> 分析基线：kikoeru-express v0.6.15，commit `7767f9f`
> 协同仓库：`kikoeru-quasar`（前端一并改造，见 §6.12）
> 联调实例：`http://<openlist-host>:5244`（<username>/<password>）—— **P0 探针已全部跑完**，结论见 §1.2

---

## 1. 背景与目标

当前 `config.json` 的 `rootFolders` 是一组 `{ name, path }`，`path` 必须为本机绝对路径。目标：让**一个 rootFolder 可以是一套远程文件系统**（首期适配 OpenList，API 与 AList 兼容）。

```json
"rootFolders": [
  { "name": "main",    "type": "local",    "path": "/Users/xxx/VoiceWork" },
  { "name": "remote1", "type": "openlist", "url": "http://<openlist-host>:5244",
    "username": "<username>", "password": "<password>", "basePath": "/baidupan" }
]
```

两个诉求：

1. **抽象 rootFolder 相关的文件系统操作**，为 OpenList（及后续 S3/WebDAV/SMB 等）预留适配位；
2. **盘点所有经由 rootFolder 触达本地文件对象的代码**，给出逐处改动清单。

### 1.1 范围约束（已确认）

| # | 约束 | 影响 |
| --- | --- | --- |
| S1 | **远程库只读**：不做新建/移动/删除/上传。**唯一写操作是 CC 自定义作品的文件夹改名，且为强制步骤** | provider 只需实现 `rename` 一个写接口 |
| S2 | **同步（syncer）不在范围内**，只增加「目标必须是本地库」的校验 | `syncer.ts` 仅 1 处改动 |
| S3 | **filemanager 是死代码 → 直接删除**（见 §2.3） | 少改一个模块 |
| S4 | **远程库不支持文件监听**，必须手动扫描入库 | `fileWatcher.ts` 主逻辑不动，仅加「跳过非 local」判断 |
| S5 | **播放/下载走 302 重定向**，kikoeru 不做代理流 | 不需要实现 Range 代理 |
| S6 | **ffprobe/ffmpeg 直接分析远程 URL**，不落本地缓存 | 设计中的 `materialize()` 整个删除 |
| S7 | **转码保留**（客户端强依赖）；**LUFS 对远程库关闭** | 转码输入改为 URL，输出仍在本地缓存目录 |
| S8 | **凭据明文存 `config.json`**，不做环境变量引用之类的间接层 | 只做接口脱敏 |
| S9 | **多库混合必须支持**（本地库与远程库并存） | 首版即支持 |
| S10 | **配置尽量简单**：不引入 `enabled`/`readonly`，默认全部启用 | 只保留 `name` + `type` |
| S11 | **CC 改名失败 → 回滚不入库**（不得以原名入库） | 否则所有 CC 作品都叫 `CC000000`，必然冲突 |
| S12 | **远程库的能力降级要在 UI 上给出提示文案** | **能加提示的地方都加上**：媒体库列表页、扫描页、同步页、作品详情页、播放器 |
| S13 | **签名直链缓存默认 1 小时，且可由用户在 rootFolder 中配置** | provider 需要按 relPath 做 TTL 缓存 |
| S14 | **每次扫描远程库都要弹出确认提示**（不是仅首次） | 前端扫描按钮需要先弹确认框 |
| S15 | **Unicode 统一对外 NFC** | provider 边界统一规范化（§8.2） |

### 1.2 P0 探针实测结论（全部已验证）

联调实例 `http://<openlist-host>:5244` 的 `/baidupan` 下已放入两个测试作品 `RJ01585738`、`RJ01684037`（共 5 个 mp3，26–70 MB）。

#### (a) ffprobe 直连 OpenList URL：代价近乎为零 ✅✅

对真实远程文件（经本地计数代理转发到 OpenList 的签名直链，OpenList 再 302 到百度 CDN）：

| 文件 | 大小 | ffprobe 拉取字节 | **占比** | 耗时 | 解析时长 |
| --- | --- | --- | --- | --- | --- |
| `1-1.命の灯…前半.mp3` | 51,638,964（49 MB） | **64,986（63 KB）** | **0.126%** | 874 ms | 1290.95 s |
| `1-2.命の灯…後半.mp3` | 70,722,981（67 MB） | **71,786（70 KB）** | **0.101%** | 1916 ms | 1768.05 s |

> 50–70 MB 的文件，**只拉 60–70 KB** 就拿到准确时长（mp3 头部含 Xing/Info 帧）。直连（不经代理）更快：26 MB 的文件 575 ms。

结论：

1. **远程库保留「音频时长 memo」，完全不需要下载或本地缓存** → `materialize()` 接口取消；
2. ffprobe 用 `Range: bytes=0-` 开区间请求，读满 `probesize`（约 5 MB）后**主动断开**；
3. 因此「302 而不是自建代理流」是正确选择——自建代理很难做到客户端断开就掐断上游（若做不到，49 MB 就会真传 49 MB）。

#### (b) 302 的目标必须是签名直链，不能用 token ✅

| 尝试 | 结果 |
| --- | --- |
| `GET /d/<path>` + `Authorization: <token>` 头 | **401 "expire missing"** ❌ |
| `GET /d/<path>?token=<token>` | **401** ❌ |
| `GET /api/fs/get` → `data.raw_url`（形如 `/p/<path>?sign=…`，**无需任何鉴权头**） | **206 Partial Content** ✅ |

签名直链的实测响应头：

```
HTTP/1.1 206 Partial Content
Accept-Ranges: bytes
Content-Range: bytes 0-1023/26865866
Content-Type: audio/mpeg
Content-Disposition: attachment; filename="..."
Server: JSP3/2.0.14          <- 已 302 到百度 CDN
Ohc-Cache-Hit: yangzcmcache54
Cache-Control: max-age=259200
```

→ **`resolveMedia()` 与 `resolveSource()` 都使用 `/api/fs/get` 返回的 `raw_url`**；该 URL 自带 sign、不需要 token，因此**不会把 48 小时有效的 JWT 泄漏到浏览器历史/反代日志**里。

#### (c) 重命名（CC 作品必需）在百度网盘驱动上可用 ✅

实测完整往返：

| 步骤 | 请求 | 结果 |
| --- | --- | --- |
| 不存在的路径 | `POST /api/fs/rename {"path":"/baidupan/NOT_EXIST_XYZ","name":"foo"}` | `500 "failed to get src object: object not found"` |
| 真改名 | `{"path":"/baidupan/RJ01585738","name":"RJ01585738_rt"}` | **200 success**，列表确认为 `RJ01585738_rt` |
| 改回 | `{"path":"/baidupan/RJ01585738_rt","name":"RJ01585738"}` | **200 success**，列表恢复为 `RJ01585738` |

→ CC 作品「`CC000000` → `CC<分配到的id>`」的改名流程**可落地**（S11 的前提成立）。

#### (d) 其他接口事实

| 项 | 实测结果 |
| --- | --- |
| 登录 | `POST /api/auth/login` `{"username","password"}` → `data.token` |
| 鉴权头 | `Authorization: <原始token>`（**无 `Bearer` 前缀**） |
| token 有效期 | payload `exp - nbf = 172800` 秒 = **48 小时** → 必须做过期重登 |
| 访客 | 该实例**关闭访客**（`Guest user is disabled, login please`），所有 API 都要 token |
| 列目录 | `POST /api/fs/list` → `data.content[]`：name / size / is_dir / modified / created / sign / thumb / type |
| 取元数据 | `POST /api/fs/get` → 含 `raw_url / sign / provider`（实测 `provider: BaiduNetdisk`） |
| 搜索接口 | 该驱动**不支持**：`{"code":404,"message":"search not available"}` → 扫描不能依赖服务端搜索 |
| `modified` 格式 | ISO8601（`2026-09-12T17:18:33Z`），可直接 `Date.parse` |

#### (e) ⚠️ 远程文件名是 **NFD 分解形式**（新发现的真实问题）

远程列出的文件名中，`ぎ` 是 `U+304D + U+3099`（分解），而不是预组合的 `U+304E`：

```
listed == NFC ?  False
listed == NFD ?  True
AS-LISTED -> FOUND
NFC       -> null data     <- 用 NFC 拼路径查不到！
NFD       -> FOUND
```

同时实测本地测试数据（macOS）**没有任何分解型文件名**（全部 NFC）。

→ **同一个作品，本地库给 NFC、远程库给 NFD**，字节不同。这会波及 track 排序 → hash 漂移、memo key 失配、前端字符串比较。**必须处理**，方案见 §8.2。

---

## 2. 现状盘点

### 2.1 rootFolder 的现有语义

| 环节 | 现状 |
| --- | --- |
| 定义 | `src/config.ts:21-24` `interface RootFolder { name: string; path: string }` |
| 持久化 | `t_work.root_folder` 只存**别名**（`src/database/schema.ts:18`），不存路径 |
| 寻址公式 | 作品路径 = `config.rootFolders[name === work.root_folder].path` + `work.dir` |
| 反向查找 | 全项目 **24 处** 重复书写同一段 `config.rootFolders.find(rf => rf.name === work.root_folder)` |
| 唯一收口函数 | 仅 `src/filesystem/utils.ts:470 getWorkActualPath()`，且只被 `fileWatcher.ts` 使用 |

**结论**：寻址逻辑高度重复且散落在路由层，是本次改造最大的结构性问题。

### 2.2 rootFolder 相关访问点统计（138 处）

| 文件 | 出现次数 | 本次是否改动 |
| --- | --- | --- |
| `src/routes/media.ts` | 36 | 🔴 必改 |
| `src/filesystem/fileWatcher.ts` | 28 | 🟡 主逻辑不动，仅加跳过判断（S4） |
| `src/routes/metadata.ts` | 18 | 🔴 必改 |
| `src/filesystem/scannerModules.ts` | 17 | 🔴 必改 |
| `src/filesystem/utils.ts` | 16 | 🔴 必改 |
| `src/routes/syncer.ts` | 8 | 🟡 仅加校验（S2） |
| `src/routes/translate.ts` | 7 | 🟡 小改 |
| `src/routes/filemanager.ts` | 4 | ❌ 整个文件删除（S3） |
| `src/config.ts` | 2 | 🔴 必改 |
| `src/database/db.ts` | 2 | 🟢 不改（只写别名） |

> **本次实际需要改动的引用约 98 处**（剔除 fileWatcher 的 28 处与 filemanager 的 4 处）。

### 2.3 死代码发现：`src/routes/filemanager.ts` 应当删除

| 检查项 | 结果 |
| --- | --- |
| `kikoeru-quasar`（前端） | 全仓库搜索 `filemanager`：**0 处命中** |
| `kiiteru` / `kikoeru-whisper` / `kikoeru-whisper-worker` / `kikoeru-meta` | 全部 **0 处命中** |
| 单元测试 | 仓库无 `test/` 目录，无任何测试引用 |
| 脚本 / 文档 | 仅 `.ai/knownledge/服务器总体架构.md` 的架构表提及 |
| 代码内引用 | 仅 `src/routes/index.ts:13,37`（import + 挂载） |
| 引入时间与来源 | commit `8693ccc`（2026-03-28）**「feat: ai相关的临时修改」** —— 从提交信息即可看出是临时产物 |

**处置（S3）**：删除 `src/routes/filemanager.ts`；删除 `src/routes/index.ts:13` 的 import 与 `:37` 的挂载；同步更新架构文档。

### 2.4 `performCleanup` 的位置（需要独立出来）

现状：`performScan()`（`scannerModules.ts:679-704`）每次全量扫描**无条件**调用 `tryCleanupStage()`（L570-583）→ `performCleanup()`（L517-543），对库中**每一个**作品执行一次 `fs.existsSync(path.join(rootFolder.path, work.dir))`。

问题：

- 每次扫描固定开销 = 作品数 × 一次 stat；
- 远程库上会变成 **作品数 × 一次 HTTP 请求**，纯浪费；
- 网络抖动会把查询失败误判为「作品已删除」，导致**批量误删用户数据**（§8.1）。

参照「扫描缺失封面」（`PERFORM_COVER_SCAN`）的做法，改成**独立的手动按钮**（§6.5/§6.6）。

---

## 3. 关键设计决策

| # | 决策点 | 结论 |
| --- | --- | --- |
| D1 | 抽象粒度 | 新增 `FileSystemProvider` 接口 + `localProvider` / `openlistProvider`，统一收口所有 rootFolder 访问 |
| D2 | 寻址表达 | 引入 `WorkLocation { provider, rootFolderName, workRelPath }`，**全面废弃** `path.join(rootFolder.path, work.dir)` |
| D3 | 路径分隔符 | 媒体库内部一律 **POSIX 相对路径**，provider 负责与本地/远程互转 |
| D4 | 远程音频分析 | **ffprobe 直接吃 URL**（实测 60–70 KB 拿到时长）；**取消** `materialize()`；**保留**远程 memo 时长 |
| D5 | 播放/下载出口 | **302 到 `/api/fs/get` 返回的签名 `raw_url`**（§1.2b）；本地维持 `res.sendFile`/`res.download`。不做代理流 |
| D6 | offloadMedia | 远程库的 302 目标 = OpenList 签名直链（不再拼 `/media/stream/<库名>/…` 虚拟目录） |
| D7 | 文件监听 | **远程库不监听**；`fileWatcher.ts` 主逻辑不动，仅加「跳过非 local」判断 |
| D8 | 数据库 | **不改表结构**，`t_work.root_folder` 继续存别名 |
| D9 | 凭据 | **明文存 `config.json`**，不做环境变量间接层；仅接口响应脱敏 |
| D10 | 远程库写能力 | 仅 `rename` 一个写接口，**用途唯一**：CC 作品改名 |
| D11 | CC 改名失败 | **不插入任何元素**：改名是入库前的强制步骤，失败则整个作品跳过（不写元数据、不建任务、不下载封面），日志标记 failed（S11） |
| D12 | 接口分层 | 单接口 + `writable` 标志 + `getLocalPath()` 返回 `null` 表示远程；写型功能统一经 `requireLocalRoot()` 守卫 |
| D13 | 清理时机 | `performCleanup` **摘出扫描流程**，改为独立子进程 + 前端手动按钮 |
| D14 | 远程库降级提示 | LUFS 关闭、`/save-lrc`/GBK 修复/`deleteFiles`/syncer 不可用 → 后端明确报错 **+ 前端所有相关位置都加提示**（S12，见 §6.12） |
| D15 | Unicode 规范化 | **已确定：对外统一 NFC**（`FsEntry.name` / `relPath` / 排序 / memo key 全部 NFC），provider 内部保留「NFC 名 → OpenList 原始名」映射用于回拼 API 路径（§8.2） |
| D16 | 直链缓存 | `raw_url` 按 `<rootFolder>:<relPath>` 做 TTL 缓存，**默认 3600000 ms（1 小时）**，可由 `rootFolder.rawUrlCacheTtlMs` 覆盖（S13） |
| D17 | 扫描确认 | 只要配置中存在 openlist 库，前端**每次**点扫描都先弹确认框（提示慢/耗网盘配额），确认后才发 `PERFORM_SCAN`（S14） |

---

## 4. 抽象层设计

新增目录 `src/filesystem/backend/`：

```
src/filesystem/backend/
├── types.ts             # FsEntry / FsStat / MediaTarget / FileSystemProvider
├── errors.ts            # UnsupportedOnRemoteError / RemoteAuthError / RootFolderNotFoundError
├── registry.ts          # initProviders / getProvider / listProviders / resolveWork / requireLocalRoot
├── localProvider.ts     # 现有 fs 行为的封装
└── openlistProvider.ts  # OpenList 适配（只读 + rename）
```

### 4.1 核心接口

```ts
export type RootFolderKind = 'local' | 'openlist';

export interface FsEntry {
  name: string;      // 文件名（不含路径），已规范化为 NFC
  relPath: string;   // 相对媒体库根，POSIX，无前导 '/'
  isDir: boolean;
  size: number;
  mtimeMs: number;
}

export interface FsStat { isDir: boolean; size: number; mtimeMs: number; }

export type MediaTarget =
  | { type: 'local'; path: string }      // 本地库：res.sendFile / res.download
  | { type: 'redirect'; url: string };   // 远程库：res.redirect(302) 到签名直链

export interface FileSystemProvider {
  readonly kind: RootFolderKind;
  readonly name: string;                 // rootFolder 别名，全局唯一
  readonly writable: boolean;            // local = true；openlist = false

  init(): Promise<void>;                 // 本地校验路径 / 远程登录，幂等
  dispose(): Promise<void>;

  stat(relPath: string): Promise<FsStat | null>;   // 不存在返回 null
  exists(relPath: string): Promise<boolean>;
  list(relPath: string): Promise<FsEntry[]>;       // 单层，已按「文件夹在前 + 自然序」归一化
  listRecursive(relPath?: string): AsyncIterable<FsEntry>;  // 内含 excludeFolderGlobs 过滤

  /** 仅用于小文本文件（.lrc/.srt/.vtt/.txt），因为需要内容做字符集探测 */
  readFile(relPath: string): Promise<Buffer>;

  /** 播放/下载出口（D5/D6）：local → 本地路径；openlist → 签名直链 URL */
  resolveMedia(relPath: string, mode: 'stream' | 'download'): Promise<MediaTarget>;

  /** ffprobe / ffmpeg 的输入源（D4）：local → 绝对路径；remote → 签名直链 URL */
  resolveSource(relPath: string): Promise<string>;

  /** 唯一允许在远程库上执行的写操作（D10）：CC 作品文件夹改名 */
  rename(oldRel: string, newRel: string): Promise<void>;

  /** 必须落盘的本地专属特性用；远程库返回 null */
  getLocalPath(relPath: string): string | null;
}
```

> `relPath` 与 `FsEntry.name` 对外**一律 NFC**；provider 内部维护「NFC ↔ 磁盘原始名（NFD）」映射用于回拼 OpenList 路径（§8.2）。

### 4.2 注册表与寻址收口

```ts
// src/filesystem/backend/registry.ts
export function initProviders(): Promise<void>;   // 应用启动 & 每个 fork 子进程入口调用
export function getProvider(name: string): FileSystemProvider;
export function tryGetProvider(name: string): FileSystemProvider | null;
export function listProviders(): FileSystemProvider[];

export interface WorkLocation {
  provider: FileSystemProvider;
  rootFolderName: string;
  workRelPath: string;        // 例如 "second/RJ123456"（NFC）
  writable: boolean;          // = provider.writable
}
export function resolveWork(work: { root_folder: string; dir: string }): WorkLocation;
export function resolveTrackPath(loc: WorkLocation, track: { subtitle?: string | null; title: string }): string;

/** 写型功能守卫：远程库抛 UnsupportedOnRemoteError（HTTP 501） */
export function requireLocalRoot(loc: WorkLocation, feature: string): string;
```

### 4.3 OpenList 适配要点（全部经 §1.2 实测）

| 能力 | 接口 | 用途 |
| --- | --- | --- |
| 登录 | `POST /api/auth/login` | `init()`；token 存活 48h，遇 401 自动重登并重放一次 |
| 列目录 | `POST /api/fs/list` | `list()` / `listRecursive()` |
| 取元数据 + **签名直链** | `POST /api/fs/get` → `raw_url` | `stat()` / `exists()` / `resolveMedia()` / `resolveSource()` |
| **重命名** | `POST /api/fs/rename {path, name}` | **唯一写接口**，仅供 CC 改名（已实测可用） |

实现约束：

- **不使用 `/d/`**（该端点需要 `sign`+`expire`，token 无效），统一走 `fs/get` 的 `raw_url`；
- **签名直链缓存（D16/S13）**：`raw_url` 响应带 `Cache-Control: max-age=259200`（3 天），但实现取保守值——按 `<rootFolder>:<relPath>` 缓存，**默认 TTL 1 小时**，可由 `rootFolder.rawUrlCacheTtlMs` 覆盖；命中则免去一次 `fs/get`；缓存项失效/被 OpenList 拒绝（401/403）时自动重取一次；
- **Unicode（D15）**：`fs/list` 返回 NFD，回拼路径时**必须用列表中的原始名**，不能直接用 NFC 名去查（实测 NFC 查询返回 `data: null`）；
- **错误映射**：401 → `RemoteAuthError`（触发重登）、404 / `object not found` → `null`、429 → 退避重试、5xx → 重试，**其余一律上抛**（不得当作「不存在」，见 §8.1）；
- **并发限流**：复用现有 `limit-promise`（`config.maxParallelism`）；
- **排序一致性**：`list()` 返回前按「文件夹在前 + 自然序」归一化（§8.3）。

---

## 5. 配置模型设计（`src/config.ts`）

按 S8/S10「尽量简单做」：

```ts
interface LocalRootFolder {
  name: string;                  // 别名，t_work.root_folder 引用它
  type?: 'local';                // 缺省 = 'local'（向后兼容旧 config.json）
  path: string;                  // 本机绝对路径；可读可写
}

interface OpenListRootFolder {
  name: string;
  type: 'openlist';
  url: string;                   // 例如 http://<openlist-host>:5244
  basePath: string;              // 媒体库在 OpenList 中的根，例如 /baidupan
  username?: string;
  password?: string;             // 明文存储（D9/S8）
  requestTimeoutMs?: number;     // 缺省 15000
  rawUrlCacheTtlMs?: number;     // 签名直链缓存时长，缺省 3600000（1 小时），可由用户调整（S13/D16）
}

type RootFolder = LocalRootFolder | OpenListRootFolder;
```

明确**不引入**的字段：`enabled`（要下线就注释掉该项）、`readonly`（由 `type` 决定）、`options.enableWatcher`（远程一律不监听）、`options.enableTranscode`（转码一律保留）、`options.enableLoudnorm`（远程一律关闭，硬编码）。

**唯一新增的可调项**是 `rawUrlCacheTtlMs`（S13）——因为直链缓存时长直接影响网盘侧请求量，不同网盘/用户的容忍度不同，交给用户配置更合适。

`fixSomeConfigParameter()`（`src/config.ts:213`）追加：

- 为缺少 `type` 的项补齐 `type: 'local'`（**旧 config.json 无需改动即可启动**）；
- 校验 openlist 项的 `url`/`basePath`，非法项**跳过并告警**，不让进程崩溃；
- 对 openlist 项**不做** `path.join(genDefaultDataPath(), ...)` 归一化。

`src/routes/config.ts`：`filterConfig()`（L8-20）读取时把 `password` 替换为 `"******"`；`PUT /admin` 收到占位符时从原 config 回填真值。

---

## 6. 改造清单（逐文件 · 逐处）

> 标记：🔴 必须改 ｜ 🟡 小改 ｜ 🟢 明确不改 ｜ ❌ 删除

### 6.0 删除项（S3）

| 项 | 操作 |
| --- | --- |
| `src/routes/filemanager.ts` | ❌ 删除整个文件（402 行死代码） |
| `src/routes/index.ts:13` | ❌ 删除 `import filemanager from './filemanager';` |
| `src/routes/index.ts:37` | ❌ 删除 `router.use('/filemanager', filemanager);` |
| `.ai/knownledge/服务器总体架构.md:53,162` | 同步移除架构图与端点表中的 filemanager |

### 6.1 新增文件

| 文件 | 作用 |
| --- | --- |
| `src/filesystem/backend/types.ts` | 接口与类型定义（§4.1） |
| `src/filesystem/backend/errors.ts` | `UnsupportedOnRemoteError` / `RemoteAuthError` / `RootFolderNotFoundError` |
| `src/filesystem/backend/registry.ts` | 注册表 + `resolveWork()` + `requireLocalRoot()` |
| `src/filesystem/backend/localProvider.ts` | 本地实现 |
| `src/filesystem/backend/openlistProvider.ts` | OpenList 适配（只读 + rename） |
| `src/filesystem/cleanupScanner.ts` | **新子进程入口**：手动清理失效作品（D13） |

### 6.2 配置层

| 文件 | 行 | 改动 |
| --- | --- | --- |
| `src/config.ts` | 21-24 | `RootFolder` → 联合类型（§5）🔴 |
| `src/config.ts` | 213-255 | 补 `type`、校验 openlist、跳过非法项 🔴 |
| `src/config.ts` | 49,65,137,571 | `skipCleanup` 随 D13 废弃，一并移除 🟡 |
| `src/routes/config.ts` | 8-20, 41-64 | 凭据脱敏与回填 🔴 |

### 6.3 `src/filesystem/utils.ts`

| 行 | 函数 | 改动 |
| --- | --- | --- |
| 26-37 | `recursiveReaddirWithFilter` | 改基于 `provider.listRecursive()`；`excludeFolderGlobs` 过滤保留，匹配对象改 relPath 🔴 |
| 39-58 | `getAudioFileDuration` | 入参改为 `source: string`（本地路径或 URL），直接交给 ffprobe（D4/S6）🟡 |
| 62-71 | `isContainLyric` | 参数由绝对路径改为 `WorkLocation` 🔴 |
| 87-129 | `scrapeWorkMemo` | L107 `fs.statSync` → `provider.stat`；L118 → `provider.resolveSource()` 后交 ffprobe；**memo key 格式必须保持**（§8.4）🔴 |
| 138-201 | `getTrackList` | 改 provider 枚举；L155 `shortFilePath` 既有行为（带前导 `/`）**原样保持**；**新增 NFC 规范化**（§8.2）🔴 |
| 213-309 | `toTree` | 去掉对 `rootFolder.path` 的依赖；L249-262 的 offload URL 生成改经 provider 判断 🔴 |
| 447-467 | `tryMatchWorkCodeFromTopPath` | L457 `split(path.sep)` → 统一 `/` 🔴 |
| 470-476 | `getWorkActualPath` | **删除**，由 `registry.resolveWork()` 取代 🔴 |
| 478-483 | `interface ScanFolder` | `absolutePath` 删除，改为 `{ provider, rootFolderName, relativePath, code }` 🔴 |
| 514-549 | `getFolderList` | `fs.promises.readdir`/`stat` → `provider.list`；L540 `EPERM` 分支改统一错误映射 🔴 |
| 591-607 | `fixGBKShiftJISEncodingBug` | 仅本地库可用；远程由 `requireLocalRoot()` 在路由层拦截 🟢 |
| 555-561, 569-588, 740-744, 749-759 | 封面相关 | 走 `config.coverFolderDir`（本地），不受影响 🟢 |

### 6.4 `src/filesystem/scannerModules.ts`

| 行 | 函数 | 改动 |
| --- | --- | --- |
| 234-263 | `getMetadata` | 纯 DB/网络，入参语义微调 🟢 |
| 268-323 | `insertCustomMetadata` | **L310 `fs.renameSync` → `provider.rename()[[/B]，且改名失败必须终止入库（S11/D11）**：改名是 CC 作品的强制前置步骤，失败则该作品不入库（不要先插临时元数据再回滚），返回 failed，绝不保留 `CC000000` 原名 🔴 |
| 420-502 | `processFolder` | L439/L465 `isContainLyric` → `WorkLocation`；L443/L469 `scrapeWorkMemo`；L448 `insertCustomMetadata`；L462 日志改可读形式（`openlist://remote1/second/RJ123456`）。全为读操作，远程库直接复用 🔴 |
| 517-543 | `performCleanup` | 保留函数但**改为独立导出 + 支持可选 workId**；L525 `fs.existsSync` → `provider.exists()`；**新增「查询失败 ≠ 不存在」保护**（§8.1）🔴 |
| 570-583 | `tryCleanupStage` | **删除**（D13）🔴 |
| 679-704 | `performScan` | 删除 L690 `await tryCleanupStage();` 🔴 |
| 587-602 | `tryScanRootFolders` | L590 遍历 `listProviders()`；**单库失败要隔离**（告警但不终止整次扫描）🔴 |
| 640-646 | 重复文件夹日志 | 用 provider 描述符替代 `path.join(rootFolder.path, ...)` 🟡 |
| 816-849 | `scanWorkFile` | L822-833 全套路径/memo 改造 🔴 |
| 875-885 | `getLostCoverTypes` | 本地封面目录 🟢 |

### 6.5 `src/filesystem/cleanupScanner.ts`（新增，D13）

完全对齐现有 `coverScanner.ts`：

```ts
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { initProviders } from './backend/registry';
import { performCleanup } from './scannerModules';

process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

const argv = yargs(hideBin(process.argv)).option('id', { type: 'number' }).argv;

initProviders()
  .then(() => performCleanup(argv.id))
  .then(() => process.exit(0))
  .catch((err) => { throw err; });
```

`performCleanup(workId?)` 需沿用 `performCoverScan` 的收尾模式（`LOG.main`/`LOG.result`/`LOG.finish` + `waitIpcFlush()` + `db.knex.destroy()`），输出统计：`清理完成: 移除 N 个，跳过 M 个，失败 K 个`。

### 6.6 `src/socket.ts` + 前端按钮

| 位置 | 改动 |
| --- | --- |
| `src/socket.ts:99-101` 之后 | 新增 `socket.on('PERFORM_CLEANUP', () => { forkScanProcess('./filesystem/cleanupScanner.js'); });` 🟡 |
| `quasar Scanner.vue:42-50` 之后 | 新增按钮「清理失效作品数据」，与「扫描缺失封面」并列 🟡 |
| `quasar Scanner.vue:255-259` 之后 | 新增 `performCleanup(){ this.$socket.emit('PERFORM_CLEANUP') }` 🟡 |

### 6.7 `src/filesystem/audioProcessor.ts`

| 行 | 改动 |
| --- | --- |
| 38, 121-165, 285-397, 416 | 入参保持 `string`，传入值由「本地绝对路径」扩展为「本地路径 **或** http(s) URL」（ffmpeg 原生支持两者）🟡 |
| `calculateLUFS*`（160-415） | 远程库**不调用**（D14），由 `media.ts` 拦截 🟢 |
| 转码输出 | `transcodeFolderDir`/`transcodeTempFolderDir` 仍是本地缓存目录，不变 🟢 |

> ffprobe **只读头部**（实测 60–70 KB），但 ffmpeg **转码必须完整解码**，远程库转码会拉取整个文件——这是 S7 明确接受的代价（§8.7）。

### 6.8 子进程入口

| 文件 | 改动 |
| --- | --- |
| `src/filesystem/scanner.ts` | 启动前 `await initProviders()` 🔴 |
| `src/filesystem/workFileScanner.ts` | 同上 + memo 改造 🔴 |
| `src/filesystem/cleanupScanner.ts` | **新增**（§6.5）🔴 |
| `src/filesystem/coverScanner.ts` | 仅访问本地封面目录 🟢 |
| `src/filesystem/updater.ts` | 元数据刷新不访问文件 🟢 |

### 6.9 路由层

**`src/routes/media.ts`（36 处，最重）**

| 行 | 端点 | 改动 |
| --- | --- | --- |
| 38-94 | `/stream/:id/:index` | L49 反查 → `resolveWork()`；L51 `getTrackList(loc)`；L55 走 `resolveTrackPath()`；L58 txt/lrc 探测改 `provider.readFile()`；L72-86 **改为 `resolveMedia()` → 远程 302 / 本地 sendFile**（D5）🔴 |
| 96-137 | `/download/:id/:index` | 同上（远程 302 到同一签名直链，该直链已带 `Content-Disposition: attachment`）🔴 |
| 139-230 | `/query-lrc` | L159 getTrackList 改造 🔴 |
| 233-296 | `/fetch-lrc` | L261 getTrackList、L264 路径、L267 `fs.readFileSync` → `provider.readFile()` 🔴 |
| 298-354 | `/save-lrc` | 入口加 `requireLocalRoot(loc, 'save-lrc')`；远程 501 + 提示文案（D14/S12）🔴 |
| 356-484 | `/check-lrc` | 同 `/fetch-lrc` 🔴 |
| 486-567 | `doTranscodeOrReadFromCache` | L500-507 → `resolveWork` + `resolveSource()` 作为 ffmpeg 输入；输出仍在本地缓存目录 🟡 |
| 570-671 | `/transcode`、`/pre-transcode` | 逻辑保留；L584-587 状态锁 key 建议改 `<rootFolderName>:<hash>:<bitrate>` 🟡 |
| 674-741 | `/calculate/loudnorm` | **远程库直接 501 + 提示**（D14）🟡 |

**`src/routes/metadata.ts`**

| 行 | 端点 | 改动 |
| --- | --- | --- |
| 84-108 | `GET /tracks/:id` | L92 getTrackList、L93 `toTree` 🔴 |
| 318-343 | `POST /work/scan/:id` | L334 `scrapeWorkMemo` → provider（远程库可用，走 URL 分析）🔴 |
| 368-400 | `POST /work/fix/gbk/:id` | L383 写操作 → `requireLocalRoot`，远程 501 + 提示 🔴 |
| 402-448 | `DELETE /work/:id` | L425-429：远程库**忽略 `deleteFiles`**，只删库记录+本地封面，响应中标注「远程文件未删除」🔴 |
| 450-482 | `GET /work/:id/fileinfo` | L470/L473 返回结构改为 `{ name, type, writable, path?, url?, basePath, relPath }`；**前端 WorkDetails.vue 依赖此结构需同步** 🔴 |

**`src/routes/translate.ts`**

| 行 | 端点 | 改动 |
| --- | --- | --- |
| 68-88 | `PUT /translate/:id/:index` | L80 workDir、L81 getTrackList、L85 `fs.existsSync` → `provider.exists()` 🔴 |
| 123-126 | 删除 AI 歌词 | `config.lyricFolderDir` 本地 🟢 |
| 271-314 | `/translate/download` | L286 → `resolveWork`；L290-302 offload 分支与 L305 `res.download` **合并为 `resolveMedia()`** 🔴 |
| 344-350, 386-391 | 歌词落盘/读取 | `config.lyricFolderDir` 本地 🟢 |

**`src/routes/syncer.ts`（S2：只加校验）**

| 行 | 改动 |
| --- | --- |
| 309-315 | 改为：先查 config，若 `type !== 'local'` 则明确返回「远程媒体库不支持同步写入」（否则会抛误导性的 500）🟡 |
| 172-243 | `realDownloadTask` 保持原样 🟢 |

### 6.10 `src/filesystem/fileWatcher.ts`（S4：主逻辑不动，仅加跳过判断）

| 行 | 改动 |
| --- | --- |
| 15-201 | `getDepth`/`buildIgnorePatterns`/`processWatcherEvents`/`watchRootFolder` 等**全部保持原样** 🟢 |
| 64, 83 | `getWorkActualPath()` → `registry.resolveWork()`（签名收口，逻辑等价）🟡 |
| **207-209** | `startWatcher()` 的遍历加过滤，**跳过非 local 库**：`for (const rootFolder of config.rootFolders.filter(rf => rf.type !== 'openlist'))` 🟡 |

> 该过滤是必须的：openlist 项没有 `path` 字段，`watcher.subscribe(undefined)` 会直接报错。

### 6.11 明确不改动的文件

| 文件 | 理由 |
| --- | --- |
| `src/routes/utils/downloader.ts` | syncer 专用，仅本地 🟢 |
| `src/filesystem/lyricParser.ts` | 纯解析 🟢 |
| `src/filesystem/idConverter.ts` | 纯编码转换 🟢 |
| `src/database/db.ts` / `schema.ts` | 只存别名（D8）🟢 |
| `src/routes/edit.ts` | 仅操作 `coverFolderDir`（本地）🟢 |
| `src/upgrade.ts` / `src/utils/*` | 与媒体库寻址无关 🟢 |

### 6.12 前端协同（`kikoeru-quasar`，本次一并改造）

| 文件 | 行 | 改动 |
| --- | --- | --- |
> S12「能加提示的地方都加上」的落点清单如下（共 6 个文件、9 处）。

| 文件 | 行 | 改动 |
| --- | --- | --- |
| `src/pages/Dashboard/Folders.vue` | 13-51, 88-160 | 表单支持 `type` 选择；openlist 显示 url / basePath / username / password / **rawUrlCacheTtlMs（直链缓存时长，缺省 1 小时，S13）**；列表区分本地/远程并标注「只读」徽标 |
| `src/pages/Dashboard/Folders.vue` | 列表区 | **提示 ①**：远程库为只读（唯一例外是 CC 作品自动改名），不支持文件监听，新增作品必须手动扫描入库 |
| `src/pages/Dashboard/Scanner.vue` | 42-50, 255-259 | 新增「清理失效作品数据」按钮 + `PERFORM_CLEANUP`（§6.6）；**提示 ②**：扫描按钮区常驻「远程库扫描较慢，且会消耗网盘请求配额」 |
| `src/pages/Dashboard/Scanner.vue` | `performScan()` | **D17：每次扫描前弹确认框**。onMounted 用 `this.$axios.get('/api/config/admin')` 取 config（与 Folders.vue:100 同款），若存在 `type === 'openlist'` 的库，则用 `this.$q.dialog({...})` 弹出「本次扫描包含 N 个远程媒体库，可能较慢并消耗网盘配额，是否继续？」，确认后才 `emit('PERFORM_SCAN')` |
| `src/pages/Dashboard/Scanner.vue` | 日志区 | **提示 ③**：扫描日志中远程库单独标注来源（`openlist://remote1/…`），便于区分慢在哪 |
| `src/pages/Dashboard/Syncer.vue` | 8, 86-160 | 目标媒体库下拉**只展示本地库**；**提示 ④**：下拉下方常驻「远程库为只读，不支持作为同步目标」 |
| `src/components/WorkDetails.vue` | 262-266 | `fileInfo` 新结构展示（远程显示 `openlist://<库名><basePath>/<relPath>`）；依据 `fileInfo.writable` **禁用**「保存歌词 / 修复乱码 / 删除本地文件」等按钮 |
| `src/components/WorkDetails.vue` | 按钮区 | **提示 ⑤**：被禁用按钮加 tooltip「远程媒体库为只读，该操作仅支持本地媒体库」 |
| `src/components/AudioElement.vue` / `AudioPlayer.vue` | 播放/转码 | 校验远程库作品播放 URL（302 后浏览器直连 OpenList/百度 CDN）；**提示 ⑥**：首次对远程库作品触发转码时提示「该音轨来自远程媒体库，首次转码需从网盘完整下载，耗时较长」 |

### 6.13 文档

| 文件 | 改动 |
| --- | --- |
| `.ai/knownledge/服务器总体架构.md` | §2 架构图与 §5.3 端点表移除 filemanager；§4 配置层、§8 扫描流程（清理已独立）、§13「媒体库寻址」重写 |
| `.trae/rules/kikoeru-file-structure.md` | 首段改为「媒体库（本地可写 / 远程只读）」 |
| `用户文档.md`、`ReadMeDockerHub.md` | 补充 openlist 媒体库配置说明与能力差异表 |
| `config/config.json` | 示例 |

---

## 7. 分阶段实施计划

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| **P0 前置验证** | OpenList 接口形态、ffprobe 直连、302 直链、rename、Unicode 形式 | ✅ **已完成**，结论见 §1.2 |
| **P1 清理与独立化** | 删除 filemanager；`performCleanup` 独立成子进程 + socket 事件 + 前端按钮；`skipCleanup` 移除 | ✅ **已完成并验证**（见 §11） |
| **P2 抽象层（行为不变）** | 新增 `backend/`，实现 `localProvider` + `registry` + `requireLocalRoot`；改 `utils`/`scannerModules`/`media`/`metadata`/`translate`/`fileWatcher` 全部经 provider | 🟡 **进行中**：`backend/`（types/errors/localProvider/registry）已落地并通过类型检查；调用点迁移待完成 |
| **P3 配置层** | RootFolder 联合类型、`type` 兼容补齐、config 路由脱敏 | 待办 |
| **P4 远程只读（MVP）** | `openlistProvider`：登录/token 续期（48h）/NFC 映射/list/stat/readFile/resolveMedia(签名直链 302)/resolveSource/rename/直链 TTL 缓存（默认 1h，可配）；打通扫描、tracks 树、播放/下载、歌词、fileinfo、转码；落地 `requireLocalRoot` 守卫 | 待办 |
| **P5 前端与文档** | Folders 表单（含 rawUrlCacheTtlMs）+提示、Scanner 清理按钮+扫描确认弹窗+提示、Syncer 过滤+说明、WorkDetails 降级+tooltip、播放器转码提示、文档更新（§6.12 共 9 处） | 待办 |

> 硬性验收点：**P2 之后本地库全部既有行为无差异**，才进入 P3/P4。

---

## 8. 风险与注意事项

### 8.1 远程查询失败被误判为「作品已删除」（高）
`performCleanup`（`scannerModules.ts:517`）依据「路径是否存在」删除数据库记录与封面。网络抖动/鉴权过期会把**查询失败**误判为**作品已删除**，**批量误删用户数据**。
→ 必须严格区分「明确不存在（404 / 列表中确实无此条目）」与「查询失败（超时/5xx/401/网络错误）」；后者**跳过并告警**。
→ D13 把清理改成手动按钮是第二道防线。

### 8.2 ⚠️ Unicode 规范化不一致（高，**本次实测发现**）
远程（OpenList + 百度网盘）返回 **NFD** 文件名（`ぎ` = `U+304D + U+3099`），而本地 macOS 测试数据全部为 **NFC**。实测用 NFC 拼路径查询远程文件返回 `data: null`。

影响：

- `getTrackList` 的自然序排序基于原始字节 → NFD/NFC 排序结果可能不同 → **同一作品的 hash 在两个库上不一致** → 用户收藏/进度失效；
- memo 的 duration key 用相对路径 → 作品在库间迁移后时长丢失；
- 前端字符串比较（歌词匹配 `lrcTrack.subtitle != track.subtitle`、筛选）可能误判。

→ **D15 方案（已确认采用「统一对外 NFC」）**：

1. provider 对外（`FsEntry.name`/`relPath`）**一律 `.normalize('NFC')`**；
2. provider 内部缓存「目录 → { NFC名 → 原始名 }」映射，回拼 OpenList 路径时用**原始名**（实测 NFC 查不到）；
3. `toMemoKey()` 统一走 NFC 规范化；
4. 补跨实现一致性单测：同一逻辑文件名在 local/remote 上必须产生相同的排序与 hash。

### 8.3 Track hash 的顺序敏感性（**已降级为中**）
`hash = "<workId>/<序号>"` 依赖「递归枚举 + 排序」的稳定结果。

> **P2 期间的实际核查（重要）**：`getTrackList`（`utils.ts:167`）在生成 hash 前会显式执行
> `orderBy(mappedFiles, [v => v.subtitle, v => v.title, v => v.ext])`，**排序键与枚举顺序无关**，
> 且三元组 `(subtitle, title, ext)` 对同一作品内不同文件不可能重复（无并列），
> 因此 V8 稳定排序的输入顺序不影响最终 hash。
> → **枚举顺序本身不会导致 hash 漂移**，原判断过于保守。

**仍然真实存在的风险是排序键的字节形态**：NFD/NFC 会让字符串比较结果不同，从而改变排序 → 改变 hash。这正是 §8.2 要解决的问题（D15/S15 已在 provider 边界统一 NFC）。

→ provider 的 `list()` 仍建议统一「文件夹在前 + 自然序」以保持一致性与可预期性，但**不再作为 hash 正确性的前提**。

### 8.4 memo 数据兼容（高）
`memo.duration` key 形如 `sub/a.mp3`（**相对作品目录、无前导斜杠**；作品根目录下的文件就是裸文件名）。

> 改造前实现为 `file.replace(path.join(dir, '/'), '')`。关键在于 Node 的 `path.join(dir, '/')` 归一化后会**保留尾部斜杠**（`'/a/b'` → `'/a/b/'`），因此替换结果是干净的相对路径、不带前导斜杠。
>
> ⚠️ 这一点在 P2 迁移时被 **A/B 对比测试证伪过一次**：最初误按「带前导斜杠」实现，导致 `/api/tracks/:id` 输出多出两层空文件夹。已修正并复核。

→ **必须保持该 key 格式**（相对作品目录、无前导斜杠、POSIX 分隔符），否则历史 memo 时长全部失效。已抽出唯一的 `toMemoKey(workRelPath, fileRelPath) => path.posix.relative(...)`。

### 8.5 子进程与远程登录状态（中）
扫描/更新/文件扫描/清理都跑在 `child_process.fork` 子进程中，各自重新加载 config。
→ 每个入口显式 `initProviders()`；登录失败要有明确 `SCAN_ERROR` 回传，否则前端会卡在「扫描中」。

### 8.6 签名直链的有效性与缓存（中）
`raw_url` 由 `/api/fs/get` 现取现用，播放/下载/ffprobe 各需一次 `fs/get`。
→ **D16/S13**：按 `<rootFolder>:<relPath>` 做 TTL 缓存，**默认 1 小时**，由 `rootFolder.rawUrlCacheTtlMs` 覆盖（用户可调，因为不同网盘对请求配额的容忍度不同）；缓存失效或被拒（401/403）时自动重取一次；日志中不得输出含 `sign` 的完整 URL。

### 8.7 远程转码的带宽成本（中）
ffprobe 只读头部（实测 60–70 KB），但 **ffmpeg 转码必须完整解码**，远程库转码会拉取整个文件（49 MB 的 mp3 就是 49 MB）。
→ S7 明确接受；需在 UI 给出提示文案（S12）。

### 8.8 性能与限流（中）
远程列表延迟高，扫描会产生大量 `fs/list` 请求（每目录一次）；该百度网盘驱动**不支持服务端搜索**，无法用搜索加速。
→ 目录级缓存（短 TTL）、并发限流复用 `config.maxParallelism`、失败退避。D13 已消除最大一笔开销（作品数 × stat）。

### 8.9 敏感信息与日志（低）
虽明文存储（D9/S8），仍需 `GET /api/config/admin` 脱敏，且日志/错误信息不得输出 password/token/含 sign 的 URL。

### 8.10 路径与平台差异（低）
Windows 下 `path.sep` 为反斜杠：`utils.ts:457`、`utils.ts:249-254`、`media.ts:78-80`、`translate.ts:296-298` 存在反斜杠 hack；统一 POSIX relPath 后可以清理。

### 8.11 远程库降级需要用户可见（低，S12）
`/save-lrc`、GBK 修复、`deleteFiles`、LUFS、syncer 在远程库上不可用。
→ 后端返回明确 `501 + 原因`；`fileinfo` 返回 `writable: false`；Dashboard 与详情页给出提示文案。

---

## 9. 待确认问题

### 9.1 已解决（无需再定）

| 原问题 | 结论 |
| --- | --- |
| filemanager 是否使用 | ❌ 未被任何仓库使用 → 删除（§2.3） |
| fileWatcher 是否改动 | 主逻辑不动，仅加「跳过非 local」过滤（§6.10） |
| 凭据存储 | 明文，不做环境变量间接层（S8） |
| CC 改名失败怎么办 | 不插入任何元素，整个作品跳过（S11/D11） |
| ffprobe 能否远程分析 | ✅ 能，60–70 KB 拿到时长（§1.2a） |
| 播放出口 | 302 到签名 `raw_url`（§1.2b） |
| 远程 rename 是否可用 | ✅ 可用，已实测往返（§1.2c） |
| Unicode 形式 | 远程 NFD / 本地 NFC → 统一对外 NFC（S15） |
| 直链形式 | `/d/` 不可用（401），必须用 `fs/get` 的签名 `raw_url` |

### 9.2 已全部确认（本轮拍板）

| 问题 | 最终决定 | 落点 |
| --- | --- | --- |
| Unicode 规范化 | **统一对外 NFC**（不再讨论备选方案） | S15 / D15 / §8.2 |
| 直链缓存 TTL | **默认 1 小时，且作为 `rootFolder.rawUrlCacheTtlMs` 暴露给用户配置** | S13 / D16 / §5 / §4.3 |
| CC 改名失败语义 | **不插入任何元素**（不写元数据、不建任务、不下载封面），整个作品跳过并记 failed | S11 / D11 / §6.4 |
| 降级提示范围 | **能加的地方都加上**（共 6 个文件、9 处，见 §6.12） | S12 / D14 |
| 扫描确认弹窗 | **每次扫描远程库都提示**（非仅首次） | S14 / D17 / §6.12 |

> 至此**无遗留待确认项**，方案可以开工。

---

## 11. 实施进度与验证记录

### P1（已完成）

| 改动 | 文件 |
| --- | --- |
| 删除死代码路由 + 卸载挂载 | `src/routes/filemanager.ts`（删除）、`src/routes/index.ts` |
| `performCleanup` 独立化（导出 + 可选 workId + 计数 + finish/exit） | `src/filesystem/scannerModules.ts` |
| 移除扫描流程里的清理阶段 | `src/filesystem/scannerModules.ts`（`tryCleanupStage` 删除、`performScan` 去除调用） |
| 新增子进程入口 | `src/filesystem/cleanupScanner.ts` |
| 新增 socket 事件 `PERFORM_CLEANUP` | `src/socket.ts` |
| 移除 `skipCleanup` 配置 | `src/config.ts`、`kikoeru-quasar/src/pages/Dashboard/Advanced.vue` |
| 新增「清理失效作品数据」按钮 | `kikoeru-quasar/src/pages/Dashboard/Scanner.vue` |
| 架构文档同步 | `.ai/knownledge/服务器总体架构.md` |

**验证结果**（本机，167 个作品的真实库）：

| 用例 | 结果 |
| --- | --- |
| 类型检查 `npm run type-check` | ✅ 通过 |
| ESLint（前后端改动文件） | ✅ 通过 |
| 清理：全部文件夹存在 | ✅ `清理完成: 移除 0 个，保留 167 个，失败 0 个.` |
| 清理：插入 1 个「幽灵」作品（目录不存在） | ✅ `移除 1 个，保留 167 个`，幽灵记录被删除、其余 167 条完好 |
| **回归：全量扫描不再清理** | ✅ 扫描 `新增 0 个，跳过 167 个，失败 0 个`，输出中 0 处「清理」；幽灵作品**未被删除** |
| 端到端：socket 触发 `PERFORM_CLEANUP` | ✅ 收到 `SCAN_FINISHED {"message":"清理完成: 移除 0 个，保留 167 个，失败 0 个."}`，无 `SCAN_ERROR` |

> 测试均在**独立的 8899 端口**上进行，未影响用户已在 8888 端口运行的实例；测试用的幽灵作品与临时脚本已全部清理，数据库恢复为 167 条。

### P2（进行中）

已落地并通过类型检查：

| 文件 | 作用 |
| --- | --- |
| `src/filesystem/backend/types.ts` | `FsEntry`/`FsStat`/`MediaTarget`/`FileSystemProvider`/`WorkLocation` |
| `src/filesystem/backend/errors.ts` | `UnsupportedOnRemoteError`/`RootFolderNotFoundError`/`RemoteAuthError` |
| `src/filesystem/backend/localProvider.ts` | 本地实现（保留既有行为：逐项 stat、EPERM 跳过、excludeFolderGlobs 按相对路径匹配、NFC 规范化） |
| `src/filesystem/backend/registry.ts` | `initProviders`/`getProvider`/`listProviders`/`resolveWork`/`resolveTrackPath`/`requireLocalRoot` |

待办：`utils.ts`、`scannerModules.ts`、`media.ts`、`metadata.ts`、`translate.ts`、`fileWatcher.ts` 的调用点迁移（需一次性完成才能保持可编译）。

> **迁移期的关键兼容点**：memo duration key 是「相对作品目录、无前导斜杠」的 POSIX 路径（见 §8.4）。最初判断为「带前导斜杠」，被 A/B 对比测试发现并修正。

#### P2 完成情况

**已迁移**：`utils.ts`（isContainLyric / scrapeWorkMemo / getTrackList / toTree / getFolderList / ScanFolder）、`scannerModules.ts`（processFolder / insertCustomMetadata / performCleanup / tryScanRootFolders / scanWorkFile / performScan / performWorkFileScan）、`fileWatcher.ts`、`routes/media.ts`、`routes/metadata.ts`、`routes/translate.ts`；`app.ts` 启动时初始化 provider 注册表；`syncer.ts` 拒绝远程库作为同步目标。

**A/B 验收（旧代码 8888 端口 vs 新代码 8899 端口，同一份数据库，167 个作品）**：

| 用例 | 结果 |
| --- | --- |
| `GET /api/tracks/:id` × 14 个作品 | ✅ **14/14 字节级完全一致** |
| `GET /api/work/:id/fileinfo` | ✅ 一致 |
| `POST /api/work/scan/:id`（memo 重算） | ✅ 内容 deep-equal（duration / mtime / isContainLyric） |
| `GET /api/media/stream/:id/:index`（Range） | ✅ 一致（206 / 字节数 / Content-Type） |
| `GET /api/media/download/:id/:index`（Range） | ✅ 一致 |
| `GET /api/media/check-lrc/:id/:index` | ✅ 一致 |
| 全量扫描 | ✅ `新增 0 个，跳过 167 个，失败 0 个`，输出 0 处「清理」 |
| 清理（provider 路径） | ✅ `移除 0 个，保留 167 个，失败 0 个` |
| 类型检查 / ESLint | ✅ 通过 |

**过程中的两处修正**（均由验证发现）：

1. **memo key 前导斜杠**（§8.4）：A/B 对比发现 `/api/tracks` 输出多出两层空文件夹，根因是误判了 `path.join(dir, '/')` 的尾部斜杠行为；修正后 14/14 一致。
2. **memo key 顺序不稳定**：改造前依赖 ffprobe 的异步完成顺序，同一份数据每次序列化 key 顺序都可能不同。现改为**按枚举顺序回填**，输出确定化（内容不变）。

---

### P3（已完成）

`RootFolder` 联合类型（local / openlist）、`type` 兼容补齐、非法项跳过并告警、`GET /api/config/admin` 凭据脱敏为 `******` 且保存时自动回填、新增 `rawUrlCacheTtlMs` 可配置项。实测：读取配置时 password 已脱敏，local 项自动补上 `type: 'local'`。

### P4（已完成）

**新增** `src/filesystem/backend/openlistProvider.ts`：登录（裸 token，48h 自动重登重放）、分页 `fs/list`、`fs/get` 签名直链、直链 TTL 缓存（默认 1h，可配）、NFC↔NFD 名映射、并发闸门、`rename`（唯一写操作）。

**只读守卫**：`requireLocalRoot()` 接入 save-lrc / fix-gbk / deleteFiles / loudnorm；`fileinfo` 增加 `type` 与 `writable`；`DELETE /work/:id` 对远程库保留文件并明确告知；`UnsupportedOnRemoteError` → HTTP 501。

**S11 落实**：CC 改名前置于入库，失败则 `return null`（不写任何 t_work 记录），整个作品跳过。

**实测验证（真实 OpenList 实例 + 本地库混合）**：

| 用例 | 结果 |
| --- | --- |
| 多库混合启动 | ✅ `main(local), remote1(openlist)`，服务正常 |
| 远程扫描 | ✅ 共找到 170 个作品；远程作品的 ffprobe **直接分析直链**拿到时长 |
| `GET /api/tracks/:id`（远程） | ✅ 返回带 duration 的音轨树 |
| `GET /api/work/:id/fileinfo`（远程） | ✅ `{"type":"openlist","writable":false,"path":null}` |
| `/api/media/stream`、`/download`（远程） | ✅ **302** 到带 sign 的直链 |
| save-lrc / fix-gbk / loudnorm（远程） | ✅ 全部 **501 + 明确原因** |
| 直链 Range | ✅ 206 Partial Content / Accept-Ranges |
| 直链缓存命中 | ✅ 0 ms |
| `readFile`（远程） | ✅ 26.8 MB / 7.3 s，内容为合法 ID3 |
| **CC 作品改名（远程）** | ✅ `CC000000` → `CC000004`，OpenList 上实际改名成功并入库 |
| 本地库回归 A/B（旧 8888 vs 新 8899） | ✅ tracks × 10 + stream × 2 + download × 2 **全部一致** |

**本轮修复的 3 个真实缺陷**：

1. **Express 错误处理中间件注册在路由之前**，导致路由抛出的错误从未被自定义处理器捕获（返回 HTML 堆栈而不是 JSON）。已移到 `api(app)` 之后 —— 这也是原有 `UnauthorizedError` 处理其实一直没生效的原因。
2. `/stream` 对远程库调用 `path.extname(null)` 直接 500。已改为经 `resolveMedia()` 分流：本地 sendFile / 远程 302，文本文件远程走 `readFile` 保留字符集探测。
3. `/translate/download` 对远程库 `res.download(null)`。已同样改为经 `resolveMedia()`。

---

### P5（已完成）

**前端（kikoeru-quasar，共 5 个文件 / 9 处）**：

| 文件 | 改动 |
| --- | --- |
| `Folders.vue` | 重写：类型切换（本地/远程）、openlist 字段（url/basePath/账号/密码/直链缓存分钟数）、列表标注「远程只读 / 本地可写」、远程库说明横幅 |
| `Scanner.vue` | 每次扫描前弹确认框（存在远程库时）、远程扫描提示横幅；（清理按钮已在 P1 加入） |
| `Syncer.vue` | 目标媒体库只列出本地库 + 「远程库不可作为同步目标」说明 |
| `WorkDetails.vue` | fileinfo 展示类型与 OpenList 地址；远程作品禁用「修复 GBK 乱码」「删除本地文件」并给出原因 |
| `Advanced.vue` | 转码设置处补充「远程库首次转码需从网盘完整下载」提示；同时移除已废弃的 skipCleanup 开关 |

**后端补充**：`/api/work/:id/fileinfo` 增加 `type`/`writable`/`url`/`basePath` 字段，供前端降级判断。

**文档**：`.ai/knownledge/服务器总体架构.md`（配置层两种媒体库、新增 §8.1.x provider 抽象层）、`.trae/rules/kikoeru-file-structure.md`（媒体库语义）、`用户文档.md`（新增 §4.1 接入 OpenList 远程媒体库）。

**构建与验证**：

- ⚠️ **kikoeru-quasar 必须用其 `.nvmrc` 指定的 Node 12.22.12 构建**（当前环境默认 Node 22，会导致 `node-sass@4.14.1` 报 arm64/Node 22 不支持）。用 Node 12 构建即成功。
- `npx quasar build -m pwa`（Node 12.22.12）✅ 成功；`npm run copy-assets` 已部署到 `dist/src/public`。
- 产物中已确认包含 `OpenList 远程库`、`远程只读`、`PERFORM_CLEANUP`、`直链缓存` 等新文案。
- 前后端 ESLint 全部通过；后端 `tsc --noEmit` 通过。

> **部署提醒**：前端产物已更新，但**必须重启 kikoeru-express 后端**才能让新前端与新的后端接口（`PERFORM_CLEANUP`、fileinfo 的 writable/type）配合工作。

---

### P6 缺陷修复：运行期新增媒体库后主进程找不到 provider（已修复）

**现象**：扫描远程库入库成功（扫描子进程正常），但打开远程作品时报
`RootFolderNotFoundError: 找不到对应的 rootFolder: OpenList测试`。

**根因**：管理后台保存配置走 `setNewConfigValue()`，只更新内存 config，**不会重建 provider 注册表**。
主进程的注册表只在 `app.ts` 启动时构建一次，而扫描跑在 fork 子进程里（会重新加载 config），
于是出现「子进程扫得到、主进程路由找不到」的不一致。典型触发场景：服务已运行很久，之后才在后台新增媒体库。

**修复（三层）**：

1. **配置保存后立即重建**：`routes/config.ts` 在 `setNewConfigValue()` 之后 `await initProviders()`；
2. **请求级兜底**：`api.ts` 新增 `/api` 中间件调用 `ensureProviders()` —— 按「配置指纹」比对，配置未变时只是一次字符串比较，开销可忽略；
3. **失败重试冷却**：若媒体库未就绪（如 OpenList 暂时不可达），`ensureProviders()` 会重试，但有 30s 冷却，避免请求风暴式重复登录。

另外新增启动日志 `[registry] 已就绪的媒体库: N/M -> ...`，便于一眼看出哪个库没起来。

**验证**：先以「只配本地库」启动服务，插入一条属于未配置远程库的作品记录 → `GET /api/tracks/:id` 返回 **500**（复现用户问题）；
随后通过 `PUT /api/config/admin` 在运行期新增远程库 → **不重启**再请求同一接口返回 **200**；
服务端日志依次出现 `[registry] 已就绪的媒体库: 1/1 -> main(local)` 与 `2/2 -> main(local), OpenList测试(openlist)`。

> ⚠️ 部署提醒：本次修复在后端，需要**重启 kikoeru-express** 才会生效。

---

### P7 诊断：为什么 OpenList 之后不会再 302 到网盘直链

**结论：这是 OpenList 存储上的「Web 代理（web_proxy）」设置决定的，kikoeru 侧的 302 行为是正确的。**

该存储（`/baidupan`，driver `BaiduNetdisk`）实测配置为 `web_proxy = true`。

| web_proxy | `/api/fs/get` 返回的 `raw_url` | 实际链路 |
| --- | --- | --- |
| **true（当前）** | `http://<openlist>/p/<path>?sign=…` | 浏览器 → **OpenList（中转字节）** → 网盘。链路上只有一次 302（kikoeru → OpenList），不会再跳转 |
| false | `https://nd4.baidupcs.com/file/…` | 浏览器 → **网盘 CDN 直连**。kikoeru 的 302 直接指向网盘，OpenList 不参与数据面 |

实测（切换 `web_proxy` 后重新 `fs/get`）：

- `web_proxy=true` → `raw_url` 指向 OpenList，`GET` 返回 206 + `Content-Range`（OpenList 代转）；
- `web_proxy=false` → `raw_url` 直接变成 `nd4.baidupcs.com` 的 CDN 链接，且用浏览器 UA / netdisk UA / 无 UA 请求均返回 206（该链接在本机测试中未被 UA 锁）。

**要不要关掉 Web 代理？**

- 关掉的好处：媒体字节不再经过 OpenList，`openlist → 网盘` 这一段带宽由网盘 CDN 承担；
- 关掉的风险：网盘外链**时效很短**，且可能绑定签发时的 IP / UA。若 kikoeru 仍按 1 小时缓存直链，播放时会拿到过期链接。

**kikoeru 侧的加固（已实现）**：`openlistProvider.ttlForUrl()` 会判断 `raw_url` 的 host——
若与 OpenList 自身 host 相同（代理模式）用配置的 `rawUrlCacheTtlMs`（默认 1h）；
若指向外部域名（直链模式）则强制把缓存压到 **5 分钟**，避免长期缓存过期外链。

> 操作方式：OpenList → 存储 → 编辑该存储 → 关闭「Web代理」→ 保存。关闭后无需改动 kikoeru 任何配置。
> 若遇到播放中途失败，可把媒体库的「直链缓存时长」再调小（例如 2 分钟）。

---

### P8 远程媒体库支持 LUFS 响度分析（已完成）

**背景**：iOS 客户端（Kiiteru）上对远程作品的响度分析一直转圈、没有结果。定位结论：

- 服务端接口本身正常（本地库 1.35s 返回 `{"loudnorm":{"input_i":"-8.10",…}}`）；
- 远程库此前按方案 D14「远程库先不做 LUFS」直接返回 **501**；
- 客户端 `ServerApi.calculateLoudNorm` 不检查 HTTP 状态码，`PlayerModel` 拿到 `loudnorm == nil` 后每 5s 轮询一次、`while(true)` 永不退出 → 表现就是「一直没有结果」+ 每 5s 一次请求。

**结论**：远程作品也需要支持 loudnorm，服务端解除限制（客户端侧的健壮性问题另行处理）。

**改动**：

| 位置 | 改动 |
| --- | --- |
| `routes/media.ts` | 去掉 `requireLocalRoot(loc, 'LUFS 响度分析')` 守卫；输入改为 `provider.getLocalPath(rel)`（本地）或 `provider.resolveSource(rel)`（远程签名直链） |
| `routes/media.ts` | 缓存 / 任务去重 key 由 `getLocalPath(...)`（远程恒为 `null`，所有远程 track 会撞在一起）改为：本地沿用**绝对路径**，远程用**「媒体库名:作品内相对路径」**。不能直接用直链——签名每次都会变，缓存必然失效 |
| `audioProcessor.ts` | 新增 `sourceInputOptions()` / `ffmpegRead()`，给所有 ffmpeg 输入自动附加网盘所需 UA：`calculateLUFS`、`calculateLUFSReadOnly`、分段提取、`getAudioPeaks`；`getAudioDuration` 改用 `ffmpeg.ffprobe(file, options, cb)` 以便带上 `-user_agent` |

**顺带修复两个远程网络抖动极易触发的隐患**（与 P4 的转码僵尸任务同类）：

1. `lufsCalculateTaskStatus` 的「进行中」标记原先只在成功路径删除，失败后会残留一个已 reject 的 promise，同一 track 的后续请求永久复读旧错误 → 改为 `try/finally`；
2. 后台 `void heavyTaskQueue.add(...)` 计算 peakLevels 没有 `.catch`，reject 后成为未处理的 Promise 拒绝，**Node 22 默认直接终止进程** → 补 `.catch`，失败只写日志，不影响已返回的 loudnorm。

**验证**（端口 8899，真实百度网盘直链）：

| 用例 | 结果 |
| --- | --- |
| 远程 `1585738/0`（.mp3，1290s）首次计算 | **200**，`input_i=-32.80`，93s（本次某个分段拉取超时 → 回退整段 ebur128），后台 peakLevels 补算为 200 个点 |
| 远程 `1585738/0` 再次请求 | **200**，瞬时返回缓存（含 peakLevels） |
| 远程 `1585738/1`（.mp3，1768s）首次计算 | **200**，`input_i=-38.20`，19.4s |
| 本地 `128949/1`（.m4a）首次计算（回归） | **200**，`input_i=-8.40`，1.1s |
| `LUFSCache.json` key | 本地 3 条绝对路径 key 原样保留（不失效）；新增 `OpenList测试:RJ01585738/1-1.命の灯と聖火の安らぎ-前半.mp3` |
| 失败注入（`FFMPEG_PATH` 指向必败脚本）连续 3 次请求 | 每次 **500**，且每次都会重新调用 ffmpeg（调用计数 2→4→6），证明标记未被卡住 |
| 失败注入（仅 `astats` 参数必败） | loudnorm **200** 正常返回；日志出现 `peakLevels compute failed for: …`；服务进程存活（后续 `/api/tracks` 仍 200） |

**已知取舍**：

- 远程 `getAudioPeaks` 需要把整个文件过一遍，带宽开销与文件大小成正比。

---

### P8.1 修正：远程不做分段，改为单连接整段测量（已修复）

**现象**：服务器日志里反复出现

```
获取音频时长失败，使用原始计算方法: Error: ffmpeg exited with code 196:
Error opening input file https://xad0.baidupcs.com/... Operation timed out
```

**复现（RJ01667339 `4.汗蒸れ腰ヘコ太もも性処理.wav`，277MB / 964s，33 个分段）**：

| 观测 | 结果 |
| --- | --- |
| 逐段提取 | 33 段中 **4 段失败**，每段都在 **~5.1s** 后报 `Operation timed out` |
| 同样 4 个偏移量改用 `curl -r` | 全部 **206**，耗时 0.6s / 2.2s / 3.7s / **5.5s** |
| 同一段紧接着用 ffmpeg 重试 | **成功** |

结论：**不是偏移量问题，是连接层的偶发超时**（CDN 冷缓存/限流时响应会超过 ~5s）。
分段方式放大了它：几十条独立连接里几乎必然有几条踩中，而任何一条失败都会让整个分段流程作废、退回整段测量。

**性能实测（同一文件）**：

| 方式 | 耗时 |
| --- | --- |
| 分段（33 段独立连接 + 1 次拼接，其中 4 段失败） | **≈340s** |
| 单连接整段 ebur128 | **27.6s** |

**修复**：

1. **分段逻辑整体删除**：`calculateLUFSSplitWithOption` / `calculateLUFSSplitReadOnly` / `getAudioDuration` /
   `generateTempDirPath` / `deleteDirRecursive` / `LufsMeasureMode` 全部移除，`audioProcessor.ts` 562 → 391 行。
   路由改为直接调用 `calculateLUFSReadOnly(source)`——**本地和远程都不再分段**。
   （原先只对 http 输入跳过分段、本地保留；后经确认整段 ebur128 对本地同样足够快：216s 的 m4a 实测 1.3s，
   bench 里 30s 素材显示整段 ebur128 比整段 loudnorm 快 5.28×、结果偏差 <0.05 LUFS。）
2. `sourceInputOptions()` 对 **任意 http(s) 输入**追加连接层重试：
   `-reconnect 1 -reconnect_on_network_error 1 -reconnect_streamed 1 -reconnect_delay_max 5`
   （`reconnect_on_network_error` 正是「连接阶段网络错误」；本地文件不受影响）。
   转码路径 `convertAudioToM4a` 也改为复用同一个 `sourceInputOptions()`（之前只加 UA）。
3. （已随分段逻辑一并移除）原分段失败回退的误导性日志 `获取音频时长失败，使用原始计算方法` 不复存在。

> **bench 同步调整**：`bench/impls.ts` 删掉两个分段实现，只保留 `calculateLUFS` 与 `calculateLUFSReadOnly`（线上用的就是后者）；
> `bench/README.md` 的对照表由 4 项改为 2 项，并记录结论。分段实现若将来还要对比，从 git 历史里取即可。

**验证**：

| 用例 | 结果 |
| --- | --- |
| 远程 `1667339/12`（86MB wav）首次 | **200**，日志无 `split segments` |
| 远程 `1667339/3`（.mp3，964s）首次 | **200**，`12.0s` |
| 本地 `128949/4`（.m4a，216s）首次 | **200**，`1.31s`，`-8.30`（与同一素材其它编码的 -8.10/-8.40 一致），日志**无 `split segments`** |
| 本地 peaks 回归 | `peakLevels compute finished … 200 pts` 正常 |
| `ffmpeg -h protocol=http` | 确认本机 ffmpeg 8.1.2 接受上述 reconnect 选项，实测整段测量结果一致 |
| `bench/run.sh 30`（移除分段实现后） | 2 个实现正常跑通：整段 ebur128 比整段 loudnorm **快 5.28×**，`input_i` 偏差 <0.05 LUFS |

**远程库跳过 peaks（用户确认）**：`getAudioPeaks` 必须把整个文件完整过一遍，对远程直链等于**再完整下载一次**，
性价比太低。现在只在 `localPath` 存在（本地库）时才调度峰值计算，远程库只提供 loudnorm，
日志打 `skip peakLevels for remote track`。

**顺带修掉「空 peaks 永久留在缓存里」的遗留缺陷**：
原先 peaks 计算失败时缓存里留下 `peakLevels: []`，而「命中缓存」的分支直接返回、不会补算，
这条曲目的波形就永久是空的。现在：

- 抽出 `scheduleAudioPeaks()`，**调度时**就写入冷却时间戳（`LUFS_PEAKS_RETRY_COOLDOWN_MS = 5min`），
  既防止并发请求把同一曲目反复压进 heavy 队列，也让失败的曲目可被重试；成功则清掉记录。
- 「命中缓存」分支新增：**本地库**且 `peakLevels` 为空且冷却已过 → 补算一次。
  用缓存状态（而不是内存里的失败集合）作为触发条件，所以**历史上已经被污染的缓存条目也会自愈**；
  远程库按设计就是空，不会进这个分支。

**验证**：

| 用例 | 结果 |
| --- | --- |
| 远程 `1667339/1`（.mp3，未缓存）首次 | 200；日志 `finished computing loudnorm …` + `skip peakLevels for remote track`，**无 peaks 计算**，响应 `peakLevels: []` |
| 远程缓存中 peaks 为空的条目（`1513234/0`） | 200，**0.12s**，`peakLevels: []`，**不触发补算** |
| 本地已缓存条目被人为改成空 peaks 后重启，连打 5 次 | 5 次都是 200 且瞬时；日志只有 **1 条** `retry computing peakLevels`（冷却去重生效），随后 `peakLevels compute finished … 103 pts` 写回缓存，恢复为原来的 103 个点 |

**代价**：远程响度分析现在只下载 1× 文件（之前 2×），但远程作品**不再有峰值/波形数据**（前端波形为空）。

---

## 10. 附录：改动量估算

| 分类 | 文件数 | 说明 |
| --- | --- | --- |
| 删除 | 1 | `src/routes/filemanager.ts`（402 行死代码）+ index.ts 两行 |
| 新增 | 6 | `backend/` ×5 + `cleanupScanner.ts` |
| 重写/大改 | 3 | `utils.ts`、`scannerModules.ts`、`media.ts` |
| 中等改动 | 4 | `config.ts`、`routes/config.ts`、`metadata.ts`、`translate.ts` |
| 小改动 | 4 | `socket.ts`、子进程入口 ×3、`fileWatcher.ts`（1 行过滤）、`syncer.ts`（1 处校验） |
| 明确不改 | 6 | `db.ts`、`schema.ts`、`edit.ts`、`downloader.ts`、`lyricParser.ts`、`idConverter.ts` |
| 前端协同 | 5 | Folders / Scanner / Syncer / WorkDetails / AudioElement |
| 文档 | 5 | 架构 / 规则 / 用户文档 ×2 / config 示例 |
