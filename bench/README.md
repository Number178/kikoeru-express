# LUFS 计算函数执行速度测试 demo

针对服务器 [src/filesystem/audioProcessor.ts](../src/filesystem/audioProcessor.ts) 里的
`calculateLUFS` 与 `calculateLUFSSplit` 两个响度测量函数的独立速度测试。
后续新增/优化实现时在本 demo 里对比耗时。

## 一条命令运行

```bash
cd bench && ./run.sh          # 默认: 30s 与 300s 两个合成音频
# 或从仓库根目录:
./bench/run.sh 30 300 1800 --iter 3
```

参数:
| 参数 | 说明 |
| --- | --- |
| `30 300 1800` | 时长列表(秒)，每个时长会生成一个合成 WAV 分别测试 |
| `--iter N` | 每个(实现, 文件)重复 N 次，默认 1 |
| `--verbose` | 打印实现内部 ffmpeg 日志（默认静默） |
| `--keep` | 保留生成的临时音频 |
| 环境变量 `FFMPEG_BIN` | 覆盖 ffmpeg 路径 |

## 测的是什么

demo 用 ffmpeg 生成一段单声道 16bit/44.1kHz 正弦波 WAV，然后依次调用被测实现并统计墙钟耗时:

- `calculateLUFS` —— 整段音频跑 `loudnorm=print_format=json`，解析 stderr 中的 JSON 结果；
- `calculateLUFSSplit` —— 先 ffprobe 探测时长，按 30/60/120s 区间只抽取每段中间 10s 拼接成
  一个文件再跑 loudnorm（时长 <90s 时自动回退为整段计算）。

被测代码直接懒加载服务器编译产物
`dist/src/filesystem/audioProcessor.js`（即线上运行的同一份代码）。**修改了服务器源码后，
先执行 `npm run build` 刷新 dist，再跑本 demo** —— demo 头部会打印所加载模块的路径与编译时间以便核对。

表格中每行都会输出返回的 `input_i / input_tp` 供正确性对照：新实现的结果应与整段 loudnorm
参考值接近（偏差 1 LUFS 以内视为 ok；分段抽样本就有一定误差）。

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
