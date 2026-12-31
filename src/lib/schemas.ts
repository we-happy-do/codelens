import { z } from "zod";

const DISALLOWED_CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

const safeText = (min: number, max: number) =>
  z
    .string()
    .transform((s) => s.trim())
    .refine((s) => s.length >= min, { message: "内容不能为空" })
    .refine((s) => s.length <= max, { message: "内容超出长度限制" })
    .refine((s) => !DISALLOWED_CONTROL_CHARS_RE.test(s), {
      message: "包含非法控制字符",
    });

export const AskRequestSchema = z
  .object({
    question: safeText(1, 2000),
    errorLog: z
      .string()
      .max(12000, "报错日志超出长度限制")
      .refine((s) => !DISALLOWED_CONTROL_CHARS_RE.test(s), {
        message: "报错日志包含非法控制字符",
      })
      .optional(),
  })
  .strict();

export const EvidenceItemSchema = z
  .object({
    source: z.enum(["wiki", "code"]),
    locator: safeText(1, 200),
    reason: safeText(1, 300),
  })
  .strict();

export const AskAnswerSchema = z
  .object({
    status: z.enum(["answered", "insufficient_evidence"]),
    confidence: z.enum(["high", "medium", "low"]),
    summary: safeText(1, 600),
    suspectedModules: z.array(safeText(1, 120)).max(8),
    evidence: z.array(EvidenceItemSchema).max(8),
    suggestions: z.array(safeText(1, 240)).max(8),
    uncertainty: safeText(1, 300).optional(),
  })
  .strict();

export type AskRequest = z.infer<typeof AskRequestSchema>;
export type EvidenceItem = z.infer<typeof EvidenceItemSchema>;
export type AskAnswer = z.infer<typeof AskAnswerSchema>;

export type ErrorCode =
  | "INVALID_REQUEST"
  | "POLICY_BLOCKED"
  | "OUTPUT_POLICY_VIOLATION"
  | "BACKEND_UNAVAILABLE"
  | "TIMEOUT";

export interface ApiSuccessResponse {
  ok: true;
  data: AskAnswer;
}

export interface ApiErrorResponse {
  ok: false;
  error: {
    code: ErrorCode;
    message: string;
  };
}

export type ApiAskResponse = ApiSuccessResponse | ApiErrorResponse;

export interface HealthResponse {
  status: "ok" | "degraded";
  opencodeReady: boolean;
  repoReady: boolean;
  timestamp: string;
}
