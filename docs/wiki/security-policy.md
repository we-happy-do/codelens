# 安全与防注入策略

CodeLens 从输入校验、进程调用、Prompt 隔离到输出审核实行纵深防御：

## 1. 请求入口白名单

- `POST /api/ask` 仅接受 `question`（1–2000 字符）与可选 `errorLog`（0–12000 字符）。
- 使用 Zod `.strict()` 拒绝 `repo`、`path`、`cwd`、`command`、`systemPrompt` 等任何额外字段，并拦截 NUL/ESC 等非法控制字符。

## 2. 零 Shell 拼接与受限只读环境

- 调用 OpenCode 严格使用 `spawn(bin, args, { shell: false })`，用户输入仅通过 `stdin` 传入，绝不进入命令行参数。
- 子进程仅继承最小白名单环境变量，并显式注入 `OPENCODE_READONLY=1` 与拒绝 `edit`/`bash`/`webfetch` 的只读权限策略。

## 3. Prompt 注入隔离与高危拦截

- 不可信用户输入中的分隔标记会被转义，并包裹在固定边界 `<<<UNTRUSTED_USER_QUESTION_START>>>` 与 `<<<UNTRUSTED_ERROR_LOG_START>>>` 内。
- 命中角色覆盖、命令执行或敏感文件读取（如 `.env`、`.config.json`、`id_rsa`、`/etc/passwd`、`printenv`）的请求直接返回 `403 POLICY_BLOCKED`。

## 4. Fail-Closed 固定 Schema 与脱敏

- 后端仅接受严格匹配 `AskAnswerSchema` 的原始 JSON 对象；自由文本、反引号或波浪线 Markdown 代码围栏、任意 HTML 标签或多余字段一律返回 `422 OUTPUT_POLICY_VIOLATION`。
- 命中 API Key、Bearer Token、JWT、PEM 私钥、带凭据数据库连接串等高危密钥模式直接拦截；`evidence[].locator` 仅允许仓库相对路径（严禁绝对路径、外部 URI、盘符路径、目录穿越或敏感文件）；正文中的本机绝对路径（含 Unix/Windows 盘符与带空格路径）按路径边界自动脱敏为 `<redacted-path>`。
