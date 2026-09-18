# 作品文件夹
每一个作品有一个对应的文件夹（用root_folder + dir相对路径标记）。root_folder是一系列已知的媒体库，方便用户添加不同位置下的作品；kikoeru-express 在 `config/config.json` 中定义 `rootFolders`。

媒体库目前支持两种类型：

- **本地库**（`{ name, type?: 'local', path }`）：本机绝对路径，**可读可写**；
- **远程库**（`{ name, type: 'openlist', url, basePath, ... }`）：通过 OpenList 访问，**只读**，唯一例外是 CC 自定义作品的自动改名。远程库不支持文件监听，需要手动扫描入库。

`type` 缺省为 `'local'`，旧的纯路径配置无需改动即可继续使用；两类媒体库可以混合配置。

每一个作品的文件夹路径都是唯一的，用户可以通过这个路径来访问到这个作品的所有文件。

代码层面，所有 rootFolder 的文件访问都经由 `src/filesystem/backend/` 的 provider 抽象层，媒体库内部统一使用 POSIX 相对路径（`/` 分隔、无前导斜杠），对外文件名统一 NFC 规范化。

文件夹内包含了丰富的文件，包括音声文件、封面图片、字幕文件等。

# 作品Track，文件内容
音声作品的主要内容是track，也就是音频文件，为了方便，这些track也指代图片、字幕文件等其他文件类型。kikoeru-express/routes/metadata.js中定义了一系列和作品track/元数据/媒体文件相关的网络api，例如'/tracks/:id'获取作品的所有track信息（树形结构）。

# 作品Track，Hash
这个服务器对于每一个Track都有一个唯一的所谓hash定义，这个hash的计算非常原始、非常不正确，它的工作原理是，递归获取作品文件夹下所有的文件路径，按相对路径字典序排序后，用排序后的序号作为作品内标记。
一个Track的hash = 作品id + '/' + 序号，例如 ‘222222/4’ 就是一个Track的hash，它代表222222这个作品内的第4个Track。
可以预见的是，这种hash计算方法有明显的问题，如果作品内文件有增减，那么这个hash就会改变，这会导致很多问题，例如用户收藏的Track列表会失效。
