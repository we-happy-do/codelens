import {
  ConfinedFsError,
  listConfinedEntries,
  readConfinedTextFile,
  type ConfinedRootHandle,
} from "@/security/fd-confined-fs";

export interface ParsedWikiPage {
  fileName: string;
  relPath: string;
  rootIndex: number;
  title: string;
  category: string;
  summary: string;
  body: string;
  bytesRead: number;
  linkedFromIndex: boolean;
}

export interface WikiParseBudget {
  remainingFiles: number;
  remainingBytes: number;
  maxSingleFileBytes: number;
}

export interface WikiParseResult {
  hasWikiDir: boolean;
  hasIndex: boolean;
  pages: ParsedWikiPage[];
  filesRead: number;
  bytesRead: number;
  ignoredLinks: number;
}

const FLAT_WIKI_MD_REGEX = /^(?:\.\/)?([a-zA-Z0-9._-]+\.md)$/;
const MARKDOWN_LINK_REGEX = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const WIKI_ALLOWED_EXTENSIONS = new Set<string>([".md"]);

function parseFrontmatter(raw: string): {
  title: string;
  category: string;
  summary: string;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  let title = "";
  let category = "";
  let summary = "";
  let body = normalized;

  if (normalized.startsWith("---\n")) {
    const endIdx = normalized.indexOf("\n---\n", 4);
    if (endIdx !== -1) {
      const fmBlock = normalized.slice(4, endIdx);
      body = normalized.slice(endIdx + 5).trim();
      for (const line of fmBlock.split("\n")) {
        const colonIdx = line.indexOf(":");
        if (colonIdx <= 0) {
          continue;
        }
        const key = line.slice(0, colonIdx).trim().toLowerCase();
        const val = line
          .slice(colonIdx + 1)
          .trim()
          .replace(/^["']|["']$/g, "");
        if (key === "title") {
          title = val;
        } else if (key === "category") {
          category = val;
        } else if (key === "summary") {
          summary = val;
        }
      }
    }
  }

  if (!title) {
    const headingMatch = body.match(/^#\s+(.+)$/m);
    if (headingMatch?.[1]) {
      title = headingMatch[1].trim();
    }
  }

  return { title, category, summary, body };
}

export function extractSafeFlatWikiLinks(indexContent: string): {
  validFileNames: string[];
  ignoredCount: number;
} {
  const validSet = new Set<string>();
  let ignoredCount = 0;

  MARKDOWN_LINK_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARKDOWN_LINK_REGEX.exec(indexContent)) !== null) {
    const rawTarget = (match[1] ?? "").trim();
    if (!rawTarget) {
      continue;
    }

    // Reject external URLs, fragments, query strings, parent traversal, nested paths, or encoded chars
    if (
      rawTarget.includes("://") ||
      rawTarget.includes("..") ||
      rawTarget.includes("\\") ||
      rawTarget.includes("%") ||
      rawTarget.includes("#") ||
      rawTarget.includes("?") ||
      rawTarget.startsWith("/")
    ) {
      ignoredCount += 1;
      continue;
    }

    const flatMatch = FLAT_WIKI_MD_REGEX.exec(rawTarget);
    if (!flatMatch?.[1]) {
      ignoredCount += 1;
      continue;
    }

    const fileName = flatMatch[1];
    if (fileName.toLowerCase() === "index.md") {
      continue;
    }
    validSet.add(fileName);
  }

  return {
    validFileNames: Array.from(validSet),
    ignoredCount,
  };
}

export function parseConfinedWiki(
  root: ConfinedRootHandle,
  rootIndex: number,
  budget: WikiParseBudget,
): WikiParseResult {
  let entries;
  try {
    entries = listConfinedEntries(root, ["docs", "wiki"]);
  } catch (err) {
    if (
      err instanceof ConfinedFsError &&
      (err.reason === "not_found" || err.reason === "not_a_directory")
    ) {
      return {
        hasWikiDir: false,
        hasIndex: false,
        pages: [],
        filesRead: 0,
        bytesRead: 0,
        ignoredLinks: 0,
      };
    }
    return {
      hasWikiDir: false,
      hasIndex: false,
      pages: [],
      filesRead: 0,
      bytesRead: 0,
      ignoredLinks: 0,
    };
  }

  const flatMdFiles = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "file" && entry.name.toLowerCase().endsWith(".md")) {
      flatMdFiles.add(entry.name);
    }
  }

  let filesRead = 0;
  let bytesRead = 0;
  let hasIndex = false;
  let ignoredLinks = 0;
  const linkedFileOrder: string[] = [];
  const linkedFileSet = new Set<string>();

  if (
    flatMdFiles.has("index.md") &&
    budget.remainingFiles - filesRead > 0 &&
    budget.remainingBytes - bytesRead > 0
  ) {
    const maxBytes = Math.min(budget.maxSingleFileBytes, budget.remainingBytes - bytesRead);
    filesRead += 1;
    const indexRead = readConfinedTextFile(root, ["docs", "wiki", "index.md"], {
      maxFileBytes: maxBytes,
      allowedExtensions: WIKI_ALLOWED_EXTENSIONS,
    });
    if (indexRead.ok) {
      hasIndex = true;
      bytesRead += indexRead.bytesRead;
      const extracted = extractSafeFlatWikiLinks(indexRead.content);
      ignoredLinks = extracted.ignoredCount;
      for (const name of extracted.validFileNames) {
        if (flatMdFiles.has(name) && !linkedFileSet.has(name)) {
          linkedFileSet.add(name);
          linkedFileOrder.push(name);
        }
      }
    }
  }

  // Include linked flat pages first, followed by any remaining flat docs/wiki/*.md pages
  const orderedPages: string[] = [...linkedFileOrder];
  for (const fileName of flatMdFiles) {
    if (fileName !== "index.md" && !linkedFileSet.has(fileName)) {
      orderedPages.push(fileName);
    }
  }

  const pages: ParsedWikiPage[] = [];
  for (const fileName of orderedPages) {
    if (filesRead >= budget.remainingFiles || bytesRead >= budget.remainingBytes) {
      break;
    }
    const maxBytes = Math.min(budget.maxSingleFileBytes, budget.remainingBytes - bytesRead);
    filesRead += 1;
    const readRes = readConfinedTextFile(root, ["docs", "wiki", fileName], {
      maxFileBytes: maxBytes,
      allowedExtensions: WIKI_ALLOWED_EXTENSIONS,
    });
    if (!readRes.ok) {
      continue;
    }
    bytesRead += readRes.bytesRead;

    const parsed = parseFrontmatter(readRes.content);
    pages.push({
      fileName,
      relPath: `docs/wiki/${fileName}`,
      rootIndex,
      title: parsed.title || "规则文档",
      category: parsed.category,
      summary: parsed.summary,
      body: parsed.body,
      bytesRead: readRes.bytesRead,
      linkedFromIndex: linkedFileSet.has(fileName),
    });
  }

  return {
    hasWikiDir: true,
    hasIndex,
    pages,
    filesRead,
    bytesRead,
    ignoredLinks,
  };
}
