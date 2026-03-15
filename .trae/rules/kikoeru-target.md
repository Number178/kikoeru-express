
本服务器后端旨在达到类似emby/plex/komga类似的媒体管理功能。
管理的目标是一个称作音声的多媒体作品。
每一个音声可以称作一个“作品”或者“Work”，
kikoeru-express/database/schema.js中定义了整个后端数据库，其中的核心就是t_work表，里面每一行存储了一个作品的对应的信息。

# 作品ID
作品通过一个id数字来标识，在数据库中id是一个整数，然而对于用户来说，id应当转换成一个Code字符串，在idConverter.js中定义了id和code的转换规则。

# 作品文件夹
每一个作品有一个对应的文件夹（用root_folder + dir相对路径标记），root_folder是一系列已知的文件路径库，方便用户添加不同路径下的作品，kikoeru-express/config.js中定义了rootFolders，每个元素都是一个路径字符串，用户可以在这个数组中添加不同的路径。

每一个作品的文件夹路径都是唯一的，用户可以通过这个路径来访问到这个作品的所有文件。

文件夹内包含了丰富的文件，包括音声文件、封面图片、字幕文件等。

# 作品Track，文件内容
音声作品的主要内容是track，也就是音频文件，为了方便，这些track也指代图片、字幕文件等其他文件类型。kikoeru-express/routes/metadata.js中定义了一系列和作品track/元数据/媒体文件相关的网络api，例如'/tracks/:id'获取作品的所有track信息（树形结构）。