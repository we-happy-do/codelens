import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  BACKEND_IDS,
  type DeployerPolicy,
  type DeployerProjectPolicy,
  type RootFsProbe,
} from "./types";

export const DEFAULT_MODULE_ALIAS = "通用业务模块";
export function publicModuleAliases(modules: readonly { alias: string }[]) {
  return [...new Set([...modules.map((m) => m.alias), DEFAULT_MODULE_ALIAS])];
}
const DEFAULT_ALLOWED_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".md"] as const;

const SYSTEM_FORBIDDEN_SUBTREES = [
  "/etc",
  "/proc",
  "/sys",
  "/dev",
  "/usr",
  "/var",
  "/root",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/boot",
  "/run",
] as const;

const SYSTEM_FORBIDDEN_EXACT = ["/", "/tmp"] as const;

const UNSAFE_EXTENSIONS = new Set([
  ".env",
  ".pem",
  ".key",
  ".json",
  ".jsonc",
  ".json5",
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
  ".credentials",
  ".cred",
  ".npmrc",
  ".netrc",
  ".htpasswd",
  ".pgpass",
  ".tfstate",
  ".tfvars",
  ".gpg",
  ".pgp",
  ".asc",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".bin",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
]);

const UNICODE_SUSPICIOUS_PATH_CHARS = /[\uFF0F\u2215\u2044\uFF3C\uFF0E\u2024\uFE52\u3002\\]/;
const PERCENT_ENCODED_REGEX = /%[0-9a-fA-F]{2}/;
const WILDCARD_REGEX = /[*?[\]{}]/;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const EXTENSION_FORMAT_REGEX = /^\.[a-z0-9][a-z0-9_-]{0,15}$/i;
const PROJECT_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const ApprovedDestinationSchema = z
  .object({
    backendId: z.enum(BACKEND_IDS),
    destination: z.string().trim().min(1).max(200),
    allowSnippetTransmission: z.boolean().default(false),
  })
  .strict();

export const TransmissionPolicySchema = z
  .object({
    allowSnippetTransmission: z.boolean().default(false),
    approvedDestinations: z.array(ApprovedDestinationSchema).default([]),
  })
  .strict();

const PublicModuleConfigSchema = z
  .object({
    alias: z.string().trim().min(1).max(64),
    pathPrefixes: z.array(z.string().trim().min(1).max(256)).min(1),
  })
  .strict();

const BackendPolicySchema = z
  .object({
    id: z.enum(BACKEND_IDS),
    displayName: z.string().trim().min(1).max(80),
    binaryPath: z.string().trim().min(1).max(512),
    defaultDestination: z.string().trim().min(1).max(200),
    timeoutMs: z.number().int().min(1000).max(300_000),
  })
  .strict();

const ProjectPolicySchema = z
  .object({
    id: z.string().regex(PROJECT_ID_REGEX, "invalid project id"),
    displayName: z.string().trim().min(1).max(120),
    roots: z.array(z.string().min(1)).min(1, "project roots must be non-empty"),
    allowedBackends: z.array(z.enum(BACKEND_IDS)).min(1),
    transmissionPolicy: TransmissionPolicySchema.optional(),
    moduleAliases: z.array(PublicModuleConfigSchema).default([]),
    extraSafeTextExtensions: z.array(z.string()).default([]),
  })
  .strict();

const RawPolicySchema = z
  .object({
    schemaVersion: z.literal(1),
    allowedExtensions: z.array(z.string()).optional(),
    extraSafeTextExtensions: z.array(z.string()).default([]),
    backends: z.array(BackendPolicySchema).min(1, "backends must be non-empty"),
    projects: z.array(ProjectPolicySchema).min(1, "projects must be non-empty"),
  })
  .strict();

export function normalizePosixRoot(rawPath: string): string {
  const normalized = path.posix.normalize(rawPath);
  if (normalized.length > 1 && normalized.endsWith("/")) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

export function isSameOrChildPath(candidate: string, parent: string): boolean {
  const normCandidate = normalizePosixRoot(candidate);
  const normParent = normalizePosixRoot(parent);
  if (normCandidate === normParent) {
    return true;
  }
  if (normParent === "/") {
    return normCandidate.startsWith("/");
  }
  return normCandidate.startsWith(`${normParent}/`);
}

export function pathsOverlap(a: string, b: string): boolean {
  return isSameOrChildPath(a, b) || isSameOrChildPath(b, a);
}

function validateExtensionList(
  extensions: readonly string[],
  fieldLabel: string,
  errors: string[],
): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const ext of extensions) {
    const trimmed = ext.trim().toLowerCase();
    if (!EXTENSION_FORMAT_REGEX.test(trimmed)) {
      errors.push(`${fieldLabel}: invalid extension format "${ext}"`);
      continue;
    }
    if (UNSAFE_EXTENSIONS.has(trimmed) || trimmed.startsWith(".env")) {
      errors.push(`${fieldLabel}: unsafe extension "${ext}" is forbidden`);
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }

  return normalized;
}

function validateRootSyntax(rawRoot: string, contextLabel: string): string | null {
  if (rawRoot.length === 0) {
    return `${contextLabel}: root path cannot be empty`;
  }
  if (CONTROL_CHAR_REGEX.test(rawRoot)) {
    return `${contextLabel}: root path contains control characters`;
  }
  if (UNICODE_SUSPICIOUS_PATH_CHARS.test(rawRoot)) {
    return `${contextLabel}: root path contains disallowed Unicode slash/dot or backslash`;
  }
  if (rawRoot.normalize("NFKC") !== rawRoot) {
    return `${contextLabel}: root path is not NFKC-normalized`;
  }
  if (PERCENT_ENCODED_REGEX.test(rawRoot)) {
    return `${contextLabel}: root path contains percent-encoded characters`;
  }
  if (WILDCARD_REGEX.test(rawRoot)) {
    return `${contextLabel}: root path cannot contain wildcards`;
  }
  if (!rawRoot.startsWith("/")) {
    return `${contextLabel}: root path must be an absolute POSIX path`;
  }

  const rawSegments = rawRoot.split("/");
  for (const segment of rawSegments) {
    if (segment === "." || segment === "..") {
      return `${contextLabel}: root path cannot contain "." or ".." segments`;
    }
  }

  const normalized = normalizePosixRoot(rawRoot);
  if ((SYSTEM_FORBIDDEN_EXACT as readonly string[]).includes(normalized)) {
    return `${contextLabel}: system root "${normalized}" is forbidden`;
  }
  for (const forbidden of SYSTEM_FORBIDDEN_SUBTREES) {
    if (isSameOrChildPath(normalized, forbidden)) {
      return `${contextLabel}: system directory "${forbidden}" is forbidden`;
    }
  }

  return null;
}

function validateBinaryPath(binaryPath: string, backendId: string, errors: string[]): void {
  if (
    !binaryPath.startsWith("/") ||
    CONTROL_CHAR_REGEX.test(binaryPath) ||
    WILDCARD_REGEX.test(binaryPath) ||
    PERCENT_ENCODED_REGEX.test(binaryPath) ||
    UNICODE_SUSPICIOUS_PATH_CHARS.test(binaryPath) ||
    binaryPath.split("/").some((seg) => seg === "." || seg === "..")
  ) {
    errors.push(`backend "${backendId}": binaryPath must be a clean absolute POSIX path`);
  }
}

export function validateDeployerPolicy(
  raw: unknown,
  runtimeOpts: { appDirs: readonly string[]; statRoot: (p: string) => RootFsProbe },
): { ok: true; policy: DeployerPolicy } | { ok: false; errors: string[] } {
  const parsed = RawPolicySchema.safeParse(raw);
  if (!parsed.success) {
    const errors = parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "root"}: ${issue.message}`,
    );
    return { ok: false, errors };
  }

  const data = parsed.data;
  const errors: string[] = [];

  const allowedExtensions = validateExtensionList(
    data.allowedExtensions ?? [...DEFAULT_ALLOWED_EXTENSIONS],
    "allowedExtensions",
    errors,
  );
  if (allowedExtensions.length === 0) {
    errors.push("allowedExtensions: must include at least one safe extension");
  }

  const topExtraExtensions = validateExtensionList(
    data.extraSafeTextExtensions,
    "extraSafeTextExtensions",
    errors,
  );

  const backendIds = new Set<string>();
  for (const backend of data.backends) {
    if (backendIds.has(backend.id)) {
      errors.push(`backends: duplicate backend id "${backend.id}"`);
    }
    backendIds.add(backend.id);
    validateBinaryPath(backend.binaryPath, backend.id, errors);
  }

  const normalizedAppDirs = runtimeOpts.appDirs
    .filter((d) => d.trim().length > 0)
    .map((d) => normalizePosixRoot(d));

  const projectIds = new Set<string>();
  const globalRoots: Array<{ projectId: string; root: string }> = [];
  const validatedProjects: DeployerProjectPolicy[] = [];

  for (const project of data.projects) {
    if (projectIds.has(project.id)) {
      errors.push(`projects: duplicate project id "${project.id}"`);
    }
    projectIds.add(project.id);

    const uniqueBackends = new Set(project.allowedBackends);
    if (uniqueBackends.size !== project.allowedBackends.length) {
      errors.push(`project "${project.id}": duplicate entries in allowedBackends`);
    }
    for (const backendId of project.allowedBackends) {
      if (!backendIds.has(backendId)) {
        errors.push(`project "${project.id}": backend "${backendId}" is not configured`);
      }
    }

    const transmissionPolicy = project.transmissionPolicy ?? {
      allowSnippetTransmission: false,
      approvedDestinations: [],
    };
    for (const dest of transmissionPolicy.approvedDestinations) {
      if (!uniqueBackends.has(dest.backendId)) {
        errors.push(
          `project "${project.id}": approvedDestination backend "${dest.backendId}" is not in allowedBackends`,
        );
      }
    }

    const projectExtraExtensions = validateExtensionList(
      project.extraSafeTextExtensions,
      `project "${project.id}".extraSafeTextExtensions`,
      errors,
    );

    if (publicModuleAliases(project.moduleAliases).length > 64)
      errors.push("Too many public module aliases");
    for (const mod of project.moduleAliases) {
      for (const prefix of mod.pathPrefixes) {
        if (
          prefix.startsWith("/") ||
          WILDCARD_REGEX.test(prefix) ||
          UNICODE_SUSPICIOUS_PATH_CHARS.test(prefix) ||
          prefix.split("/").some((seg) => seg === "." || seg === "..")
        ) {
          errors.push(
            `project "${project.id}": moduleAlias "${mod.alias}" has invalid pathPrefix "${prefix}"`,
          );
        }
      }
    }

    const normalizedProjectRoots: string[] = [];
    for (const rawRoot of project.roots) {
      const syntaxError = validateRootSyntax(rawRoot, `project "${project.id}"`);
      if (syntaxError) {
        errors.push(syntaxError);
        continue;
      }

      const normalizedRoot = normalizePosixRoot(rawRoot);

      for (const appDir of normalizedAppDirs) {
        if (pathsOverlap(normalizedRoot, appDir)) {
          errors.push(
            `project "${project.id}": root "${normalizedRoot}" overlaps application directory "${appDir}"`,
          );
        }
      }

      for (const prevRoot of normalizedProjectRoots) {
        if (pathsOverlap(normalizedRoot, prevRoot)) {
          errors.push(
            `project "${project.id}": intra-project root overlap between "${prevRoot}" and "${normalizedRoot}"`,
          );
        }
      }

      for (const existing of globalRoots) {
        if (existing.projectId !== project.id && pathsOverlap(normalizedRoot, existing.root)) {
          errors.push(
            `project "${project.id}": cross-project root overlap between "${existing.projectId}" ("${existing.root}") and "${normalizedRoot}"`,
          );
        }
      }

      const probe = runtimeOpts.statRoot(normalizedRoot);
      if (probe.error) {
        errors.push(
          `project "${project.id}": root probe failed for "${normalizedRoot}": ${probe.error}`,
        );
      } else if (!probe.exists) {
        errors.push(`project "${project.id}": root "${normalizedRoot}" does not exist`);
      } else if (probe.isSymlink) {
        errors.push(`project "${project.id}": root "${normalizedRoot}" cannot be a symlink`);
      } else if (!probe.isDirectory) {
        errors.push(`project "${project.id}": root "${normalizedRoot}" must be a directory`);
      } else if (probe.realPath && normalizePosixRoot(probe.realPath) !== normalizedRoot) {
        errors.push(
          `project "${project.id}": root "${normalizedRoot}" contains a symlink in its ancestor chain`,
        );
      }

      normalizedProjectRoots.push(normalizedRoot);
      globalRoots.push({ projectId: project.id, root: normalizedRoot });
    }

    validatedProjects.push({
      id: project.id,
      displayName: project.displayName,
      roots: normalizedProjectRoots,
      allowedBackends: project.allowedBackends,
      transmissionPolicy,
      moduleAliases: project.moduleAliases,
      extraSafeTextExtensions: projectExtraExtensions,
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    policy: {
      schemaVersion: 1,
      allowedExtensions,
      extraSafeTextExtensions: topExtraExtensions,
      backends: data.backends,
      projects: validatedProjects,
    },
  };
}

function statRootOnDisk(rootPath: string): RootFsProbe {
  try {
    const lstat = fs.lstatSync(rootPath);
    const isSymlink = lstat.isSymbolicLink();
    const isDirectory = lstat.isDirectory();
    if (isSymlink || !isDirectory) {
      return { exists: true, isDirectory, isSymlink };
    }
    const realPath = fs.realpathSync(rootPath);
    return { exists: true, isDirectory: true, isSymlink: false, realPath };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { exists: false, isDirectory: false, isSymlink: false };
    }
    return {
      exists: false,
      isDirectory: false,
      isSymlink: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function loadDeployerPolicyFromFile(
  filePath: string,
  appDirs: readonly string[],
): DeployerPolicy {
  if (!filePath || filePath.trim().length === 0) {
    throw new Error("CODELENS_POLICY_PATH must be a non-empty file path");
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    throw new Error(
      `Failed to stat deployer policy file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!stat.isFile()) {
    throw new Error(`Deployer policy path "${filePath}" must be a regular file`);
  }

  let parsed: unknown;
  try {
    const rawText = fs.readFileSync(filePath, "utf8");
    parsed = JSON.parse(rawText) as unknown;
  } catch (err) {
    throw new Error(
      `Failed to read or parse deployer policy JSON "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const result = validateDeployerPolicy(parsed, {
    appDirs,
    statRoot: statRootOnDisk,
  });

  if (!result.ok) {
    throw new Error(`Invalid deployer policy "${filePath}":\n- ${result.errors.join("\n- ")}`);
  }

  return result.policy;
}
