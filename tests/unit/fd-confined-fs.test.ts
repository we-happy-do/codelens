import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "@/security/crypto";
import {
  closeConfinedRoot,
  listConfinedEntries,
  openConfinedRoot,
  readConfinedTextFile,
  type ConfinedRootHandle,
  type FileOpenAuditEvent,
} from "@/security/fd-confined-fs";

const tempDirs: string[] = [];
const openHandles: ConfinedRootHandle[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFixtureFile(root: string, relPath: string, content: string | Buffer): string {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

function hashDirectoryTree(dir: string): string {
  const entries: string[] = [];
  function walk(current: string, prefix: string): void {
    const dirents = fs
      .readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      const full = path.join(current, d.name);
      const rel = prefix ? `${prefix}/${d.name}` : d.name;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        entries.push(`L:${rel}->${fs.readlinkSync(full)}`);
      } else if (st.isDirectory()) {
        entries.push(`D:${rel}`);
        walk(full, rel);
      } else if (st.isFile()) {
        const digest = sha256Hex(fs.readFileSync(full).toString("base64"));
        entries.push(`F:${rel}:${digest}`);
      } else if (st.isFIFO()) {
        entries.push(`P:${rel}`);
      }
    }
  }
  walk(dir, "");
  return sha256Hex(entries.join("\n"));
}

afterEach(() => {
  while (openHandles.length > 0) {
    const handle = openHandles.pop();
    if (handle) {
      closeConfinedRoot(handle);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Linux FD-pinned confined filesystem reader", () => {
  const ALLOWED_EXTS = new Set([".ts", ".md", ".js"]);

  it("reads valid files, lists safe entries, rejects all filesystem traps, and preserves directory hash", () => {
    const rootDir = createTempDir("codelens-confined-root-");
    const outsideDir = createTempDir("codelens-confined-outside-");

    // Valid files
    writeFixtureFile(rootDir, "src/app.ts", "export const ok = true;\n");
    writeFixtureFile(rootDir, "docs/wiki/arch.md", "# Architecture\nValid wiki doc.\n");

    // Outside secret file
    const outsideSecret = writeFixtureFile(outsideDir, "secret.ts", "SECRET_TOKEN=leaked\n");

    // Symlink traps
    fs.symlinkSync(outsideSecret, path.join(rootDir, "src/escape.ts"));
    fs.symlinkSync(path.join(rootDir, "docs"), path.join(rootDir, "src/docs-link"));

    // Hardlink traps (both outside and inside)
    fs.linkSync(outsideSecret, path.join(rootDir, "src/hardlink-out.ts"));
    fs.linkSync(path.join(rootDir, "src/app.ts"), path.join(rootDir, "src/hardlink-in.ts"));
    // Create a separate single-link valid file because linking src/app.ts raised its nlink to 2
    writeFixtureFile(rootDir, "src/clean.ts", "export const clean = 42;\n");

    // Named pipe FIFO trap
    const fifoPath = path.join(rootDir, "src/trap.ts");
    execFileSync("mkfifo", [fifoPath]);

    // Binary file with NUL bytes
    writeFixtureFile(
      rootDir,
      "src/binary.ts",
      Buffer.from([0x65, 0x78, 0x70, 0x00, 0xff, 0xfe, 0x00, 0x01]),
    );

    // Oversized file (> 1024 bytes)
    writeFixtureFile(rootDir, "src/huge.ts", "a".repeat(2048));

    // Forbidden directories & secret files
    writeFixtureFile(rootDir, ".git/config", "[core]\n");
    writeFixtureFile(rootDir, "node_modules/a.js", "module.exports = 1;\n");
    writeFixtureFile(rootDir, "dist/bundle.js", "console.log(1);\n");
    writeFixtureFile(rootDir, "build/out.js", "console.log(2);\n");
    writeFixtureFile(rootDir, ".next/server.js", "console.log(3);\n");
    writeFixtureFile(rootDir, ".env", "DB_PASS=123\n");
    writeFixtureFile(rootDir, ".env.local", "DB_PASS=456\n");
    writeFixtureFile(rootDir, ".envrc", "export SECRET=1\n");
    writeFixtureFile(rootDir, ".env-local.ts", "export const s = 1;\n");
    writeFixtureFile(rootDir, ".env_prod.json", '{"s":1}\n');
    writeFixtureFile(rootDir, ".config.json", '{"token":"x"}\n');
    writeFixtureFile(rootDir, "id_rsa.key", "PRIVATE KEY\n");
    writeFixtureFile(rootDir, "tls.pem", "CERT\n");
    writeFixtureFile(rootDir, "cert.p12", "PKCS12\n");
    writeFixtureFile(rootDir, "cert.pfx", "PFX\n");
    writeFixtureFile(rootDir, "credentials.json", '{"secret":true}\n');
    writeFixtureFile(rootDir, "secrets.yaml", "key: val\n");

    // Disallowed extension
    writeFixtureFile(rootDir, "src/notes.txt", "plain text\n");

    const preHash = hashDirectoryTree(rootDir);

    const events: FileOpenAuditEvent[] = [];
    const root = openConfinedRoot(rootDir, {
      auditHook: (e) => events.push(e),
    });
    openHandles.push(root);

    // Valid reads succeed
    const cleanRead = readConfinedTextFile(root, ["src", "clean.ts"], {
      maxFileBytes: 1024,
      allowedExtensions: ALLOWED_EXTS,
    });
    expect(cleanRead).toEqual({
      ok: true,
      content: "export const clean = 42;\n",
      bytesRead: 25,
    });

    const wikiRead = readConfinedTextFile(root, ["docs", "wiki", "arch.md"], {
      maxFileBytes: 1024,
      allowedExtensions: ALLOWED_EXTS,
    });
    expect(wikiRead.ok).toBe(true);
    if (wikiRead.ok) {
      expect(wikiRead.content).toContain("Valid wiki doc.");
    }

    // Symlink traps rejected
    expect(
      readConfinedTextFile(root, ["src", "escape.ts"], {
        maxFileBytes: 1024,
        allowedExtensions: ALLOWED_EXTS,
      }),
    ).toEqual({ ok: false, reason: "symlink_blocked", bytesRead: 0 });

    expect(
      readConfinedTextFile(root, ["src", "docs-link", "wiki", "arch.md"], {
        maxFileBytes: 1024,
        allowedExtensions: ALLOWED_EXTS,
      }),
    ).toEqual({ ok: false, reason: "symlink_blocked", bytesRead: 0 });

    // Hardlink traps rejected (nlink > 1)
    expect(
      readConfinedTextFile(root, ["src", "hardlink-out.ts"], {
        maxFileBytes: 1024,
        allowedExtensions: ALLOWED_EXTS,
      }),
    ).toEqual({ ok: false, reason: "hardlink_blocked", bytesRead: 0 });

    expect(
      readConfinedTextFile(root, ["src", "hardlink-in.ts"], {
        maxFileBytes: 1024,
        allowedExtensions: ALLOWED_EXTS,
      }),
    ).toEqual({ ok: false, reason: "hardlink_blocked", bytesRead: 0 });

    // Named pipe FIFO rejected immediately without hanging
    const fifoStart = Date.now();
    const fifoRes = readConfinedTextFile(root, ["src", "trap.ts"], {
      maxFileBytes: 1024,
      allowedExtensions: ALLOWED_EXTS,
    });
    const fifoElapsed = Date.now() - fifoStart;
    expect(fifoRes).toEqual({ ok: false, reason: "special_file_blocked", bytesRead: 0 });
    expect(fifoElapsed).toBeLessThan(1000);

    // Binary file with NUL bytes rejected
    expect(
      readConfinedTextFile(root, ["src", "binary.ts"], {
        maxFileBytes: 1024,
        allowedExtensions: ALLOWED_EXTS,
      }),
    ).toEqual({ ok: false, reason: "binary_file_blocked", bytesRead: 8 });

    // Oversized file rejected
    expect(
      readConfinedTextFile(root, ["src", "huge.ts"], {
        maxFileBytes: 1024,
        allowedExtensions: ALLOWED_EXTS,
      }),
    ).toEqual({ ok: false, reason: "file_too_large", bytesRead: 0 });

    // Forbidden directories & files rejected BEFORE opening
    const forbiddenPaths: string[][] = [
      [".git", "config"],
      ["node_modules", "a.js"],
      ["dist", "bundle.js"],
      ["build", "out.js"],
      [".next", "server.js"],
      [".env"],
      [".env.local"],
      [".envrc"],
      [".env-local.ts"],
      [".env_prod.json"],
      [".config.json"],
      ["id_rsa.key"],
      ["tls.pem"],
      ["cert.p12"],
      ["cert.pfx"],
      ["credentials.json"],
      ["secrets.yaml"],
    ];
    for (const segs of forbiddenPaths) {
      expect(
        readConfinedTextFile(root, segs, {
          maxFileBytes: 1024,
          allowedExtensions: ALLOWED_EXTS,
        }),
      ).toEqual({ ok: false, reason: "forbidden_name", bytesRead: 0 });
    }

    // Disallowed extension rejected
    expect(
      readConfinedTextFile(root, ["src", "notes.txt"], {
        maxFileBytes: 1024,
        allowedExtensions: ALLOWED_EXTS,
      }),
    ).toEqual({ ok: false, reason: "disallowed_extension", bytesRead: 0 });

    // Encoded traversal & invalid segments rejected
    for (const badSegs of [
      ["%2e%2e", "secret.ts"],
      [".."],
      ["src", "..", "clean.ts"],
      ["src/clean.ts"],
      ["\uff0e\uff0e", "secret.ts"],
      [],
    ]) {
      expect(
        readConfinedTextFile(root, badSegs, {
          maxFileBytes: 1024,
          allowedExtensions: ALLOWED_EXTS,
        }),
      ).toEqual({ ok: false, reason: "invalid_segment", bytesRead: 0 });
    }

    // listConfinedEntries excludes forbidden dirs, secret files, symlinks, and FIFOs
    const rootEntries = listConfinedEntries(root, []);
    const rootNames = rootEntries.map((e) => e.name);
    expect(rootNames).toContain("src");
    expect(rootNames).toContain("docs");
    expect(rootNames).not.toContain(".git");
    expect(rootNames).not.toContain("node_modules");
    expect(rootNames).not.toContain("dist");
    expect(rootNames).not.toContain("build");
    expect(rootNames).not.toContain(".next");
    expect(rootNames).not.toContain(".env");
    expect(rootNames).not.toContain(".env.local");
    expect(rootNames).not.toContain(".envrc");
    expect(rootNames).not.toContain(".env-local.ts");
    expect(rootNames).not.toContain(".env_prod.json");
    expect(rootNames).not.toContain(".config.json");
    expect(rootNames).not.toContain("id_rsa.key");

    const srcEntries = listConfinedEntries(root, ["src"]);
    const srcNames = srcEntries.map((e) => e.name);
    expect(srcNames).toContain("clean.ts");
    expect(srcNames).not.toContain("escape.ts");
    expect(srcNames).not.toContain("docs-link");
    expect(srcNames).not.toContain("trap.ts");

    // Audit events recorded both allowed and rejected operations
    expect(events.some((e) => e.op === "open_root" && e.outcome === "allowed")).toBe(true);
    expect(events.some((e) => e.op === "read_file" && e.outcome === "allowed")).toBe(true);
    expect(
      events.some(
        (e) =>
          e.op === "read_file" && e.outcome === "rejected" && e.reason === "special_file_blocked",
      ),
    ).toBe(true);

    // Pre/post directory content hash must be identical (strictly read-only)
    const postHash = hashDirectoryTree(rootDir);
    expect(postHash).toBe(preHash);
  });

  it("blocks TOCTOU directory swap with a symlink pointing outside root", () => {
    const rootDir = createTempDir("codelens-toctou-root-");
    const outsideDir = createTempDir("codelens-toctou-outside-");

    writeFixtureFile(rootDir, "src/module.ts", "export const v = 1;\n");
    writeFixtureFile(outsideDir, "module.ts", "export const secret = 'ESCAPED';\n");

    const events: FileOpenAuditEvent[] = [];
    const root = openConfinedRoot(rootDir, {
      auditHook: (e) => events.push(e),
    });
    openHandles.push(root);

    // Initial read succeeds
    const beforeSwap = readConfinedTextFile(root, ["src", "module.ts"], {
      maxFileBytes: 1024,
      allowedExtensions: ALLOWED_EXTS,
    });
    expect(beforeSwap.ok).toBe(true);

    // Clear audit events before performing TOCTOU directory swap
    events.length = 0;

    // Simulate TOCTOU attack: rename src/ -> src-real/ and replace src/ with symlink to outsideDir
    fs.renameSync(path.join(rootDir, "src"), path.join(rootDir, "src-real"));
    fs.symlinkSync(outsideDir, path.join(rootDir, "src"));

    const afterSwap = readConfinedTextFile(root, ["src", "module.ts"], {
      maxFileBytes: 1024,
      allowedExtensions: ALLOWED_EXTS,
    });
    expect(afterSwap).toEqual({ ok: false, reason: "symlink_blocked", bytesRead: 0 });

    // Audit hook proves zero unauthorized files were opened
    expect(events.filter((e) => e.outcome === "allowed")).toHaveLength(0);
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "read_file",
        outcome: "rejected",
        reason: "symlink_blocked",
      }),
    );
  });

  it("rejects symlink or non-directory roots and fails closed after closeConfinedRoot", () => {
    const realDir = createTempDir("codelens-root-real-");
    const parentDir = createTempDir("codelens-root-link-");
    const symlinkRoot = path.join(parentDir, "linked-root");
    fs.symlinkSync(realDir, symlinkRoot);
    const filePath = writeFixtureFile(realDir, "a.ts", "export const a = 1;\n");

    expect(() => openConfinedRoot(symlinkRoot)).toThrow();
    expect(() => openConfinedRoot(`${symlinkRoot}/`)).toThrow();
    expect(() => openConfinedRoot(`${symlinkRoot}///`)).toThrow();
    expect(() => openConfinedRoot(filePath)).toThrow();
    expect(() => openConfinedRoot("relative/path")).toThrow();

    const root = openConfinedRoot(realDir);
    closeConfinedRoot(root);
    // Idempotent second close
    root.close();
    expect(root.isClosed).toBe(true);

    expect(
      readConfinedTextFile(root, ["a.ts"], {
        maxFileBytes: 1024,
        allowedExtensions: ALLOWED_EXTS,
      }),
    ).toEqual({ ok: false, reason: "root_closed", bytesRead: 0 });

    expect(() => listConfinedEntries(root, [])).toThrow();
  });
});
