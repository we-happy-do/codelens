# 架构总览

CodeLens 采用单进程 Next.js（App Router，`output: "standalone"`）极简全栈架构：

## 目录结构

- `src/app/page.tsx`：极简中文单页入口。
- `src/app/api/health/route.ts`：后端健康检查接口，检测 HomeRepo 目录与 OpenCode CLI 可用性，不泄露任何路径或配置。
- `src/app/api/ask/route.ts`：问题定位接口，收口请求解析并委托 `src/lib/ask-service.ts`。
- `src/lib/config.ts`：环境变量加载与目录合法性校验。
- `src/lib/schemas.ts`：请求与输出的 Zod strict Schema 及统一错误码定义。
- `src/lib/security.ts`：Prompt 注入检测、不可信输入分隔封装、Fail-Closed 输出校验与敏感信息脱敏。
- `src/lib/opencode.ts`：基于 `child_process.spawn`（`shell: false`）的只读 OpenCode 执行器，通过 `stdin` 传递隔离后的 Prompt 并执行超时与输出上限控制。
- `src/components/`：纯文本固定模板结果卡片与页面内内存态会话工作区。

## 请求处理管线

1. 解析 JSON 请求体并执行 `AskRequestSchema.strict()` 校验；
2. 执行 `detectPromptInjection` 越权意图检测；
3. 校验 `CODELENS_HOME_REPO_DIR` 等后端环境变量；
4. 使用 `buildIsolatedPrompt` 封装不可信输入并通过 `stdin` 传入受限只读 `OpenCode` 子进程；
5. 对子进程输出执行 `validateAndSanitizeOutput`（Fail-Closed Schema + 密钥拦截 + 路径脱敏）；
6. 返回统一 JSON 契约供前端固定模板纯文本渲染。
