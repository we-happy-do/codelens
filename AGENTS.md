# AGENTS.md — CodeLens 工程治理与协作约定

CodeLens 是一个面向受控检索与中文结构化问题定位的独立 TypeScript + Next.js 16 + PostgreSQL 平台。本仓库遵循「高信任 AI 编程工程方法论」与零容器交付基线。

## 核心红线（不可违背）

1. **零容器原则**：严禁在本仓库的开发、测试、验证脚本或 CI 中创建、构建、启动或编排任何容器镜像与服务；禁止提交 `Dockerfile`、`compose.yaml`、`docker-compose*` 等容器文件。CodeLens 运行于用户自备的 Linux 容器或宿主机环境，并连接外部 PostgreSQL（本地测试/CI 使用零容器临时 PostgreSQL `@electric-sql/pglite-socket`）。
2. **5 层架构与三进程隔离**：
   - 严格遵守 `L0 domain -> L1 security -> L2 data -> L3 services -> L4 app/components` 单向依赖。
   - Web 进程禁止导入 `src/security/fd-confined-fs`、Retrieval 服务端实现或 Inference 适配器。
   - Data 层禁止导入 `src/security/fd-confined-fs`。
   - Retrieval 与 Inference 进程互不导入且均不导入 `src/data/`。
   - `tests/arch/ratchet-baseline.json` 保持零豁免（`exemptions: {}`）。
3. **部署者只读策略与防泄露**：
   - 白名单代码根目录仅通过外部只读 JSON（`CODELENS_POLICY_PATH`）在启动时加载，管理员 UI 不可增删改根目录。
   - 仅输出封闭中文模板与受控证据 ID（`EV-1..EV-8`），严禁暴露文件路径、行号、源码、原文摘录或外部 URL；严禁持久化原始问题、模型原始输出、源码或 Wiki 正文。
4. **凭据与真实业务仓红线**：严禁读取或提交 `.env*`（`.env.example` 除外）、`.config.json` 或任何密钥文件；测试仅使用合成数据，严禁访问真实业务仓库。
5. **外部模型外发默认拒绝**：未经部署者在策略中针对 `(projectId, backendId, destination)` 显式开启 `allowSnippetTransmission: true` 并列入 `approvedDestinations`，严禁向外部提供方发送受控片段。

## 文档与扁平 LLM Wiki 规范

- `docs/wiki/` 严格保持扁平结构，禁止子目录、禁止集中式 `log.md`、禁止 `## 变更日志` / `## History` 标题。
- 每个 Wiki 页面 frontmatter 仅允许 `title`、`category`、`summary` 三个键，禁止 `updated`、`date`、`commits`、`sources` 等易失字段；关键事实采用行内 `YYYY-MM-DD` 日期。
- `docs/wiki/index.md` 由 `npm run wiki:index` 自动生成，禁止手工修改。
- 变更架构、安全或运维行为后，须同步更新对应 Wiki 页面并清理临时草稿（`docs/superpowers/`、`docs/research/` 禁止遗留进入合并提交）。

## 常用校验与开发命令（Node.js 24 LTS）

- `npm run check`：格式检查 + ESLint + TypeScript 类型检查 + 单元测试（含架构守卫）+ `wiki:index -- --check` + `check:pr-docs`。
- `npm run verify`：全量验证门禁（Node 24 校验、`check`、`build`、`test:integration`、`test:e2e`），仅在工作区全程干净且 `HEAD^{tree}` 未漂移时写入 `<gitDir>/verify-pass-tree` 印章。
- `npm run verify:evidence -- --screenshots-only`：基于合成数据采集双视口（`1280×800` 与 `1920×1080`）UI 证据至 `test-results/evidence/`。
- `npm run verify:adapters:live`：探测宿主机真实 `opencode`、`agy`、`codex` CLI 二进制可用性与隔离状态（绝不伪造不可用二进制）。
- `npm run probe`：生产/预发启动探针（校验数据库、迁移、Retrieval/Inference 连通性与进程隔离）。

## 快速导航

- 项目说明与使用指南：[README.md](./README.md)
- 部署与隔离加固：[docs/deployment.md](./docs/deployment.md)
- 适配器实机验证：[docs/adapter-verification.md](./docs/adapter-verification.md)
- 视觉与交互设计规范：[DESIGN.md](./DESIGN.md)
- 扁平 LLM Wiki 索引：[docs/wiki/index.md](./docs/wiki/index.md)
