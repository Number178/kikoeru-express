# 服务器配置文件
配置文件保存在服务器工作程序的 config/config.json 文件中。
这个文件只在运行时生成，放置在node工作目录下。
测试运行过程中的config/config.json文件只是一个测试用配置，启动调试服务器的时候会使用。

# 服务器配置文件内容
## rootFolders
rootFolder是kikoeru媒体服务器的库配置，可配置多个库来源，每一个库包含name（名称），和路径（绝对路径）。

## scannerMaxRecursionDepth
scannerMaxRecursionDepth是kikoeru媒体服务器扫描库时的最大递归深度，默认值为2。
