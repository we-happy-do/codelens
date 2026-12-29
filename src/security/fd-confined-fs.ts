import fs from "node:fs";
import path from "node:path";

export type ConfinedRejectReason =
  | "platform_unsupported"
  | "root_closed"
  | "invalid_segment"
  | "forbidden_name"
  | "disallowed_extension"
  | "symlink_blocked"
  | "not_found"
  | "not_a_file"
  | "not_a_directory"
  | "special_file_blocked"
  | "hardlink_blocked"
  | "cross_mount_blocked"
  | "path_escape_blocked"
  | "file_too_large"
  | "binary_file_blocked"
  | "io_error";

export interface FileOpenAuditEvent {
  op: "open_root" | "close_root" | "list_dir" | "read_file";
  outcome: "allowed" | "rejected";
  segmentCount: number;
  reason?: ConfinedRejectReason;
  bytesRead?: number;
}

export interface ConfinedRootHandle {
  readonly fd: number;
  readonly dev: number;
  readonly ino: number;
  readonly rootRealPath: string;
  readonly isClosed: boolean;
  close(): void;
}

export interface ConfinedDirEntry {
  name: string;
  kind: "file" | "directory";
}

export type ReadConfinedTextResult =
  | { ok: true; content: string; bytesRead: number }
  | { ok: false; bytesRead: number; reason: ConfinedRejectReason };

interface InternalRootState {
  fd: number;
  dev: number;
  ino: number;
  rootRealPath: string;
  closed: boolean;
  auditHook?: (e: FileOpenAuditEvent) => void;
}

export class ConfinedFsError extends Error {
  readonly reason: ConfinedRejectReason;

  constructor(reason: ConfinedRejectReason, message: string) {
    super(message);
    this.name = "ConfinedFsError";
    this.reason = reason;
  }
}

const ROOT_STATES = new WeakMap<ConfinedRootHandle, InternalRootState>();

const LINUX_O_CLOEXEC = 0o2000000;
const O_CLOEXEC =
  (fs.constants as Record<string, number | undefined>)["O_CLOEXEC"] ?? LINUX_O_CLOEXEC;
const DIR_OPEN_FLAGS =
  fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | O_CLOEXEC;
const FILE_OPEN_FLAGS =
  fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | O_CLOEXEC | fs.constants.O_NONBLOCK;

const READ_CHUNK_BYTES = 16 * 1024;
const MAX_CONTROL_CHAR_RATIO = 0.1;

const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const PERCENT_ENCODED_REGEX = /%[0-9a-fA-F]{2}/;
const UNICODE_SUSPICIOUS_SEGMENT_REGEX = /[\uFF0F\u2215\u2044\uFF3C\uFF0E\u2024\uFE52\u3002\\]/;

const FORBIDDEN_DIR_NAMES = new Set([
  ".git",
  ".svn",
  ".hg",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".output",
  "out",
  "coverage",
  ".cache",
  ".turbo",
  ".vercel",
  ".venv",
  "venv",
  "__pycache__",
  "vendor",
  "target",
  ".factory",
  ".worktrees",
  ".superpowers",
  ".idea",
  ".vscode",
  ".aws",
  ".ssh",
  ".gnupg",
]);

const FORBIDDEN_EXACT_FILE_NAMES = new Set([
  ".env",
  ".config.json",
  ".npmrc",
  ".netrc",
  ".htpasswd",
  ".pgpass",
  ".pypirc",
  ".dockercfg",
  ".secrets",
  "authorized_keys",
  "known_hosts",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "shadow",
  "passwd",
]);

const FORBIDDEN_FILE_EXTENSIONS = new Set([
  ".key",
  ".pem",
  ".p12",
  ".pfx",
  ".crt",
  ".cer",
  ".der",
  ".jks",
  ".keystore",
  ".kdbx",
  ".secret",
  ".secrets",
  ".cred",
  ".credentials",
  ".tfstate",
  ".tfvars",
  ".gpg",
  ".pgp",
  ".asc",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".env",
]);

const SECRET_CONFIG_BASENAMES = new Set([
  "credentials",
  "credential",
  "secrets",
  "secret",
  "private_key",
  "private-key",
  "service-account",
  "service_account",
  "apikey",
  "api-key",
  "api_key",
  "token",
  "tokens",
]);

const SECRET_CONFIG_EXTENSIONS = new Set([
  "",
  ".json",
  ".jsonc",
  ".json5",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".txt",
  ".cfg",
  ".conf",
  ".xml",
  ".properties",
]);

function assertLinuxFdSupport(): void {
  if (process.platform !== "linux") {
    throw new ConfinedFsError(
      "platform_unsupported",
      "Linux FD-pinned confinement requires process.platform === 'linux'",
    );
  }
  if (!fs.existsSync("/proc/self/fd")) {
    throw new ConfinedFsError(
      "platform_unsupported",
      "Linux /proc/self/fd is unavailable; failing closed",
    );
  }
}

function getRootState(root: ConfinedRootHandle): InternalRootState {
  const state = ROOT_STATES.get(root);
  if (!state) {
    throw new ConfinedFsError("root_closed", "Unknown or invalid ConfinedRootHandle");
  }
  return state;
}

function isValidSegment(segment: string): boolean {
  if (
    typeof segment !== "string" ||
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.includes("/") ||
    segment.includes("\\") ||
    CONTROL_CHAR_REGEX.test(segment) ||
    PERCENT_ENCODED_REGEX.test(segment) ||
    UNICODE_SUSPICIOUS_SEGMENT_REGEX.test(segment)
  ) {
    return false;
  }
  return true;
}

function isForbiddenSegmentName(segment: string): boolean {
  const lower = segment.toLowerCase();

  if (FORBIDDEN_DIR_NAMES.has(lower) || FORBIDDEN_EXACT_FILE_NAMES.has(lower)) {
    return true;
  }

  if (lower.startsWith(".env")) {
    return true;
  }

  if (
    lower.startsWith("id_rsa.") ||
    lower.startsWith("id_ed25519.") ||
    lower.startsWith("id_ecdsa.") ||
    lower.startsWith("id_dsa.")
  ) {
    return true;
  }

  const ext = path.extname(lower);
  if (ext && FORBIDDEN_FILE_EXTENSIONS.has(ext)) {
    return true;
  }

  const base = ext ? lower.slice(0, -ext.length) : lower;
  if (SECRET_CONFIG_BASENAMES.has(base) && SECRET_CONFIG_EXTENSIONS.has(ext)) {
    return true;
  }

  return false;
}

function isWithinRootRealPath(resolvedPath: string, rootRealPath: string): boolean {
  const prefix = rootRealPath.endsWith("/") ? rootRealPath : `${rootRealPath}/`;
  return resolvedPath.startsWith(prefix);
}

function mapOpenError(err: unknown, expectDir: boolean): ConfinedRejectReason {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ELOOP") {
    return "symlink_blocked";
  }
  if (code === "ENOENT") {
    return "not_found";
  }
  if (code === "ENOTDIR") {
    return expectDir ? "not_a_directory" : "not_a_file";
  }
  if (code === "EISDIR") {
    return "not_a_file";
  }
  if (code === "ENXIO") {
    return "special_file_blocked";
  }
  return "io_error";
}

function safeCloseFd(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // Ignore close errors during cleanup
  }
}

function isBinaryBuffer(buf: Buffer): boolean {
  if (buf.length === 0) {
    return false;
  }

  let controlCount = 0;
  for (let i = 0; i < buf.length; i++) {
    const byte = buf[i]!;
    if (byte === 0x00) {
      return true;
    }
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c) {
      controlCount++;
    }
  }

  if (controlCount / buf.length > MAX_CONTROL_CHAR_RATIO) {
    return true;
  }

  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    decoder.decode(buf);
    return false;
  } catch {
    return true;
  }
}

function classifyDirOpenError(err: unknown, targetPath: string): ConfinedRejectReason {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ELOOP") {
    return "symlink_blocked";
  }
  if (code === "ENOTDIR") {
    // On Linux, open(..., O_DIRECTORY | O_NOFOLLOW) on a symlink may return ENOTDIR
    // instead of ELOOP because the symlink inode itself is not a directory.
    try {
      if (fs.lstatSync(targetPath).isSymbolicLink()) {
        return "symlink_blocked";
      }
    } catch {
      // Fall through to not_a_directory (fail closed)
    }
    return "not_a_directory";
  }
  return mapOpenError(err, true);
}

function traverseDirectories(
  state: InternalRootState,
  dirSegments: readonly string[],
): { ok: true; fd: number; ownedFds: number[] } | { ok: false; reason: ConfinedRejectReason } {
  const ownedFds: number[] = [];
  let curFd = state.fd;
  let succeeded = false;

  try {
    for (const seg of dirSegments) {
      const targetPath = `/proc/self/fd/${curFd}/${seg}`;
      let nextFd: number;
      try {
        nextFd = fs.openSync(targetPath, DIR_OPEN_FLAGS);
      } catch (err) {
        return { ok: false, reason: classifyDirOpenError(err, targetPath) };
      }
      ownedFds.push(nextFd);

      const st = fs.fstatSync(nextFd);
      if (st.dev !== state.dev) {
        return { ok: false, reason: "cross_mount_blocked" };
      }
      if (!st.isDirectory()) {
        return { ok: false, reason: "not_a_directory" };
      }

      const resolved = fs.readlinkSync(`/proc/self/fd/${nextFd}`);
      if (!isWithinRootRealPath(resolved, state.rootRealPath)) {
        return { ok: false, reason: "path_escape_blocked" };
      }

      curFd = nextFd;
    }

    succeeded = true;
    return { ok: true, fd: curFd, ownedFds };
  } catch (err) {
    return { ok: false, reason: mapOpenError(err, true) };
  } finally {
    if (!succeeded) {
      for (let i = ownedFds.length - 1; i >= 0; i--) {
        safeCloseFd(ownedFds[i]!);
      }
    }
  }
}

export function openConfinedRoot(
  absRoot: string,
  opts?: { auditHook?: (e: FileOpenAuditEvent) => void },
): ConfinedRootHandle {
  const emit = (e: FileOpenAuditEvent): void => {
    opts?.auditHook?.(e);
  };

  try {
    assertLinuxFdSupport();
  } catch (err) {
    emit({ op: "open_root", outcome: "rejected", segmentCount: 0, reason: "platform_unsupported" });
    throw err;
  }

  if (
    typeof absRoot !== "string" ||
    absRoot.length === 0 ||
    !path.isAbsolute(absRoot) ||
    CONTROL_CHAR_REGEX.test(absRoot)
  ) {
    emit({ op: "open_root", outcome: "rejected", segmentCount: 0, reason: "invalid_segment" });
    throw new ConfinedFsError("invalid_segment", "Confined root must be a valid absolute path");
  }

  // Strip trailing slashes so Linux O_NOFOLLOW is not bypassed on symlink roots (e.g. "/tmp/link/").
  const normalizedRoot = absRoot.length > 1 ? absRoot.replace(/\/+$/, "") || "/" : absRoot;

  let rootFd = -1;
  try {
    rootFd = fs.openSync(normalizedRoot, DIR_OPEN_FLAGS);
    const rootStat = fs.fstatSync(rootFd);
    if (!rootStat.isDirectory()) {
      safeCloseFd(rootFd);
      emit({ op: "open_root", outcome: "rejected", segmentCount: 0, reason: "not_a_directory" });
      throw new ConfinedFsError("not_a_directory", "Confined root must be a directory");
    }

    const rootRealPath = fs.readlinkSync(`/proc/self/fd/${rootFd}`);
    if (rootRealPath !== normalizedRoot) {
      emit({
        op: "open_root",
        outcome: "rejected",
        segmentCount: 0,
        reason: "path_escape_blocked",
      });
      throw new ConfinedFsError("path_escape_blocked", "Root identity mismatch");
    }
    const state: InternalRootState = {
      fd: rootFd,
      dev: rootStat.dev,
      ino: rootStat.ino,
      rootRealPath,
      closed: false,
      auditHook: opts?.auditHook,
    };

    const handle: ConfinedRootHandle = {
      get fd() {
        return state.fd;
      },
      get dev() {
        return state.dev;
      },
      get ino() {
        return state.ino;
      },
      get rootRealPath() {
        return state.rootRealPath;
      },
      get isClosed() {
        return state.closed;
      },
      close() {
        closeConfinedRoot(handle);
      },
    };

    ROOT_STATES.set(handle, state);
    emit({ op: "open_root", outcome: "allowed", segmentCount: 0 });
    return handle;
  } catch (err) {
    if (rootFd >= 0) {
      safeCloseFd(rootFd);
    }
    if (err instanceof ConfinedFsError) {
      throw err;
    }
    const reason = classifyDirOpenError(err, normalizedRoot);
    emit({ op: "open_root", outcome: "rejected", segmentCount: 0, reason });
    throw new ConfinedFsError(reason, `Failed to open confined root: ${reason}`);
  }
}

export function closeConfinedRoot(root: ConfinedRootHandle): void {
  const state = ROOT_STATES.get(root);
  if (!state || state.closed) {
    return;
  }
  state.closed = true;
  safeCloseFd(state.fd);
  state.auditHook?.({ op: "close_root", outcome: "allowed", segmentCount: 0 });
}

export function listConfinedEntries(
  root: ConfinedRootHandle,
  relSegments: readonly string[],
): ConfinedDirEntry[] {
  const state = getRootState(root);
  if (state.closed) {
    state.auditHook?.({
      op: "list_dir",
      outcome: "rejected",
      segmentCount: relSegments.length,
      reason: "root_closed",
    });
    throw new ConfinedFsError("root_closed", "Confined root handle is closed");
  }

  for (const seg of relSegments) {
    if (!isValidSegment(seg)) {
      state.auditHook?.({
        op: "list_dir",
        outcome: "rejected",
        segmentCount: relSegments.length,
        reason: "invalid_segment",
      });
      throw new ConfinedFsError("invalid_segment", "Invalid path segment");
    }
    if (isForbiddenSegmentName(seg)) {
      state.auditHook?.({
        op: "list_dir",
        outcome: "rejected",
        segmentCount: relSegments.length,
        reason: "forbidden_name",
      });
      throw new ConfinedFsError("forbidden_name", "Forbidden directory segment");
    }
  }

  const traversal = traverseDirectories(state, relSegments);
  if (!traversal.ok) {
    state.auditHook?.({
      op: "list_dir",
      outcome: "rejected",
      segmentCount: relSegments.length,
      reason: traversal.reason,
    });
    throw new ConfinedFsError(
      traversal.reason,
      `Failed to traverse directory: ${traversal.reason}`,
    );
  }

  try {
    const dirPath = `/proc/self/fd/${traversal.fd}`;
    const dirents = fs.readdirSync(dirPath, { withFileTypes: true });
    const entries: ConfinedDirEntry[] = [];

    for (const dirent of dirents) {
      const name = dirent.name;
      if (!isValidSegment(name) || isForbiddenSegmentName(name)) {
        continue;
      }
      if (dirent.isSymbolicLink()) {
        continue;
      }
      if (dirent.isDirectory()) {
        entries.push({ name, kind: "directory" });
        continue;
      }
      if (dirent.isFile()) {
        entries.push({ name, kind: "file" });
        continue;
      }
      // Fallback when filesystem returns DT_UNKNOWN: lstat does not follow symlinks or open FIFOs
      try {
        const st = fs.lstatSync(`${dirPath}/${name}`);
        if (st.isSymbolicLink() || st.dev !== state.dev) {
          continue;
        }
        if (st.isDirectory()) {
          entries.push({ name, kind: "directory" });
        } else if (st.isFile() && st.nlink === 1) {
          entries.push({ name, kind: "file" });
        }
      } catch {
        continue;
      }
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    state.auditHook?.({
      op: "list_dir",
      outcome: "allowed",
      segmentCount: relSegments.length,
    });
    return entries;
  } finally {
    for (let i = traversal.ownedFds.length - 1; i >= 0; i--) {
      safeCloseFd(traversal.ownedFds[i]!);
    }
  }
}

export function readConfinedTextFile(
  root: ConfinedRootHandle,
  relSegments: readonly string[],
  opts: { maxFileBytes: number; allowedExtensions: ReadonlySet<string> },
): ReadConfinedTextResult {
  const state = ROOT_STATES.get(root);
  if (!state || state.closed) {
    state?.auditHook?.({
      op: "read_file",
      outcome: "rejected",
      segmentCount: relSegments.length,
      reason: "root_closed",
    });
    return { ok: false, reason: "root_closed", bytesRead: 0 };
  }

  let totalBytes = 0;
  const reject = (reason: ConfinedRejectReason): ReadConfinedTextResult => {
    state.auditHook?.({
      op: "read_file",
      outcome: "rejected",
      segmentCount: relSegments.length,
      reason,
      bytesRead: totalBytes,
    });
    return { ok: false, reason, bytesRead: totalBytes };
  };

  if (relSegments.length === 0) {
    return reject("invalid_segment");
  }

  if (!Number.isFinite(opts.maxFileBytes) || opts.maxFileBytes < 0) {
    return reject("file_too_large");
  }

  for (const seg of relSegments) {
    if (!isValidSegment(seg)) {
      return reject("invalid_segment");
    }
    if (isForbiddenSegmentName(seg)) {
      return reject("forbidden_name");
    }
  }

  const lastSeg = relSegments[relSegments.length - 1]!;
  const ext = path.extname(lastSeg).toLowerCase();
  const normalizedAllowed = new Set<string>();
  for (const allowedExt of opts.allowedExtensions) {
    normalizedAllowed.add(allowedExt.toLowerCase());
  }
  if (!ext || !normalizedAllowed.has(ext)) {
    return reject("disallowed_extension");
  }

  const parentSegments = relSegments.slice(0, -1);
  const traversal = traverseDirectories(state, parentSegments);
  if (!traversal.ok) {
    return reject(traversal.reason);
  }

  let fileFd = -1;
  try {
    try {
      fileFd = fs.openSync(`/proc/self/fd/${traversal.fd}/${lastSeg}`, FILE_OPEN_FLAGS);
    } catch (err) {
      return reject(mapOpenError(err, false));
    }

    const st = fs.fstatSync(fileFd);
    if (st.isFIFO() || st.isSocket() || st.isCharacterDevice() || st.isBlockDevice()) {
      return reject("special_file_blocked");
    }
    if (st.isSymbolicLink()) {
      return reject("symlink_blocked");
    }
    if (!st.isFile()) {
      return reject("not_a_file");
    }
    if (st.dev !== state.dev) {
      return reject("cross_mount_blocked");
    }
    if (st.nlink !== 1) {
      return reject("hardlink_blocked");
    }
    if (st.size > opts.maxFileBytes) {
      return reject("file_too_large");
    }

    const resolved = fs.readlinkSync(`/proc/self/fd/${fileFd}`);
    if (!isWithinRootRealPath(resolved, state.rootRealPath)) {
      return reject("path_escape_blocked");
    }

    const chunks: Buffer[] = [];

    const chunkBuf = Buffer.allocUnsafe(
      Math.min(READ_CHUNK_BYTES, Math.max(1, opts.maxFileBytes + 1)),
    );

    while (true) {
      const remaining = opts.maxFileBytes - totalBytes;
      if (remaining === 0) {
        if (fs.fstatSync(fileFd).size > totalBytes) return reject("file_too_large");
        break;
      }
      const toRead = Math.min(chunkBuf.length, remaining);
      const bytesRead = fs.readSync(fileFd, chunkBuf, 0, toRead, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > opts.maxFileBytes) {
        return reject("file_too_large");
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }

    const fullBuf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
    if (isBinaryBuffer(fullBuf)) {
      return reject("binary_file_blocked");
    }

    const content = fullBuf.toString("utf8");
    state.auditHook?.({
      op: "read_file",
      outcome: "allowed",
      segmentCount: relSegments.length,
      bytesRead: totalBytes,
    });
    return { ok: true, content, bytesRead: totalBytes };
  } catch (err) {
    return reject(mapOpenError(err, false));
  } finally {
    if (fileFd >= 0) {
      safeCloseFd(fileFd);
    }
    for (let i = traversal.ownedFds.length - 1; i >= 0; i--) {
      safeCloseFd(traversal.ownedFds[i]!);
    }
  }
}
