# CodeLens 部署与隔离加固指南

本文面向部署与运维人员，说明如何在**用户自备 Linux 容器或 Linux 宿主机**中以零容器编排方式安全部署 CodeLens 的三个独立进程与外部 PostgreSQL。

## 1. 零容器设计与部署拓扑

CodeLens 本身不提供容器镜像构建脚本，也不在运行时创建、拉起或管理任何子容器。推荐在用户自备的 Linux 容器或 systemd 主机内，通过**最小权限 Linux UID 分离 + 只读挂载 + 网络出口隔离**实现物理边界：

```text
[外部只读代码目录 (ro,nosuid,nodev,noexec)]
            │ (仅 codelens-retrieval UID 可读)
            ▼
┌──────────────────────┐   Unix Socket / 127.0.0.1    ┌──────────────────────┐
│  Retrieval 进程       │◄────────────────────────────►│     Web 进程          │◄──► 外部 PostgreSQL
│  UID: codelens-ret   │  (独立内部认证令牌)             │  UID: codelens-web   │
│  无外网 / 无 DB 凭据   │                              │  无代码目录/策略权限   │
└──────────────────────┘                              └──────────┬───────────┘
                                                                 │ Unix Socket / 127.0.0.1
                                                                 ▼
                                                      ┌──────────────────────┐
                                                      │   Inference 进程      │
                                                      │  UID: codelens-inf   │
                                                      │  仅可访问审批网关      │
                                                      └──────────────────────┘
```

## 2. Linux 最小权限 UID 与文件系统隔离

建议创建三个互不共享写权限的系统账号（`codelens-web`、`codelens-ret`、`codelens-inf`）及共享 IPC 组（`codelens-ipc`）：

1. **只读策略文件 (`/etc/codelens/codelens.policy.json`)**：
   - 属主 `root:codelens-ipc`，权限 `0440`（仅启动时由 Retrieval 与 Inference 只读加载，运行期不可被任何应用进程修改；Web 进程严禁配置或读取该策略路径）。
   - 修改策略后必须重启 Retrieval 与 Inference 进程。
2. **白名单代码根目录**：
   - 挂载选项建议 `ro,nosuid,nodev,noexec`。
   - 目录权限仅授予 `codelens-ret` 只读权限；`codelens-web` 与 `codelens-inf` 对代码根目录必须返回 `EACCES`（权限拒绝）。
   - 严禁将 CodeLens 自身部署目录或含 `.env` / 凭据的目录挂载到白名单下。
3. **IPC Socket 目录 (`/run/codelens/`)**：
   - 权限 `0750`，属主 `root:codelens-ipc`，仅限本地 Unix Domain Socket 通信；若使用 TCP，仅绑定 `127.0.0.1`。
4. **Inference 临时工作区**：
   - `codelens-inf` 仅在专属临时目录（如 `TMPDIR=/var/tmp/codelens-inf`，权限 `0700`）下按请求创建 `0700` 沙箱目录并在请求结束/超时后立即删除。

## 3. 出站网络（Egress）隔离

- **Retrieval 进程**：代码层面已通过 `installNoOutboundNetworkGuard()` 拒绝非 loopback 出站连接；运维侧应额外使用 Linux 网络命名空间、iptables/nftables 或宿主机防火墙完全禁止 `codelens-ret` UID 发起任何外部网络请求。
- **Web 进程**：仅允许访问外部 PostgreSQL 与本地 IPC（及反向代理入站流量），无需访问外部模型提供方。
- **Inference 进程**：仅允许访问部署者在策略 `approvedDestinations` 中明确审批的模型网关或提供方域名，禁止访问内网元服务或数据库端口。

## 4. 外部 PostgreSQL 与分进程环境变量清单

生产环境须连接独立的外部 PostgreSQL 15+ 实例，禁止在生产使用本地临时 PG（`@electric-sql/pglite-socket` 仅用于开发、单测/集成测试与 CI）。**每个进程仅注入其所需的最小环境变量集**：

| 环境变量                         | 适用进程                          | 说明                                                                    |
| -------------------------------- | --------------------------------- | ----------------------------------------------------------------------- |
| `DATABASE_URL`                   | Web / Migrate / Bootstrap / Probe | 外部 PostgreSQL 连接串（建议开启 `sslmode=require`）                    |
| `CODELENS_RETRIEVAL_SOCKET`      | Retrieval / Web / Probe           | Retrieval Unix Socket 路径（优先于 URL/PORT）                           |
| `CODELENS_RETRIEVAL_URL`         | Web / Probe                       | Retrieval 本地 loopback 地址（默认 `http://127.0.0.1:4101`）            |
| `CODELENS_RETRIEVAL_PORT`        | Retrieval                         | Retrieval TCP 监听端口（严格绑定 `127.0.0.1`，默认 `4101`）             |
| `CODELENS_INFERENCE_SOCKET`      | Inference / Web / Probe           | Inference Unix Socket 路径（优先于 URL/PORT）                           |
| `CODELENS_INFERENCE_URL`         | Web / Probe                       | Inference 本地 loopback 地址（默认 `http://127.0.0.1:4102`）            |
| `CODELENS_INFERENCE_PORT`        | Inference                         | Inference TCP 监听端口（严格绑定 `127.0.0.1`，默认 `4102`）             |
| `CODELENS_INTERNAL_AUTH_TOKEN`   | Web / Retrieval / Probe           | Web ↔ Retrieval 内部 IPC 认证令牌（至少 32 字节高熵随机值）             |
| `CODELENS_INFERENCE_AUTH_TOKEN`  | Web / Inference / Probe           | Web ↔ Inference 内部 IPC 认证令牌（建议与 Retrieval 令牌分离）          |
| `CODELENS_FINGERPRINT_SALT`      | Web                               | 连续近似探测指纹加盐密钥（至少 32 字节高熵随机值）                      |
| `CODELENS_ALLOWED_ORIGINS`       | Web                               | 逗号分隔的允许来源白名单，用于 CSRF 来源校验                            |
| `CODELENS_COOKIE_SECURE`         | Web                               | 是否强制 `Secure` Cookie（生产默认 `true`）                             |
| `CODELENS_SESSION_TTL_MS`        | Web                               | 会话有效期毫秒数（默认 `28800000`，即 8 小时）                          |
| `CODELENS_AUDIT_RETENTION_DAYS`  | Web                               | 脱敏审计留存天数，默认 `30`                                             |
| `CODELENS_POLICY_PATH`           | Retrieval（及可选 Inference）     | 部署者只读策略 JSON 绝对路径；**严禁在 Web 进程设置**                   |
| `CODELENS_HASH_SECRET`           | Retrieval                         | 文件内容加盐哈希 HMAC 密钥（未设置时由内部令牌派生）                    |
| `CODELENS_ADAPTER_CONFIG_PATH`   | Inference                         | 适配器配置 JSON 路径（可指向只读策略文件或独立后端配置）                |
| `CODELENS_ADAPTER_AUTH_ENV_VARS` | Inference                         | 逗号分隔的允许透传至适配器的模型凭据环境变量名白名单                    |
| `CODELENS_ISOLATION_VERIFIED`    | Inference                         | 运维确认满足最小权限与隔离基线后显式设为 `true`（未验证时 fail-closed） |
| `CODELENS_FORBIDDEN_PROBE_PATHS` | Inference / Probe                 | 逗号分隔的禁止路径列表，用于验证 Web 与 Inference 均不可读代码根目录    |

## 5. 初始化、启动探针与外发风险确认

1. **执行迁移与一次性管理员引导**：
   ```bash
   npm run db:migrate
   npm run admin:bootstrap -- --username ops-admin --password-stdin
   ```
2. **启动三进程并在 Web 进程环境与 UID 下运行启动探针**：
   ```bash
   npm run probe
   ```
   `npm run probe` 会依次验证：
   - 外部 PostgreSQL 连通性与 `schema_migrations` 状态；
   - Retrieval 进程健康状态且元数据不泄露任何真实 `roots` 路径；
   - Inference 进程健康状态与适配器注册信息；
   - Web 进程隔离边界（确认 Web 进程未设置 `CODELENS_POLICY_PATH` 且无法读取 `CODELENS_FORBIDDEN_PROBE_PATHS` 中的禁止目录）。
3. **外部提供方片段可见性与留存复核**：
   - 上线前复核每个项目的 `transmissionPolicy.allowSnippetTransmission` 与 `approvedDestinations`。
   - 若面向第三方外部模型服务商开启片段外发，须明确知悉外部提供方对受控片段（单次 `<= 8` 条 / `<= 12 KiB`）的可见性与留存政策，并确保项目策略仅开放必要范围。
