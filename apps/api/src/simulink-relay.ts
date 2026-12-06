import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type {
  CommandResult,
  ControlCommand,
  RelayAcknowledgementEnvelope,
} from "@akilli-sayac/contracts";

export interface RelayModelStatus {
  relayState: "energized" | "deenergized";
  gridState: "available" | "outage";
  overloadActive: boolean;
  voltageV: number;
  estimatedLoadW: number;
  cooldownRemainingS: number;
}

export interface RelayConsumerOptions {
  exchangeDir: string;
  statusFile?: string;
  ledgerFile?: string;
  now?: Date;
}

export interface RelayConsumerRunResult {
  processedCount: number;
  results: CommandResult[];
  status: RelayModelStatus;
}

export function processSimulinkRelayCommands(
  options: RelayConsumerOptions,
): RelayConsumerRunResult {
  const rootDir = resolve(options.exchangeDir);
  const commandsDir = join(rootDir, "komutlar");
  const responsesDir = join(rootDir, "yanitlar");
  const statusFile = options.statusFile
    ? resolve(options.statusFile)
    : join(rootDir, "role_durumu.json");
  const ledgerFile = options.ledgerFile
    ? resolve(options.ledgerFile)
    : join(rootDir, "islenen_komutlar.txt");
  const now = options.now ? new Date(options.now) : new Date();

  mkdirSync(commandsDir, { recursive: true });
  mkdirSync(responsesDir, { recursive: true });

  const status: RelayModelStatus = {
    relayState: "energized",
    gridState: "available",
    overloadActive: false,
    voltageV: 230,
    estimatedLoadW: 150,
    cooldownRemainingS: 0,
  };

  if (existsSync(statusFile)) {
    try {
      const raw = readFileSync(statusFile, "utf8").trim();
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (typeof parsed === "object" && parsed !== null) {
          const s = parsed as Partial<RelayModelStatus>;
          if (s.relayState === "energized" || s.relayState === "deenergized") {
            status.relayState = s.relayState;
          }
          if (s.gridState === "available" || s.gridState === "outage") {
            status.gridState = s.gridState;
          }
          if (typeof s.overloadActive === "boolean") {
            status.overloadActive = s.overloadActive;
          }
          if (typeof s.voltageV === "number") {
            status.voltageV = s.voltageV;
          }
          if (typeof s.estimatedLoadW === "number") {
            status.estimatedLoadW = s.estimatedLoadW;
          }
          if (typeof s.cooldownRemainingS === "number") {
            status.cooldownRemainingS = s.cooldownRemainingS;
          }
        }
      }
    } catch {
      // Use defaults
    }
  }

  const processed = new Set<string>();
  if (existsSync(ledgerFile)) {
    try {
      const lines = readFileSync(ledgerFile, "utf8").split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) processed.add(trimmed);
      }
    } catch {
      // Use empty
    }
  }

  const results: CommandResult[] = [];
  const entries = readdirSync(commandsDir).sort();

  for (const entry of entries) {
    if (entry.startsWith(".") || entry.startsWith("tmp") || !entry.endsWith(".json")) {
      continue;
    }
    const fullPath = join(commandsDir, entry);
    let cmd: ControlCommand;
    try {
      const content = readFileSync(fullPath, "utf8");
      cmd = JSON.parse(content) as ControlCommand;
    } catch {
      // Malformed command must NOT alter relay state
      continue;
    }

    if (!cmd || typeof cmd !== "object" || !cmd.commandId || !cmd.requestedRelayState) {
      continue;
    }

    const cid = String(cmd.commandId);
    const completedAt = now.toISOString();

    // 1. Duplicate check
    if (processed.has(cid)) {
      const dup: CommandResult = {
        schemaVersion: "1.0.0",
        id: cid,
        commandId: cid,
        meterId: cmd.meterId ?? "SIM-0001",
        completedAt,
        outcome: "duplicate",
        relayState: status.relayState,
        code: "DUPLICATE_COMMAND",
        message: "Command was already processed; relay was not operated again",
      };
      atomicWriteResponse(responsesDir, cid, cmd, dup);
      results.push(dup);
      continue;
    }

    // 2. Meter ID check (SIM-0001 expected)
    if (cmd.meterId !== "SIM-0001") {
      const rejected: CommandResult = {
        schemaVersion: "1.0.0",
        id: cid,
        commandId: cid,
        meterId: cmd.meterId ?? "unknown",
        completedAt,
        outcome: "rejected",
        relayState: status.relayState,
        code: "METER_MISMATCH",
        message: `Meter ID mismatch: expected SIM-0001, got ${cmd.meterId}`,
      };
      atomicWriteResponse(responsesDir, cid, cmd, rejected);
      recordLedger(ledgerFile, cid);
      processed.add(cid);
      results.push(rejected);
      continue;
    }

    // 3. Expiry check
    if (cmd.expiresAt && Date.parse(cmd.expiresAt) <= now.getTime()) {
      const expired: CommandResult = {
        schemaVersion: "1.0.0",
        id: cid,
        commandId: cid,
        meterId: cmd.meterId,
        completedAt,
        outcome: "rejected",
        relayState: status.relayState,
        code: "EXPIRED_COMMAND",
        message: "Command has expired; no relay was operated",
      };
      atomicWriteResponse(responsesDir, cid, cmd, expired);
      recordLedger(ledgerFile, cid);
      processed.add(cid);
      results.push(expired);
      continue;
    }

    // 4. Protection & Relay Decision
    const requested = cmd.requestedRelayState;
    if (requested === "deenergized") {
      status.relayState = "deenergized";
      const applied: CommandResult = {
        schemaVersion: "1.0.0",
        id: cid,
        commandId: cid,
        meterId: cmd.meterId,
        completedAt,
        outcome: "applied",
        relayState: "deenergized",
        code: "APPLIED",
        message: "Simulink koruma mantığı komutu uyguladı: röle açıldı (enerji kesildi)",
      };
      atomicWriteResponse(responsesDir, cid, cmd, applied);
      recordLedger(ledgerFile, cid);
      processed.add(cid);
      results.push(applied);
    } else if (requested === "energized") {
      let rejectCode: CommandResult["code"] | null = null;
      let rejectReason = "";

      if (status.gridState === "outage" || status.voltageV < 23) {
        rejectCode = "GRID_UNAVAILABLE";
        rejectReason = "Şebeke gerilimi yok veya kesinti devam ediyor";
      } else if (status.overloadActive || status.estimatedLoadW > 3800) {
        rejectCode = "OVERLOAD_ACTIVE";
        rejectReason = "Aşırı güç koruması devrede veya tahmini yük P_geri (3800 W) üzerinde";
      } else if (status.cooldownRemainingS > 0) {
        rejectCode = "OVERLOAD_ACTIVE";
        rejectReason = "Aşırı güç kesmesi bekleme süresi dolmadı";
      }

      if (rejectCode) {
        // Protection decision takes priority: relay stays safe in deenergized state
        status.relayState = "deenergized";
        const rejected: CommandResult = {
          schemaVersion: "1.0.0",
          id: cid,
          commandId: cid,
          meterId: cmd.meterId,
          completedAt,
          outcome: "rejected",
          relayState: "deenergized",
          code: rejectCode,
          message: `Yeniden bağlanma reddedildi: ${rejectReason}`,
        };
        atomicWriteResponse(responsesDir, cid, cmd, rejected);
        recordLedger(ledgerFile, cid);
        processed.add(cid);
        results.push(rejected);
      } else {
        status.relayState = "energized";
        const applied: CommandResult = {
          schemaVersion: "1.0.0",
          id: cid,
          commandId: cid,
          meterId: cmd.meterId,
          completedAt,
          outcome: "applied",
          relayState: "energized",
          code: "APPLIED",
          message:
            "Simulink koruma mantığı komutu uyguladı: röle kapatıldı (güvenli yeniden bağlantı)",
        };
        atomicWriteResponse(responsesDir, cid, cmd, applied);
        recordLedger(ledgerFile, cid);
        processed.add(cid);
        results.push(applied);
      }
    } else {
      const invalid: CommandResult = {
        schemaVersion: "1.0.0",
        id: cid,
        commandId: cid,
        meterId: cmd.meterId,
        completedAt,
        outcome: "rejected",
        relayState: status.relayState,
        code: "UNAUTHORIZED",
        message: "Invalid requested relay state",
      };
      atomicWriteResponse(responsesDir, cid, cmd, invalid);
      recordLedger(ledgerFile, cid);
      processed.add(cid);
      results.push(invalid);
    }
  }

  writeFileSync(statusFile, JSON.stringify(status, null, 2), "utf8");
  return {
    processedCount: results.length,
    results,
    status,
  };
}

function atomicWriteResponse(
  responsesDir: string,
  commandId: string,
  cmd: ControlCommand,
  data: CommandResult,
): void {
  const envelope: RelayAcknowledgementEnvelope = {
    schemaVersion: "1.0.0",
    commandId,
    meterId: data.meterId,
    actorId: cmd.actorId,
    requestedRelayState: cmd.requestedRelayState,
    resultingRelayState: data.relayState,
    status: data.outcome === "applied" ? "applied" : "rejected",
    code: data.code,
    acknowledgedAt: data.completedAt,
    expiresAt: cmd.expiresAt,
    message: data.message,
  };

  // Node emulator is strictly non-authoritative and does not produce authoritative HMAC-SHA256 signatures
  const signatureBase64 = "";

  const payload = {
    ...data,
    status: data.outcome,
    envelope,
    algorithm: "NON_AUTHORITATIVE_EMULATOR",
    signatureBase64,
  };
  const tempPath = join(
    responsesDir,
    `.tmp.${commandId}.${Date.now()}.${Math.random().toString(36).slice(2)}.json`,
  );
  const finalPath = join(responsesDir, `${commandId}.json`);
  writeFileSync(tempPath, JSON.stringify(payload, null, 2), "utf8");
  renameSync(tempPath, finalPath);
}

function recordLedger(ledgerFile: string, commandId: string): void {
  writeFileSync(ledgerFile, `${commandId}\n`, { flag: "a", encoding: "utf8" });
}
