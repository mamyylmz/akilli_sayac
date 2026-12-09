import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  relayAcknowledgementEnvelopeSchema,
  type CommandResult,
  type ControlCommand,
} from "@akilli-sayac/contracts";
import { relayAckHmacKeyFromHex, verifyRelayAcknowledgement } from "@akilli-sayac/security";
import { resolveWorkspaceRoot } from "./config.js";
import type { MeterDatabase } from "./database.js";
import { processSimulinkRelayCommands } from "./simulink-relay.js";

export interface SimulatorAdapterResult {
  status: "pending" | "applied" | "rejected" | "duplicate";
  code: CommandResult["code"];
  relayState: "energized" | "deenergized" | "unknown";
  message: string;
}

export interface SimulatorAdapter {
  applyRelayCommand(command: ControlCommand): Promise<SimulatorAdapterResult>;
  syncCommand?(commandId: string, database: MeterDatabase, syncTime?: Date): boolean;
  syncResponses?(database: MeterDatabase): number;
}

/**
 * Local-only placeholder. It never calls MATLAB, hardware, a network, or a third party.
 */
export class LocalSimulatorAdapter implements SimulatorAdapter {
  async applyRelayCommand(command: ControlCommand): Promise<SimulatorAdapterResult> {
    return Promise.resolve({
      status: "pending",
      code: "QUEUED_FOR_SIMULINK",
      relayState: "unknown",
      message: `Command ${command.commandId} is pending Simulink acknowledgement; no relay was operated`,
    });
  }
}

export interface FileRelayAdapterOptions {
  exchangeDirectory?: string;
  autoProcess?: boolean;
  ackHmacKey?: Buffer | undefined;
}

/**
 * File-based local Simulink relay adapter complying with docs/SIMULINK_RELAY_PROTOCOL.md.
 * Exchanges commands via komutlar/ and responses via yanitlar/ using atomic file writes.
 * Requires cryptographic HMAC verification for authoritative acknowledgement before applying.
 */
export class FileRelaySimulatorAdapter implements SimulatorAdapter {
  readonly exchangeDir: string;
  readonly commandsDir: string;
  readonly responsesDir: string;
  readonly autoProcess: boolean;
  readonly ackHmacKey: Buffer | undefined;
  #syncInFlight = false;

  constructor(options: FileRelayAdapterOptions = {}) {
    this.exchangeDir = options.exchangeDirectory
      ? resolve(options.exchangeDirectory)
      : resolve(resolveWorkspaceRoot(), "simulink/role_komutlari");
    this.commandsDir = join(this.exchangeDir, "komutlar");
    this.responsesDir = join(this.exchangeDir, "yanitlar");
    this.autoProcess = options.autoProcess ?? false;

    if (options.ackHmacKey) {
      this.ackHmacKey = options.ackHmacKey;
    } else if (process.env.AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX) {
      try {
        this.ackHmacKey = relayAckHmacKeyFromHex(process.env.AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX);
      } catch {
        this.ackHmacKey = undefined;
      }
    } else {
      this.ackHmacKey = undefined;
    }

    mkdirSync(this.commandsDir, { recursive: true });
    mkdirSync(this.responsesDir, { recursive: true });
  }

  async applyRelayCommand(command: ControlCommand): Promise<SimulatorAdapterResult> {
    const tempPath = join(
      this.commandsDir,
      `.tmp.${command.commandId}.${Date.now()}.${Math.random().toString(36).slice(2)}.json`,
    );
    const finalPath = join(this.commandsDir, `${command.commandId}.json`);

    writeFileSync(tempPath, JSON.stringify(command, null, 2), "utf8");
    renameSync(tempPath, finalPath);

    if (this.autoProcess) {
      processSimulinkRelayCommands({
        exchangeDir: this.exchangeDir,
      });
    }

    return Promise.resolve({
      status: "pending",
      code: "QUEUED_FOR_SIMULINK",
      relayState: "unknown",
      message: `Command ${command.commandId} queued for Simulink consumption in ${this.commandsDir}`,
    });
  }

  syncCommand(commandId: string, database: MeterDatabase, syncTime: Date = new Date()): boolean {
    const responsePath = join(this.responsesDir, `${commandId}.json`);
    if (!existsSync(responsePath)) return false;

    let raw: Record<string, unknown>;
    try {
      const content = readFileSync(responsePath, "utf8");
      raw = JSON.parse(content) as Record<string, unknown>;
    } catch {
      return false;
    }

    // 3. Command exists
    const existing = database.getControlCommand(commandId);
    if (!existing) return false;

    // 4 & 11. Command is still pending / has not previously been completed
    if (
      existing.status !== "pending" ||
      existing.protocol_status === "applied" ||
      existing.protocol_status === "rejected"
    ) {
      return false;
    }

    // 12. Must have authoritative model acknowledgement key configured
    if (!this.ackHmacKey || this.ackHmacKey.byteLength < 32) {
      return false;
    }

    // Extract envelope and signature
    const envelopeRaw =
      typeof raw.envelope === "object" && raw.envelope !== null ? raw.envelope : undefined;
    const signatureBase64 =
      typeof raw.signatureBase64 === "string"
        ? raw.signatureBase64
        : typeof raw.signature === "string"
          ? raw.signature
          : undefined;

    if (!envelopeRaw || !signatureBase64) {
      return false;
    }

    // 1. Acknowledgement schema is valid
    const parseResult = relayAcknowledgementEnvelopeSchema.safeParse(envelopeRaw);
    if (!parseResult.success) {
      return false;
    }
    const ack = parseResult.data;

    // 2. HMAC/signature is valid
    if (!verifyRelayAcknowledgement(ack, signatureBase64, this.ackHmacKey)) {
      return false;
    }

    // 5. Acknowledgement command ID matches file and existing command exactly
    if (ack.commandId !== commandId || ack.commandId !== existing.command_id) {
      return false;
    }

    // 6. Meter ID matches exactly
    if (ack.meterId !== existing.meter_id) {
      return false;
    }

    // 6b. Actor ID matches original command actor exactly
    if (ack.actorId !== existing.actor_id) {
      return false;
    }

    // 7. Requested state matches original command
    if (ack.requestedRelayState !== existing.requested_state) {
      return false;
    }

    // 7b. Expiry timestamp matches original command expires_at exactly
    if (ack.expiresAt !== existing.expires_at) {
      return false;
    }

    // 9. Temporal validation matrix:
    // command.createdAt <= acknowledgement.acknowledgedAt <= command.expiresAt
    // AND backendSyncTime < command.expiresAt
    const createdTime = Date.parse(existing.created_at);
    if (!Number.isFinite(createdTime)) {
      return false;
    }

    const expiresTime = Date.parse(existing.expires_at);
    if (!Number.isFinite(expiresTime)) {
      return false;
    }

    const syncTimestamp = syncTime.getTime();
    if (!Number.isFinite(syncTimestamp) || syncTimestamp >= expiresTime) {
      return false;
    }

    const ackTime = Date.parse(ack.acknowledgedAt);
    if (!Number.isFinite(ackTime) || ackTime < createdTime || ackTime > expiresTime) {
      return false;
    }

    // 10. Acknowledgement status is terminal
    if (ack.status !== "applied" && ack.status !== "rejected") {
      return false;
    }

    // 8. Resulting state is valid
    if (ack.status === "applied") {
      if (ack.code !== "APPLIED") return false;
      if (ack.resultingRelayState !== existing.requested_state) return false;
      if (ack.resultingRelayState !== "energized" && ack.resultingRelayState !== "deenergized") {
        return false;
      }

      return database.updateCommandResult({
        commandId: existing.command_id,
        completedAt: ack.acknowledgedAt,
        status: "applied",
        code: "APPLIED",
        relayState: ack.resultingRelayState,
        message: ack.message,
      });
    }

    if (ack.status === "rejected") {
      if (ack.code === "APPLIED") return false;
      const safeRelayState =
        ack.resultingRelayState === "energized" || ack.resultingRelayState === "deenergized"
          ? ack.resultingRelayState
          : "deenergized";

      return database.updateCommandResult({
        commandId: existing.command_id,
        completedAt: ack.acknowledgedAt,
        status: "rejected",
        code: ack.code,
        relayState: safeRelayState,
        message: ack.message,
      });
    }

    return false;
  }

  syncResponses(database: MeterDatabase): number {
    if (this.#syncInFlight) return 0;
    if (!this.ackHmacKey || this.ackHmacKey.byteLength < 32) return 0;
    if (!existsSync(this.responsesDir)) return 0;
    this.#syncInFlight = true;
    try {
      const entries = readdirSync(this.responsesDir);
      let count = 0;
      for (const entry of entries) {
        if (entry.startsWith(".") || entry.startsWith("tmp") || !entry.endsWith(".json")) continue;
        const cid = entry.slice(0, -5);
        if (this.syncCommand(cid, database)) {
          count += 1;
        }
      }
      return count;
    } finally {
      this.#syncInFlight = false;
    }
  }
}
