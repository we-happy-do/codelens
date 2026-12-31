"use client";

import type { AskAnswer, ErrorCode } from "@/lib/schemas";

const CONFIDENCE_META: Record<
  AskAnswer["confidence"],
  { label: string; className: string }
> = {
  high: {
    label: "高置信度",
    className: "border-emerald-200 bg-emerald-50 text-emerald-800",
  },
  medium: {
    label: "中置信度",
    className: "border-amber-200 bg-amber-50 text-amber-800",
  },
  low: {
    label: "低置信度",
    className: "border-slate-200 bg-slate-100 text-slate-700",
  },
};

const ERROR_TITLE: Record<ErrorCode, string> = {
  INVALID_REQUEST: "请求参数不符合要求",
  POLICY_BLOCKED: "请求已被安全策略拦截",
  OUTPUT_POLICY_VIOLATION: "输出未通过安全与格式校验",
  BACKEND_UNAVAILABLE: "后端分析服务暂不可用",
  TIMEOUT: "后端分析超时",
};

interface AnswerCardProps {
  answer: AskAnswer;
}

export function AnswerCard({ answer }: AnswerCardProps) {
  const isInsufficient = answer.status === "insufficient_evidence";
  const confidence = CONFIDENCE_META[answer.confidence];

  return (
    <section
      aria-label="定位结果"
      data-testid="answer-card"
      className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4">
        <div className="flex items-center gap-2.5">
          <span
            className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${
              isInsufficient
                ? "border-amber-200 bg-amber-50 text-amber-800"
                : "border-blue-200 bg-blue-50 text-blue-800"
            }`}
          >
            {isInsufficient ? "证据不足" : "已完成定位"}
          </span>
          <span
            className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${confidence.className}`}
          >
            {confidence.label}
          </span>
        </div>
        <span className="text-xs text-slate-400">固定模板纯文本渲染</span>
      </div>

      <div className="mt-5 space-y-6">
        <div>
          <h3 className="text-xs font-semibold tracking-wider text-slate-500 uppercase">
            核心结论
          </h3>
          <p className="mt-2 text-sm leading-relaxed text-slate-900">
            {answer.summary}
          </p>
        </div>

        {answer.suspectedModules.length > 0 && (
          <div>
            <h3 className="text-xs font-semibold tracking-wider text-slate-500 uppercase">
              涉及模块
            </h3>
            <ul className="mt-2 flex flex-wrap gap-2">
              {answer.suspectedModules.map((mod, idx) => (
                <li
                  key={`${mod}-${idx}`}
                  className="max-w-full rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-xs text-slate-800 [overflow-wrap:anywhere]"
                >
                  {mod}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div>
          <h3 className="text-xs font-semibold tracking-wider text-slate-500 uppercase">
            定位依据
          </h3>
          {answer.evidence.length === 0 ? (
            <p className="mt-2 text-sm text-slate-500">
              当前未匹配到足够明确的文档或源码依据。
            </p>
          ) : (
            <ul className="mt-2.5 space-y-2.5">
              {answer.evidence.map((item, idx) => (
                <li
                  key={`${item.locator}-${idx}`}
                  className="rounded-lg border border-slate-100 bg-slate-50/70 p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex rounded px-1.5 py-0.5 text-[11px] font-medium ${
                        item.source === "wiki"
                          ? "bg-indigo-100 text-indigo-800"
                          : "bg-slate-200 text-slate-800"
                      }`}
                    >
                      {item.source === "wiki" ? "Wiki 文档" : "源码线索"}
                    </span>
                    <code className="break-all font-mono text-xs text-slate-700">
                      {item.locator}
                    </code>
                  </div>
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-700">
                    {item.reason}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>

        {answer.suggestions.length > 0 && (
          <div>
            <h3 className="text-xs font-semibold tracking-wider text-slate-500 uppercase">
              排查建议
            </h3>
            <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-sm leading-relaxed text-slate-800">
              {answer.suggestions.map((tip, idx) => (
                <li key={idx}>{tip}</li>
              ))}
            </ol>
          </div>
        )}

        {answer.uncertainty && (
          <div className="rounded-lg border border-amber-200/80 bg-amber-50/60 px-4 py-3">
            <h3 className="text-xs font-semibold text-amber-900">不确定性说明</h3>
            <p className="mt-1 text-sm leading-relaxed text-amber-900/90">
              {answer.uncertainty}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}

interface ErrorAlertProps {
  code: ErrorCode;
  message: string;
}

export function ErrorAlert({ code, message }: ErrorAlertProps) {
  const isSecurity =
    code === "POLICY_BLOCKED" || code === "OUTPUT_POLICY_VIOLATION";

  return (
    <section
      role="alert"
      data-testid="error-alert"
      className={`rounded-xl border p-5 ${
        isSecurity
          ? "border-rose-200 bg-rose-50/70 text-rose-950"
          : "border-amber-200 bg-amber-50/70 text-amber-950"
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold ${
            isSecurity
              ? "bg-rose-100 text-rose-800"
              : "bg-amber-100 text-amber-900"
          }`}
        >
          {code}
        </span>
        <h3 className="text-sm font-semibold">{ERROR_TITLE[code]}</h3>
      </div>
      <p className="mt-2 text-sm leading-relaxed opacity-90">{message}</p>
    </section>
  );
}
