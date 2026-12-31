# CodeLens 极简版

基于后端只读 **OpenCode CLI** 与 **HomeRepo** 的防注入中文 Web 问题定位工具。

## 核心特性

- **极简架构**：Next.js（App Router）+ TypeScript + Zod + Vitest + Playwright，无登录墙、无数据库、无仓库选择器。
- **后端受控配置**：代码库路径与 OpenCode 运行参数完全由服务端环境变量控制，Web 端无法感知或覆盖。
- **多层安全防线**：
  - `spawn`/`execFile` 数组传参，零 shell 拼接，用户输入不进入命令行参数；
  - Prompt 固定分隔边界隔离 + 高危越权意图前置拦截（`POLICY_BLOCKED`）；
  - Fail-Closed 固定 JSON Schema 校验 + 敏感信息拦截与绝对路径脱敏（`OUTPUT_POLICY_VIOLATION`）；
  - 前端全程纯文本模板渲染，禁止 HTML 注入。

## 环境变量配置

参考 [`.env.example`](.env.example)：

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `CODELENS_HOME_REPO_DIR` | 是 | — | 后端只读分析的 HomeRepo 绝对路径（必须为已存在目录） |
| `CODELENS_OPENCODE_BIN` | 否 | `opencode` | 本机 OpenCode CLI 可执行文件名称或路径 |
| `CODELENS_OPENCODE_ARGS` | 否 | `["run","--format","json"]` | OpenCode CLI 只读运行参数（JSON 数组或空格分隔） |
| `CODELENS_TIMEOUT_MS` | 否 | `45000` | 单次分析超时时间（毫秒，范围 `1000`–`180000`） |

## 接口契约

- `GET /api/health`：返回 `{ status, opencodeReady, repoReady, timestamp }`，绝不泄露本机绝对路径或内部配置。
- `POST /api/ask`：仅允许 `{ question: string, errorLog?: string }`，拒绝任何额外字段；返回固定 Schema 结构化结论或统一错误码（`INVALID_REQUEST` / `POLICY_BLOCKED` / `OUTPUT_POLICY_VIOLATION` / `BACKEND_UNAVAILABLE` / `TIMEOUT`）。

## 本地开发与验收（Node 24）

```bash
fnm exec --using=24 -- npm install
fnm exec --using=24 -- npm run check
fnm exec --using=24 -- npm run verify
fnm exec --using=24 -- npm run wiki:index -- --check
fnm exec --using=24 -- npm run check:pr-docs
fnm exec --using=24 -- npm run verify:evidence -- --screenshots-only
```

更多文档请参阅 [`docs/wiki/index.md`](docs/wiki/index.md)。
