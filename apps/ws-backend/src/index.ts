import { WS_PORT } from "@repo/backend-common/config";
import { createWhiteboardWsServer } from "./server";
import { PostgresBoardStorage } from "./storage";

const storage = new PostgresBoardStorage();
const server = createWhiteboardWsServer({ port: WS_PORT, storage });

console.log(`PandaDraw CRDT relay listening on ws://localhost:${WS_PORT}`);

const shutdown = async () => {
  await server.close();
  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});
