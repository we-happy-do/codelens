# AGENTS.md — CodeLens 仓库协作规范

## 项目定位

CodeLens 是一个极简、开箱即用的 TypeScript 全栈（Next.js App Router）Web 问题定位工具：
- 后端通过环境变量配置只读 `HomeRepo` 目录与本机 `OpenCode CLI`，以受限只读模式检索 `docs/wiki/` 与源码线索。
- 前端为极简中文单页问答界面，无登录墙、无数据库、无仓库选择器，所有输出均为固定模板纯文本渲染。

## 安全与架构红线

1. **零 Shell 拼接**：调用 OpenCode 必须使用 `child_process.spawn` / `execFile` 数组传参（`shell: false`），用户输入仅通过 `stdin` 传递，绝不进入命令行参数。
2. **严格输入白名单**：`POST /api/ask` 仅接受 `{ question, errorLog? }`（Zod `.strict()`），拒绝任何额外字段。
3. **Fail-Closed 固定 Schema 输出**：服务端必须校验 `AskAnswerSchema`（`.strict()`），并执行敏感信息检测与路径脱敏；任何自由文本、多余字段、代码块、HTML 或高危密钥一律拦截为 `OUTPUT_POLICY_VIOLATION`，严禁原样透传。
4. **Prompt 隔离与越权拦截**：不可信用户输入必须包裹在固定分隔边界内，且高危越权/命令执行/敏感文件读取请求在调用模型前直接拦截为 `POLICY_BLOCKED`。
5. **纯文本前端渲染**：严禁使用 `dangerouslySetInnerHTML` 或任意未转义 HTML 渲染。
6. **测试隔离**：所有测试与 UI 截图验收必须使用 `tests/fixtures/fake-home-repo` 与 `tests/fixtures/fake-opencode.mjs`，严禁读取真实业务仓或真实凭据。

## 常用验证命令（Node 24）

```bash
fnm exec --using=24 -- npm run check
fnm exec --using=24 -- npm run verify
fnm exec --using=24 -- npm run wiki:index -- --check
fnm exec --using=24 -- npm run check:pr-docs
fnm exec --using=24 -- npm run verify:evidence -- --screenshots-only
```
