---
title: 适配器与受控推理
category: inference
summary: OpenCode/AGY/Codex 三适配器隔离执行、目标审批与本地网关绑定、封闭输出、合成截图与上线前实机验收
---

# 适配器与受控推理

本文记录 CodeLens 推理进程与三类外部 CLI 适配器的隔离与校验契约（2026-12-29）。

## 三类独立适配器 (`opencode` / `agy` / `codex`)

- 适配器统一注册于 `src/services/inference/adapters/registry.ts`，使用部署者固定的二进制绝对路径，以 `shell: false` 非交互 stdio 方式调用，禁用 shell、内置工具、MCP、工作区自动发现、插件、历史记录、自动更新与联网搜索。
- 每次推理请求在 `src/services/inference/isolation.ts` 中创建独占 `0700` 临时工作目录与最小白名单环境变量，启动独立进程组；超时后向整个进程组（`-pid`）发送终止信号并彻底清理临时目录，防止孤儿进程驻留或 stderr 凭据泄露。
- 遇到二进制缺失、参数不兼容、隔离未验证（`isolation_not_verified`）或超时时一律 fail-closed 返回安全错误码（`backend_unavailable`），绝不静默降级或自动切换后端。

## 默认拒绝外发与外部提供方风险

- **Web 层默认拒绝**：除非部署者在策略中针对 `(projectId, backendId, destination)` 显式设置 `allowSnippetTransmission: true` 并将目标列入 `approvedDestinations`，否则系统默认拒绝将任何 Wiki 或源码片段发送至推理后端。
- 2026-12-29 起，Web 在检索后复核项目权限和所选后端，再将获批目的地通过内部 IPC 传给推理端。推理端在探测 CLI 前核对项目、后端、默认目的地和本地只读路由。任一缺失或不匹配均拒绝执行，诊断接口返回 503。权限撤销仍返回 403。
- CLI 及其子进程只能通过已连接的 Unix 网关描述符 3 访问模型。启动器先连接部署者指定的专用套接字，再加载 seccomp 过滤器并执行 CLI。部署者负责确保网关只转发到该目标、套接字目录不可被推理用户替换。普通联网 CLI 若无法使用该描述符，须保持不可用。配置与依赖见[部署指南](../deployment.md)。
- 外部模型提供方对已发送受控片段的可见性、日志留存与合规边界由部署者自行评估并在审批目标前确认。

## 封闭词表 JSON 校验与真机验证

- 模型仅允许输出通过 Zod 严格校验的封闭枚举 JSON：`outcome`、`confidence`、`categoryCode`、`actionCode`、部署者白名单内的 `moduleAlias`，以及服务器签发的 `EV-1..EV-8` 证据 ID；任何自由文本、未注册别名或非法证据 ID 均会被服务端拒绝。
- 自动化测试中的测试替身（fake adapters）与宿主机真实二进制验证严格区分；实时探针通过 `npm run verify:adapters:live` 执行并记录真实可用性与隔离状态（2026-12-29）。操作步骤见 [适配器实机验证指南](../adapter-verification.md) 与 [架构与三进程隔离](./architecture-and-isolation.md)。

## 合成截图的判读

2026-12-29 起，`npm run verify:evidence -- --screenshots-only` 为三个后端分别生成带 `-evidence` 后缀的版本标识。仅 OpenCode 替身提供诊断所需参数，AGY 和 Codex 替身用于展示参数不兼容时的不可用状态。双视口截图可核对后端身份、状态和界面呈现，无法证明宿主机 CLI 已安装或隔离生效。

## 上线前实机验收

2026-12-29 交付时，OpenCode、AGY、Codex 均为 `LIVE_BLOCKED`（`isolation_not_verified`）。未核验隔离时禁止启用真实推理。部署阶段按[实机指南](../adapter-verification.md)使用独立只读合成配置，项目和三个目的地均须明确授权。任一阻塞时脚本非零退出。三项实测通过且部署者核实描述符 3 与网关实际转发目标后方可上线。

2026-12-30 起，推理只加载独立适配器配置，缺少路由的后端保持禁用。提示包含本次允许的输出结构，最终文本不合法时拒绝早期结果。实机探测复核已签发证据与模块归属。诊断 IPC 为后端执行预算另留 15 秒探测及传输时间，响应中断即失败。
