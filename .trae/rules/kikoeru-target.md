
本服务器后端旨在达到类似emby/plex/komga类似的媒体管理功能。
管理的目标是一个称作音声的多媒体作品。
每一个音声可以称作一个“作品”或者“Work”，
kikoeru-express/database/schema.js中定义了整个后端数据库，其中的核心就是t_work表，里面每一行存储了一个作品的对应的信息。

# 作品ID
作品通过一个id数字来标识，在数据库中id是一个整数，然而对于用户来说，id应当转换成一个Code字符串，在idConverter.js中定义了id和code的转换规则。

