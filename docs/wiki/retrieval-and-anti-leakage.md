---
title: 检索与防泄露控制
category: security
summary: 部署者只读白名单、Linux FD 锚定文件系统、有界检索预算与零源码输出防线
---

# 检索与防泄露控制

本文记录 CodeLens 文件访问隔离、检索边界与防泄露机制（2026-12-29）。

## 部署者只读白名单 (`CODELENS_POLICY_PATH`)

- 策略文件仅在进程启动时从外部只读 JSON 加载，修改策略必须重启进程；管理员 UI 永远无法新增、修改或探测代码根目录。
- 校验器（`src/domain/policy.ts`）拒绝空配置、通配符、相对路径、`..`、多轮 URL 编码穿越（如 `%252e%252e%252f`）、Unicode 全角斜杠、根目录 `/`、系统目录、符号链接、非目录路径、应用自身目录，以及跨项目或项目内根目录重叠（使用路径分隔符边界判断，杜绝 `/srv/app` 与 `/srv/app-other` 前缀误判）。
- 绝不回退到 `process.cwd()`，绝不自动发现同级仓库或读取目标仓库内配置文件。

## Linux FD 锚定受限读取 (`src/security/fd-confined-fs.ts`)

仅 Retrieval 进程可打开白名单根目录，且强依赖 Linux `/proc/self/fd` 语义（不可用时 fail-closed）：

- 根目录以 `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` 打开并记录设备号 `rootDev`。
- 逐段遍历仅通过 `/proc/self/fd/<dirfd>/<segment>` 并附加 `O_NOFOLLOW | O_NONBLOCK`，防止目录/文件 TOCTOU 替换及命名管道（FIFO）阻塞挂起。
- 对打开后的文件句柄执行 `fstat(fd)` 校验：`dev === rootDev`、`isFile()`、`nlink === 1`（拒绝硬链接）、`size <= maxFileBytes`，并直接从已验证 FD 读取内容。
- 硬性拒绝特殊文件、二进制/超大文件、`.git`、依赖与构建目录（`node_modules`、`.next`、`dist` 等）、`.env*`、`.config.json`、凭据及私钥文件。

## 有界检索与反泄露输出

- 单次请求上限：最多扫描 `200` 个候选文件、累计读取不超过 `8 MiB`、送往推理模型的受控片段最多 `8` 条且总计不超过 `12 KiB`。
- Wiki（`docs/wiki/`）优先于源码片段，所有片段仅携带服务器签发的临时证据 ID（`EV-1`..`EV-8`）与部署者白名单内的 `moduleAlias`，剥离真实路径与行号。
- 问题清洗（`src/domain/sanitization.ts`）拦截越狱提取指令、路径穿越试探及连续近似探测；输出渲染仅使用封闭中文模板，严禁返回文件路径、行号、源代码、原文摘录或外部 URL（2026-12-29）。关联架构见 [架构与三进程隔离](./architecture-and-isolation.md) 与 [鉴权、配额与运维](./auth-quota-and-operations.md)。

2026-12-30 起，重新打开根目录后核对描述符实际路径，拒绝的二进制文件也消耗读取预算。公开别名含兜底的通用业务模块，合计最多 64 个。标题清洗后限制为 200 个 UTF-16 码元，与摘录一并按 UTF-8 字节扣费。小数参数按完整数值比较，只有两类证据均被引用时才提示文档与实现冲突。
