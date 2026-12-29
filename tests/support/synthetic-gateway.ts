import net from "node:net";
import path from "node:path";
import type { BackendId } from "@/domain/types";

export async function startSyntheticGateway(dir: string) {
  const socketPath = path.join(dir, "gateway.sock");
  const received: string[] = [];
  const server = net.createServer((socket) => {
    socket.on("data", (chunk) => received.push(chunk.toString()));
    socket.on("error", () => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    route: (
      backendId: BackendId,
      destination = "internal-model-gateway",
      projectIds = ["acme-orders"],
    ) => ({ backendId, destination, projectIds, socketPath }),
    received,
    close: () => server.close(),
  };
}
