# CodeLens — 受控检索与结构化问题定位平台

CodeLens 是一个基于 **Node.js 24 LTS + TypeScript 5.9 + Next.js 16 + PostgreSQL** 构建的独立受控检索与问题定位平台。它面向企业或研发团队内部支持场景，在**不暴露源代码、文件路径与行号**的前提下，结合部署者白名单内的 `docs/wiki/` 与有界源码线索，通过物理隔离的外部 CLI 推理适配器（`opencode`、`agy`、`codex`）生成封闭模板化的中文诊断建议。

## 核心特性与安全边界

- **三进程物理分离**：
  - **Web 进程**：负责登录认证、实时 RBAC、CSRF 防护、PostgreSQL 原子配额/提取预算预留、脱敏审计日志与中文模板渲染；无任何代码目录访问权限，且**禁止注入 `CODELENS_POLICY_PATH`**。
  - **Retrieval 进程**：唯一持有部署者只读白名单目录 FD（Linux `/proc/self/fd` + `O_NOFOLLOW | O_NONBLOCK` + `fstat` 防硬链接/跨挂载点/FIFO 攻击）的进程，并主动阻断所有非 loopback 出站网络。
  - **Inference 进程**：仅负责在每次请求独立的 `0700` 临时目录与最小环境变量下运行受控 CLI 适配器，超时强制清理整个进程组并校验封闭词表 JSON 输出。
- **零容器交付设计**：本仓库不包含任何容器构建或编排清单，也不在开发、测试或 CI 中创建/启动容器；系统完全兼容运行在用户自备的 Linux 容器与外部 PostgreSQL 之上。
- **零源码输出与零敏感持久化**：前端仅渲染经服务端校验的封闭中文模板（如 `进度汇总模块可能未触发重算，依据为规则文档与实现线索，建议核对状态变更事件`），绝不返回路径、行号、代码、原文引用或外部 URL；数据库、日志与审计均不存储原始问题、原始模型输出或代码/Wiki 正文。

## 外部提供方片段可见性与留存风险提示

> **重要合规说明**：当且仅当部署者在只读策略文件（`CODELENS_POLICY_PATH`）中针对指定 `(projectId, backendId, destination)` 显式设置 `"allowSnippetTransmission": true` 并将目标加入 `approvedDestinations` 时，CodeLens 才会将剥离路径后的有界受控片段（单次最多 `8` 条、总计 `<= 12 KiB`）发送至对应的推理后端。
>
> - **默认行为为拒绝外发（Default Deny）**。
> - 一旦开启外发，外部模型提供方或第三方推理网关可能对请求内容具有处理可见性，并受其自身数据留存与合规条款约束。
> - 部署者须在开启 `allowSnippetTransmission` 前完成内部安全评估，优先指向受控内网模型网关，并结合 24 小时跨会话提取预算（`120` 去重文件哈希 / `96 KiB` 累计字节）与 30 天脱敏审计进行持续治理。

## 快速开始（本地开发与初始化）

### 1. 环境要求

- Linux（Retrieval 进程强依赖 Linux `/proc/self/fd` 受限打开语义）
- Node.js `24.x` LTS（建议使用 `fnm use 24`）
- 外部 PostgreSQL 15+（本地开发与自动化测试默认自动使用零容器临时 PostgreSQL `@electric-sql/pglite-socket`）

### 2. 安装依赖与配置只读策略

```bash
npm ci
sudo install -o root -g codelens-ret -m 0440 \
  config/codelens.policy.example.json /etc/codelens/codelens.policy.json
```

编辑 `/etc/codelens/codelens.policy.json`（生产环境保持 `0440`、`root:codelens-ret`，严禁设为全局可读），将示例中的虚构目录替换为部署者批准的只读代码根目录，并按需配置 `backends` 与 `transmissionPolicy`。推理配置单独写入 /etc/codelens/inference.json（root:codelens-inf，0440），按[部署指南](docs/deployment.md)配置路由和两个独立 IPC 组。策略变更后重启相应服务。

> **进程环境变量隔离提示**：请参考 [.env.example](./.env.example) 为三个进程分别注入各自专属的环境变量，**切勿将包含 `CODELENS_POLICY_PATH` 的共享 `.env` 直接加载到 Web 进程**（`npm run probe` 会在检测到 Web 进程存在 `CODELENS_POLICY_PATH` 时直接失败）。

### 3. 数据库迁移与一次性管理员引导

CodeLens **零默认密码**，首次部署必须通过本地 CLI 创建初始管理员：

```bash
export DATABASE_URL="postgresql://codelens_web:<password>@127.0.0.1:5432/codelens"
npm run db:migrate
npm run admin:bootstrap -- --username admin --password-stdin
```

也可通过 `CODELENS_BOOTSTRAP_PASSWORD` 传入，或不传密码由脚本一次性生成高熵随机密码并打印到标准输出。若数据库中已存在管理员，重复执行会被安全拒绝。

### 4. 按进程独立注入环境变量并启动

```bash
npm run build

# 1) Retrieval 进程（仅挂载只读白名单目录，无出站网络，无数据库凭据）
CODELENS_POLICY_PATH=/etc/codelens/codelens.policy.json \
CODELENS_INTERNAL_AUTH_TOKEN="<retrieval-token>" \
CODELENS_HASH_SECRET="<hash-secret>" \
CODELENS_RETRIEVAL_SOCKET=/run/codelens/retrieval/service.sock \
  npm run start:retrieval

# 2) Inference 进程（仅访问受控 CLI 与已审批模型网关，无代码目录权限）
CODELENS_ADAPTER_CONFIG_PATH=/etc/codelens/inference.json \
CODELENS_INFERENCE_AUTH_TOKEN="<inference-token>" \
CODELENS_INFERENCE_SOCKET=/run/codelens/inference/service.sock \
CODELENS_ISOLATION_VERIFIED=true \
  npm run start:inference

# 3) Web 进程（仅访问 PostgreSQL 与本地 IPC；严禁设置 CODELENS_POLICY_PATH）
DATABASE_URL="postgresql://codelens_web:<password>@127.0.0.1:5432/codelens" \
CODELENS_RETRIEVAL_SOCKET=/run/codelens/retrieval/service.sock \
CODELENS_INFERENCE_SOCKET=/run/codelens/inference/service.sock \
CODELENS_INTERNAL_AUTH_TOKEN="<retrieval-token>" \
CODELENS_INFERENCE_AUTH_TOKEN="<inference-token>" \
CODELENS_FINGERPRINT_SALT="${CODELENS_FINGERPRINT_SALT:?请预先注入至少32字节随机密钥}" \
CODELENS_ALLOWED_ORIGINS="https://codelens.example.internal" \
CODELENS_COOKIE_SECURE=true \
  npm run start:web

# 4) 在 Web 进程环境与 UID 下执行启动探针（校验 DB、迁移、连通性与策略隔离）
npm run probe
```

## 常用开发与验证命令

| 命令                                            | 说明                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `npm run check`                                 | 静态与文档门禁（Prettier、ESLint、TypeScript、单元测试与架构守卫、Wiki 索引与 PR 文档检查） |
| `npm run verify`                                | 完整验收门禁（Node 24、`check`、`build`、`test:integration`、`test:e2e` 及干净树印章）      |
| `npm run verify:evidence -- --screenshots-only` | 合成数据双视口（`1280×800` / `1920×1080`）UI 证据截图采集                                   |
| `npm run verify:adapters:live`                  | 实机探针检测 `opencode` / `agy` / `codex` 二进制可用性与隔离状态                            |
| `npm run wiki:index`                            | 自动重新生成 `docs/wiki/index.md`                                                           |

## 故障排查

- **`policy_invalid` / 启动失败**：检查 `CODELENS_POLICY_PATH` 是否为合法 JSON，确认所有 `roots` 均为存在的真实目录（非符号链接、非系统目录、无相互重叠且不指向 CodeLens 自身目录）。
- **`CODELENS_POLICY_PATH must not be set in Web process`**：`npm run probe` 检测到 Web 进程环境变量泄露了策略路径，请移除 Web 进程中的 `CODELENS_POLICY_PATH`。
- **`destination_not_approved`**：目标项目默认禁止外发片段，须在部署者策略中为对应项目开启 `allowSnippetTransmission: true` 并将后端 `defaultDestination` 加入 `approvedDestinations` 后重启。
- **`backend_unavailable` / `isolation_not_verified`**：使用 `npm run verify:adapters:live` 检查宿主机二进制路径、版本与隔离条件；详见 [docs/adapter-verification.md](./docs/adapter-verification.md)。
- **`403 permission_denied`**：管理员撤销成员或禁用账号立即生效，需由管理员在后台重新授权。
- **更多文档**：
  - 生产部署与隔离加固：[docs/deployment.md](./docs/deployment.md)
  - 适配器实机验证：[docs/adapter-verification.md](./docs/adapter-verification.md)
  - 架构与运维 Wiki：[docs/wiki/index.md](./docs/wiki/index.md)
