# LUFS 计算函数执行速度测试 demo

针对服务器 [src/filesystem/audioProcessor.ts](../src/filesystem/audioProcessor.ts) 里响度测量函数的独立速度测试，
目前共 **2 个对照实现**：

| # | 被测函数 | 做法 |
| --- | --- | --- |
| 1 | `calculateLUFS` | 整段 loudnorm(`print_format=json`)：内部两遍处理+归一化音频输出，慢，作为基准 |
| 2 | `calculateLUFSReadOnly` | 整段 `ebur128=framelog=quiet` 只读统计：单遍、不输出归一化音频，快 4~6 倍 |

> **结论（已落地）**：整段 ebur128 已经足够快，因此线上 `/calculate/loudnorm` 直接使用 `calculateLUFSReadOnly`，
> **本地和远程都不再分段**。原来参与对比的两个「分段抽中段+拼接」实现已随生产代码一起删除
> （分段要为每个区间单独起一次解码/连接；对远程直链更是每条连接 2~35s 且约 12% 直接超时）。

## 一条命令运行

```bash
cd bench && ./run.sh          # 默认: 30s 与 300s 两个合成音频
# 或从仓库根目录:
./bench/run.sh 60 600 1800 --iter 3
```

参数:
| 参数 | 说明 |
| --- | --- |
| `60 600 1800` | 时长列表(秒)，每个时长会生成一个合成 WAV 分别测试 |
| `--iter N` | 每个(实现, 文件)重复 N 次，默认 1 |
| `--verbose` | 打印实现内部 ffmpeg 日志（默认静默） |
| `--keep` | 保留生成的临时音频 |
| 环境变量 `FFMPEG_BIN` | 覆盖 ffmpeg 路径 |

## 说明与注意点

- demo 用 ffmpeg 生成单声道 16bit/44.1kHz 正弦波 WAV 作为测试素材。
- 被测代码懒加载服务器编译产物 `dist/src/filesystem/audioProcessor.js`（即线上同一份代码）。
  改了 `src` 后先 `npm run build` 再跑 demo；表头会打印所加载模块的路径与编译时间。
- loudnorm 与 ebur128 都是 BS.1770/EBU R128 测量，`input_i` 应接近（对照行偏差 <1 LUFS 提示 ok）。
  ebur128 汇总按 1 位小数打印，格式化后与 loudnorm 2 位小数约有 ±0.05 LU 显示差；
  且只读模式没有归一化输出，`output_*`/归一化字段为空字符串。
- 短音频(<90s 左右) 原切分函数会自动回退为整段测量；该函数已移除，现在两种实现都是整段测量。

## 新增一个实现来对比速度

编辑 [impls.ts](impls.ts) 的 `IMPLEMENTATIONS` 数组，push 一项即可，例如:

```ts
{
  id: 'calculateLUFSNative',
  description: '新的优化实现',
  run: async (p) => { ... },
}
```

重新 `./run.sh` 后表格自动多一行。需要服务器新代码时同步导出（在 audioProcessor.ts 里 export 并 rebuild）。
