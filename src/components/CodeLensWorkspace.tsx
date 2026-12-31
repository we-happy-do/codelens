"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import type {
  ApiAskResponse,
  AskAnswer,
  ErrorCode,
  HealthResponse,
} from "@/lib/schemas";
import { AnswerCard, ErrorAlert } from "./AnswerCard";

interface HistoryEntry {
  id: string;
  timestamp: string;
  question: string;
  result:
    | { kind: "answer"; data: AskAnswer }
    | { kind: "error"; code: ErrorCode; message: string };
}

type HealthState =
  | { kind: "loading" }
  | { kind: "ok" }
  | { kind: "degraded" };

const QUESTION_MAX = 2000;
const ERROR_LOG_MAX = 12000;

export function CodeLensWorkspace() {
  const [health, setHealth] = useState<HealthState>({ kind: "loading" });
  const [question, setQuestion] = useState("");
  const [errorLog, setErrorLog] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const healthRequestSeqRef = useRef(0);

  const checkHealth = useCallback(async () => {
    const requestSeq = ++healthRequestSeqRef.current;
    setHealth({ kind: "loading" });
    try {
      const res = await fetch("/api/health", { cache: "no-store" });
      if (requestSeq !== healthRequestSeqRef.current) return;
      if (!res.ok) {
        setHealth({ kind: "degraded" });
        return;
      }
      const data = (await res.json()) as HealthResponse;
      if (requestSeq !== healthRequestSeqRef.current) return;
      setHealth(
        data.status === "ok" && data.opencodeReady && data.repoReady
          ? { kind: "ok" }
          : { kind: "degraded" },
      );
    } catch {
      if (requestSeq !== healthRequestSeqRef.current) return;
      setHealth({ kind: "degraded" });
    }
  }, []);

  useEffect(() => {
    void checkHealth();
  }, [checkHealth]);

  const activeEntry =
    history.find((item) => item.id === selectedId) ?? history[0] ?? null;

  const submitQuestion = useCallback(async () => {
    const trimmedQuestion = question.trim();
    if (!trimmedQuestion || submitting) return;

    setSubmitting(true);
    const entryId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const timestamp = new Date().toLocaleTimeString("zh-CN", {
      hour12: false,
    });

    try {
      const payload: { question: string; errorLog?: string } = {
        question: trimmedQuestion,
      };
      if (errorLog.trim().length > 0) {
        payload.errorLog = errorLog;
      }

      const res = await fetch("/api/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });

      const body = (await res.json()) as ApiAskResponse;
      const newEntry: HistoryEntry = body.ok
        ? {
            id: entryId,
            timestamp,
            question: trimmedQuestion,
            result: { kind: "answer", data: body.data },
          }
        : {
            id: entryId,
            timestamp,
            question: trimmedQuestion,
            result: {
              kind: "error",
              code: body.error.code,
              message: body.error.message,
            },
          };

      setHistory((prev) => [newEntry, ...prev]);
      setSelectedId(entryId);
    } catch {
      const fallbackEntry: HistoryEntry = {
        id: entryId,
        timestamp,
        question: trimmedQuestion,
        result: {
          kind: "error",
          code: "BACKEND_UNAVAILABLE",
          message: "无法连接到后端服务，请检查网络或服务运行状态后重试。",
        },
      };
      setHistory((prev) => [fallbackEntry, ...prev]);
      setSelectedId(entryId);
    } finally {
      setSubmitting(false);
    }
  }, [question, errorLog, submitting]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitQuestion();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void submitQuestion();
    }
  };

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-4xl flex-col px-4 py-8 sm:px-6 lg:px-8">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl font-semibold tracking-tight text-slate-900">
              CodeLens
            </h1>
            <span className="rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-xs font-medium text-slate-600">
              只读问题定位
            </span>
          </div>
          <p className="mt-1 text-sm text-slate-500">
            描述线上现象或粘贴报错日志，基于后端只读文档与源码线索给出结构化定位结论。
          </p>
        </div>

        <div className="flex items-center gap-2">
          <span
            data-testid="health-badge"
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${
              health.kind === "ok"
                ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                : health.kind === "degraded"
                  ? "border-rose-200 bg-rose-50 text-rose-800"
                  : "border-slate-200 bg-white text-slate-600"
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                health.kind === "ok"
                  ? "bg-emerald-500"
                  : health.kind === "degraded"
                    ? "bg-rose-500"
                    : "bg-slate-400"
              }`}
            />
            {health.kind === "ok"
              ? "后端就绪"
              : health.kind === "degraded"
                ? "后端不可用"
                : "检测中…"}
          </span>
          <button
            type="button"
            onClick={() => void checkHealth()}
            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900"
          >
            刷新
          </button>
        </div>
      </header>

      <main className="mt-6 flex-1 space-y-6">
        <form
          onSubmit={handleSubmit}
          className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
        >
          <div className="space-y-4">
            <div>
              <div className="flex items-center justify-between">
                <label
                  htmlFor="question-input"
                  className="text-sm font-medium text-slate-800"
                >
                  问题描述 <span className="text-rose-500">*</span>
                </label>
                <span className="text-xs text-slate-400">
                  {question.length} / {QUESTION_MAX}
                </span>
              </div>
              <textarea
                id="question-input"
                name="question"
                required
                maxLength={QUESTION_MAX}
                rows={3}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="例如：订单支付回调偶发 504 超时，可能涉及哪些模块和配置？"
                className="mt-1.5 w-full resize-y rounded-lg border border-slate-200 bg-slate-50/40 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:bg-white focus:outline-none"
              />
            </div>

            <div>
              <div className="flex items-center justify-between">
                <label
                  htmlFor="error-log-input"
                  className="text-sm font-medium text-slate-800"
                >
                  报错日志（可选）
                </label>
                <span className="text-xs text-slate-400">
                  {errorLog.length} / {ERROR_LOG_MAX}
                </span>
              </div>
              <textarea
                id="error-log-input"
                name="errorLog"
                maxLength={ERROR_LOG_MAX}
                rows={4}
                value={errorLog}
                onChange={(e) => setErrorLog(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="可粘贴相关错误码或堆栈片段（请勿粘贴密码、密钥或 Token）"
                className="mt-1.5 w-full resize-y rounded-lg border border-slate-200 bg-slate-50/40 px-3.5 py-2.5 font-mono text-xs text-slate-800 placeholder:text-slate-400 focus:border-slate-900 focus:bg-white focus:outline-none"
              />
            </div>
          </div>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-slate-400">
              仅支持只读定位 · 输出经严格 Schema 与脱敏校验
            </span>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                disabled={submitting || (!question && !errorLog)}
                onClick={() => {
                  setQuestion("");
                  setErrorLog("");
                }}
                className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                清空输入
              </button>
              <button
                type="submit"
                disabled={submitting || question.trim().length === 0}
                className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {submitting ? "正在定位…" : "开始定位"}
              </button>
            </div>
          </div>
        </form>

        {submitting && (
          <section
            aria-live="polite"
            data-testid="loading-state"
            className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white px-5 py-4 text-sm text-slate-600"
          >
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-slate-300 border-t-slate-900" />
            <span>正在只读分析文档与源码线索，请稍候…</span>
          </section>
        )}

        {!submitting && activeEntry && (
          <div className="space-y-3">
            {activeEntry.result.kind === "answer" ? (
              <AnswerCard answer={activeEntry.result.data} />
            ) : (
              <ErrorAlert
                code={activeEntry.result.code}
                message={activeEntry.result.message}
              />
            )}
          </div>
        )}

        {!submitting && !activeEntry && (
          <section className="rounded-xl border border-dashed border-slate-200 bg-white/60 px-6 py-8 text-center">
            <p className="text-sm font-medium text-slate-700">
              尚未发起问题定位
            </p>
            <p className="mt-1 text-xs text-slate-500">
              在上方输入现象描述或报错信息，即可查看结构化结论、依据与排查建议。
            </p>
          </section>
        )}

        {history.length > 0 && (
          <section
            aria-label="当前会话历史"
            data-testid="session-history"
            className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
          >
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h2 className="text-sm font-semibold text-slate-800">
                当前会话历史（{history.length}）
              </h2>
              <button
                type="button"
                onClick={() => {
                  setHistory([]);
                  setSelectedId(null);
                }}
                className="text-xs text-slate-500 transition hover:text-slate-800"
              >
                清空历史
              </button>
            </div>
            <ul className="mt-3 divide-y divide-slate-100">
              {history.map((item) => {
                const isSelected = activeEntry?.id === item.id;
                const badgeLabel =
                  item.result.kind === "answer"
                    ? item.result.data.status === "answered"
                      ? "已定位"
                      : "证据不足"
                    : item.result.code;
                return (
                  <li key={item.id} className="py-2 first:pt-0 last:pb-0">
                    <button
                      type="button"
                      onClick={() => setSelectedId(item.id)}
                      className={`flex w-full flex-col items-start gap-1.5 rounded-lg px-3 py-2 text-left transition sm:flex-row sm:items-center sm:justify-between sm:gap-3 ${
                        isSelected
                          ? "bg-slate-100 text-slate-900"
                          : "hover:bg-slate-50 text-slate-700"
                      }`}
                    >
                      <span className="w-full min-w-0 break-words line-clamp-2 text-sm sm:flex-1 sm:line-clamp-1">
                        {item.question}
                      </span>
                      <span className="flex w-full flex-wrap items-center justify-between gap-2 sm:w-auto sm:shrink-0 sm:justify-end">
                        <span className="rounded bg-slate-200/80 px-1.5 py-0.5 text-[11px] font-medium text-slate-700">
                          {badgeLabel}
                        </span>
                        <span className="font-mono text-xs text-slate-400">
                          {item.timestamp}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </main>
    </div>
  );
}
