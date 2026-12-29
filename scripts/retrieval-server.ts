import { loadDeployerPolicyFromFile } from "@/domain/policy";
import { hmacSha256Hex } from "@/security/crypto";
import { installNoOutboundNetworkGuard } from "@/services/retrieval/network-guard";
import { createRetrievalServer, type RetrievalListenTarget } from "@/services/retrieval/server";

function resolveListenTarget(): RetrievalListenTarget {
  const socketPath = process.env["CODELENS_RETRIEVAL_SOCKET"]?.trim();
  if (socketPath) {
    return socketPath;
  }
  const rawPort = process.env["CODELENS_RETRIEVAL_PORT"]?.trim() || "4101";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid CODELENS_RETRIEVAL_PORT: "${rawPort}"`);
  }
  return { host: "127.0.0.1", port };
}

async function main(): Promise<void> {
  const policyPath = process.env["CODELENS_POLICY_PATH"]?.trim();
  if (!policyPath) {
    throw new Error("CODELENS_POLICY_PATH is required to start the retrieval server");
  }

  const authToken =
    process.env["CODELENS_INTERNAL_AUTH_TOKEN"]?.trim() ||
    process.env["CODELENS_INTERNAL_TOKEN"]?.trim();
  if (!authToken) {
    throw new Error(
      "CODELENS_INTERNAL_AUTH_TOKEN (or CODELENS_INTERNAL_TOKEN) is required to start the retrieval server",
    );
  }

  const hashSecret =
    process.env["CODELENS_HASH_SECRET"]?.trim() ||
    hmacSha256Hex(authToken, "codelens-retrieval-hash-secret");

  const policy = loadDeployerPolicyFromFile(policyPath, [process.cwd()]);

  // Block all non-loopback outbound network traffic inside the retrieval process
  installNoOutboundNetworkGuard();

  const listenTarget = resolveListenTarget();
  const server = createRetrievalServer({
    policy,
    authToken,
    hashSecret,
    listenTarget,
  });

  const started = await server.start();
  const targetDesc =
    typeof started.listenTarget === "string"
      ? `unix:${started.listenTarget}`
      : `http://${started.listenTarget.host}:${started.listenTarget.port}`;

  process.stdout.write(
    `[codelens-retrieval] listening on ${targetDesc} (projects=${policy.projects.length})\n`,
  );

  const shutdown = async (): Promise<void> => {
    await server.close();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  process.stderr.write(
    `[codelens-retrieval] fatal startup error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
