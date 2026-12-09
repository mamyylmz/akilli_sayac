import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  hmacKeyFromHex,
  localTokenAuthFromJson,
  relayAckHmacKeyFromHex,
} from "@akilli-sayac/security";
import { buildApp } from "./app.js";
import { loadConfig, resolveWorkspaceRoot } from "./config.js";
import { MeterDatabase } from "./database.js";

const workspaceRoot = resolveWorkspaceRoot();
const envFilePath = resolve(workspaceRoot, ".env");
if (existsSync(envFilePath)) {
  process.loadEnvFile(envFilePath);
}

const config = loadConfig(process.env, workspaceRoot);
mkdirSync(config.importDirectory, { recursive: true });
const database = new MeterDatabase(config.databasePath);
const auth = localTokenAuthFromJson(config.localTokensJson);
const hmacKey = config.hmacKeyHex ? hmacKeyFromHex(config.hmacKeyHex) : undefined;
const relayAckHmacKey = config.relayAckHmacKeyHex
  ? relayAckHmacKeyFromHex(config.relayAckHmacKeyHex)
  : undefined;
const app = buildApp({
  database,
  auth,
  allowedOrigins: config.allowedOrigins,
  expectedMeterId: config.meterId,
  importDirectory: config.importDirectory,
  ...(hmacKey ? { hmacKey } : {}),
  ...(relayAckHmacKey ? { relayAckHmacKey } : {}),
  relaySyncIntervalMs: 1_000,
  logger: true,
});

const shutdown = async () => {
  await app.close();
  database.close();
};

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

try {
  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  app.log.error(
    { error: error instanceof Error ? error.message : "unknown" },
    "API startup failed",
  );
  await shutdown();
  process.exitCode = 1;
}
