import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const environmentSchema = z.object({
  AKILLI_SAYAC_HOST: z.literal("127.0.0.1").default("127.0.0.1"),
  AKILLI_SAYAC_PORT: z.coerce.number().int().min(1024).max(65_535).default(3000),
  AKILLI_SAYAC_WEB_ORIGINS: z.string().default("http://127.0.0.1:5173"),
  AKILLI_SAYAC_DB_PATH: z.string().default("./data/akilli-sayac.sqlite"),
  AKILLI_SAYAC_IMPORT_DIR: z.string().default("./imports"),
  AKILLI_SAYAC_METER_ID: z.string().default("SIM-0001"),
  AKILLI_SAYAC_AMI_HMAC_KEY_HEX: z.string().optional(),
  AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX: z.string().optional(),
  AKILLI_SAYAC_LOCAL_TOKENS_JSON: z.string().optional(),
});

export interface AppConfig {
  host: "127.0.0.1";
  port: number;
  allowedOrigins: string[];
  databasePath: string;
  importDirectory: string;
  meterId: string;
  hmacKeyHex: string | undefined;
  relayAckHmacKeyHex: string | undefined;
  localTokensJson: string | undefined;
}

/**
 * Walks up from startDirectory to locate the monorepo root (pnpm-workspace.yaml),
 * falling back to process.cwd() if no workspace marker is found.
 */
export function resolveWorkspaceRoot(startDirectory: string = import.meta.dirname): string {
  let current = resolve(startDirectory);
  while (true) {
    if (existsSync(resolve(current, "pnpm-workspace.yaml"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return process.cwd();
    }
    current = parent;
  }
}

export function loadConfig(
  environment: NodeJS.ProcessEnv = process.env,
  baseDirectory: string = environment === process.env ? resolveWorkspaceRoot() : process.cwd(),
): AppConfig {
  const value = environmentSchema.parse(environment);
  return {
    host: value.AKILLI_SAYAC_HOST,
    port: value.AKILLI_SAYAC_PORT,
    allowedOrigins: value.AKILLI_SAYAC_WEB_ORIGINS.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
    databasePath: resolve(baseDirectory, value.AKILLI_SAYAC_DB_PATH),
    importDirectory: resolve(baseDirectory, value.AKILLI_SAYAC_IMPORT_DIR),
    meterId: value.AKILLI_SAYAC_METER_ID,
    hmacKeyHex: value.AKILLI_SAYAC_AMI_HMAC_KEY_HEX,
    relayAckHmacKeyHex: value.AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX,
    localTokensJson: value.AKILLI_SAYAC_LOCAL_TOKENS_JSON,
  };
}
