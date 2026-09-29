# 音频缓存（audio_cache）与 t_track 持久化改造方案

> 状态：**已实现（v4）**
> 分析基线：kikoeru-express v0.6.16
> 关联：waveform 方案 B（KWAV v4）、旧 peakLevels、LUFS、transcode、DB 迁移
> v2 变更：按审批结论落实 D1/D2/D4/D5/D6；t_track 去掉 title/subtitle/hash；D3 待确认。
> v3 变更：t_track.rel_path 由「相对 rootFolder（含作品目录）」改为**相对作品目录**，
> 作品目录已在 t_work.dir 中，不再在每行重复存一份；provider 访问文件时用
> `path.posix.join(loc.workRelPath, rel_path)` 还原为「相对媒体库根」。
> v4 变更：**D4 落地**。音频时长/探测状态以 t_track 为准，memo 收敛为 { isContainLyric }；
> 打开作品 / 手动扫描时把历史 memo 的时长惰性迁移进 t_track（mtime 一致才采用），
> 未被覆盖的音频由扫描队列 ffprobe 补齐；作品「总时长」改由 staticMetadata.total_duration
> （t_track.duration 之和）汇总，不再从 memo.duration 逐个相加。

---

## 1. 背景与目标

当前与音频相关的派生数据分散在三处、且没有 track 维度的持久记录：

- track 的 hash 由**文件列表排序后的下标**临时算出来，文件增删改名会让既有 hash 全部漂移；
- LUFS 用**单个 JSON 文件**（sqlite/LUFSCache.json）缓存，key 是路径，整文件重写；
- 转码产物**平铺**在 sqlite/transcode，按 atime 全局清理。

本次目标：

1. 建立统一的音频缓存目录 sqlite/audio_cache，按作品（番号）组织；
2. 新增 t_track 数据表，作为「track 身份 + 属性 + 派生数据位置」的事实来源；
3. 让 hash 稳定：一次性注入后，增删改名不再影响其他 track 的 hash；
4. LUFS、waveform、transcode 都归入该体系（LUFS 落表，waveform / transcode 落缓存目录文件）。

---

## 2. 现状与问题（证据）

### 2.1 track hash 的生成（脆弱点）

- 入口：src/filesystem/utils.ts:358 的 getTrackList(id, loc, readMemo)。
- 流程：递归列出作品内文件 → 过滤（音频 / 字幕 / 图片 / txt / pdf）→
  用 orderBy([subtitle, title, ext]) 排序（utils.ts:392）→
  给每个文件赋 hash = "{workId}/{index}"（utils.ts:400），index 就是排序后的数组下标。
- 消费：路由直接把它当数组下标使用，例如 media.ts 里的 tracks[req.params.hash]
  （stream / download / query-lrc / fetch-lrc / check-lrc / transcode / loudnorm / waveform 多处）。
- **问题**：hash 依赖排序后的下标。新增、删除、重命名任意文件，都会让其后所有文件的 index 漂移，导致：
  - 前端已缓存的 hash / 书签失效；
  - LUFS、transcode、waveform 等以 hash 为 key 的缓存全部错位。

### 2.2 LUFS 缓存

- 实现：src/utils/PersistentCache.ts（Map + 全量 JSON 覆盖写，5s debounce，上限 500）。
- 单文件：config.ts:133 persistentLUFSCachePath = ./sqlite/LUFSCache.json（config.ts:282 归一到 databaseFolderDir）。
- 结构：media.ts:52 AudioInfo { loudnorm, peakLevels }；缓存实例 media.ts:68。
- key：本地库用绝对路径，远程库用 "{rootFolderName}:{relPath}"。
- peakLevels 是旧 getAudioPeaks 的 200 点数组，将被 waveform 取代。

### 2.3 transcode

- 目录：config.ts:131-132 transcodeFolderDir = ./sqlite/transcode、transcodeTempFolderDir = ./sqlite/transcode/temp，**平铺**。
- 命名：audioProcessor.ts:46 genTranscodeOutputPath → "{workId}_{index}_{bitrate}.m4a"。
- 读取：media.ts:583 doTranscodeOrReadFromCache(workId, hashIndex, bitrate)。
- 清理：audioProcessor.ts:147 deleteOldFiles(folder, maxFiles)，按 atime，全局 200 条（config.ts:170）。

### 2.4 数据库

- 建库：src/database/schema.ts（createSchema），只在**全新库**执行。
- 升级：src/database/migrations/*.js（umzug + src/database/storage.ts），由 knexMigrate("up") 驱动。
- t_work.memo（JSON）目前承载 duration / mtime / durationFail / isContainLyric（utils.ts:94 WorkMemo）。

---

## 3. 目标架构

    <databaseFolderDir>/                 例如 sqlite/
      db.sqlite3
      audio_cache/                       【新增】统一音频缓存根目录
        <番号>/                          【新增】按作品维度，称为「缓存目录」
          waveform/                      【新增】waveform 二进制
            <seq>.kwav
          transcode/                     【新增】转码产物
            <seq>_<bitrate>.m4a
            temp/
      transcode/                         【旧】迁移后废弃
      LUFSCache.json                     【旧】迁移后废弃

- 「番号」取 t_work.id（RJ/RE 数字 id）；**D1 已确认**：直接用番号，不再加 rootFolderName 前缀。
- LUFS 不再单独存文件，落 t_track.lufs；
- waveform、transcode 通过 t_track 记录的文件路径定位。

---

## 4. t_track 表设计

### 4.1 字段

| 列 | 类型 | 说明 |
| --- | --- | --- |
| id | bigIncrements | 主键 |
| created_at / updated_at | timestamps | |
| work_id | bigInteger | FK → t_work.id，onDelete CASCADE |
| seq | integer | 作品内稳定序号，创建后不再变；hash 由 work_id + seq 拼出 |
| rel_path | string | **相对作品目录**的 POSIX 路径（无前导斜杠），作品内唯一；作品目录见 t_work.dir |
| ext | string | 扩展名，小写 |
| file_type | string | audio / image / text / unknown |
| size | bigInteger | 文件大小（字节） |
| mtime | bigInteger | 修改时间（ms） |
| duration | float null | 音频时长（秒）；唯一来源（旧值来自 t_work.memo.duration，已惰性迁移） |
| duration_probe_mtime | bigInteger null | 最近一次时长探测时的 mtime（整数毫秒）；duration 为空且等于 mtime 表示该版本已探测失败，文件 mtime 变化后重试（原 memo.durationFail） |
| sample_rate | integer null | 音频采样率 |
| channels | integer null | 声道数 |
| bit_rate | integer null | 码率 |
| lufs | float null | 响度记录（原 LUFSCache.loudnorm） |
| lufs_updated_at | bigInteger null | |
| waveform_path | string null | 相对 audio_cache 的路径 |
| waveform_format | string null | 如 KWAV/4 |
| waveform_resolution | float null | 基准分辨率，如 0.05 |
| waveform_updated_at | bigInteger null | |
| transcode | json null | 形如 {"128":"transcode/3_128.m4a"}，bitrate → 相对路径 |

说明（按审批结论）：

- **不存 title / subtitle**：文件名与子目录都能从 rel_path 推导（title = basename(rel_path)；
  subtitle = dirname(rel_path)，作品根为 null）。展示层需要时再拼。
- **不存 hash**：hash 只是外部兼容字符串，格式 "{workId}/{seq}"；
  入库/查询一律用 work_id + seq 两个列，需要 hash 字符串时再拼。
- **不存作品目录前缀**：rel_path 只到作品目录为止（含子目录），作品目录本身在 t_work.dir 中，
  因此 (work_id, rel_path) 唯一即可定位文件，避免每行重复一段 dir 前缀。
- provider 的 relPath 参数约定是「相对媒体库根」，因此访问文件时统一用
  `toRootFolderRelPath(loc, rel_path)`（= join(dir, rel_path)）还原。

### 4.2 约束与索引

- UNIQUE(work_id, seq) —— track 身份（hash）唯一；
- UNIQUE(work_id, rel_path) —— 同一作品内一个路径一条记录；
- INDEX(work_id)、INDEX(work_id, file_type)；
- FK work_id → t_work.id，CASCADE。

### 4.3 file_type 归类

- audio：supportedMediaExtList（utils.ts 顶部）
- image：supportedImageExtList
- text：.txt / .lrc / .srt / .vtt / .ass（歌词、文本）
- unknown：其余被纳入索引的文件（如 .pdf）

> 说明：现有 hash 的 index 覆盖了**全部**被过滤的文件（音频 + 字幕 + 图片 + 文本 + pdf），
> 因此 t_track 也必须记录这些类型，才能复刻出与当前完全一致的 index / hash（见 6.1）。

### 4.4 hash 的生成与解析（不入库）

    makeTrackHash(workId, seq)  =>  "{workId}/{seq}"
    parseTrackHash("12345/3")   =>  { workId: 12345, seq: 3 }

- 读取 track 时由 (work_id, seq) 拼出 hash 返回给前端，保持 API 兼容；
- 以 hash 为入参的接口（如 /stream/:id/:index）先 parse 成 (workId, seq)，再按 t_track 的列查询；
- 路由不得再用「数组下标」语义，seq 只作为作品内序号。

---

## 5. 需求逐条落地

### 5.1 需求 1：缓存目录 sqlite/audio_cache/<番号>

- 新增 config：audioCacheFolderDir，默认 path.join(databaseFolderDir, "audio_cache")。
- 「番号」取 t_work.id，目录名即番号（D1 已确认）。
- 启动时 ensureDir(audioCacheFolderDir)。
- 前提假设：番号在 t_work 内唯一（t_work.id 主键），因此不需要再加 rootFolderName 前缀。

### 5.2 需求 2：LUFS 迁移到该体系

- 移除 PersistentCache / LUFSCache.json 的运行时依赖；
- /calculate/loudnorm 改为：parse hash → 查 t_track → lufs 为空则计算并写回 t_track.lufs + lufs_updated_at；
- **D5 惰性重建**：不自动批量导入旧 LUFSCache.json；首次访问某 track 时若 t_track.lufs 为空则重算并写回；
- 旧 LUFSCache.json 保留一段时间作为备份，不立即删除。

### 5.3 需求 3 / 6：t_track 承载 track 信息

- 见第 4 节。除 size / mtime / ext / file_type 外，还记录 duration / sample_rate / channels / lufs / waveform / transcode。
- 「hash → track 文件路径映射」= (work_id, seq) → rel_path，全部走 t_track。

### 5.4 需求 4：transcode / waveform 子目录

- transcode：<缓存目录>/transcode/<seq>_<bitrate>.m4a；临时文件 <缓存目录>/transcode/temp/；
- waveform：<缓存目录>/waveform/<seq>.kwav（KWAV v4，基准 0.05s）；**D6 已确认用 seq.kwav**；
- 旧的 genTranscodeOutputPath(workId, index, bitrate) 改为 (workId, seq, bitrate, audioCacheDir)；
- 清理：遍历 audio_cache/*/transcode，按 atime 做全局上限清理（保持现有 transcodeKeepCount 语义）。

### 5.5 需求 5 / 7：稳定 hash

- **一次性注入**：对每个作品，用**当前 getTrackList 的完全相同顺序**（同样的过滤 + 同样的 orderBy）生成 seq = 0..n-1 写入 t_track；
  这样现有客户端 URL（形如 /media/stream/12345/3）继续有效。
- **D2 高水位计数器**：t_work 新增 track_max_seq（integer）；每次新增 seq = ++track_max_seq，删除不复用；
- 之后一切以 t_track 为准：
  - 新增文件：seq = ++track_max_seq；
  - 删除文件：删除对应行，并清理其 waveform / transcode 文件；
  - 重命名 / 移动：按「先删除后新增」处理（新路径得到新 seq，旧 hash 作废）；
  - 文件内容变化（size/mtime 变）：seq/hash 不变，仅更新属性并让派生缓存失效。
- 路由不再依赖数组下标：parse hash 后按 (work_id, seq) 精确查找；
- 扫描流程调用 syncWorkTracks(workId) 保持 t_track 与磁盘一致；作品首次访问若表内无记录则惰性 seed。

---

## 6. 关键流程设计

### 6.1 seed（一次性注入）

输入：作品 id + WorkLocation。步骤：

1. 用与当前 getTrackList 相同的过滤与排序列出文件（provider 的 entry.relPath 相对媒体库根，去掉 loc.workRelPath 前缀后作 rel_path）；
2. 若 t_track 中该作品已有记录 → 跳过（已注入）；
3. 否则按顺序插入 seq = 0, 1, 2, ...；
4. 同步写入 rel_path / ext / file_type / size / mtime；
5. 把 t_work.track_max_seq 置为 n-1（或最大 seq）。

要点：**排序必须与现状逐字节一致**，否则会改变既有 hash。

### 6.2 增量同步 syncWorkTracks(workId)

1. 列盘上文件（rel_path 集合，含全部 file_type）；
2. 读 t_track 现有行；
3. 逐条匹配 rel_path：
   - 命中：更新 ext / file_type / size / mtime（seq、hash 不变）；size/mtime 变化时让 waveform/transcode/lufs 失效；
   - 新文件：seq = ++track_max_seq 后插入；
   - 表中有、盘上没有：删除行 + 删除其缓存文件；
4. 回写 t_work.track_max_seq。

### 6.3 读取 getTrackList（改为读表）

- 按 work_id 查询 t_track，按 seq 升序；
- 对每行拼出展示字段与兼容字段：
    title    = basename(rel_path)
    subtitle = dirname(rel_path)，作品根为 null
    hash     = makeTrackHash(work_id, seq)
- 返回 TrackItem：{ title, subtitle, hash, ext, duration }；
- 不再在请求路径里做「列盘 + 排序 + 分配 hash」。

### 6.4 waveform 落盘

- 计算：getAudioWaveform(source)（基准 0.05s，源采样率 / 声道）；
- 编码 encodeAudioWaveform → 写 <缓存目录>/waveform/<seq>.kwav（原子写：.tmp → rename）；
- 写 t_track.waveform_path / format / resolution / updated_at；
- 读取：parse hash → 查 t_track.waveform_path → 读文件 → mergeAudioWaveform(resolution) → 返回；
- 文件缺失 / 版本不符 → 视为未命中，重算（惰性重建，D5）。

---

## 7. 代码改造清单（初版）

| 文件 | 改动 |
| --- | --- |
| src/config.ts | 新增 audioCacheFolderDir；transcode* / persistentLUFSCachePath 标记废弃 |
| src/database/schema.ts | 新增 t_track 建表；t_work 增加 track_max_seq（全新库） |
| src/database/migrations/ | 新增「t_track + t_work.track_max_seq」迁移 |
| src/database/init.ts | ensureDir(audioCacheFolderDir) |
| src/filesystem/utils.ts | getTrackList 改为读表；新增 syncWorkTracks / seed / nextSeq；TrackItem 调整 |
| 新增 src/filesystem/trackStore.ts | t_track 的 DB 读写封装 + makeTrackHash / parseTrackHash |
| 新增 src/filesystem/audioCache.ts | 缓存目录 / 路径拼装、原子写、清理 |
| src/filesystem/backend/registry.ts | resolveTrackPath 可直接用 t_track.rel_path |
| src/routes/media.ts | 路由 parse hash → 按 seq 查找；loudnorm 改读写 t_track；transcode 新路径；waveform 落盘 / 读取；移除 PersistentCache |
| src/filesystem/audioProcessor.ts | genTranscodeOutputPath 签名调整 |
| src/filesystem/scannerModules.ts | 扫描时调用 syncWorkTracks |

---

## 8. 迁移步骤（建议分阶段，每阶段可独立上线 / 回滚）

- **Phase 0（结构）**：新增 t_track、t_work.track_max_seq、config、目录；不改变任何行为。
- **Phase 1（稳定 hash）**：实现 trackStore + seed + sync；getTrackList 改读表；路由 parse hash 后按 seq 查找。验收：迁移前后所有作品 hash 一一对应。
- **Phase 2（LUFS）**：loudnorm 改读 t_track；旧 LUFSCache.json 惰性重建、不批量导入。
- **Phase 3（transcode）**：路径切到缓存目录；旧 m4a 惰性重建、不批量迁移；清理逻辑改遍历。
- **Phase 4（waveform）**：计算后落盘并登记 t_track；缺失自动重算。
- **Phase 5（清理）**：移除 LUFSCache.json 写、旧 transcode 目录与旧命名（保留只读兜底一段时间）。

---

## 9. 兼容性与回滚

- hash：seed 复用当前顺序，**存量 URL 不变**；新逻辑只保证「注入后稳定」。
- **D4 已实现**：duration / mtime / durationFail 从 t_work.memo 迁入 t_track，memo 只保留 isContainLyric；
  打开作品（GET /tracks/:id）或手动扫描时惰性迁移历史 memo 时长，未被覆盖的音频由扫描队列 ffprobe 补齐；
  迁移阶段可短暂双写，Phase 1 稳定后停止写 memo 的这三个字段。
- LUFSCache.json、旧 transcode 目录在对应 Phase 完成前**不删除**，可随时回滚到旧实现。
- 远程库：t_track 同样适用；transcode / LUFS 对远程的策略沿用现有约定。

---

## 10. 风险与开放问题

1. **seed 顺序一致性**：依赖 orderBy + 文件类型集合完全一致；建议用 test-data 做「旧 hash vs 新 t_track hash」全量比对作为验收。
2. **并发**：扫描与请求可能同时触发 seed / sync；需要 per-work 串行（内存锁）。
3. **番号冲突**：D1 采用纯番号，若同一番号出现在多个 rootFolder 会共用缓存目录；依赖「番号在 t_work 内唯一」的前提，若未来支持同番号多库需回看 D1。
4. **高水位持久性**：track_max_seq 必须与 seq 插入同事务更新，避免并发下重号。
5. **迁移耗时**：惰性 seed（首次访问 / 首次扫描）优于一次性全量迁移。
6. **sqlite / mysql 差异**：json 列、bigInteger 已在使用，注意迁移写法兼容。

---

## 11. 审批结论

| 编号 | 结论 |
| --- | --- |
| D1 | 已确认：audio_cache/<番号> |
| D2 | 已确认：t_work.track_max_seq 高水位计数器 |
| D3 | 已确认：parse hash 后按 (work_id, seq) 精确查找 |
| D4 | ✅ 已实现：duration/mtime/durationFail 迁入 t_track，memo 只留 isContainLyric；打开作品时惰性迁移，缺失时长由扫描队列补齐 |
| D5 | 已确认：惰性重建（不批量导入旧 LUFSCache.json / 旧 transcode） |
| D6 | 已确认：waveform 文件名为 <seq>.kwav |
| 附加 | t_track 去掉 title/subtitle/hash；rel_path 相对作品目录（v3 修正，原 v2 为相对 rootFolder）；hash 由 work_id+seq 拼出、查询前先 parse |

---

（本文档为 v3 方案；D1–D6 已全部确认。Phase 0–5 已实现，v3 为 rel_path 语义修正。）
