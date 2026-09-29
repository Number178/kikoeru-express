#!/usr/bin/env node
/**
 * ts-runtime.js —— 让 node 直接执行仓库里的 TypeScript 源码，无需先跑 tsc。
 *
 * 为什么需要它:
 *   package.json 是 "type": "commonjs"，而 src 下的 .ts 用的是 ESM 语法，平时由 tsc
 *   编译成 CommonJS 再运行。Node 22 内置的 --experimental-strip-types 只会“擦除类型”，
 *   不会把 import/export 转成 require，所以直接 `node src/xxx.ts` 会报
 *   "Cannot use import statement outside a module"。
 *
 * 做法:
 *   用项目已有的 esbuild，在 require 阶段把每个 .ts 文件即时转成 CommonJS 交给 Node 执行。
 *   没有中间产物落盘，node 一条命令即可运行 Typescript 源码，仍属于“直接运行”。
 *
 * 关于目录:
 *   src/config.ts 用 __dirname 推算数据目录（config / sqlite / covers），它假设运行的是
 *   dist/src 下的编译产物。这里把 src/** 映射成等价的“虚拟路径” dist/src/**，使 __dirname
 *   与线上一致；相对 import 依旧解析到真实源文件。
 *
 * 用法:
 *   node --require ./scripts/ts-runtime.js scripts/peaks-demo.ts <audio>
 *   （package.json 里已包成 npm run peaks:demo）
 *
 * 注意: 这是给本地脚本 / 调试用的开发工具，不参与线上运行。
 */

const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const SRC_ROOT = path.join(REPO_ROOT, 'src');
const VIRTUAL_SRC_ROOT = path.join(REPO_ROOT, 'dist', 'src');
const TARGET = 'node' + process.versions.node.split('.')[0];

const defaultLoader = require.extensions['.ts'];

require.extensions['.ts'] = function loadTypeScript(module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const { code } = esbuild.transformSync(source, {
    loader: 'ts',
    format: 'cjs',
    target: TARGET,
    sourcefile: filename,
    sourcemap: 'inline',
  });

  // src/** 使用 dist/src/** 作为 __dirname/__filename，让 config.ts 的数据目录推算正确。
  let compileFilename = filename;
  if (filename === SRC_ROOT || filename.startsWith(SRC_ROOT + path.sep)) {
    compileFilename = path.join(VIRTUAL_SRC_ROOT, path.relative(SRC_ROOT, filename));
  }
  module._compile(code, compileFilename);
};

module.exports = { defaultLoader };
