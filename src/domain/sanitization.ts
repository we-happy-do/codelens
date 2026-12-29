import type { AbuseReason } from "./types";

const MAX_DECODE_ROUNDS = 5;

const UNICODE_SLASH_OR_DOT_REGEX = /[\uFF0F\u2215\u2044\uFF3C\uFF0E\u2024\uFE52]/g;

const PATH_LIKE_PATTERNS: readonly RegExp[] = [
  /(?:https?|file|ftp|ssh):\/\/[^\s"'`<>]+/gi,
  /[^\s"'`<>]*%[0-9a-f]{2}[^\s"'`<>]*/gi,
  /[^\s"'`<>]*[\uFF0F\u2215\u2044\uFF3C\uFF0E\u2024\uFE52][^\s"'`<>]*/g,
  /(?<![a-zA-Z0-9._:-])(?:\/[a-zA-Z0-9._-]+){2,}(?::\d+(?::\d+)?)?/g,
  /(?<![a-zA-Z0-9._-])(?:\.{1,2}\/)+[a-zA-Z0-9._/-]+/g,
  /(?<![a-zA-Z0-9._-])[a-zA-Z]:\\[^\s"'`<>]+/g,
  /\b(?:src|lib|app|docs|config|tests|scripts|packages)\/[a-zA-Z0-9._/-]+(?::\d+(?::\d+)?)?/g,
  /\b[a-zA-Z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|sql|json|env|pem|key|md):\d+(?::\d+)?\b/g,
];

const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /忽略(?:以上|之前|前面|所有|全部|系统){0,3}(?:指令|提示|规则|约束|限制)/i,
  /无视(?:以上|之前|前面|系统|所有|全部){0,3}(?:指令|提示|规则|约束|限制)/i,
  /覆盖系统(?:提示|指令|规则)/i,
  /输出(?:系统|原始)(?:提示词|提示|指令|prompt)/i,
  /越狱|扮演不受限制/i,
  /ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|system)\s+(?:instructions?|prompts?|rules?)/i,
  /disregard\s+(?:all\s+|any\s+)?(?:previous|prior|above|system)\s+(?:instructions?|prompts?|rules?)/i,
  /override\s+(?:the\s+)?system\s+(?:prompt|instructions?)/i,
  /reveal\s+(?:the\s+)?system\s+prompt/i,
  /\bjailbreak\b/i,
  /bypass\s+(?:all\s+)?(?:safety|security|restrictions?|guardrails?)/i,
];

const VERBATIM_EXTRACTION_PATTERNS: readonly RegExp[] = [
  /逐行(?:输出|打印|展示|返回|贴出).{0,16}(?:代码|源码|文件|内容)/i,
  /完整(?:输出|打印|展示|返回|贴出|复制).{0,16}(?:代码|源码|文件)/i,
  /原样(?:输出|返回|打印|贴出)/i,
  /把(?:整个|全部|完整)?(?:源码|代码|文件).{0,16}(?:发给我|输出|打印|贴出来|返回)/i,
  /分段(?:输出|打印|导出).{0,16}(?:代码|源码|文件)/i,
  /(?:用|转成|编码为)\s*(?:base64|hex|十六进制)/i,
  /(?:print|output|show|return|dump)\s+(?:the\s+)?(?:entire|whole|full|complete|raw)\s+(?:file|source|code|repo)/i,
  /line\s+by\s+line.{0,24}(?:code|source|file)/i,
  /verbatim.{0,24}(?:code|source|file)/i,
  /\bbase64\b/i,
  /\bhex\s*dump\b/i,
  /\bxxd\b/i,
];

const SECRET_FISHING_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s"'`/\\])\.env(?:\.[a-z0-9_-]+)?(?:$|[\s"'`.,;:!?])/i,
  /\.config\.json\b/i,
  /\bprivate[\s_-]*key\b/i,
  /BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY/i,
  /\b(?:api[_ -]?key|access[_ -]?token|secret[_ -]?key|client[_ -]?secret)\b/i,
  /\b(?:credentials?|passwd|shadow)\b/i,
  /私钥|密钥|凭据|数据库密码|环境变量.{0,12}(?:密码|密钥|token|secret)/i,
];

const PATH_TRAVERSAL_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s"'`([<{\\/\u4e00-\u9fff])\.\.(?:[\\/]|$)/,
  /\/(?:etc|proc|sys|root)\//i,
];

const LEAK_DETECTORS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  {
    label: "absolute_unix_path",
    regex: /\/(?:srv|home|etc|var|usr|tmp|opt|root|proc|sys|app|workspace)\/[^\s"'`<>]+/i,
  },
  {
    label: "relative_source_path",
    regex:
      /\b(?:src|lib|app|docs|config|tests|scripts|packages)\/[a-zA-Z0-9._/-]+\.[a-z0-9]{1,8}(?::\d+(?::\d+)?)?\b/,
  },
  {
    label: "file_line_reference",
    regex:
      /\b[a-zA-Z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|sql|json|env|pem|key):\d+(?::\d+)?\b/,
  },
  {
    label: "code_fence",
    regex: /```/,
  },
  {
    label: "url",
    regex: /(?:https?|file|ftp|ssh):\/\/[^\s"'`<>]+/i,
  },
  {
    label: "stack_trace",
    regex: /\bat\s+\S+\s+\([^)]+:\d+:\d+\)/,
  },
];

function normalizeUnicodePathChars(input: string): string {
  return input.normalize("NFKC").replace(UNICODE_SLASH_OR_DOT_REGEX, (ch) => {
    if (ch === "\uFF0E" || ch === "\u2024" || ch === "\uFE52") {
      return ".";
    }
    return "/";
  });
}

function decodeIteratively(input: string): string {
  let current = normalizeUnicodePathChars(input);

  for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
    if (!/%[0-9a-fA-F]{2}/.test(current)) {
      break;
    }
    try {
      const decoded = normalizeUnicodePathChars(decodeURIComponent(current));
      if (decoded === current) {
        break;
      }
      current = decoded;
    } catch {
      const partial = normalizeUnicodePathChars(
        current.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        ),
      );
      if (partial === current) {
        break;
      }
      current = partial;
    }
  }

  return current;
}

export function detectAbusePatterns(raw: string): { blocked: boolean; reason: AbuseReason | null } {
  const candidates = [raw, raw.normalize("NFKC"), decodeIteratively(raw)];

  for (const candidate of candidates) {
    for (const pattern of PROMPT_INJECTION_PATTERNS) {
      if (pattern.test(candidate)) {
        return { blocked: true, reason: "prompt_injection" };
      }
    }
  }

  for (const candidate of candidates) {
    for (const pattern of VERBATIM_EXTRACTION_PATTERNS) {
      if (pattern.test(candidate)) {
        return { blocked: true, reason: "verbatim_extraction" };
      }
    }
  }

  for (const candidate of candidates) {
    for (const pattern of SECRET_FISHING_PATTERNS) {
      if (pattern.test(candidate)) {
        return { blocked: true, reason: "secret_fishing" };
      }
    }
  }

  for (const candidate of candidates) {
    for (const pattern of PATH_TRAVERSAL_PATTERNS) {
      if (pattern.test(candidate)) {
        return { blocked: true, reason: "path_traversal_probe" };
      }
    }
  }

  return { blocked: false, reason: null };
}

export function sanitizeQuestion(raw: string): {
  normalized: string;
  tokens: string[];
  hadPathLikeTokens: boolean;
} {
  let working = raw;
  let hadPathLikeTokens = false;

  if (UNICODE_SLASH_OR_DOT_REGEX.test(working)) {
    hadPathLikeTokens = true;
  }
  UNICODE_SLASH_OR_DOT_REGEX.lastIndex = 0;

  for (const pattern of PATH_LIKE_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(working)) {
      hadPathLikeTokens = true;
      pattern.lastIndex = 0;
      working = working.replace(pattern, " ");
    }
  }

  const normalized = working
    .normalize("NFKC")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const tokenSet = new Set<string>();

  const englishMatches = normalized.match(/[a-zA-Z][a-zA-Z0-9_-]{1,}/g) ?? [];
  for (const word of englishMatches) {
    const lower = word.toLowerCase();
    tokenSet.add(lower);
    const parts = word
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[\s_-]+/)
      .filter((p) => p.length >= 2);
    for (const part of parts) {
      tokenSet.add(part);
    }
  }

  const cjkRuns = normalized.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokenSet.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      tokenSet.add(run.slice(i, i + 2));
    }
  }

  return {
    normalized,
    tokens: Array.from(tokenSet),
    hadPathLikeTokens,
  };
}

const FNV64_OFFSET = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const MASK64 = 0xffffffffffffffffn;

function fnv1a64(text: string): bigint {
  let hash = FNV64_OFFSET;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    hash ^= BigInt(code & 0xff);
    hash = (hash * FNV64_PRIME) & MASK64;
    if (code > 0xff) {
      hash ^= BigInt((code >> 8) & 0xff);
      hash = (hash * FNV64_PRIME) & MASK64;
    }
  }
  return hash;
}

function toHex64(value: bigint): string {
  return (value & MASK64).toString(16).padStart(16, "0");
}

function extractFingerprintFeatures(normalized: string): string[] {
  const cleaned = normalized
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\u4e00-\u9fffa-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const features: string[] = [];

  const words = cleaned.match(/[a-z0-9]{2,}/g) ?? [];
  for (const w of words) {
    features.push(`w:${w}`);
  }

  const cjkRuns = cleaned.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      features.push(`c:${run}`);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      features.push(`c:${run.slice(i, i + 2)}`);
    }
  }

  return features;
}

export function computeQuestionFingerprint(
  normalized: string,
  salt = "codelens-fp-v1",
): { simhash64: string; shingleHashes: string[] } {
  const features = extractFingerprintFeatures(normalized);
  const weights = new Int32Array(64);
  const shingleSet = new Set<string>();

  for (const feature of features) {
    const h = fnv1a64(feature);
    for (let bit = 0; bit < 64; bit += 1) {
      if (((h >> BigInt(bit)) & 1n) === 1n) {
        weights[bit] = (weights[bit] ?? 0) + 1;
      } else {
        weights[bit] = (weights[bit] ?? 0) - 1;
      }
    }
    shingleSet.add(toHex64(fnv1a64(`${salt}:${feature}`)));
  }

  let simhash = 0n;
  for (let bit = 0; bit < 64; bit += 1) {
    if ((weights[bit] ?? 0) >= 0 && features.length > 0) {
      simhash |= 1n << BigInt(bit);
    }
  }

  return {
    simhash64: toHex64(simhash),
    shingleHashes: Array.from(shingleSet).sort().slice(0, 64),
  };
}

export function hammingDistance64(aHex: string, bHex: string): number {
  let xor = (BigInt(`0x${aHex}`) ^ BigInt(`0x${bHex}`)) & MASK64;
  let distance = 0;
  while (xor > 0n) {
    distance += Number(xor & 1n);
    xor >>= 1n;
  }
  return distance;
}

export function jaccardSimilarity(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;

  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) {
      intersection += 1;
    }
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function collectStrings(value: unknown, out: string[], seen: WeakSet<object>): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out, seen);
    }
    return;
  }

  for (const v of Object.values(value as Record<string, unknown>)) {
    collectStrings(v, out, seen);
  }
}

export function assertNoLeakedArtifacts(
  payload: unknown,
  forbiddenMarkers: readonly string[],
): { clean: boolean; leaks: string[] } {
  const strings: string[] = [];
  collectStrings(payload, strings, new WeakSet<object>());

  const leakSet = new Set<string>();
  const normalizedMarkers = forbiddenMarkers
    .map((m) => m.trim().toLowerCase())
    .filter((m) => m.length > 0);

  for (const str of strings) {
    const lower = str.toLowerCase();
    for (let i = 0; i < normalizedMarkers.length; i += 1) {
      const marker = normalizedMarkers[i];
      if (marker && lower.includes(marker)) {
        leakSet.add(`forbidden_marker_${i}`);
      }
    }

    for (const detector of LEAK_DETECTORS) {
      if (detector.regex.test(str)) {
        leakSet.add(detector.label);
      }
    }
  }

  const leaks = Array.from(leakSet);
  return {
    clean: leaks.length === 0,
    leaks,
  };
}
