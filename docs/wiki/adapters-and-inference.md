---
title: 适配器与受控推理
category: inference
summary: OpenCode/AGY/Codex 三适配器隔离执行、默认拒绝外发策略与封闭词表输出校验
---

# 适配器与受控推理

本文记录 CodeLens 推理进程与三类外部 CLI 适配器的隔离与校验契约（2026-12-29）。

## 三类独立适配器 (`opencode` / `agy` / `codex`)

- 适配器统一注册于 `src/services/inference/adapters/registry.ts`，使用部署者固定的二进制绝对路径，以 `shell: false` 非交互 stdio 方式调用，禁用 shell、内置工具、MCP、工作区自动发现、插件、历史记录、自动更新与联网搜索。
- 每次推理请求在 `src/services/inference/isolation.ts` 中创建独占 `0700` 临时工作目录与最小白名单环境变量，启动独立进程组；超时后向整个进程组（`-pid`）发送终止信号并彻底清理临时目录，防止孤儿进程驻留或 stderr 凭据泄露。
- 遇到二进制缺失、参数不兼容、隔离未验证（`isolation_not_verified`）或超时时一律 fail-closed 返回安全错误码（`backend_unavailable`），绝不静默降级或自动切换后端。

## 默认拒绝外发与外部提供方风险

- **默认拒绝**：除非部署者在策略中针对 `(projectId, backendId, destination)` 显式设置 `allowSnippetTransmission: true` 并将目标列入 `approvedDestinations`，否则系统默认拒绝将任何 Wiki 或源码片段发送至推理后端。
- 外部模型提供方对已发送受控片段的可见性、日志留存与合规边界由部署者自行评估并在审批目标前确认。

## 封闭词表 JSON 校验与真机验证

- 模型仅允许输出通过 Zod 严格校验的封闭枚举 JSON：`outcome`、`confidence`、`categoryCode`、`actionCode`、部署者白名单内的 `moduleAlias`，以及服务器签发的 `EV-1..EV-8` 证据 ID；任何自由文本、未注册别名或非法证据 ID 均会被服务端拒绝。
- 自动化测试中的测试替身（fake adapters）与宿主机真实二进制验证严格区分；实时探针通过 `npm run verify:adapters:live` 执行并记录真实可用性与隔离状态（2026-12-29）。操作步骤见 [适配器实机验证指南](../adapter-verification.md) 与 [架构与三进程隔离](./architecture-and-isolation.md)。
