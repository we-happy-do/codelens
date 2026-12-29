---
title: 架构与三进程隔离
category: architecture
summary: CodeLens 5 层模块 DAG、Web/Retrieval/Inference 三进程物理隔离与零容器运行边界
---

# 架构与三进程隔离

本文记录 CodeLens 核心架构与隔离基线（2026-12-29）。

## 5 层单向依赖 DAG

CodeLens 源码按 5 层严格单向依赖组织，由 `scripts/arch-guards.ts` 通过 TypeScript `ts.preProcessFile` 静态解析并强制门禁，任何上行依赖、循环依赖或跨进程边界导入均在 `npm run test:unit` 与 pre-commit 阶段拦截：

1. **L0 Domain (`src/domain/`)**：纯 TypeScript 业务模型、部署者只读策略校验（`policy.ts`）、诊断封闭词表与模板渲染（`diagnosis.ts`）、问题清洗与反探测（`sanitization.ts`），零 IO / DB / Next.js 依赖。
2. **L1 Security (`src/security/`)**：密码学原语（`crypto.ts`）与 Linux FD 锚定受限文件系统（`fd-confined-fs.ts`）。
3. **L2 Data (`src/data/`、`migrations/`)**：PostgreSQL 连接池、SQL 迁移及用户/会话/项目/配额/审计仓储；显式禁止导入 `src/security/fd-confined-fs`。
4. **L3 Services (`src/services/`)**：按进程职责拆分为 `retrieval/`、`inference/`、`web/` 三个物理隔离的子系统。
5. **L4 Web UI & API (`src/app/`、`src/components/`)**：Next.js App Router API 路由与诊断/管理界面，仅通过 `src/services/web/` 与本地 IPC 客户端通信。

## 三进程物理分离

三个 OS 进程通过本地 Unix Domain Socket（或 `127.0.0.1` loopback）配合独立内部认证令牌通信，可运行在同一用户自备 Linux 容器或宿主机下的不同低权限 UID 中：

- **Web 进程 (`npm run start:web`)**：处理会话认证、实时 RBAC、CSRF、PostgreSQL 原子配额扣减、审计落库与中文封闭模板渲染；无任何代码目录访问权限，架构守卫禁止其导入 `fd-confined-fs`、检索器或推理适配器。
- **Retrieval 进程 (`npm run start:retrieval`)**：唯一持有部署者白名单目录只读 FD 的进程，启动时通过 `installNoOutboundNetworkGuard()` 阻断所有非 loopback 出站网络，不连接数据库也不接触推理适配器。详见 [检索与防泄露](./retrieval-and-anti-leakage.md)。
- **Inference 进程 (`npm run start:inference`)**：唯一调用 `opencode`、`agy`、`codex` CLI 的进程，每次请求创建独立 `0700` 临时工作目录与最小环境变量，不连接数据库也不接触源码目录。详见 [适配器与受控推理](./adapters-and-inference.md)。

## 零容器交付原则

CodeLens 本身不创建、不构建、不编排任何容器镜像或编排文件（仓库中禁止出现任何容器构建或编排清单与命令），但完全兼容用户自备的 Linux 容器与外部 PostgreSQL（2026-12-29）。本地开发、集成测试、E2E 与 CI 统一使用零容器临时 PostgreSQL（`@electric-sql/pglite-socket`，可选本地 `pg_ctl`）。部署细节见 [部署指南](../deployment.md) 与 [鉴权、配额与运维](./auth-quota-and-operations.md)。

2026-12-30 起，架构守卫沿运行时依赖检查间接导入。检索策略和推理配置各由服务私有组只读访问。跨账号 IPC 使用两个独立的 2750 目录和 0660 套接字，单账号默认 0600。两个服务均拒绝覆盖已有端点，遗留套接字由运维停机核查。
