---
title: 鉴权、配额与运维治理
category: operations
summary: 一次性管理员引导、实时会话吊销、原子配额与 24h 提取预算、审计脱敏及验证门禁
---

# 鉴权、配额与运维治理

本文记录 CodeLens 身份鉴权、配额防刷、审计留存与工程门禁规范（2026-12-29）。

## 认证、CSRF 与实时权限生效

- 零默认密码：首次部署必须通过本地一次性引导命令 `npm run admin:bootstrap -- --username <name>` 创建初始管理员（支持 `--password-stdin`、`CODELENS_BOOTSTRAP_PASSWORD` 或一次性高熵随机密码）。
- 服务端会话存储于 PostgreSQL（`sessions` 表），所有写操作强制 CSRF Token 校验。
- 每次请求均实时查询数据库校验账户启用状态与项目成员资格；管理员禁用账号或撤销项目成员后，已持有的有效会话在下一次请求立即返回 `403 permission_denied`。

## PostgreSQL 原子配额与 24h 提取预算

- 速率限制：单用户单项目 `5 次/分钟`、`30 次/小时`，单项目全局 `120 次/小时`。
- 跨会话 24 小时累计提取预算：单用户单项目最多 `120` 个去重加盐文件哈希、累计不超过 `96 KiB` 片段字节。
- 所有配额与提取预算在检索前通过 PostgreSQL 原子事务预留；请求失败、超时或并发突发均不退款、不可绕过。

## 零敏感持久化与审计留存

- 数据库、日志、错误信息、指标与缓存中严禁持久化原始问题、模型原始输出、源码或 Wiki 正文；`audit_events` 仅记录脱敏后的元数据与状态码，默认保留 30 天（`CODELENS_AUDIT_RETENTION_DAYS=30`）。

## 工程验证与发布门禁

- 启动自检：`npm run probe` 校验数据库连接、迁移状态、Retrieval/Inference 连通性及三进程隔离边界。
- 静态与文档门禁：`npm run check` 串行执行格式、ESLint、TypeScript 类型检查、单元测试（含架构守卫）、`wiki:index -- --check` 与 `check:pr-docs`。
- 全量验收：`npm run verify` 校验 Node 24 并依次运行 `check`、`build`、`test:integration`、`test:e2e`，仅在工作区全程干净且 `HEAD^{tree}` 未漂移时写入 `<gitDir>/verify-pass-tree` 印章（2026-12-29）。部署与架构详情见 [部署指南](../deployment.md) 与 [架构与三进程隔离](./architecture-and-isolation.md)。
