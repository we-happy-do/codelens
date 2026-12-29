import { spawn } from "node:child_process";
import { startTempPg } from "../tests/support/temp-pg";

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const commandArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;

  const instance = await startTempPg();

  const cleanup = async (): Promise<void> => {
    await instance.stop();
  };

  if (commandArgs.length === 0) {
    console.log(`DATABASE_URL=${instance.databaseUrl}`);
    const hold = setInterval(() => {}, 60000);
    let stopping = false;
    const shutdown = async (): Promise<void> => {
      if (stopping) return;
      stopping = true;
      clearInterval(hold);
      await cleanup();
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    return;
  }

  const [cmd, ...args] = commandArgs;
  if (!cmd) {
    await cleanup();
    process.exit(1);
  }

  const child = spawn(cmd, args, {
    stdio: "inherit",
    shell: false,
    env: {
      ...process.env,
      DATABASE_URL: instance.databaseUrl,
    },
  });

  const forwardSignal = (signal: NodeJS.Signals): void => {
    if (!child.killed) {
      child.kill(signal);
    }
  };
  process.on("SIGINT", forwardSignal);
  process.on("SIGTERM", forwardSignal);

  const exitCode = await new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal) {
        resolve(128);
      } else {
        resolve(code ?? 0);
      }
    });
  }).finally(async () => {
    process.off("SIGINT", forwardSignal);
    process.off("SIGTERM", forwardSignal);
    await cleanup();
  });

  process.exit(exitCode);
}

main().catch((error: unknown) => {
  console.error("[temp-pg]", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
