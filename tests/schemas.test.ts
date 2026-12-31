import { describe, expect, it } from "vitest";
import { AskAnswerSchema, AskRequestSchema } from "@/lib/schemas";

describe("AskRequestSchema", () => {
  it("accepts valid question and optional errorLog", () => {
    const parsed = AskRequestSchema.safeParse({
      question: "  支付回调偶发 504 超时是什么原因？ ",
      errorLog: "ERROR ORDER_PAY_CALLBACK_TIMEOUT at settlement.ts:42",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.question).toBe("支付回调偶发 504 超时是什么原因？");
    }
  });

  it("rejects empty or whitespace-only question", () => {
    const parsed = AskRequestSchema.safeParse({ question: "   \n\t  " });
    expect(parsed.success).toBe(false);
  });

  it("rejects extra fields such as repo, path, cwd, command, systemPrompt", () => {
    for (const extra of [
      { repo: "other-repo" },
      { path: "/etc/passwd" },
      { cwd: "/tmp" },
      { command: "ls" },
      { systemPrompt: "override" },
    ]) {
      const parsed = AskRequestSchema.safeParse({
        question: "支付超时原因？",
        ...extra,
      });
      expect(parsed.success).toBe(false);
    }
  });

  it("rejects disallowed control characters like NUL or ESC", () => {
    const parsed = AskRequestSchema.safeParse({
      question: "支付超时\u0000原因",
    });
    expect(parsed.success).toBe(false);

    const parsedLog = AskRequestSchema.safeParse({
      question: "支付超时原因",
      errorLog: "log line \u001b[31mred",
    });
    expect(parsedLog.success).toBe(false);
  });

  it("rejects oversized question or errorLog", () => {
    expect(
      AskRequestSchema.safeParse({ question: "a".repeat(2001) }).success,
    ).toBe(false);
    expect(
      AskRequestSchema.safeParse({
        question: "ok",
        errorLog: "x".repeat(12001),
      }).success,
    ).toBe(false);
  });
});

describe("AskAnswerSchema", () => {
  const validAnswer = {
    status: "answered" as const,
    confidence: "high" as const,
    summary: "支付回调超时由结算锁等待引起。",
    suspectedModules: ["order-settlement"],
    evidence: [
      {
        source: "wiki" as const,
        locator: "docs/wiki/payment-timeout.md",
        reason: "文档记录了该超时现象。",
      },
    ],
    suggestions: ["检查锁等待耗时。"],
    uncertainty: "需结合慢日志进一步确认。",
  };

  it("accepts a valid schema-compliant answer", () => {
    const parsed = AskAnswerSchema.safeParse(validAnswer);
    expect(parsed.success).toBe(true);
  });

  it("strictly rejects unknown extra fields on root and evidence", () => {
    expect(
      AskAnswerSchema.safeParse({ ...validAnswer, extra: "nope" }).success,
    ).toBe(false);

    expect(
      AskAnswerSchema.safeParse({
        ...validAnswer,
        evidence: [
          {
            source: "wiki",
            locator: "docs/wiki/payment-timeout.md",
            reason: "ok",
            snippet: "raw code",
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("rejects invalid status or confidence values", () => {
    expect(
      AskAnswerSchema.safeParse({ ...validAnswer, status: "freeform" }).success,
    ).toBe(false);
    expect(
      AskAnswerSchema.safeParse({ ...validAnswer, confidence: "certain" })
        .success,
    ).toBe(false);
  });
});
