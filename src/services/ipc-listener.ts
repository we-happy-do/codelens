import fs from "node:fs";
import path from "node:path";
import type { Server } from "node:http";

type Target = string | { host: "127.0.0.1"; port: number };

export function ipcListener(server: Server, target: Target) {
  let queue = Promise.resolve();
  let privateDir: string | undefined;
  let published: fs.Stats | undefined;

  function serial<T>(operation: () => Promise<T>) {
    const result = queue.then(operation);
    queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async function stop() {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (typeof target === "string" && published) {
      const current = fs.lstatSync(target, { throwIfNoEntry: false });
      if (current?.isSocket() && current.dev === published.dev && current.ino === published.ino)
        fs.unlinkSync(target);
      published = undefined;
    }
    if (privateDir) {
      fs.rmdirSync(privateDir);
      privateDir = undefined;
    }
  }

  function bind(address: Target) {
    return new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      const ready = () => {
        server.off("error", reject);
        resolve();
      };
      if (typeof address === "string") server.listen(address, ready);
      else server.listen(address.port, address.host, ready);
    });
  }

  const start = () =>
    serial(async (): Promise<{ listenTarget: Target }> => {
      if (server.listening) throw Error("Already listening");
      if (typeof target !== "string") {
        if (target.host !== "127.0.0.1")
          throw Error("TCP listener must bind strictly to 127.0.0.1");
        await bind(target);
        const addr = server.address();
        return {
          listenTarget: {
            ...target,
            port: addr && typeof addr === "object" ? addr.port : target.port,
          },
        };
      }
      const dir = path.dirname(target);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = fs.lstatSync(dir);
      if (
        !stat.isDirectory() ||
        stat.uid !== process.getuid?.() ||
        stat.mode & 0o022 ||
        fs.realpathSync(dir) !== dir ||
        Buffer.byteLength(target) > 107 ||
        target.includes("\0")
      )
        throw Error("Unsafe IPC directory");

      // Node unlinks its bind path on close. Bind privately, then publish without replacing any entry.
      privateDir = fs.mkdtempSync(path.join(dir, ".ipc-"));
      const socket = path.join(privateDir, "s");
      try {
        if (Buffer.byteLength(socket) > 107) throw Error("IPC path too long");
        await bind(socket);
        const identity = fs.lstatSync(socket);
        if (!identity.isSocket() || (identity.gid !== stat.gid && stat.mode & 0o2000))
          throw Error("Invalid IPC ownership");
        fs.chmodSync(socket, stat.mode & 0o2000 ? 0o660 : 0o600);
        fs.linkSync(socket, target);
        published = identity;
        return { listenTarget: target };
      } catch (error) {
        await stop();
        throw error;
      }
    });
  return { start, close: () => serial(stop) };
}
