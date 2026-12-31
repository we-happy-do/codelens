# 运行、测试与门禁说明

## 运行环境

- Node.js 24（统一通过 `fnm exec --using=24` 执行）。
- 无外部数据库或账号系统依赖。

## 门禁命令清单

- `npm run check`：执行 TypeScript 类型检查、ESLint 检查与 Vitest 单元测试。
- `npm run verify`：执行完整 `check` 并验证 Next.js 生产构建（`output: "standalone"`）。
- `npm run wiki:index -- --check`：确定性校验 `docs/wiki/index.md` 与 `docs/wiki/*.md` 索引同步。
- `npm run check:pr-docs`：检查 `AGENTS.md`、`README.md`、`docs/wiki/` 就绪且无临时规划目录残留。
- `npm run verify:evidence -- --screenshots-only`：拉起接入合成 HomeRepo 与 OpenCode 替身的本地服务，通过 Playwright 验证无登录墙与无仓库选择器，并采集初始态、正常定位态与安全拦截态截图至 `test-results/evidence/`。

## 合成测试夹具

- `tests/fixtures/fake-home-repo/`：合成代码仓与 Wiki 夹具。
- `tests/fixtures/fake-opencode.mjs`：确定性 OpenCode CLI 替身脚本，覆盖正常定位、证据不足、非法输出、密钥泄露、超时与异常退出等场景。
