# 数据库结构
数据库结构全部放在database/schema.js中。
关于迁移：database/migrations中包含了数据库迁移的脚本。

# 数据库描述
* t_circle：作品制作社团数据库，一个作品（work）只有一个社团，一个社团可以制作多个作品
* t_work：作品，一个作品有一个单独的id，作品的实际标记符是类似 “RJ00000000” 的字符串，通过 filesystem/idConverter.js 中定义的转换方式，将字符串转换成一个数字id（对应数据库里的bigint）
* t_tag：作品标签，一个作品可以有多个标签，一个标签也可以被多个作品使用
* t_va：va表示voice actor，即声音演员、配音演员、声优等含义
* t_user：用户数据库
* t_review：作品评论
* t_play_history：用户播放历史记录
* t_translate_task：翻译任务，每一个作品里的单个音频文件的翻译任务
* r_*_*：关系表，用于关联不同的数据库表，例如 t_tag_work 关联 t_tag 和 t_work
* r_tag_work 关联 t_work 和 t_tag
* r_va_work 关联 t_work 和 t_va
