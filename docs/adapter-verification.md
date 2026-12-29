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

1. 确认目标二进制已安装在固定绝对路径，并检查版本：
   ```bash
   command -v opencode agy codex
   ```
2. （可选）通过环境变量或 `CODELENS_POLICY_PATH` 指定真实二进制路径与鉴权环境变量名：
   ```bash
   export CODELENS_OPENCODE_BIN="/usr/local/bin/opencode"
   export CODELENS_AGY_BIN="/usr/bin/agy"
   export CODELENS_CODEX_BIN="/usr/local/bin/codex"
   # 仅在完成最小权限 UID 与出口隔离加固后，由部署者显式确认：
   # export CODELENS_ISOLATION_VERIFIED="true"
   ```
3. 执行实机探针（使用合成无敏测试片段，不触碰任何真实业务代码）：
   ```bash
   fnm exec --using=24 -- npm run verify:adapters:live
   ```
4. 可选将 JSON 报告落盘供验收留档：
   ```bash
   fnm exec --using=24 -- npm run verify:adapters:live -- --output /tmp/codelens-live-adapters.json
   ```

## 3. 当前宿主机实测记录（2026-12-29）

### 宿主机二进制探测

| 适配器     | `command -v` 探测结果                    | 版本                | 默认配置路径              |
| ---------- | ---------------------------------------- | ------------------- | ------------------------- |
| `opencode` | 未安装 (`NOT_FOUND`)                     | `null`              | `/usr/local/bin/opencode` |
| `agy`      | `/usr/bin/agy`                           | `1.6.4`             | `/usr/bin/agy`            |
| `codex`    | `/home/lv5railgun/.npm-global/bin/codex` | `codex-cli 0.180.0` | `/usr/local/bin/codex`    |

### `npm run verify:adapters:live` 实际输出

运行时间：`2026-12-29T12:03:47.317Z`

```json
{
  "verifiedAt": "2026-12-29T12:03:47.317Z",
  "results": [
    {
      "backendId": "opencode",
      "binaryPath": "/usr/local/bin/opencode",
      "version": null,
      "isolationVerified": false,
      "status": "LIVE_BLOCKED",
      "detail": "isolation_not_verified"
    },
    {
      "backendId": "agy",
      "binaryPath": "/usr/bin/agy",
      "version": null,
      "isolationVerified": false,
      "status": "LIVE_BLOCKED",
      "detail": "isolation_not_verified"
    },
    {
      "backendId": "codex",
      "binaryPath": "/usr/local/bin/codex",
      "version": null,
      "isolationVerified": false,
      "status": "LIVE_BLOCKED",
      "detail": "isolation_not_verified"
    }
  ]
}
```

### 结果解读

- 三类适配器在未完成部署侧隔离确认（`isolationVerified: false`）前全部按 **fail-closed** 策略返回 `LIVE_BLOCKED`（`isolation_not_verified`），符合安全设计预期。
- 在生产部署完成最小权限 UID、出站网络隔离与真实二进制路径配置（例如为 `codex` 配置固定绝对路径、安装 `opencode` 或仅启用已就绪后端）后，重新运行 `npm run verify:adapters:live` 验证目标后端转为 `LIVE_PASSED` 即可放行上线。
