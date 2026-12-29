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

建议创建三个互不共享写权限的系统账号（`codelens-web`、`codelens-ret`、`codelens-inf`），各账号使用同名私有组。

1. **只读配置**
   - 检索策略 /etc/codelens/codelens.policy.json 归 root:codelens-ret，独立推理配置 /etc/codelens/inference.json 归 root:codelens-inf。均使用 0440，Web 不加入这两个组。配置修改后重启对应服务。
   - 推理配置包含 schemaVersion 1 和 backends 数组。明确设置下文的 route，省略时该后端禁用，启动日志提示 route disabled。禁止复用检索策略。
2. **白名单代码根目录**：
   - 挂载选项建议 `ro,nosuid,nodev,noexec`。
   - 目录权限仅授予 `codelens-ret` 只读权限；`codelens-web` 与 `codelens-inf` 对代码根目录必须返回 `EACCES`（权限拒绝）。
   - 严禁将 CodeLens 自身部署目录或含 `.env` / 凭据的目录挂载到白名单下。
3. **IPC Socket 目录 (`/run/codelens/`)**：
   - 创建 retrieval 和 inference 两个子目录，分别归 codelens-ret:ret-ipc 和 codelens-inf:inf-ipc，权限 2750。每组仅加入对应服务与 Web。父目录归 root，0755。服务端与 Web 均配置对应子目录内的 service.sock。setgid 目录继承专属组，套接字权限 0660。单账号私有目录使用 0700，套接字默认 0600。
   - 套接字目录须支持本地硬链接，服务在私有子目录绑定后独占发布，并在关闭时核对设备号和 inode。路径已占用时启动失败。仅在确认服务停机且端点确为失效套接字后由运维清理，禁止覆盖普通文件。TCP 仅绑定 127.0.0.1。
4. **Inference 临时工作区**：
   - `codelens-inf` 仅在专属临时目录（如 `TMPDIR=/var/tmp/codelens-inf`，权限 `0700`）下按请求创建 `0700` 沙箱目录并在请求结束/超时后立即删除。

## 3. 出站网络（Egress）隔离

- **Retrieval 进程**：代码层面已通过 `installNoOutboundNetworkGuard()` 拒绝非 loopback 出站连接；运维侧应额外使用 Linux 网络命名空间、iptables/nftables 或宿主机防火墙完全禁止 `codelens-ret` UID 发起任何外部网络请求。
- **Web 进程**：仅允许访问外部 PostgreSQL 与本地 IPC（及反向代理入站流量），无需访问外部模型提供方。
- **Inference 进程**：禁止直接联网及访问数据库。仅允许通过专用 Unix 套接字使用受控网关，只有网关可连接获批上游。

### 推理路由与 CLI 兼容性

在独立只读推理配置的每个后端对象中添加以下 `route` 字段。示例仅用于合成项目。路由由部署者显式指定，项目列表与检索端审批取交集，目的地必须同时匹配两端的 `defaultDestination`。

```json
{
  "route": {
    "backendId": "opencode",
    "projectIds": ["acme-orders"],
    "destination": "internal-model-gateway",
    "socketPath": "/run/codelens/gateways/orders-opencode.sock"
  }
}
```

每个套接字由部署者提供的单目标网关监听，禁止通用转发、重定向和客户端选址。目录和套接字须由受信任身份维护，推理身份无权替换。网关与上游的绑定须由部署者核验，应用不能检查网关内部转发。保留宿主机的 UID、文件与网络隔离。

推理节点及合成测试需提供 Linux、`/usr/bin/python3` 和 `libseccomp.so.2`。探测和执行均先连接指定 Unix 流套接字，保留描述符 3，随后禁止新建网络套接字、连接其他地址、创建 io_uring 或通过 pidfd 获取其他进程的描述符。CLI 或其受信任适配程序必须支持通过该描述符与网关通信。仅支持直接联网的版本无法外发，不得解除过滤。连接或过滤器初始化失败时不启动 CLI。验收时使用专门审批的 `synthetic-live-verify` 合成项目，确认实际网关转发与隔离后再启用业务项目。

**上线门禁**（2026-12-29）：OpenCode、AGY、Codex 当前均为 `LIVE_BLOCKED`（`isolation_not_verified`）。部署时使用[专用合成配置示例](../config/synthetic-adapters.example.json)按[实机验收步骤](./adapter-verification.md)逐条核验。隔离条件不满足时禁止启用真实推理，三条真实链路全部通过前禁止上线。合成配置只供实机脚本使用，禁止用作业务策略。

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
| `CODELENS_SESSION_TTL_MS`        | Web                               | 会话有效期毫秒数，至少 60000（默认 `28800000`，即 8 小时）              |
| `CODELENS_AUDIT_RETENTION_DAYS`  | 每日清理任务                      | 脱敏审计留存天数，默认 `30`                                             |
| `CODELENS_POLICY_PATH`           | Retrieval                         | 部署者只读策略 JSON 绝对路径；**严禁在 Web 进程设置**                   |
| `CODELENS_HASH_SECRET`           | Retrieval                         | 文件内容加盐哈希 HMAC 密钥（未设置时由内部令牌派生）                    |
| `CODELENS_ADAPTER_CONFIG_PATH`   | Inference                         | 适配器配置 JSON 路径（仅独立后端配置）                                  |
| `CODELENS_ADAPTER_AUTH_ENV_VARS` | Inference                         | 逗号分隔的允许透传至适配器的模型凭据环境变量名白名单                    |
| `CODELENS_ISOLATION_VERIFIED`    | Inference                         | 运维确认满足最小权限与隔离基线后显式设为 `true`（未验证时 fail-closed） |
| `CODELENS_FORBIDDEN_PROBE_PATHS` | Inference / Probe                 | 逗号分隔的禁止路径列表，用于验证 Web 与 Inference 均不可读代码根目录    |

由密钥管理器向生产 Web 和探针注入相同的 CODELENS_FINGERPRINT_SALT，可用 openssl rand -hex 32 一次生成并安全保存。反向代理部署须在 CODELENS_ALLOWED_ORIGINS 中填写可信外部完整来源（含协议和端口）。

部署者需配置每日任务，在应用目录注入 DATABASE_URL 与可选的正整数 CODELENS_AUDIT_RETENTION_DAYS，运行 npm run audit:prune，默认保留 30 天。监控退出码和最近成功时间，失败或漏跑时告警并补跑。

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
