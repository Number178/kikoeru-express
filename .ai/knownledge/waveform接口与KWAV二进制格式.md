# Waveform 接口 / KWAV v4 二进制格式（客户端实现参考）

> 面向 iOS 客户端开发。描述 kikoeru-express 的波形接口调用流程、相关数据接口字段，以及 KWAV v4 二进制解析。
> 服务端实现位置：`src/routes/media.ts`（路由）、`src/filesystem/audioWaveform.ts`（计算）、`src/filesystem/waveformCodec.ts`（编解码）。

---

## 0. 标识与路径约定

- **workId**：作品 id（`t_work.id`），整数，例如 `128949`。
- **seq**：作品内稳定的 track 序号（`t_track.seq`），整数，例如 `1`。新增/删除文件不会复用 seq。
- **hash**：`GET /api/tracks/:id` 返回的节点字段，格式固定为字符串 `"{workId}/{seq}"`，例如 `"128949/1"`。它只是展示/兼容用的表示，服务端不存这个字符串。

⚠️ **重要**：waveform 接口的第二个路径段是**纯整数 seq**，不是 `"{workId}/{seq}"`。即：

```
GET /api/media/calculate/waveform/128949/1      ✅（id=128949, seq=1）
GET /api/media/calculate/waveform/128949/128949/1  ❌（路径段数量不对）
```

客户端从 track 节点拿 `hash` 后需要拆出 seq：

```swift
// hash = "128949/1"
let seq = Int(hash.split(separator: "/").last ?? "") ?? 0
```

---

## 1. 完整交互流程（客户端实现步骤）

> 第 0 步：先做能力探测 `GET /api/caniuse?apiName=waveform`；`supported == false` 时直接降级，不要调用后面的波形接口（见 §2.1）。

1. `GET /api/tracks/:id` 拿到文件树，取某个 `type == "audio"` 节点的 `hash`，拆出 `seq`。
2. `GET /api/media/calculate/waveform/{workId}/{seq}`
   - **200** → 响应体是 KWAV 二进制，直接解析（见 §3）。
   - **202** → 波形尚未就绪。body 是 JSON，含 `notifyUrl`。进入第 3 步。
   - **404** → 这个 track 不存在（与「未就绪」区分开）。
3. `GET {notifyUrl}`（SSE，`text/event-stream`）持续读取事件：
   - `{state:"queued"}` / `{state:"running", percent:0-100}` → 继续等；
   - `{state:"done"}` → 服务端会随即关闭连接；进入第 4 步；
   - `{state:"failed"}` → 计算失败（带 `error`），可提示用户或稍后重试（重新从第 2 步开始）；
   - `{state:"idle"}` → 当前没有进行中的计算任务（本接口不负责启动计算）。正常流程不会出现，出现说明第 2 步没成功启动任务。
4. 再次 `GET /api/media/calculate/waveform/{workId}/{seq}`，此时应返回 **200** + KWAV 二进制。

> **stream_notify 只做通知，不发起计算**：计算始终由第 2 步的 `/calculate/waveform` 请求启动（并发同 track 只算一次）。所以必须先调第 2 步，再连 SSE。

---

## 2. 接口详情

### 2.1 `GET /api/caniuse`（能力探测，支持批量）

判断服务器是否支持某功能，**不要只靠 version**。用这个接口显式查询：

```
GET /api/caniuse?apiName=waveform
GET /api/caniuse?apiName=waveform&apiName=lufs     # 重复传参
GET /api/caniuse?apiName=waveform,lufs             # 逗号分隔
```

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `apiName` | 是 | 一个或多个能力名，可重复传参或逗号分隔；大小写不敏感。目前支持：`waveform` |

| 状态码 | body |
| --- | --- |
| 200 | `{"results":[{"apiName":"waveform","supported":true},{"apiName":"foo","supported":false}]}` |
| 400 | 一个都没传 / 全为空 / 参数校验失败 |

- 结果按**首次出现顺序**去重（大小写不敏感），回显原始写法。
- 不认识的能力返回 `supported:false`（不是错误）。
- 客户端应在使用波形功能前探测 `waveform`，`supported == true` 才调用波形接口；为 false 时降级（例如不显示波形）。

### 2.2 `GET /api/tracks/:id`

获取作品文件树。`id` 为 workId。返回一个**数组**（根节点列表）。

节点结构（只列与波形/播放相关的字段）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `type` | string | `"folder"` / `"audio"` / `"text"` / `"image"` / `"other"` |
| `title` | string | 文件名（含扩展名）或文件夹名 |
| `subtitle` | string \| null | 相对作品目录的子目录路径（POSIX，`"/"` 分隔）；作品根目录为 `null` |
| `hash` | string | 仅文件节点有：`"{workId}/{seq}"` |
| `duration` | number? | 仅 `audio` 节点，**秒**；服务端没有时该字段缺省（不是 null） |
| `workTitle` | string | 作品标题 |
| `mediaStreamUrl` | string | 音频流地址（服务端直出或 offload 地址） |
| `mediaDownloadUrl` | string | 下载地址 |
| `children` | array? | 仅 `folder` 节点 |

`folder` 节点只有 `{type, title, children}`。

### 2.3 `GET /api/media/calculate/waveform/:id/:hash`

取波形数据。`:id` = workId，`:hash` = **纯整数 seq**。

**Query 参数**

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `resolution` | number | 每桶时长（秒）。服务端基准是 `0.05`，取值范围会被 clamp 到 `[0.05, 60]`；`<=0.05` 或不传即返回基准数据。 |
| `bucketDurationSec` | number | `resolution` 的别名（二选一）。 |

> 计算/落盘永远是基准 `0.05s`；更粗的 `resolution` 是服务端在基准数据上合并后返回，不会重新解码。响应里的 `bucketSizeSamples` / `buckets` / 二进制头部会如实反映合并后的结果。客户端也可以只取基准数据、自己在本地合并。

**状态码**

| 状态码 | Content-Type | 含义 / body |
| --- | --- | --- |
| 200 | `application/octet-stream` | KWAV v4 二进制（见 §3） |
| 202 | `application/json` | 未就绪。响应头带 `Retry-After: 1`。body 见下 |
| 404 | `application/json` | 没有这个 track：`{"error":"找不到 track: {id}/{seq}"}` |
| 500 | `application/json` | 找不到该作品所属媒体库：`{"error":"..."}` |

202 body 示例：

```json
{
  "status": "not_ready",
  "workId": 128949,
  "seq": 5,
  "notifyUrl": "/api/media/calculate/waveform/stream_notify/128949/5"
}
```

`notifyUrl` 是相对路径，客户端需拼接服务器 base（与其它 `/api/...` 一致）。

### 2.4 `GET /api/media/calculate/waveform/stream_notify/:id/:hash`

SSE 进度通知。`:id` = workId，`:hash` = **纯整数 seq**。

**响应头**

```
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

**事件格式**（标准 SSE，行分隔，事件之间空行）

```
data: {"state":"queued","percent":0,"updatedAt":1790694739916}

data: {"state":"running","percent":55,"updatedAt":1790694740615}

data: {"state":"done","percent":100,"updatedAt":1790694741004}

```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `state` | string | `queued` / `running` / `done` / `failed` / `idle` |
| `percent` | number | 0–100。`queued` 时为 0；拿不到源时长（很少见）时 `running` 也一直是 0 |
| `error` | string? | 仅 `failed` |
| `updatedAt` | number | 服务端时间戳（epoch 毫秒） |

**行为**

- 连接建立后会**立即推一次当前状态**（可能是 `running`/`done`，不一定从 `queued` 开始）。
- 之后每次进度变化推一次（服务端按 ~250ms 节流）。
- 收到 `done` / `failed` 后服务端**主动结束**响应。
- 每 15 秒一个心跳：`  : keep-alive\n\n`（SSE 注释行，客户端忽略）。
- 若当前**没有进行中的任务**：
  - 若该 track 的波形已落盘可读 → 立即 `{state:"done", percent:100}` 并结束；
  - 否则 → 立即 `{state:"idle", percent:0}` 并结束（**不会启动计算**）。
- track 不存在 → `404` + `{"error":"..."}`（不是 SSE，直接是 JSON 错误）。

### 2.5 相关作品接口（获取 workId / 展示）

| 接口 | 说明 |
| --- | --- |
| `GET /api/work/:id` | 作品元数据。含 `id`、`title`、`memo.totalDuration`（作品总时长，秒，由 `SUM(t_track.duration)` 汇总） |
| `GET /api/work/:id/fileinfo` | 作品所在媒体库/路径信息：`rootFolder{name,path,type,writable}`、`dir`、`fullPath`、`writable` |
| `GET /api/tracks/:id` | 见 §2.1 |

---

## 3. KWAV v4 二进制格式

Little-endian。头部固定 **40 字节**。

### 3.1 头部

| 偏移 | 字节 | 类型 | 字段 | 说明 |
| --- | --- | --- | --- | --- |
| 0 | 4 | ASCII | `magic` | 固定 `"KWAV"`（0x4B 0x57 0x41 0x56） |
| 4 | 1 | u8 | `version` | `4` |
| 5 | 1 | u8 | `flags` | bit0=有 peaks，bit1=有 rms，bit2=有 pos/neg。服务端目前固定 `0b111 = 7` |
| 6 | 1 | u8 | `quantBits` | `8`（每样本 1 字节） |
| 7 | 1 | u8 | `channels` | 声道数（1 或 2） |
| 8 | 8 | f64 LE | `durationSec` | 时长（秒）= 实际解码帧数 / sampleRate |
| 16 | 4 | u32 LE | `sampleRate` | 源采样率（不重采样） |
| 20 | 4 | u32 LE | `bucketSizeSamples` | 每桶**每声道**样本数（帧数） |
| 24 | 4 | u32 LE | `buckets` | 桶数 |
| 28 | 4 | f32 LE | `dbFloor` | 量化下限，目前 `-100` |
| 32 | 4 | f32 LE | `dbCeil` | 量化上限，目前 `0` |
| 36 | 4 | u32 LE | `reserved` | `0` |

派生量：`bucketDurationSec = bucketSizeSamples / sampleRate`。

### 3.2 数据区（紧跟头部）

按 **块** 排列，每块是 `channels × buckets` 个 u8；块内**声道优先**：

```
块顺序（存在才写）：
  1) peaks      若 flags & 0x01
  2) rms        若 flags & 0x02
  3) posPeaks   若 flags & 0x04
  4) negPeaks   若 flags & 0x04

块内索引： arr[c * buckets + i]   // c = 声道下标，i = 桶下标
```

总长度校验：
```
blocks = (flags&1 ? 1:0) + (flags&2 ? 1:0) + (flags&4 ? 2:0)
expectedLength = 40 + blocks * channels * buckets
```

### 3.3 反量化（u8 → dB）

```
db = dbFloor + (byte / 255) * (dbCeil - dbFloor)
```

即每级 = `(dbCeil - dbFloor)/255 = 100/255 ≈ 0.392 dB`，四舍五入误差 ≤ 0.196 dB。

### 3.4 各数组含义

- `peaks`：每个桶内 `max|s|` 的 dBFS（对称包络）。
- `rms`：`sqrt(mean(s^2))` 的 dBFS（能量带）。
- `posPeaks`：`max(s, 0)` 的 dBFS（正半周峰值）。
- `negPeaks`：`max(-s, 0)` 的 dBFS（负半周峰值）。

绘制真实波形时：以 0 为基线，`pos` 向上、`neg` 向下；`peaks` 画对称包络，`rms` 画能量带。四个数组都是非负 dB 幅度（最小 `dbFloor`）。

### 3.5 时间 ↔ 桶

```
桶下标:  i   = floor(t * sampleRate / bucketSizeSamples)
桶起点:  t_i = i * bucketSizeSamples / sampleRate
```

（服务端用整数样本换算，避免浮点边界错位。）

---

## 4. Swift 解析参考实现

```swift
struct KWAV {
    let version: UInt8
    let flags: UInt8
    let channels: Int
    let durationSec: Double
    let sampleRate: UInt32
    let bucketSizeSamples: UInt32
    let buckets: Int
    let dbFloor: Float
    let dbCeil: Float
    let peaks: [[Float]]      // [channel][bucket]，dB
    let rms: [[Float]]
    let posPeaks: [[Float]]
    let negPeaks: [[Float]]

    var bucketDurationSec: Double {
        sampleRate > 0 ? Double(bucketSizeSamples) / Double(sampleRate) : 0
    }

    static func parse(_ data: Data) throws -> KWAV {
        let b = [UInt8](data)
        guard b.count >= 40, b[0] == 0x4B, b[1] == 0x57, b[2] == 0x41, b[3] == 0x56 else {
            throw KWAVError.badMagic
        }
        let version = b[4]
        guard version == 4 else { throw KWAVError.unsupportedVersion(version) }
        let flags = b[5]
        let quantBits = b[6]
        guard quantBits == 8 else { throw KWAVError.unsupportedQuant(quantBits) }

        let channels = Int(b[7])
        let durationSec = Self.f64LE(b, 8)
        let sampleRate = Self.u32LE(b, 16)
        let bucketSizeSamples = Self.u32LE(b, 20)
        let buckets = Int(Self.u32LE(b, 24))
        let dbFloor = Self.f32LE(b, 28)
        let dbCeil = Self.f32LE(b, 32)

        let blocks = ((flags & 0x01) != 0 ? 1 : 0)
                   + ((flags & 0x02) != 0 ? 1 : 0)
                   + ((flags & 0x04) != 0 ? 2 : 0)
        guard b.count >= 40 + blocks * channels * buckets else { throw KWAVError.truncated }

        var off = 40
        func readBlocks() -> [[Float]] {
            var out: [[Float]] = []
            for _ in 0..<channels {
                var arr = [Float](repeating: 0, count: buckets)
                for i in 0..<buckets {
                    arr[i] = dbFloor + (Float(b[off + i]) / 255.0) * (dbCeil - dbFloor)
                }
                off += buckets
                out.append(arr)
            }
            return out
        }

        let peaks    = (flags & 0x01) != 0 ? readBlocks() : []
        let rms      = (flags & 0x02) != 0 ? readBlocks() : []
        let posPeaks = (flags & 0x04) != 0 ? readBlocks() : []
        let negPeaks = (flags & 0x04) != 0 ? readBlocks() : []

        return KWAV(version: version, flags: flags, channels: channels,
                    durationSec: durationSec, sampleRate: sampleRate,
                    bucketSizeSamples: bucketSizeSamples, buckets: buckets,
                    dbFloor: dbFloor, dbCeil: dbCeil,
                    peaks: peaks, rms: rms, posPeaks: posPeaks, negPeaks: negPeaks)
    }

    private static func u32LE(_ b: [UInt8], _ o: Int) -> UInt32 {
        UInt32(b[o]) | UInt32(b[o+1]) << 8 | UInt32(b[o+2]) << 16 | UInt32(b[o+3]) << 24
    }
    private static func f32LE(_ b: [UInt8], _ o: Int) -> Float {
        Float(bitPattern: u32LE(b, o))
    }
    private static func f64LE(_ b: [UInt8], _ o: Int) -> Double {
        var bits: UInt64 = 0
        for i in (0..<8).reversed() { bits = (bits << 8) | UInt64(b[o + i]) }
        return Double(bitPattern: bits)
    }
}

enum KWAVError: Error { case badMagic, unsupportedVersion(UInt8), unsupportedQuant(UInt8), truncated }
```

---

## 5. iOS 侧消费 SSE 的要点

- SSE 是普通的 `text/event-stream` 响应，用流式读取即可（iOS 15+ 可用 `URLSession.bytes(for:)`）：

```swift
let (bytes, response) = try await URLSession.shared.bytes(for: request)
guard (response as? HTTPURLResponse)?.statusCode == 200 else { /* 404 等 */ }
for try await line in bytes.lines {
    if line.hasPrefix("data: ") {
        let json = String(line.dropFirst(6))
        // 解析 {state, percent, error?, updatedAt}，state == "done" 时结束并重新请求数据接口
    }
    // 以 ":" 开头的是心跳注释，忽略
}
```

- 服务端会在 `done`/`failed` 后关闭连接，读循环会自然结束；但客户端仍应处理用户主动取消（取消 Task / `URLSessionTask.cancel()`）。
- 不要基于 `queued` 做完成判断，只认 `done`（`failed` 视为失败）。
- 建议设置较宽松的请求超时（或 `timeoutIntervalForRequest`），因为长文件计算 + 排队可能超过默认 60s。

---

## 6. 工程注意事项

1. **先请求数据接口再连 SSE**：`/calculate/waveform` 才启动计算；`stream_notify` 只订阅。只连 SSE 会拿到 `idle`。
2. **202 不等于失败**：这是「已受理、正在后台计算」。
3. **并发去重**：服务端对同一 `(workId, seq)` 的计算做了去重，同一 track 的多个客户端/多次请求只会实际解码一次。
4. **缓存**：波形结果落盘在服务器 `<audio_cache>/<workId>/waveform/<seq>.kwav`，之后数据请求直接读盘返回（秒级）。文件内容变化时服务端会自动失效重算。
5. **分辨率**：服务端存储永远是基准 `0.05s`。客户端若要更粗的波形，传 `resolution`，或自行在本地对基准桶做 max/能量平均合并。
6. **计算耗时参考**（开发机实测，供 UI 预期，不保证各环境一致）：
   - 216s m4a（44.1kHz 立体声）：约 **0.24s**；
   - 1866s（31 分钟）flac：约 **1.1s**。
   多个不同 track 同时请求时，服务端是**串行**处理重型任务的，后面的会排队。
7. **失败重试**：收到 `failed` 后重新调用 `/calculate/waveform`（会重新启动一次计算），再连 SSE。
8. **远程媒体库**：同样支持；首次计算会完整下载解码一次，之后走落盘缓存。计算期间 `stream_notify` 会持续给进度（大文件可能较久）。
9. **绘制**：`posPeaks`/`negPeaks` 画非对称波形（更真实）；`peaks` 画对称包络；`rms` 画能量。dB 值可先映射到 0–1（例如 `(max(db,-60)+60)/60`）再乘像素高度。
