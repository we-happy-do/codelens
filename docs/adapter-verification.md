# CodeLens 适配器实机验证指南

本文说明如何在目标 Linux 宿主机或用户自备 Linux 容器中对 `opencode`、`agy`、`codex` 三类推理适配器执行可重复的真实二进制验证，并明确区分**自动化测试替身（Test Doubles）**与**真实二进制验证（Live Binary Verification）**。

## 1. 测试替身 vs. 真实二进制验证

| 维度     | 自动化测试替身 (`tests/fixtures/fake-adapters/*`)                                 | 真实二进制验证 (`npm run verify:adapters:live`)                      |
| -------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 执行目标 | 确定性 Node.js 模拟脚本                                                           | 部署者配置的真实 `opencode` / `agy` / `codex` CLI 可执行文件         |
| 覆盖范围 | 参数隔离、环境变量裁剪、超时杀进程组、孤儿进程清理、stderr 防泄露、封闭 JSON 校验 | 宿主机真实二进制是否存在、版本探测、隔离前提校验及合成诊断端到端响应 |
| 运行场景 | `npm run test:integration`、CI、离线开发                                          | 部署验收、适配器升级、宿主机迁移                                     |
| 失败语义 | 断言测试失败                                                                      | 如实报告 `LIVE_BLOCKED` 与具体阻塞原因，**绝不伪造可用状态**         |

## 2. 可重复实机验证步骤

**上线前必过。** 2026-12-29 起，代码交付可保留三项阻塞记录。部署者须在启用业务推理和上线前完成以下验收，升级 CLI、网关或变更隔离策略后重新执行。

1. 按[部署指南](./deployment.md)配置独立推理 UID。核实该身份无法读取项目、宿主目录、应用密钥及其他任务数据，禁止直接联网、Shell、工具、插件与工作区发现。以同一身份和隔离策略执行验证。未核验时保持隔离确认关闭。
2. 将[无凭据示例](../config/synthetic-adapters.example.json)部署为独立只读文件。填写三种真实程序的绝对路径、专用 Unix 流套接字和对应的获批目的地。只允许合成项目 `synthetic-live-verify`，无需挂载代码或加载业务策略。凭据由独立网关管理。网关只可转发到固定获批上游。CLI 或受信任适配程序须通过继承的描述符 3 完成通信，禁止解除 seccomp 或回退直连。
3. 示例默认禁发。获得三条合成链路的外发授权后，部署者在外部副本中将项目级与三个目标各自的 `allowSnippetTransmission` 均设为 `true`，逐一核对 `allowedBackends`、`approvedDestinations` 和路由。仅在隔离已核验且获准调用时，在受限身份下执行一次（输出文件须为新文件，目录仅该身份可访问）。

```bash
CODELENS_ADAPTER_CONFIG_PATH=/etc/codelens/synthetic-adapters.json \
CODELENS_ISOLATION_VERIFIED=true \
fnm exec --using=24 -- npm run verify:adapters:live -- --output /run/codelens/private/live-report.json
```

4. 脚本只发送固定合成问题及两条合成证据。任一阻塞均以非零退出。出现 `synthetic_policy_denied` 时核对配置完整性、项目和三组目的地审批。程序缺失、协议不兼容、超时或输出不合法时修复对应链路后重验。禁止使用测试替身验收。
5. 要求退出码为 0、三项均为 `LIVE_PASSED`，并逐条核对真实程序版本、描述符 3 流量及网关侧脱敏转发记录，确认实际到达对应获批上游，且无其他外联。脚本无法独立证明上游身份。记录验收时间、版本及结果，禁止保存请求或模型正文。缺少任一证据禁止上线，合成授权不授予业务项目外发权限。

## 3. 交付记录

2026-12-29 在关闭隔离确认的条件下复核阻塞分支，退出码为 1。未启动真实程序，版本未核验，未发起外部调用。

| 后端     | 状态         | 原因                   |
| -------- | ------------ | ---------------------- |
| OpenCode | LIVE_BLOCKED | isolation_not_verified |
| AGY      | LIVE_BLOCKED | isolation_not_verified |
| Codex    | LIVE_BLOCKED | isolation_not_verified |
