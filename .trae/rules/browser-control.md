# 浏览器控制方式（硬性要求）
浏览器相关的操作（打开页面、点击、截图、检查控制台/DOM 等）**必须使用 Chrome MCP（`mcp__chrome__*` 工具）**。
**禁止使用 Playwright 等其它浏览器自动化方案**（包括但不限于 @playwright/test、playwright-core、puppeteer、selenium）。
如果 Chrome MCP 无法使用（例如 `list_pages`/`new_page` 报 "The browser is already running for ... Use a different userDataDir or stop the running browser first"），
应当**停下来告知用户并说明原因**，由用户处理（关闭已占用的实例、或按需给 Chrome MCP 换 profile/isolated 实例），不要擅自改用其它自动化工具。
