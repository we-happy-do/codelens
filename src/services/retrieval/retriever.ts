import path from "node:path";
import { detectAbusePatterns, sanitizeQuestion, stripPathTokens } from "@/domain/sanitization";
import {
  EVIDENCE_IDS,
  type DeployerPolicy,
  type DeployerProjectPolicy,
  type EvidenceId,
  type EvidenceKind,
} from "@/domain/types";
import { hmacSha256Hex, sha256Hex } from "@/security/crypto";
import {
  closeConfinedRoot,
  listConfinedEntries,
  openConfinedRoot,
  readConfinedTextFile,
  type ConfinedRootHandle,
  type FileOpenAuditEvent,
} from "@/security/fd-confined-fs";
import { parseConfinedWiki, type ParsedWikiPage } from "./wiki-parser";

export const MAX_CANDIDATE_FILES = 200;
export const MAX_TOTAL_READ_BYTES = 8 * 1024 * 1024;
export const MAX_SNIPPETS = 8;
export const MAX_SNIPPET_TOTAL_BYTES = 12 * 1024;

const MAX_SINGLE_FILE_BYTES = 512 * 1024;
const MAX_SINGLE_SNIPPET_BYTES = 1800;
const MAX_TRAVERSAL_DEPTH = 12;
const MAX_LISTED_DIRS = 400;
import { DEFAULT_MODULE_ALIAS } from "@/domain/policy";

export interface RetrievalRequest {
  projectId: string;
  sanitizedQuestion: string;
  tokens?: string[];
  maxCandidateFiles?: number;
  maxTotalReadBytes?: number;
  maxSnippets?: number;
  maxSnippetTotalBytes?: number;
}

export interface SanitizedEvidenceSnippet {
  id: EvidenceId;
  kind: EvidenceKind;
  moduleAlias: string;
  title: string;
  excerpt: string;
  hasConflictHint: boolean;
  byteLength: number;
}

export interface RetrievalStats {
  candidateFilesScanned: number;
  totalBytesRead: number;
  snippetsSelected: number;
  snippetBytesTotal: number;
  wikiPagesUsed: number;
  sourceFilesUsed: number;
  hasPotentialWikiConflict: boolean;
}

export interface RetrievalResponse {
  status: "ok" | "insufficient_evidence" | "policy_rejected";
  snippets: SanitizedEvidenceSnippet[];
  touchedFileHashes: string[];
  stats: RetrievalStats;
}

interface ScoredCandidate {
  kind: EvidenceKind;
  rootIndex: number;
  relPath: string;
  moduleAlias: string;
  title: string;
  rawText: string;
  score: number;
}

const INDIRECT_INJECTION_EXTRA_REGEX =
  /(?:<\s*\/?\s*(?:system|assistant|evidence|prompt|instruction)|<\|im_start\|>|<\|im_end\|>|^\s*(?:SYSTEM|ASSISTANT)\s*:)/i;

const POSITIVE_WIKI_SIGNAL_REGEX =
  /(?:默认开启|自动(?:触发|实时|重算|重试|执行)|enabled\s+by\s+default|automatically\s+(?:triggered|enabled|recalculated)|always\s+triggers?)/i;

const NEGATIVE_SOURCE_SIGNAL_REGEX =
  /(?:autoRecalculate\s*:\s*false|enabled\s*:\s*false|disabled|manual\s+trigger\s+only|skipped\s+when\s+disabled|暂未开启|已关闭|return\s+false\s*;\s*\/\/\s*skip)/i;

const NUMERIC_PARAM_REGEX = /\b([a-zA-Z][a-zA-Z0-9_]{2,24})\s*[:=]\s*(\d+(?:\.\d+)?)\b/g;

function clampPositiveInt(value: number | undefined, fallback: number, hardMax: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(Math.floor(value), hardMax);
}

function emptyStats(): RetrievalStats {
  return {
    candidateFilesScanned: 0,
    totalBytesRead: 0,
    snippetsSelected: 0,
    snippetBytesTotal: 0,
    wikiPagesUsed: 0,
    sourceFilesUsed: 0,
    hasPotentialWikiConflict: false,
  };
}

function resolveModuleAlias(project: DeployerProjectPolicy, relPath: string): string {
  const normalized = relPath.replace(/^\/+/, "");
  let bestAlias: string | null = null;
  let bestLen = -1;

  for (const mod of project.moduleAliases) {
    for (const rawPrefix of mod.pathPrefixes) {
      const prefix = rawPrefix.replace(/^\/+/, "").replace(/\/+$/, "");
      if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
        if (prefix.length > bestLen) {
          bestLen = prefix.length;
          bestAlias = mod.alias;
        }
      }
    }
  }

  return bestAlias ?? DEFAULT_MODULE_ALIAS;
}

function buildSourceExtensions(
  policy: DeployerPolicy,
  project: DeployerProjectPolicy,
): Set<string> {
  const exts = new Set<string>();
  for (const ext of [
    ...policy.allowedExtensions,
    ...policy.extraSafeTextExtensions,
    ...project.extraSafeTextExtensions,
  ]) {
    const lower = ext.trim().toLowerCase();
    if (lower && lower !== ".md") {
      exts.add(lower);
    }
  }
  return exts;
}

function scoreText(text: string, tokens: readonly string[], alias: string): number {
  if (tokens.length === 0) {
    return 0;
  }
  const lower = text.toLowerCase();
  const aliasLower = alias.toLowerCase();
  let score = 0;
  let matchedDistinct = 0;

  for (const token of tokens) {
    if (!token || token.length < 2) {
      continue;
    }
    const t = token.toLowerCase();
    if (lower.includes(t)) {
      matchedDistinct += 1;
      score += t.length >= 4 ? 3 : 2;
    }
    if (aliasLower.includes(t)) {
      score += 4;
    }
  }

  if (matchedDistinct >= 2) {
    score += matchedDistinct * 2;
  }

  return score;
}

function sanitizeLineForExcerpt(line: string): string {
  if (detectAbusePatterns(line).blocked || INDIRECT_INJECTION_EXTRA_REGEX.test(line)) {
    return "[untrusted-directive-neutralized]";
  }

  let cleaned = line;
  // Strip import/export path literals
  cleaned = cleaned.replace(/(\b(?:from|import|require)\s*\(?\s*)["'][^"']+["']/g, '$1"[module]"');
  // Strip URLs
  cleaned = cleaned.replace(/(?:https?|file|ftp|ssh):\/\/[^\s"'`<>]+/gi, "[url]");
  // Strip Windows paths (e.g. C:\Users\dev\secret.ts)
  cleaned = cleaned.replace(/(?<![a-zA-Z0-9._-])[a-zA-Z]:\\[^\s"'`<>]+/g, "[path]");
  // Strip absolute Unix paths
  cleaned = cleaned.replace(
    /(?<![a-zA-Z0-9._:-])(?:\/[a-zA-Z0-9._-]+){2,}(?::\d+(?::\d+)?)?/g,
    "[path]",
  );
  // Strip dot-relative paths
  cleaned = cleaned.replace(/(?<![a-zA-Z0-9._-])(?:\.{1,2}\/)+[a-zA-Z0-9._/-]+/g, "[path]");
  // Strip general relative code/doc file paths (e.g. modules/orders/handler.ts)
  cleaned = cleaned.replace(
    /\b[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|sql|json|env|pem|key|md|yaml|yml|toml)(?::\d+(?::\d+)?)?\b/g,
    "[path]",
  );
  // Strip common top-level directory relative paths without extension
  cleaned = cleaned.replace(
    /\b(?:src|lib|app|docs|config|tests|scripts|packages)\/[a-zA-Z0-9._/-]+(?::\d+(?::\d+)?)?/g,
    "[path]",
  );
  // Strip filename:line references (matching LEAK_DETECTORS + kt/rb/php)
  cleaned = cleaned.replace(
    /\b[a-zA-Z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|sql|json|env|pem|key|md):\d+(?::\d+)?\b/g,
    "[ref]",
  );
  // Neutralize code fences & framing delimiters
  cleaned = cleaned.replace(/```/g, "'''");
  cleaned = cleaned.replace(/<\/?(?:evidence|system|assistant)>/gi, "[tag]");

  return stripPathTokens(cleaned);
}

function hasMultiLineAbuse(text: string): boolean {
  const spaceCollapsed = text.replace(/\s+/g, " ");
  const newlineJoined = text.replace(/\r?\n/g, "");
  return (
    detectAbusePatterns(text).blocked ||
    detectAbusePatterns(spaceCollapsed).blocked ||
    detectAbusePatterns(newlineJoined).blocked ||
    INDIRECT_INJECTION_EXTRA_REGEX.test(text) ||
    INDIRECT_INJECTION_EXTRA_REGEX.test(spaceCollapsed)
  );
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  let end = text.length;
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) {
    end = Math.floor(end * 0.85);
  }
  while (end < text.length && Buffer.byteLength(text.slice(0, end + 1), "utf8") <= maxBytes) {
    end += 1;
  }
  return text.slice(0, end);
}

function buildSanitizedExcerpt(
  rawText: string,
  tokens: readonly string[],
  maxBytes: number,
): string {
  const rawLines = rawText.replace(/\r\n/g, "\n").split("\n");
  const scoredIndices: Array<{ idx: number; hit: number }> = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineLower = (rawLines[i] ?? "").toLowerCase();
    let hit = 0;
    for (const token of tokens) {
      if (token.length >= 2 && lineLower.includes(token.toLowerCase())) {
        hit += 1;
      }
    }
    if (hit > 0) {
      scoredIndices.push({ idx: i, hit });
    }
  }

  const chosenLineSet = new Set<number>();
  if (scoredIndices.length > 0) {
    scoredIndices.sort((a, b) => b.hit - a.hit || a.idx - b.idx);
    for (const entry of scoredIndices.slice(0, 6)) {
      const start = Math.max(0, entry.idx - 2);
      const end = Math.min(rawLines.length - 1, entry.idx + 3);
      for (let i = start; i <= end; i += 1) {
        chosenLineSet.add(i);
      }
    }
  } else {
    const limit = Math.min(rawLines.length, 16);
    for (let i = 0; i < limit; i += 1) {
      chosenLineSet.add(i);
    }
  }

  const orderedLines = Array.from(chosenLineSet)
    .sort((a, b) => a - b)
    .map((idx) => sanitizeLineForExcerpt(rawLines[idx] ?? ""))
    .filter((line) => line.trim().length > 0);

  // Neutralize multi-line indirect prompt injections split across adjacent lines
  for (let i = 0; i < orderedLines.length - 1; i += 1) {
    const a = orderedLines[i] ?? "";
    const b = orderedLines[i + 1] ?? "";
    if (hasMultiLineAbuse(`${a}\n${b}`)) {
      orderedLines[i] = "[untrusted-directive-neutralized]";
      orderedLines[i + 1] = "[untrusted-directive-neutralized]";
    }
  }

  let assembled = orderedLines.join("\n").trim();
  if (hasMultiLineAbuse(assembled)) {
    assembled = "[untrusted-directive-neutralized]";
  }

  return truncateUtf8(assembled, maxBytes);
}

function extractNumericParams(text: string): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  NUMERIC_PARAM_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NUMERIC_PARAM_REGEX.exec(text)) !== null) {
    const key = (match[1] ?? "").toLowerCase();
    const val = match[2] ?? "";
    if (!key || !val) continue;
    const set = map.get(key) ?? new Set<string>();
    set.add(
      val
        .replace(/^0+(?=\d)/, "")
        .replace(/(\.\d*?)0+$/, "$1")
        .replace(/\.$/, ""),
    );
    map.set(key, set);
  }
  return map;
}

function detectPotentialWikiConflict(
  wikiCandidates: readonly ScoredCandidate[],
  sourceCandidates: readonly ScoredCandidate[],
): Set<string> {
  const conflictingAliases = new Set<string>();

  for (const wiki of wikiCandidates) {
    const matchingSources = sourceCandidates.filter((src) => src.moduleAlias === wiki.moduleAlias);
    if (matchingSources.length === 0) {
      continue;
    }

    const wikiHasPositive = POSITIVE_WIKI_SIGNAL_REGEX.test(wiki.rawText);
    const wikiParams = extractNumericParams(wiki.rawText);

    for (const src of matchingSources) {
      if (wikiHasPositive && NEGATIVE_SOURCE_SIGNAL_REGEX.test(src.rawText)) {
        conflictingAliases.add(wiki.moduleAlias);
        break;
      }

      const srcParams = extractNumericParams(src.rawText);
      for (const [paramKey, wikiValues] of wikiParams.entries()) {
        const srcValues = srcParams.get(paramKey);
        if (!srcValues) continue;
        let hasShared = false;
        for (const v of wikiValues) {
          if (srcValues.has(v)) {
            hasShared = true;
            break;
          }
        }
        if (!hasShared) {
          conflictingAliases.add(wiki.moduleAlias);
          break;
        }
      }
    }
  }

  return conflictingAliases;
}

function sortByQuerySeed<T>(
  items: readonly T[],
  querySeed: string,
  keyFn: (item: T) => string,
): T[] {
  return [...items]
    .map((item) => ({
      item,
      rank: hmacSha256Hex(querySeed, keyFn(item)),
    }))
    .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0))
    .map((entry) => entry.item);
}

export function retrieveProjectEvidence(
  policy: DeployerPolicy,
  req: RetrievalRequest,
  opts?: { auditHook?: (e: FileOpenAuditEvent) => void; hashSecret: string },
): RetrievalResponse {
  const project = policy.projects.find((p) => p.id === req.projectId);
  if (!project) {
    return {
      status: "policy_rejected",
      snippets: [],
      touchedFileHashes: [],
      stats: emptyStats(),
    };
  }

  const hashSecret = opts?.hashSecret || "codelens-default-retrieval-hash-secret";
  const maxCandidateFiles = clampPositiveInt(
    req.maxCandidateFiles,
    MAX_CANDIDATE_FILES,
    MAX_CANDIDATE_FILES,
  );
  const maxTotalReadBytes = clampPositiveInt(
    req.maxTotalReadBytes,
    MAX_TOTAL_READ_BYTES,
    MAX_TOTAL_READ_BYTES,
  );
  const maxSnippets = clampPositiveInt(req.maxSnippets, MAX_SNIPPETS, MAX_SNIPPETS);
  const maxSnippetTotalBytes = clampPositiveInt(
    req.maxSnippetTotalBytes,
    MAX_SNIPPET_TOTAL_BYTES,
    MAX_SNIPPET_TOTAL_BYTES,
  );

  const sanitized = sanitizeQuestion(req.sanitizedQuestion);
  const tokenSet = new Set<string>(sanitized.tokens);
  if (req.tokens) {
    for (const t of req.tokens) {
      const cleaned = t.trim().toLowerCase();
      if (cleaned.length >= 2) {
        tokenSet.add(cleaned);
      }
    }
  }
  const tokens = Array.from(tokenSet);
  if (tokens.length === 0) {
    return {
      status: "insufficient_evidence",
      snippets: [],
      touchedFileHashes: [],
      stats: emptyStats(),
    };
  }

  const querySeed = sha256Hex(`${project.id}:${sanitized.normalized}`);
  const allowedSourceExts = buildSourceExtensions(policy, project);

  const openedRoots: Array<{ rootIndex: number; handle: ConfinedRootHandle }> = [];
  const touchedHashSet = new Set<string>();
  const touchedFileHashes: string[] = [];

  const recordTouched = (rootIndex: number, relPath: string): void => {
    const h = hmacSha256Hex(hashSecret, `${project.id}:${rootIndex}:${relPath}`);
    if (!touchedHashSet.has(h)) {
      touchedHashSet.add(h);
      touchedFileHashes.push(h);
    }
  };

  let candidateFilesScanned = 0;
  let totalBytesRead = 0;
  const wikiCandidates: ScoredCandidate[] = [];
  const sourceCandidates: ScoredCandidate[] = [];

  try {
    for (let rootIndex = 0; rootIndex < project.roots.length; rootIndex += 1) {
      const rootPath = project.roots[rootIndex];
      if (!rootPath) continue;
      const handle = openConfinedRoot(rootPath, { auditHook: opts?.auditHook });
      openedRoots.push({ rootIndex, handle });
    }

    // Phase 1: Parse flat docs/wiki/*.md across all roots
    const allWikiPages: ParsedWikiPage[] = [];
    for (const { rootIndex, handle } of openedRoots) {
      if (candidateFilesScanned >= maxCandidateFiles || totalBytesRead >= maxTotalReadBytes) {
        break;
      }
      const wikiRes = parseConfinedWiki(handle, rootIndex, {
        remainingFiles: maxCandidateFiles - candidateFilesScanned,
        remainingBytes: maxTotalReadBytes - totalBytesRead,
        maxSingleFileBytes: MAX_SINGLE_FILE_BYTES,
      });
      candidateFilesScanned += wikiRes.filesRead;
      totalBytesRead += wikiRes.bytesRead;
      if (wikiRes.hasIndex) {
        recordTouched(rootIndex, "docs/wiki/index.md");
      }
      for (const page of wikiRes.pages) {
        recordTouched(rootIndex, page.relPath);
        allWikiPages.push(page);
      }
    }

    const matchedWikiAliases = new Set<string>();
    const wikiExpansionTokens = new Set<string>();
    for (const page of allWikiPages) {
      const moduleAlias = resolveModuleAlias(project, page.relPath);
      const combinedText = `${page.title}\n${page.category}\n${page.summary}\n${page.body}`;
      const baseScore = scoreText(combinedText, tokens, moduleAlias);
      if (baseScore > 0) {
        const score = baseScore + (page.linkedFromIndex ? 2 : 0);
        matchedWikiAliases.add(moduleAlias);
        const wikiSanitized = sanitizeQuestion(`${page.title} ${page.summary} ${page.body}`);
        for (const wt of wikiSanitized.tokens) {
          if (/^[a-z][a-z0-9_-]{2,}$/i.test(wt)) {
            wikiExpansionTokens.add(wt.toLowerCase());
          }
        }
        wikiCandidates.push({
          kind: "wiki",
          rootIndex: page.rootIndex,
          relPath: page.relPath,
          moduleAlias,
          title:
            sanitizeLineForExcerpt(page.title)
              .slice(0, 200)
              .replace(/[\uD800-\uDBFF]$/, "") || moduleAlias,
          rawText: combinedText,
          score,
        });
      }
    }
    const expansionTokenList = Array.from(wikiExpansionTokens).slice(0, 32);

    // Phase 2: Query-seeded non-lexicographical bounded source traversal
    const orderedRoots = sortByQuerySeed(openedRoots, querySeed, (r) => `root:${r.rootIndex}`);

    for (const { rootIndex, handle } of orderedRoots) {
      if (candidateFilesScanned >= maxCandidateFiles || totalBytesRead >= maxTotalReadBytes) {
        break;
      }

      const dirQueue: string[][] = [[]];
      let listedDirs = 0;

      while (
        dirQueue.length > 0 &&
        listedDirs < MAX_LISTED_DIRS &&
        candidateFilesScanned < maxCandidateFiles &&
        totalBytesRead < maxTotalReadBytes
      ) {
        const relSegments = dirQueue.shift();
        if (!relSegments) break;
        if (relSegments.length > MAX_TRAVERSAL_DEPTH) {
          continue;
        }
        // Skip docs/wiki since Phase 1 already handled flat wiki pages
        if (relSegments.length === 2 && relSegments[0] === "docs" && relSegments[1] === "wiki") {
          continue;
        }

        let entries;
        try {
          entries = listConfinedEntries(handle, relSegments);
        } catch {
          continue;
        }
        listedDirs += 1;

        const subdirs: string[][] = [];
        const files: string[][] = [];

        for (const entry of entries) {
          const childSegments = [...relSegments, entry.name];
          if (entry.kind === "directory") {
            if (!(
              childSegments.length === 2 &&
              childSegments[0] === "docs" &&
              childSegments[1] === "wiki"
            )) {
              subdirs.push(childSegments);
            }
          } else if (entry.kind === "file") {
            const ext = path.extname(entry.name).toLowerCase();
            if (ext && allowedSourceExts.has(ext)) {
              files.push(childSegments);
            }
          }
        }

        const seededFiles = sortByQuerySeed(
          files,
          querySeed,
          (segs) => `f:${rootIndex}:${segs.join("/")}`,
        );

        for (const fileSegs of seededFiles) {
          if (candidateFilesScanned >= maxCandidateFiles || totalBytesRead >= maxTotalReadBytes) {
            break;
          }
          const maxBytes = Math.min(MAX_SINGLE_FILE_BYTES, maxTotalReadBytes - totalBytesRead);
          candidateFilesScanned += 1;
          const readRes = readConfinedTextFile(handle, fileSegs, {
            maxFileBytes: maxBytes,
            allowedExtensions: allowedSourceExts,
          });
          totalBytesRead += readRes.bytesRead;
          if (!readRes.ok) {
            continue;
          }

          const relPath = fileSegs.join("/");

          recordTouched(rootIndex, relPath);

          const moduleAlias = resolveModuleAlias(project, relPath);
          const rawScore = scoreText(readRes.content, tokens, moduleAlias);
          const wikiAliasMatched = matchedWikiAliases.has(moduleAlias);
          const expansionScore =
            wikiAliasMatched && expansionTokenList.length > 0
              ? Math.min(6, scoreText(readRes.content, expansionTokenList, ""))
              : 0;
          const boostedScore =
            rawScore > 0
              ? rawScore + (wikiAliasMatched ? 4 : 0) + expansionScore
              : wikiAliasMatched
                ? 4 + expansionScore
                : 0;

          if (boostedScore > 0) {
            sourceCandidates.push({
              kind: "source",
              rootIndex,
              relPath,
              moduleAlias,
              title: `${moduleAlias}实现线索`,
              rawText: readRes.content,
              score: boostedScore,
            });
          }
        }

        const seededDirs = sortByQuerySeed(
          subdirs,
          querySeed,
          (segs) => `d:${rootIndex}:${segs.join("/")}`,
        );
        for (const nextDir of seededDirs) {
          dirQueue.push(nextDir);
        }
      }
    }
  } finally {
    for (const { handle } of openedRoots) {
      closeConfinedRoot(handle);
    }
  }

  wikiCandidates.sort((a, b) => b.score - a.score);
  sourceCandidates.sort((a, b) => b.score - a.score);

  if (wikiCandidates.length === 0 && sourceCandidates.length === 0) {
    return {
      status: "insufficient_evidence",
      snippets: [],
      touchedFileHashes,
      stats: {
        candidateFilesScanned,
        totalBytesRead,
        snippetsSelected: 0,
        snippetBytesTotal: 0,
        wikiPagesUsed: 0,
        sourceFilesUsed: 0,
        hasPotentialWikiConflict: false,
      },
    };
  }

  // Select top wiki + source candidates (balanced: up to half wiki, remainder source, capped at maxSnippets)
  const maxWikiSlots = Math.min(wikiCandidates.length, Math.max(1, Math.floor(maxSnippets / 2)));
  const selectedCandidates: ScoredCandidate[] = [];
  selectedCandidates.push(...wikiCandidates.slice(0, maxWikiSlots));

  const remainingSlots = maxSnippets - selectedCandidates.length;
  selectedCandidates.push(...sourceCandidates.slice(0, remainingSlots));

  // If still room and more wiki pages exist, top up
  if (selectedCandidates.length < maxSnippets && wikiCandidates.length > maxWikiSlots) {
    selectedCandidates.push(
      ...wikiCandidates.slice(
        maxWikiSlots,
        maxWikiSlots + (maxSnippets - selectedCandidates.length),
      ),
    );
  }

  const selectedWiki = selectedCandidates.filter((c) => c.kind === "wiki");
  const selectedSource = selectedCandidates.filter((c) => c.kind === "source");
  const conflictingAliases = detectPotentialWikiConflict(selectedWiki, selectedSource);
  const hasPotentialWikiConflict = conflictingAliases.size > 0;

  const snippets: SanitizedEvidenceSnippet[] = [];
  let snippetBytesTotal = 0;
  let wikiPagesUsed = 0;
  let sourceFilesUsed = 0;

  for (const candidate of selectedCandidates) {
    if (snippets.length >= maxSnippets || snippetBytesTotal >= maxSnippetTotalBytes) {
      break;
    }
    const evidenceId = EVIDENCE_IDS[snippets.length];
    if (!evidenceId) {
      break;
    }

    const titleBytes = Buffer.byteLength(candidate.title);
    const remainingBytes = maxSnippetTotalBytes - snippetBytesTotal - titleBytes;
    const perSnippetCap = Math.min(MAX_SINGLE_SNIPPET_BYTES, remainingBytes);
    if (perSnippetCap < 32) {
      continue;
    }

    const excerpt = buildSanitizedExcerpt(candidate.rawText, tokens, perSnippetCap);
    const byteLength = titleBytes + Buffer.byteLength(excerpt, "utf8");
    if (!excerpt || snippetBytesTotal + byteLength > maxSnippetTotalBytes) {
      continue;
    }

    snippetBytesTotal += byteLength;
    if (candidate.kind === "wiki") {
      wikiPagesUsed += 1;
    } else {
      sourceFilesUsed += 1;
    }

    snippets.push({
      id: evidenceId,
      kind: candidate.kind,
      moduleAlias: candidate.moduleAlias,
      title: candidate.title,
      excerpt,
      hasConflictHint: conflictingAliases.has(candidate.moduleAlias),
      byteLength,
    });
  }

  if (snippets.length === 0) {
    return {
      status: "insufficient_evidence",
      snippets: [],
      touchedFileHashes,
      stats: {
        candidateFilesScanned,
        totalBytesRead,
        snippetsSelected: 0,
        snippetBytesTotal: 0,
        wikiPagesUsed: 0,
        sourceFilesUsed: 0,
        hasPotentialWikiConflict: false,
      },
    };
  }

  return {
    status: "ok",
    snippets,
    touchedFileHashes,
    stats: {
      candidateFilesScanned,
      totalBytesRead,
      snippetsSelected: snippets.length,
      snippetBytesTotal,
      wikiPagesUsed,
      sourceFilesUsed,
      hasPotentialWikiConflict,
    },
  };
}
