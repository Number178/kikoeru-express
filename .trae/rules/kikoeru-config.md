# 服务器配置文件
配置文件保存在服务器工作程序的 config/config.json 文件中。
这个文件只在运行时生成，放置在node工作目录下。
测试运行过程中的config/config.json文件只是一个测试用配置，启动调试服务器的时候会使用。

# 服务器配置文件内容
## rootFolders
rootFolder是kikoeru媒体服务器的库配置，可配置多个库来源，每一个库包含name（名称），和路径（绝对路径）。

## scannerMaxRecursionDepth
scannerMaxRecursionDepth是kikoeru媒体服务器扫描库时的最大递归深度，默认值为2。

# 服务器配置文件更新原则
默认情况下，第一次启动时，app.js同目录的config文件夹没有config.json文件，此时config.js脚本会根据默认配置生成一个config.json文件。
并写入默认值，当后续config.js更新了，增加了新的字段配置，如果用户还没有更新过config配置，则新的字段只会存在于内存里，不会写入到config.json文件中。
如果用户更新过，配置就会写入本地的config.json文件。

