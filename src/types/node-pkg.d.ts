interface Pkg {
  [key: string]: unknown;
}

declare namespace NodeJS {
  interface Process {
    pkg?: Pkg; // 使用node pkg打包之后会往process挂载这个对象，用来区分独立打包环境
  }
}
