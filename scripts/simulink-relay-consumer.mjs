#!/usr/bin/env node

/**
 * Non-Authoritative Offline Simulink Relay Command Test Consumer
 *
 * Role: Local software testing, protocol tests, and deterministic QA fixtures only.
 * This Node.js emulator is NOT the authoritative Simulink execution authority.
 * It NEVER signs acknowledgements under any circumstance and NEVER accesses or
 * accepts production signing keys.
 * Authoritative relay acknowledgements in production are produced ONLY by
 * MATLAB/Simulink execution (simulink/role_komut_tuketici.m) driving the actual model.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(__dirname, "../simulink/role_komutlari");

export function runRelayConsumer(options = {}) {
  const rootDir = options.exchangeDir ? resolve(options.exchangeDir) : DEFAULT_ROOT;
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

  // Load existing status
  let status = {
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
      if (raw) status = { ...status, ...JSON.parse(raw) };
    } catch {
      // Use defaults if unreadable
    }
  }

  // Load processed command IDs
  const processed = new Set();
  if (existsSync(ledgerFile)) {
    try {
      const lines = readFileSync(ledgerFile, "utf8").split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) processed.add(trimmed);
      }
    } catch {
      // Use empty if unreadable
    }
  }

  const results = [];
  const entries = readdirSync(commandsDir).sort();

  for (const entry of entries) {
    if (entry.startsWith(".") || entry.startsWith("tmp") || !entry.endsWith(".json")) {
      continue;
    }
    const fullPath = join(commandsDir, entry);
    let cmd;
    try {
      const content = readFileSync(fullPath, "utf8");
      cmd = JSON.parse(content);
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
      const dup = {
        schemaVersion: "1.0.0",
        id: cid,
        commandId: cid,
        meterId: cmd.meterId ?? "SIM-0001",
        completedAt,
        status: "duplicate",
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
      const rejected = {
        schemaVersion: "1.0.0",
        id: cid,
        commandId: cid,
        meterId: cmd.meterId ?? "unknown",
        completedAt,
        status: "rejected",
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
      const expired = {
        schemaVersion: "1.0.0",
        id: cid,
        commandId: cid,
        meterId: cmd.meterId,
        completedAt,
        status: "rejected",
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
      const applied = {
        schemaVersion: "1.0.0",
        id: cid,
        commandId: cid,
        meterId: cmd.meterId,
        completedAt,
        status: "applied",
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
      let rejectCode = null;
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
        status.relayState = "deenergized";
        const rejected = {
          schemaVersion: "1.0.0",
          id: cid,
          commandId: cid,
          meterId: cmd.meterId,
          completedAt,
          status: "rejected",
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
        const applied = {
          schemaVersion: "1.0.0",
          id: cid,
          commandId: cid,
          meterId: cmd.meterId,
          completedAt,
          status: "applied",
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
      const invalid = {
        schemaVersion: "1.0.0",
        id: cid,
        commandId: cid,
        meterId: cmd.meterId,
        completedAt,
        status: "rejected",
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

  // Update status file
  writeFileSync(statusFile, JSON.stringify(status, null, 2), "utf8");
  return { results, status };
}

function atomicWriteResponse(responsesDir, commandId, cmd, data) {
  const envelope = {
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
  // The standalone Node emulator is strictly non-authoritative and must never produce an HMAC signature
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

function recordLedger(ledgerFile, commandId) {
  writeFileSync(ledgerFile, `${commandId}\n`, { flag: "a", encoding: "utf8" });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const exchangeDirArgIndex = process.argv.indexOf("--exchange-dir");
  const exchangeDir =
    exchangeDirArgIndex !== -1 && process.argv[exchangeDirArgIndex + 1]
      ? process.argv[exchangeDirArgIndex + 1]
      : undefined;
  const result = runRelayConsumer({ exchangeDir });
  console.log(`Simulink Relay Consumer processed ${result.results.length} commands.`);
  for (const r of result.results) {
    console.log(
      ` - [${r.status.toUpperCase()}] ${r.commandId}: ${r.code} (${r.relayState}) - ${r.message}`,
    );
  }
}
