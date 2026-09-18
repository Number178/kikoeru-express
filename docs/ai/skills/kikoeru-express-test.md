---
name: kikoeru-express-server-test
description: "完整的kikoeru-express服务器测试流程: 启动 -> 清空DB -> 重扫入库 -> 验证主页(含截图) -> 关闭。Chrome MCP 驱动。"
version: 1.0.1
author: Hermes Agent
created: 2026-07-30
prerequisites:
  - Node.js >= 22.22.2
  - kikoeru-express项目已构建
  - Chrome DevTools MCP已配置
  - 测试数据文件夹存在且包含音声作品
tags: [kikoeru, server, test, mcp, automation]
toolsets: [terminal, mcp-chrome-devtools]
---

# kikoeru-express服务器完整测试流程

> ⚠️ **浏览器控制方式（硬性要求）**：本流程中的网页操作、截图、控制台检查一律使用 **Chrome MCP（`mcp__chrome__*`）**，
> **禁止使用 Playwright / playwright-core / puppeteer / selenium 等其它浏览器自动化方案**。
> 若 Chrome MCP 无法附加（例如报 `The browser is already running for ... Use a different userDataDir or stop the running browser first`），
> 应停止并告知用户处理，不要自行降级到其它工具。

## 概述

这是一个完整的kikoeru-express媒体服务器测试流程，用于验证服务器的完整功能：
1. 启动kikoeru-express服务器
2. 执行"清空作品库 → 重新扫描入库"流程
3. 使用Chrome MCP进行网页操作和验证
4. 测试完成后关闭服务器

## 前置条件

1. **Node.js环境**: 确保Node.js版本符合项目要求（通常>=22.22.2，参考项目根目录的.nvmrc文件）
2. **项目构建**: 已执行过`npm install`和`npm run build`
3. **配置文件**: `config/config.json`中已正确配置`rootFolders`路径
4. **测试数据**: 配置的文件夹中应包含音声作品文件

## 测试流程

### 步骤1: 启动服务器

```bash
# 进入项目目录
cd /Users/number17/Codes/hermes/kikoeru-workspace/kikoeru-express

# 启动开发服务器（后台运行）
npm run dev

# 验证服务器已启动（等待看到"Express server started on port 8888"日志）
```

**服务器启动成功标志**: 日志中出现`Express server started on port 8888 at 0.0.0.0`

### 步骤2: 检查配置并备份文件夹

```bash
# 查看配置文件中的扫描文件夹配置
cat config/config.json | grep -A3 "rootFolders"

# 通常配置如：
# "rootFolders": [{
#   "name": "main",
#   "path": "/Users/number17/Codes/hermes/kikoeru-workspace/test-data/ScanTest"
# }]

# 备份并替换文件夹
cd /Users/number17/Codes/hermes/kikoeru-workspace/test-data
mv ScanTest ScanTest.backup && mkdir ScanTest
```

### 步骤3: 网页操作 - 第一次扫描（清空）

1. **打开管理页面**: 使用Chrome MCP打开`http://localhost:8888/admin`
2. **导航到扫描页面**: 点击左侧菜单的"扫描"链接
3. **执行扫描**: 点击"扫描本地音声库"按钮
4. **等待完成**: 等待看到"扫描完成: 新增 0 个，跳过 0 个，失败 0 个"的结果

**预期结果**: 由于替换为空的ScanTest文件夹，扫描结果应为0个作品

### 步骤4: 恢复备份并执行第二次扫描

```bash
# 恢复原始文件夹
cd /Users/number17/Codes/hermes/kikoeru-workspace/test-data
rm -rf ScanTest && mv ScanTest.backup ScanTest
```

**网页操作**:
1. **再次点击扫描**: 在同一个扫描页面再次点击"扫描本地音声库"
2. **等待完整扫描**: 这次扫描会耗时较长（几分钟），需要等待所有作品处理完成
3. **监控进度**: 观察处理中的作品数量和进度

**预期结果**: 
- 扫描完成统计（例如："扫描完成: 新增 96 个，跳过 0 个，失败 7 个"）
- 部分作品可能会因网络问题或元数据获取失败

### 步骤5: 验证主页展示

1. **返回主页**: 点击左侧菜单的"回到主页"链接
2. **查看作品列表**: 首页应显示新入库的作品
3. **验证数量**: 检查作品数量是否与预期相符
4. **📸 主页截图**: 使用 `mcp__chrome_devtools__take_screenshot` 截取首页截图，并将截图路径通过 `MEDIA:` 格式展示给用户

> ⚠️ **必须执行**：每次重入库测试完成后，都必须截取主页截图展示给用户。截图使用 `mcp__chrome_devtools__take_screenshot` 工具（不传 filePath，让其自动保存），然后在回复中用 `MEDIA:<截图路径>` 内联展示。

### 步骤6: 关闭服务器

```bash
# 查找并终止服务器进程
# 如果使用Herem Agent的terminal(background=true)启动，可以使用：
hermes process(action='kill', session_id='proc_xxxxxxxx')

# 或者使用系统命令查找并终止进程
ps aux | grep "node.*dist/src/app.js" | grep -v grep | awk '{print $2}' | xargs kill -9
```

## 故障排除

### 服务器启动失败
- **端口占用**: 确保8888端口未被占用，或修改`config.json`中的`listenPort`配置
- **构建问题**: 确保已执行`npm run build`成功
- **依赖问题**: 确认所有依赖已安装，通过`npm install`解决

### 扫描过程问题
- **文件夹权限**: 确保应用有读取测试文件夹的权限
- **网络连接**: 元数据获取需要访问DLSite和HVDB，确保网络通畅
- **超时处理**: 长时间运行需确保浏览器会话不超时

### MCP操作问题
- **元素定位**: 使用`mcp__chrome_devtools__take_snapshot()`获取最新页面快照
- **等待策略**: 使用`mcp__chrome_devtools__wait_for()`等待特定文本出现
- **页面导航**: 使用`mcp__chrome_devtools__click()`前确保元素已加载

## 验证点

1. ✅ 服务器正常启动，监听指定端口
2. ✅ 清空扫描成功，新增0个作品
3. ✅ 重新扫描成功，预期数量的作品入库
4. ✅ 主页正常展示入库作品
5. ✅ 📸 主页截图已通过 MEDIA: 格式展示
6. ✅ 服务器正常关闭，资源释放

## 自动化脚本示例

下面是一个简化的完整流程Python脚本示例（使用Hermes Agent的execute_code工具）：

```python
from hermes_tools import terminal, write_file

def run_kikoeru_test():
    # 1. 启动服务器
    result = terminal("cd /Users/number17/Codes/hermes/kikoeru-workspace/kikoeru-express && npm run dev", background=True)
    
    # 2. 备份文件夹
    terminal("cd /Users/number17/Codes/hermes/kikoeru-workspace/test-data && mv ScanTest ScanTest.backup && mkdir ScanTest")
    
    # 3. 执行扫描等操作需要配合MCP工具...
    
    # 注意：实际操作中需要结合Chrome MCP工具进行网页交互
    
    return "测试流程执行完成"

if __name__ == "__main__":
    print(run_kikoeru_test())
```

## 最佳实践

1. **数据安全**: 重要数据文件夹在执行前应有完整备份
2. **环境隔离**: 测试环境与生产环境隔离
3. **日志监控**: 密切关注服务器日志，特别是错误和异常信息
4. **逐步验证**: 每个步骤后验证预期结果，及时发现和解决问题

## 更新记录

- v1.0.1 (2026-07-30): 强化步骤5 — 主页截图改为必须执行，明确使用 MEDIA: 格式内联展示
- v1.0.0 (2026-07-30): 创建基础测试流程，基于实际执行验证