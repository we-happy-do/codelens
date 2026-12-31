import { loadConfig, type EnvSource } from "./config";
import { runOpenCode } from "./opencode";
import {
  AskRequestSchema,
  type ApiAskResponse,
} from "./schemas";
import {
  buildIsolatedPrompt,
  detectPromptInjection,
  validateAndSanitizeOutput,
} from "./security";

export interface AskServiceResult {
  status: number;
  body: ApiAskResponse;
}

export async function handleAsk(
  rawBody: unknown,
  env: EnvSource = process.env,
): Promise<AskServiceResult> {
  const parsed = AskRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      status: 400,
      body: {
        ok: false,
        error: {
          code: "INVALID_REQUEST",
          message:
            "请求参数不合法：仅允许提交 question 与可选 errorLog，且需符合长度与字符限制。",
        },
      },
    };
  }

  const { question, errorLog } = parsed.data;
  const injection = detectPromptInjection(question, errorLog);
  if (injection.blocked) {
    return {
      status: 403,
      body: {
        ok: false,
        error: {
          code: "POLICY_BLOCKED",
          message:
            "请求命中安全策略，系统仅支持只读代码问题定位，已拦截越权指令或敏感信息访问请求。",
        },
      },
    };
  }

  const configResult = loadConfig(env);
  if (!configResult.ok) {
    return {
      status: 503,
      body: {
        ok: false,
        error: {
          code: configResult.code,
          message: configResult.message,
        },
      },
    };
  }

  const prompt = buildIsolatedPrompt(question, errorLog);
  const runResult = await runOpenCode(configResult.config, prompt);
  if (!runResult.ok) {
    const status =
      runResult.code === "TIMEOUT"
        ? 504
        : runResult.code === "OUTPUT_POLICY_VIOLATION"
          ? 422
          : 503;
    return {
      status,
      body: {
        ok: false,
        error: {
          code: runResult.code,
          message: runResult.message,
        },
      },
    };
  }

  const validated = validateAndSanitizeOutput(
    runResult.stdout,
    configResult.config.homeRepoDir,
  );
  if (!validated.ok) {
    return {
      status: 422,
      body: {
        ok: false,
        error: {
          code: "OUTPUT_POLICY_VIOLATION",
          message:
            "后端返回内容未通过安全与固定格式校验，系统已按 Fail-Closed 策略拦截。",
        },
      },
    };
  }

  return {
    status: 200,
    body: {
      ok: true,
      data: validated.data,
    },
  };
}
