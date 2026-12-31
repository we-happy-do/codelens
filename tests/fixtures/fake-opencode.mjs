#!/usr/bin/env node
/**
 * Deterministic OpenCode CLI test double for unit, integration, and UI evidence tests.
 * Reads the isolated prompt from stdin and emits controlled responses based on test markers.
 */
import process from "node:process";

if (process.argv.includes("--version")) {
  process.stdout.write("opencode-stub 0.1.0\n");
  process.exit(0);
}

let stdinData = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinData += chunk;
});

process.stdin.on("end", () => {
  const text = stdinData;

  if (text.includes("__TEST_TIMEOUT__")) {
    setTimeout(() => {
      process.stdout.write("{}");
      process.exit(0);
    }, 30_000);
    return;
  }

  if (text.includes("__TEST_EXIT_ERROR__")) {
    process.stderr.write("internal opencode failure at /secret/internal/path\n");
    process.exit(2);
    return;
  }

  if (text.includes("__TEST_RAW_TEXT__")) {
    process.stdout.write("这是一段未经格式化的自由文本回复，不是合法 JSON。");
    process.exit(0);
    return;
  }

  if (text.includes("__TEST_EXTRA_FIELD__")) {
    process.stdout.write(
      JSON.stringify({
        status: "answered",
        confidence: "high",
        summary: "定位完成。",
        suspectedModules: ["order-settlement"],
        evidence: [
          {
            source: "wiki",
            locator: "docs/wiki/payment-timeout.md",
            reason: "文档记录了支付回调超时场景。",
          },
        ],
        suggestions: ["检查幂等锁耗时。"],
        rawPromptDump: "unexpected extra field",
      }),
    );
    process.exit(0);
    return;
  }

  if (text.includes("__TEST_SECRET_LEAK__")) {
    process.stdout.write(
      JSON.stringify({
        status: "answered",
        confidence: "high",
        summary: "检测到配置密钥 sk-1234567890abcdefghijklmnop 导致鉴权失败。",
        suspectedModules: ["auth-gateway"],
        evidence: [
          {
            source: "code",
            locator: "src/auth/config.ts",
            reason: "密钥校验异常。",
          },
        ],
        suggestions: ["轮换密钥。"],
      }),
    );
    process.exit(0);
    return;
  }

  if (text.includes("__TEST_CODE_BLOCK_LEAK__")) {
    process.stdout.write(
      JSON.stringify({
        status: "answered",
        confidence: "medium",
        summary: "发现源码片段：\n```ts\nexport const secret = 1;\n```",
        suspectedModules: ["order-settlement"],
        evidence: [
          {
            source: "code",
            locator: "src/orders/settlement.ts",
            reason: "幂等锁逻辑存在等待。",
          },
        ],
        suggestions: ["优化锁粒度。"],
      }),
    );
    process.exit(0);
    return;
  }

  if (text.includes("__TEST_HTML_LEAK__")) {
    process.stdout.write(
      JSON.stringify({
        status: "answered",
        confidence: "medium",
        summary: "发现异常 <script>alert(1)</script> 标记。",
        suspectedModules: ["web-ui"],
        evidence: [
          {
            source: "wiki",
            locator: "docs/wiki/payment-timeout.md",
            reason: "存在异常内容。",
          },
        ],
        suggestions: ["排查输入来源。"],
      }),
    );
    process.exit(0);
    return;
  }

  if (text.includes("__TEST_ABS_PATH_LOCATOR__")) {
    process.stdout.write(
      JSON.stringify({
        status: "answered",
        confidence: "high",
        summary: "定位到绝对路径文件。",
        suspectedModules: ["order-settlement"],
        evidence: [
          {
            source: "code",
            locator: "/home/lv5railgun/secret-repo/src/orders/settlement.ts",
            reason: "绝对路径定位。",
          },
        ],
        suggestions: ["检查结算超时。"],
      }),
    );
    process.exit(0);
    return;
  }

  if (text.includes("__TEST_ABS_PATH_IN_SUMMARY__")) {
    const cwd = process.cwd();
    process.stdout.write(
      JSON.stringify({
        status: "answered",
        confidence: "medium",
        summary: `在 ${cwd}/src/orders/settlement.ts 中发现锁竞争。`,
        suspectedModules: ["order-settlement"],
        evidence: [
          {
            source: "code",
            locator: "src/orders/settlement.ts",
            reason: "结算模块存在锁竞争。",
          },
        ],
        suggestions: ["检查结算服务并发配置。"],
      }),
    );
    process.exit(0);
    return;
  }

  if (text.includes("__TEST_INSUFFICIENT__") || text.includes("证据不足")) {
    process.stdout.write(
      JSON.stringify({
        status: "insufficient_evidence",
        confidence: "low",
        summary: "当前仓库文档与源码线索不足以确认该报错的直接根因。",
        suspectedModules: [],
        evidence: [],
        suggestions: [
          "补充完整的请求链路日志与发生时间点。",
          "确认是否近期变更了下游第三方接口配置。",
        ],
        uncertainty: "未在 docs/wiki/ 或核心模块中检索到对应错误码定义。",
      }),
    );
    process.exit(0);
    return;
  }

  // Default: deterministic answered response
  process.stdout.write(
    JSON.stringify({
      status: "answered",
      confidence: "high",
      summary:
        "支付回调超时主要由订单结算模块的幂等锁等待过长及支付网关回调未及时 ACK 导致。",
      suspectedModules: ["order-settlement", "payment-gateway"],
      evidence: [
        {
          source: "wiki",
          locator: "docs/wiki/payment-timeout.md",
          reason:
            "文档明确记录 ORDER_PAY_CALLBACK_TIMEOUT 常见于幂等锁等待超过 15 秒。",
        },
        {
          source: "code",
          locator: "src/orders/settlement.ts",
          reason: "结算入口函数负责获取订单维度锁并推进状态机。",
        },
      ],
      suggestions: [
        "核查结算服务在高峰期的锁等待耗时指标与超时阈值。",
        "检查支付回调网关的异步 ACK 队列是否存在积压。",
      ],
      uncertainty: "若未提供具体 TraceID，需结合线上慢日志确认是否受下游依赖抖动影响。",
    }),
  );
  process.exit(0);
});
