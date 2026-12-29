import { it, expect } from "vitest";
import fs from "node:fs";
import http from "node:http";
import { createInferenceServer } from "@/services/inference/server";
import { createAdapterRegistry } from "@/services/inference/adapters/registry";
import { createRetrievalServer } from "@/services/retrieval/server";
import { InferenceClient } from "@/services/inference/client";
import { RetrievalClient } from "@/services/retrieval/client";
import { buildDiagnosisPrompt, parseStrictModelOutput } from "@/services/inference/prompt-builder";
import { installNoOutboundNetworkGuard } from "@/services/retrieval/network-guard";
for (const kind of ["retrieval", "inference"]) {
  const make = (listenTarget: string) => {
    const opts = { listenTarget, authToken: "test" };
    return kind === "retrieval"
      ? createRetrievalServer({
          ...opts,
          hashSecret: "test",
          policy: {
            schemaVersion: 1,
            projects: [],
            backends: [],
            allowedExtensions: [],
            extraSafeTextExtensions: [],
          },
        })
      : createInferenceServer({ ...opts, registry: createAdapterRegistry({ backends: [] }) });
  };
  it(kind + " preserves occupied socket paths", async () => {
    const dir = fs.mkdtempSync("/tmp/ipc-");
    const file = dir + "/test";
    const server = make(file);
    try {
      fs.writeFileSync(file, "sentinel");
      await expect(server.start()).rejects.toThrow();
      expect(fs.readFileSync(file, "utf8")).toBe("sentinel");
      fs.unlinkSync(file);
      await server.start();
      const other = make(file);
      try {
        await expect(other.start()).rejects.toThrow();
      } finally {
        await other.close();
      }
      expect(fs.statSync(file).isSocket()).toBe(true);
      fs.renameSync(file, file + ".old");
      fs.writeFileSync(file, "replacement");
      await server.close();
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.readFileSync(file, "utf8")).toBe("replacement");
    } finally {
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it(kind + " shares only in a setgid IPC directory", async () => {
    const dir = fs.mkdtempSync("/tmp/ipc-");
    fs.chmodSync(dir, 0o2750);
    const server = make(dir + "/sock");
    try {
      await server.start();
      expect(fs.statSync(dir + "/sock").mode & 0o777).toBe(0o660);
    } finally {
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it(kind + " rejects interrupted responses", async () => {
    const server = http.createServer((_, res) => {
      res.write("{");
      setTimeout(() => res.destroy(), 10);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error();
    const Client = kind === "retrieval" ? RetrievalClient : InferenceClient;
    try {
      await expect(
        Promise.race([
          new Client({
            target: { host: "127.0.0.1", port: addr.port },
            authToken: "test",
          }).health(),
          new Promise((resolve) => setTimeout(resolve, 300)),
        ]),
      ).rejects.toMatchObject({ code: "connection_error" });
    } finally {
      server.close();
    }
  });
}
it("rejects mapped non-loopback addresses before connecting", () => {
  const uninstall = installNoOutboundNetworkGuard();
  try {
    expect(() =>
      http.request({
        hostname: "::ffff:192.0.2.1",
        createConnection() {
          throw Error("unexpected connection");
        },
      }),
    ).toThrow(/blocked/);
  } finally {
    uninstall();
  }
});
it("provides complete output vocabulary", () => {
  const p = buildDiagnosisPrompt({
    destination: "local",
    projectId: "test",
    sanitizedQuestion: "问题",
    allowedModuleAliases: ["模块"],
    snippets: [],
  });
  expect(p).toContain("insufficient_evidence");
  expect(p).toContain("confidence");
  expect(p).not.toContain("EV-8");
});
it("rejects invalid final text", () => {
  const text = JSON.stringify({
    outcome: "insufficient_evidence",
    confidence: "low",
    moduleAlias: null,
    categoryCode: null,
    actionCode: null,
    evidenceIds: [],
  });
  expect(
    parseStrictModelOutput(JSON.stringify({ text }) + '\n{"text":"invalid"}', "opencode").ok,
  ).toBe(false);
});
it("allows diagnosis preflight beyond health deadline", async () => {
  const server = http.createServer((_, res) => setTimeout(() => res.end('{"ok":true}'), 60));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error();
  const client = new InferenceClient({
    target: { host: "127.0.0.1", port: addr.port },
    authToken: "test",
    timeoutMs: 10,
  });
  try {
    await expect(
      client.diagnose({
        backendId: "codex",
        destination: "local",
        projectId: "test",
        sanitizedQuestion: "问题",
        allowedModuleAliases: [],
        snippets: [],
        timeoutMs: 1000,
      }),
    ).resolves.toMatchObject({ ok: true });
  } finally {
    server.close();
  }
});
