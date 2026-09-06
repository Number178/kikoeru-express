#!/usr/bin/env bash
# LUFS 计算速度测试 —— 一条命令跑起来（自动编译 TS 再执行）
# 用法:
#   ./run.sh                       # 默认测试 30s 与 300s 两个音频
#   ./run.sh 30 300 1800 --iter 3  # 自定义时长、重复次数
#   ./run.sh --help                # 全部参数说明
set -euo pipefail
cd "$(dirname "$0")"

if [[ -x ../node_modules/.bin/tsc ]]; then
  TSC=../node_modules/.bin/tsc
else
  TSC="npx --no-install tsc"
fi

"$TSC" -p tsconfig.json
exec node out/lufs-bench.js "$@"
