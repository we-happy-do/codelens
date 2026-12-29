import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluatePrDocs } from "../../scripts/check-pr-docs";
import { writeVerifyStamp } from "../../scripts/verify";
import { parseVerifyEvidenceArgs } from "../../scripts/verify-evidence";
import {
  evaluateWikiHealth,
  parseWikiFrontmatter,
  renderWikiIndex,
} from "../../scripts/wiki-index";

const tempDirs: string[] = [];

function createTempRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codelens-wiki-gate-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf8");
  }
  return dir;
}

function validWikiPage(title: string, category: string, summary: string, body?: string): string {
  return [
    "---",
    `title: ${title}`,
    `category: ${category}`,
    `summary: ${summary}`,
    "---",
    "",
    `# ${title}`,
    "",
    body ?? "关键实现事实（2026-12-29）：采用三进程隔离架构。",
    "",
  ].join("\n");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("parseWikiFrontmatter", () => {
  it("accepts strictly title, category, and summary keys", () => {
    const parsed = parseWikiFrontmatter(
      validWikiPage("架构与隔离", "architecture", "三进程隔离与零容器边界"),
    );
    expect(parsed.ok).toBe(true);
    expect(parsed.frontmatter).toEqual({
      title: "架构与隔离",
      category: "architecture",
      summary: "三进程隔离与零容器边界",
    });
  });

  it("rejects forbidden volatile keys such as updated, date, commits, and sources", () => {
    for (const badKey of ["updated", "date", "commits", "sources"]) {
      const content = [
        "---",
        "title: 架构与隔离",
        "category: architecture",
        "summary: 摘要",
        `${badKey}: 2026-12-29`,
        "---",
        "",
        "正文（2026-12-29）。",
      ].join("\n");
      const parsed = parseWikiFrontmatter(content);
      expect(parsed.ok).toBe(false);
      expect(parsed.errors.some((e) => e.includes(badKey))).toBe(true);
    }
  });

  it("rejects missing required frontmatter keys", () => {
    const content = ["---", "title: 只有标题", "category: architecture", "---", "", "正文"].join(
      "\n",
    );
    const parsed = parseWikiFrontmatter(content);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.some((e) => e.includes("summary"))).toBe(true);
  });
});

describe("evaluateWikiHealth", () => {
  it("passes on a flat wiki with valid frontmatter, inline dates, valid links, and synced index", () => {
    const pageA = validWikiPage(
      "架构与隔离",
      "architecture",
      "三进程隔离说明",
      "参考 [检索规则](./retrieval.md)，基线记录于 2026-12-29。",
    );
    const pageB = validWikiPage(
      "检索与防泄露",
      "security",
      "受限文件检索与防泄露",
      "FD 锚定检索记录于 2026-12-29。",
    );
    const repo = createTempRepo({
      "docs/wiki/arch.md": pageA,
      "docs/wiki/retrieval.md": pageB,
    });
    const expectedIndex = renderWikiIndex(path.join(repo, "docs/wiki"));
    fs.writeFileSync(path.join(repo, "docs/wiki/index.md"), expectedIndex, "utf8");

    const result = evaluateWikiHealth(repo);
    expect(result).toEqual({ ok: true, errors: [] });
  });

  it("rejects log.md, nested subdirs, changelog headings, missing inline date, broken links, and stale index", () => {
    const repo = createTempRepo({
      "docs/wiki/index.md": "# stale index\n",
      "docs/wiki/log.md": "# log\n",
      "docs/wiki/nested/deep.md": validWikiPage("深层页面", "misc", "不允许嵌套"),
      "docs/wiki/bad-page.md": [
        "---",
        "title: 坏页面",
        "category: security",
        "summary: 包含多种违规",
        "---",
        "",
        "# 坏页面",
        "",
        "没有日期的正文，指向 [不存在的链接](./does-not-exist.md)。",
        "",
        "## 变更日志",
        "- 不允许集中变更日志",
        "",
        "## History",
        "- Also forbidden",
      ].join("\n"),
    });

    const result = evaluateWikiHealth(repo);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("log.md"))).toBe(true);
    expect(result.errors.some((e) => e.includes("nested"))).toBe(true);
    expect(result.errors.some((e) => e.includes("变更日志") || e.includes("History"))).toBe(true);
    expect(result.errors.some((e) => e.includes("YYYY-MM-DD"))).toBe(true);
    expect(result.errors.some((e) => e.includes("does-not-exist.md"))).toBe(true);
    expect(result.errors.some((e) => e.includes("index.md"))).toBe(true);
  });
});

describe("evaluatePrDocs", () => {
  it("rejects lingering docs/superpowers/ or docs/research/ files by default", () => {
    const repo = createTempRepo({
      "docs/superpowers/plan.md": "---\nstatus: draft-rfc\n---\n# Draft\n",
      "docs/research/notes.md": "# Notes\n",
      "docs/wiki/arch.md": validWikiPage("架构", "architecture", "摘要"),
    });
    fs.writeFileSync(
      path.join(repo, "docs/wiki/index.md"),
      renderWikiIndex(path.join(repo, "docs/wiki")),
      "utf8",
    );

    const result = evaluatePrDocs({
      repoRoot: repo,
      changedFiles: ["docs/superpowers/plan.md", "docs/research/notes.md"],
      allowDraftRfc: false,
      wikiOnly: false,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("docs/superpowers/plan.md"))).toBe(true);
    expect(result.errors.some((e) => e.includes("docs/research/notes.md"))).toBe(true);
  });

  it("allows docs/superpowers/ or docs/research/ ONLY with allowDraftRfc, status: draft-rfc, and zero code changes", () => {
    const repo = createTempRepo({
      "docs/superpowers/rfc.md": "---\nstatus: draft-rfc\n---\n# RFC\n",
      "docs/wiki/arch.md": validWikiPage("架构", "architecture", "摘要"),
    });
    fs.writeFileSync(
      path.join(repo, "docs/wiki/index.md"),
      renderWikiIndex(path.join(repo, "docs/wiki")),
      "utf8",
    );

    const allowed = evaluatePrDocs({
      repoRoot: repo,
      changedFiles: ["docs/superpowers/rfc.md"],
      allowDraftRfc: true,
      wikiOnly: false,
    });
    expect(allowed).toEqual({ ok: true, errors: [] });

    const withCodeChange = evaluatePrDocs({
      repoRoot: repo,
      changedFiles: ["docs/superpowers/rfc.md", "src/domain/types.ts"],
      allowDraftRfc: true,
      wikiOnly: false,
    });
    expect(withCodeChange.ok).toBe(false);
    expect(withCodeChange.errors.some((e) => e.includes("code changes"))).toBe(true);

    fs.writeFileSync(path.join(repo, "docs/superpowers/rfc.md"), "# Missing status\n", "utf8");
    const missingStatus = evaluatePrDocs({
      repoRoot: repo,
      changedFiles: ["docs/superpowers/rfc.md"],
      allowDraftRfc: true,
      wikiOnly: false,
    });
    expect(missingStatus.ok).toBe(false);
    expect(missingStatus.errors.some((e) => e.includes("draft-rfc"))).toBe(true);
  });
});

describe("writeVerifyStamp", () => {
  it("writes HEAD^{tree} ONLY when startedClean, stillClean, and tree hash is unchanged", () => {
    const gitDir = createTempRepo({});
    const treeHash = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

    const okRes = writeVerifyStamp({
      gitDir,
      startedClean: true,
      stillClean: true,
      initialTree: treeHash,
      currentTree: treeHash,
    });
    expect(okRes.written).toBe(true);
    expect(fs.readFileSync(path.join(gitDir, "verify-pass-tree"), "utf8").trim()).toBe(treeHash);
  });

  it("refuses to write stamp when working tree started dirty, became dirty, or HEAD^{tree} drifted", () => {
    const treeA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const treeB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    const cases = [
      { startedClean: false, stillClean: true, initialTree: treeA, currentTree: treeA },
      { startedClean: true, stillClean: false, initialTree: treeA, currentTree: treeA },
      { startedClean: true, stillClean: true, initialTree: treeA, currentTree: treeB },
    ];

    for (const c of cases) {
      const gitDir = createTempRepo({});
      const res = writeVerifyStamp({ gitDir, ...c });
      expect(res.written).toBe(false);
      expect(fs.existsSync(path.join(gitDir, "verify-pass-tree"))).toBe(false);
    }
  });
});

describe("parseVerifyEvidenceArgs", () => {
  it("rejects conflicting --skip-screenshots and --screenshots-only flags", () => {
    expect(() => parseVerifyEvidenceArgs(["--skip-screenshots", "--screenshots-only"])).toThrow(
      /Conflicting options/,
    );
  });

  it("accepts valid --screenshots-only with explicit --routes subset", () => {
    const parsed = parseVerifyEvidenceArgs([
      "--screenshots-only",
      "--routes",
      "login,workbench-diagnosed",
    ]);
    expect(parsed.screenshotsOnly).toBe(true);
    expect(parsed.skipScreenshots).toBe(false);
    expect(parsed.routes).toEqual(["login", "workbench-diagnosed"]);
  });
});
it("allows removed drafts", () => {
  expect(
    evaluatePrDocs({ repoRoot: process.cwd(), changedFiles: ["docs/research/deleted.md"] }).ok,
  ).toBe(true);
});
it("binds verification inputs to the committed tree", async () => {
  const { withSnapshot } = await import("../../scripts/verify");
  const { execFileSync } = await import("node:child_process");
  const rev = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  withSnapshot(process.cwd(), rev, (dir: string) => {
    expect(dir).not.toBe(process.cwd());
    expect(fs.readFileSync(path.join(dir, "package.json"), "utf8")).toBe(
      execFileSync("git", ["show", rev + ":package.json"], { encoding: "utf8" }),
    );
  });
});
