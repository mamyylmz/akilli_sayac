import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ControlCommand, RelayAcknowledgementEnvelope } from "@akilli-sayac/contracts";
import { LocalTokenAuth, signRelayAcknowledgement } from "@akilli-sayac/security";
import { buildApp } from "./app.js";
import { MeterDatabase } from "./database.js";
import { loadSimulinkImportPackage } from "./simulink-import.js";
import { processSimulinkRelayCommands } from "./simulink-relay.js";
import { FileRelaySimulatorAdapter } from "./simulator-adapter.js";

const viewerToken = "viewer-token-test-12345";
const operatorToken = "operator-token-test-1234";
const adminToken = "admin-token-test-123456";
const viewerHeaders = {
  authorization: `Bearer ${viewerToken}`,
  "content-type": "application/json",
};
const operatorHeaders = {
  authorization: `Bearer ${operatorToken}`,
  "content-type": "application/json",
};
const adminHeaders = {
  authorization: `Bearer ${adminToken}`,
  "content-type": "application/json",
};

const defaultTestAckKey = Buffer.alloc(32, 0x5a);

const tempDirs: string[] = [];
const openApps: Array<{ close(): Promise<void> }> = [];
const openDatabases: MeterDatabase[] = [];

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
  for (const db of openDatabases.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  }
});

function createTestEnvironment(
  options: {
    ackHmacKey?: Buffer | undefined;
    autoProcess?: boolean | undefined;
    relaySyncIntervalMs?: number | undefined;
  } = {},
) {
  const exchangeDir = mkdtempSync(join(tmpdir(), "relay-e2e-"));
  tempDirs.push(exchangeDir);

  const database = new MeterDatabase(":memory:");
  openDatabases.push(database);

  const auth = new LocalTokenAuth([
    { actorId: "viewer-1", role: "viewer", token: viewerToken },
    { actorId: "operator-1", role: "operator", token: operatorToken },
    { actorId: "admin-1", role: "admin", token: adminToken },
  ]);

  const ackHmacKey = options.ackHmacKey ?? defaultTestAckKey;

  const adapter = new FileRelaySimulatorAdapter({
    exchangeDirectory: exchangeDir,
    autoProcess: options.autoProcess ?? false,
    ackHmacKey,
  });

  const app = buildApp({
    database,
    auth,
    simulatorAdapter: adapter,
    expectedMeterId: "SIM-0001",
    ...(options.relaySyncIntervalMs !== undefined
      ? { relaySyncIntervalMs: options.relaySyncIntervalMs }
      : {}),
  });
  openApps.push(app);

  return { app, database, adapter, exchangeDir, ackHmacKey };
}

function makeCommand(
  requestedRelayState: "energized" | "deenergized",
  overrides: Partial<ControlCommand> = {},
): ControlCommand {
  const cid = randomUUID();
  const now = Date.now();
  return {
    schemaVersion: "1.0.0",
    id: cid,
    commandId: cid,
    meterId: "SIM-0001",
    actorId: "operator-1",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    requestedRelayState,
    reason: "Relay E2E verification test",
    ...overrides,
  };
}

function writeAuthoritativeResponse(
  exchangeDir: string,
  command: ControlCommand,
  options: {
    resultingRelayState: "energized" | "deenergized";
    status?: "applied" | "rejected";
    code?: RelayAcknowledgementEnvelope["code"];
    message?: string;
    ackHmacKey: Buffer;
    acknowledgedAt?: string;
    expiresAt?: string;
    actorId?: string;
    meterId?: string;
    commandId?: string;
    tamperSignature?: boolean;
  },
): void {
  const env: RelayAcknowledgementEnvelope = {
    schemaVersion: "1.0.0",
    commandId: options.commandId ?? command.commandId,
    meterId: options.meterId ?? command.meterId,
    actorId: options.actorId ?? command.actorId,
    requestedRelayState: command.requestedRelayState,
    resultingRelayState: options.resultingRelayState,
    status: options.status ?? "applied",
    code: options.code ?? "APPLIED",
    acknowledgedAt: options.acknowledgedAt ?? new Date().toISOString(),
    expiresAt: options.expiresAt ?? command.expiresAt,
    message: options.message ?? "Authoritative model response",
  };
  const validSig = signRelayAcknowledgement(env, options.ackHmacKey);
  const signatureBase64 = options.tamperSignature ? "invalid_sig==" : validSig;
  const payload = {
    ...env,
    relayState: options.resultingRelayState,
    envelope: env,
    algorithm: "HMAC-SHA256",
    signatureBase64,
  };
  writeFileSync(
    join(exchangeDir, "yanitlar", `${command.commandId}.json`),
    JSON.stringify(payload, null, 2),
    "utf8",
  );
}

describe("Section 9: Complete Relay End-to-End Flow", () => {
  it("A. executes authorized deenergize command: pending -> consumer -> applied -> relay changed", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();

    // Initial state: meter is energized and grid available
    database.setMeterState("SIM-0001", {
      relayState: "energized",
      gridState: "available",
      overloadActive: false,
    });
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("energized");

    // 1. Submit deenergize command via API
    const cmd = makeCommand("deenergized");
    const postResponse = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    expect(postResponse.statusCode).toBe(202);
    expect(postResponse.json()).toMatchObject({
      outcome: "pending",
      code: "QUEUED_FOR_SIMULINK",
      relayState: "unknown",
    });

    // 2. Verify command file exists in exchange dir
    const commandFile = join(exchangeDir, "komutlar", `${cmd.commandId}.json`);
    expect(existsSync(commandFile)).toBe(true);

    // 3. Node emulator processes file non-authoritatively
    const runResult = processSimulinkRelayCommands({ exchangeDir });
    expect(runResult.processedCount).toBe(1);
    expect(runResult.status.relayState).toBe("deenergized");

    // 4. Model emits authoritative HMAC-signed acknowledgement
    writeAuthoritativeResponse(exchangeDir, cmd, {
      resultingRelayState: "deenergized",
      ackHmacKey,
    });
    const responseFile = join(exchangeDir, "yanitlar", `${cmd.commandId}.json`);
    expect(existsSync(responseFile)).toBe(true);
    const responseData = JSON.parse(readFileSync(responseFile, "utf8")) as Record<string, unknown>;
    expect(responseData).toMatchObject({
      status: "applied",
      code: "APPLIED",
      relayState: "deenergized",
      algorithm: "HMAC-SHA256",
    });
    expect(typeof responseData.signatureBase64).toBe("string");

    // 5. Independent sync processes signed ACK and GET queries resulting status
    expect(adapter.syncResponses(database)).toBe(1);
    const getResponse = await app.inject({
      method: "GET",
      url: `/api/v1/control-commands/${cmd.commandId}`,
      headers: operatorHeaders,
    });

    expect(getResponse.statusCode).toBe(200);
    expect(getResponse.json()).toMatchObject({
      command_id: cmd.commandId,
      protocol_status: "applied",
      code: "APPLIED",
      relay_state: "deenergized",
    });

    // 6. Prove model relay state actually changed in DB
    const finalMeterStatus = database.getMeterStatus("SIM-0001");
    expect(finalMeterStatus?.relayState).toBe("deenergized");

    // 7. Audit transition recorded
    const audits = database.listAudit(50);
    expect(audits.some((a) => a.action === "relay.command.simulink_applied")).toBe(true);
  });

  it("B. executes authorized safe reconnect command when conditions are clear", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();

    // Start with deenergized meter, grid available, and clear model status
    database.setMeterState("SIM-0001", {
      relayState: "deenergized",
      gridState: "available",
      overloadActive: false,
    });
    writeFileSync(
      join(exchangeDir, "role_durumu.json"),
      JSON.stringify({
        relayState: "deenergized",
        gridState: "available",
        overloadActive: false,
        voltageV: 230,
        estimatedLoadW: 150,
        cooldownRemainingS: 0,
      }),
      "utf8",
    );
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("deenergized");

    // 1. Submit reconnect command
    const reconnectCmd = makeCommand("energized");
    const postResponse = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: reconnectCmd,
    });

    expect(postResponse.statusCode).toBe(202);
    expect(postResponse.json()).toMatchObject({
      outcome: "pending",
      code: "QUEUED_FOR_SIMULINK",
    });

    // 2. Node emulator processes file non-authoritatively
    const runResult = processSimulinkRelayCommands({ exchangeDir });
    expect(runResult.processedCount).toBe(1);
    expect(runResult.status.relayState).toBe("energized");

    // Model emits authoritative HMAC-signed acknowledgement
    writeAuthoritativeResponse(exchangeDir, reconnectCmd, {
      resultingRelayState: "energized",
      ackHmacKey,
    });

    // 3. Independent sync processes ACK and API reflects read-only status
    expect(adapter.syncResponses(database)).toBe(1);
    const getResponse = await app.inject({
      method: "GET",
      url: `/api/v1/control-commands/${reconnectCmd.commandId}`,
      headers: operatorHeaders,
    });

    expect(getResponse.statusCode).toBe(200);
    expect(getResponse.json()).toMatchObject({
      command_id: reconnectCmd.commandId,
      protocol_status: "applied",
      code: "APPLIED",
      relay_state: "energized",
    });

    // 4. Prove model relay state changed to energized
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("energized");
  });

  it("C. reconnect rejected because safety conditions fail; relay remains in safe state", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();

    // Meter is deenergized, software policy sees normal grid, but model has high estimated load
    database.setMeterState("SIM-0001", {
      relayState: "deenergized",
      gridState: "available",
      overloadActive: false,
    });

    // Model condition: estimated load is 4200 W (exceeds P_geri = 3800 W limit)
    writeFileSync(
      join(exchangeDir, "role_durumu.json"),
      JSON.stringify({
        relayState: "deenergized",
        gridState: "available",
        overloadActive: false,
        voltageV: 230,
        estimatedLoadW: 4200, // Safety condition violation!
        cooldownRemainingS: 0,
      }),
      "utf8",
    );

    // 1. Submit reconnect command
    const reconnectCmd = makeCommand("energized");
    const postResponse = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: reconnectCmd,
    });
    expect(postResponse.statusCode).toBe(202);

    // 2. Node emulator processes file
    const runResult = processSimulinkRelayCommands({ exchangeDir });
    expect(runResult.processedCount).toBe(1);
    expect(runResult.results[0]?.outcome).toBe("rejected");
    expect(runResult.results[0]?.code).toBe("OVERLOAD_ACTIVE");

    // Model emits authoritative HMAC-signed rejection
    writeAuthoritativeResponse(exchangeDir, reconnectCmd, {
      resultingRelayState: "deenergized",
      status: "rejected",
      code: "OVERLOAD_ACTIVE",
      message: "Yeniden bağlanma reddedildi: Aşırı güç koruması devrede",
      ackHmacKey,
    });

    // 3. Independent sync processes rejection and API reflects read-only outcome
    expect(adapter.syncResponses(database)).toBe(1);
    const getResponse = await app.inject({
      method: "GET",
      url: `/api/v1/control-commands/${reconnectCmd.commandId}`,
      headers: operatorHeaders,
    });

    expect(getResponse.statusCode).toBe(200);
    expect(getResponse.json()).toMatchObject({
      command_id: reconnectCmd.commandId,
      protocol_status: "rejected",
      code: "OVERLOAD_ACTIVE",
      relay_state: "deenergized",
    });

    // 4. Prove relay REMAINED in safe state
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("deenergized");

    // 5. Audit records rejection
    const audits = database.listAudit(50);
    expect(audits.some((a) => a.action === "relay.command.simulink_rejected")).toBe(true);
  });

  it("D. expired command is rejected and does not alter relay state", async () => {
    const { app, database } = createTestEnvironment();
    database.ensureMeter("SIM-0001");
    const initialRelay = database.getMeterStatus("SIM-0001")?.relayState;

    const expiredCmd = makeCommand("deenergized", {
      createdAt: new Date(Date.now() - 120_000).toISOString(),
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: expiredCmd,
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      outcome: "rejected",
      code: "EXPIRED_COMMAND",
    });

    // Relay state unchanged
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe(initialRelay);
  });

  it("E. duplicate command is rejected and does not operate relay twice", async () => {
    const { app, database, exchangeDir } = createTestEnvironment();
    database.ensureMeter("SIM-0001");

    const cmd = makeCommand("deenergized");

    // First submission
    const first = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });
    expect(first.statusCode).toBe(202);

    // Second submission with exact same commandId
    const second = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({
      outcome: "duplicate",
      code: "DUPLICATE_COMMAND",
    });

    // Run Simulink consumer on first
    processSimulinkRelayCommands({ exchangeDir });

    // Third submission after completion
    const third = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });
    expect(third.statusCode).toBe(200);
    expect(third.json()).toMatchObject({
      outcome: "duplicate",
      code: "DUPLICATE_COMMAND",
    });
  });

  it("F. malformed or wrong-meter command does not alter relay state", async () => {
    const { app, database, exchangeDir } = createTestEnvironment();
    database.ensureMeter("SIM-0001");
    const initialRelay = database.getMeterStatus("SIM-0001")?.relayState;

    // 1. Wrong meter
    const wrongMeterCmd = makeCommand("deenergized", {
      meterId: "SIM-9999",
    });
    const wrongResponse = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: wrongMeterCmd,
    });
    expect(wrongResponse.statusCode).toBe(400);
    expect(wrongResponse.json()).toMatchObject({
      error: "METER_MISMATCH",
    });
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe(initialRelay);

    // 2. Corrupt/malformed JSON in commands directory
    const corruptFile = join(exchangeDir, "komutlar", "corrupt-command.json");
    writeFileSync(corruptFile, "{not-valid-json-at-all", "utf8");

    // Consumer should safely skip corrupt file without throwing or changing relay
    const runResult = processSimulinkRelayCommands({ exchangeDir });
    expect(runResult.status.relayState).toBe("energized");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe(initialRelay);
  });

  it("G. conflicting in-flight command is rejected while first is pending", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", {
      relayState: "energized",
      gridState: "available",
      overloadActive: false,
    });

    // 1. Submit first command (deenergize) - adapter queues it as pending
    const cmd1 = makeCommand("deenergized");
    const res1 = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd1,
    });
    expect(res1.statusCode).toBe(202);
    expect(res1.json()).toMatchObject({
      outcome: "pending",
      code: "QUEUED_FOR_SIMULINK",
    });

    // 2. Submit second conflicting command (energize) while first is still pending
    const cmd2 = makeCommand("energized");
    const res2 = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd2,
    });
    expect(res2.statusCode).toBe(409);
    expect(res2.json()).toMatchObject({
      outcome: "rejected",
      code: "CONFLICTING_COMMAND",
    });

    // 3. Process first command to completion with authoritative signature
    processSimulinkRelayCommands({ exchangeDir });
    writeAuthoritativeResponse(exchangeDir, cmd1, {
      resultingRelayState: "deenergized",
      ackHmacKey,
    });

    // Independent sync processes ACK and status query reflects applied state
    expect(adapter.syncResponses(database)).toBe(1);
    const syncRes = await app.inject({
      method: "GET",
      url: `/api/v1/control-commands/${cmd1.commandId}`,
      headers: operatorHeaders,
    });
    expect(syncRes.statusCode).toBe(200);
    expect(syncRes.json()).toMatchObject({
      protocol_status: "applied",
    });

    // 4. Now submitting energize command succeeds because first command is completed
    const cmd3 = makeCommand("energized");
    const res3 = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd3,
    });
    expect(res3.statusCode).toBe(202);
    expect(res3.json()).toMatchObject({
      outcome: "pending",
    });
  });
});

describe("CQA-001 Required Regression Suite: R1-R11 Authoritative Acknowledgement Enforcement", () => {
  it("R1 — forged response without valid authentication keeps command pending", async () => {
    const { app, database, adapter, exchangeDir } = createTestEnvironment();
    database.setMeterState("SIM-0001", { relayState: "energized" });

    const cmd = makeCommand("deenergized");
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    // Forged response: valid JSON, matching fields, but no valid signature
    const forgedPath = join(exchangeDir, "yanitlar", `${cmd.commandId}.json`);
    writeFileSync(
      forgedPath,
      JSON.stringify({
        schemaVersion: "1.0.0",
        commandId: cmd.commandId,
        meterId: "SIM-0001",
        completedAt: new Date().toISOString(),
        status: "applied",
        outcome: "applied",
        relayState: "deenergized",
        code: "APPLIED",
        message: "Forged acknowledgement without HMAC",
        envelope: {
          schemaVersion: "1.0.0",
          commandId: cmd.commandId,
          meterId: "SIM-0001",
          actorId: cmd.actorId,
          requestedRelayState: "deenergized",
          resultingRelayState: "deenergized",
          status: "applied",
          code: "APPLIED",
          acknowledgedAt: new Date().toISOString(),
          expiresAt: cmd.expiresAt,
          message: "Forged acknowledgement",
        },
        algorithm: "HMAC-SHA256",
        signatureBase64: "invalid-forged-signature-base64-padding-here==",
      }),
      "utf8",
    );

    // Sync should reject the forged response
    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(false);

    // Command must stay pending
    const status = database.commandStatus(cmd.commandId);
    expect(status?.protocol_status).toBe("pending");

    // Meter relay state must NOT be applied
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("energized");
  });

  it("R2 — valid-looking Node emulator response cannot transition command to authoritative applied in production configuration", async () => {
    const productionAuthKey = Buffer.from("99".repeat(32), "hex");
    const { app, database, adapter, exchangeDir } = createTestEnvironment({
      ackHmacKey: productionAuthKey,
    });
    database.setMeterState("SIM-0001", { relayState: "energized" });

    const cmd = makeCommand("deenergized");
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    // Run Node emulator without the production authority key
    const emulatorResult = processSimulinkRelayCommands({ exchangeDir });
    expect(emulatorResult.processedCount).toBe(1);

    // Attempt to sync in production configuration
    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(false);

    // Command must NOT become applied
    const status = database.commandStatus(cmd.commandId);
    expect(status?.protocol_status).toBe("pending");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("energized");
  });

  it("R3 — wrong command ID is rejected and original command remains pending", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();

    const cmdA = makeCommand("deenergized");
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmdA,
    });

    const otherCommandId = randomUUID();
    const env: RelayAcknowledgementEnvelope = {
      schemaVersion: "1.0.0",
      commandId: otherCommandId, // Mismatched command ID!
      meterId: "SIM-0001",
      actorId: cmdA.actorId,
      requestedRelayState: "deenergized",
      resultingRelayState: "deenergized",
      status: "applied",
      code: "APPLIED",
      acknowledgedAt: new Date().toISOString(),
      expiresAt: cmdA.expiresAt,
      message: "Mismatch command ID",
    };
    const sig = signRelayAcknowledgement(env, ackHmacKey);

    // Placed in yanitlar/cmdA.json but payload has otherCommandId
    writeFileSync(
      join(exchangeDir, "yanitlar", `${cmdA.commandId}.json`),
      JSON.stringify({
        ...env,
        envelope: env,
        algorithm: "HMAC-SHA256",
        signatureBase64: sig,
      }),
      "utf8",
    );

    const synced = adapter.syncCommand(cmdA.commandId, database);
    expect(synced).toBe(false);
    expect(database.commandStatus(cmdA.commandId)?.protocol_status).toBe("pending");
  });

  it("R4 — wrong meter cannot apply", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();

    const cmd = makeCommand("deenergized");
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    const env: RelayAcknowledgementEnvelope = {
      schemaVersion: "1.0.0",
      commandId: cmd.commandId,
      meterId: "SIM-9999", // Wrong meter!
      actorId: cmd.actorId,
      requestedRelayState: "deenergized",
      resultingRelayState: "deenergized",
      status: "applied",
      code: "APPLIED",
      acknowledgedAt: new Date().toISOString(),
      expiresAt: cmd.expiresAt,
      message: "Wrong meter",
    };
    const sig = signRelayAcknowledgement(env, ackHmacKey);

    writeFileSync(
      join(exchangeDir, "yanitlar", `${cmd.commandId}.json`),
      JSON.stringify({
        ...env,
        envelope: env,
        algorithm: "HMAC-SHA256",
        signatureBase64: sig,
      }),
      "utf8",
    );

    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(false);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");
  });

  it("R5 — requested-state mismatch cannot apply", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();

    // Original command: deenergized
    const cmd = makeCommand("deenergized");
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    // Acknowledgement claims it processed: energized
    const env: RelayAcknowledgementEnvelope = {
      schemaVersion: "1.0.0",
      commandId: cmd.commandId,
      meterId: "SIM-0001",
      actorId: cmd.actorId,
      requestedRelayState: "energized", // Mismatch!
      resultingRelayState: "energized",
      status: "applied",
      code: "APPLIED",
      acknowledgedAt: new Date().toISOString(),
      expiresAt: cmd.expiresAt,
      message: "Requested state mismatch",
    };
    const sig = signRelayAcknowledgement(env, ackHmacKey);

    writeFileSync(
      join(exchangeDir, "yanitlar", `${cmd.commandId}.json`),
      JSON.stringify({
        ...env,
        envelope: env,
        algorithm: "HMAC-SHA256",
        signatureBase64: sig,
      }),
      "utf8",
    );

    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(false);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");
  });

  it("R6 — expired/stale acknowledgement cannot apply", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();

    const cmd = makeCommand("deenergized");
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");

    // Acknowledgement acknowledged after expiry
    const env: RelayAcknowledgementEnvelope = {
      schemaVersion: "1.0.0",
      commandId: cmd.commandId,
      meterId: "SIM-0001",
      actorId: cmd.actorId,
      requestedRelayState: "deenergized",
      resultingRelayState: "deenergized",
      status: "applied",
      code: "APPLIED",
      acknowledgedAt: new Date(Date.parse(cmd.expiresAt) + 10_000).toISOString(), // Completed after expiry!
      expiresAt: cmd.expiresAt,
      message: "Acknowledged after expiry",
    };
    const sig = signRelayAcknowledgement(env, ackHmacKey);

    writeFileSync(
      join(exchangeDir, "yanitlar", `${cmd.commandId}.json`),
      JSON.stringify({
        ...env,
        envelope: env,
        algorithm: "HMAC-SHA256",
        signatureBase64: sig,
      }),
      "utf8",
    );

    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(false);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");
  });

  it("R7 — tampered resulting relay state invalidates HMAC and cannot apply", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();

    const cmd = makeCommand("deenergized");
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    const env: RelayAcknowledgementEnvelope = {
      schemaVersion: "1.0.0",
      commandId: cmd.commandId,
      meterId: "SIM-0001",
      actorId: cmd.actorId,
      requestedRelayState: "deenergized",
      resultingRelayState: "deenergized",
      status: "applied",
      code: "APPLIED",
      acknowledgedAt: new Date().toISOString(),
      expiresAt: cmd.expiresAt,
      message: "Original valid",
    };
    const validSig = signRelayAcknowledgement(env, ackHmacKey);

    // Tamper with resultingRelayState without updating signature
    const tamperedEnv = { ...env, resultingRelayState: "energized" as const };

    writeFileSync(
      join(exchangeDir, "yanitlar", `${cmd.commandId}.json`),
      JSON.stringify({
        ...tamperedEnv,
        envelope: tamperedEnv,
        algorithm: "HMAC-SHA256",
        signatureBase64: validSig,
      }),
      "utf8",
    );

    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(false);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");
  });

  it("R8 — model rejection transitions command terminal to rejected and relay remains safe", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", {
      relayState: "deenergized",
      gridState: "available",
      overloadActive: false,
    });

    const cmd = makeCommand("energized");
    const postRes = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });
    expect(postRes.statusCode).toBe(202);

    const env: RelayAcknowledgementEnvelope = {
      schemaVersion: "1.0.0",
      commandId: cmd.commandId,
      meterId: "SIM-0001",
      actorId: cmd.actorId,
      requestedRelayState: "energized",
      resultingRelayState: "deenergized", // Safe state
      status: "rejected",
      code: "GRID_UNAVAILABLE",
      acknowledgedAt: new Date().toISOString(),
      expiresAt: cmd.expiresAt,
      message: "Grid unavailable in model",
    };
    const sig = signRelayAcknowledgement(env, ackHmacKey);

    writeFileSync(
      join(exchangeDir, "yanitlar", `${cmd.commandId}.json`),
      JSON.stringify({
        ...env,
        envelope: env,
        algorithm: "HMAC-SHA256",
        signatureBase64: sig,
      }),
      "utf8",
    );

    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(true);

    const status = database.commandStatus(cmd.commandId);
    expect(status?.protocol_status).toBe("rejected");
    expect(status?.code).toBe("GRID_UNAVAILABLE");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("deenergized");
  });

  it("R9 — valid authoritative acknowledgement transitions pending -> applied and updates persisted relay state", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", { relayState: "energized" });

    const cmd = makeCommand("deenergized");
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    writeAuthoritativeResponse(exchangeDir, cmd, {
      resultingRelayState: "deenergized",
      ackHmacKey,
    });

    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(true);

    const status = database.commandStatus(cmd.commandId);
    expect(status?.protocol_status).toBe("applied");
    expect(status?.code).toBe("APPLIED");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("deenergized");
  });

  it("R10 — replayed acknowledgement is idempotent and does not operate or complete twice", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", { relayState: "energized" });

    const cmd = makeCommand("deenergized");
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    writeAuthoritativeResponse(exchangeDir, cmd, {
      resultingRelayState: "deenergized",
      ackHmacKey,
    });

    // First consumption
    const firstSync = adapter.syncCommand(cmd.commandId, database);
    expect(firstSync).toBe(true);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("applied");

    // Second consumption (replay)
    const secondSync = adapter.syncCommand(cmd.commandId, database);
    expect(secondSync).toBe(false);

    // Relay state unchanged and audit event count not duplicated
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("deenergized");
    const audits = database
      .listAudit(50)
      .filter((a) => a.action === "relay.command.simulink_applied");
    expect(audits.length).toBe(1);
  });

  it("R11 — CSV import does not alter pending command lifecycle", async () => {
    const { app, database } = createTestEnvironment();
    database.setMeterState("SIM-0001", { relayState: "energized" });

    // 1. Submit a command that remains pending
    const cmd = makeCommand("deenergized");
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");

    // 2. Perform a CSV measurement and event package import into database
    const fixtureDir = mkdtempSync(join(tmpdir(), "relay-r11-"));
    tempDirs.push(fixtureDir);
    const measurementCsv =
      "sayac_id,run_id,zaman,dakika,tarife_dilimi,gecerli,v_rms_V,i_rms_A,p_W,q_var,s_VA,cos_phi,e_aralik_kWh,e_toplam_kWh,e_t1_kWh,e_t2_kWh,e_t3_kWh,e_rend_kvarh,e_rkap_kvarh,role_komut,role,durum,asiri_guc_uyari,olay_sayisi,p_bat_W,soc,batarya_mod\n" +
      "SIM-0001,SIM-0001-20261124T000000-00000001,2026-11-24T00:00:00+03:00,0,1,1,230,1,230,0,230,1,0.003833,0.003833,0.003833,0,0,0,0,1,1,1,0,0,0,0.5,0\n";
    const eventCsv = "sayac_id,run_id,zaman,saat,olay_kodu,olay,durum,red_maske,red_nedeni\n";
    const olcumHash = createHash("sha256").update(measurementCsv).digest("hex");
    const olayHash = createHash("sha256").update(eventCsv).digest("hex");
    writeFileSync(join(fixtureDir, "ornek_r11_olcum_TEST.csv"), measurementCsv, "utf8");
    writeFileSync(join(fixtureDir, "ornek_r11_olaylar_TEST.csv"), eventCsv, "utf8");
    const meta = {
      sema_surumu: "1.0",
      run_id: "SIM-0001-20261124T000000-00000001",
      veri_turu: "test",
      kaynak: "Test",
      sayac_id: "SIM-0001",
      gun: "2026-11-24",
      saat_dilimi: "+03:00",
      aralik_dk: 1,
      satir_sayisi: 1,
      olay_sayisi: 0,
      dosyalar: {
        olcum: "ornek_r11_olcum_TEST.csv",
        olcum_sha256: olcumHash,
        olaylar: "ornek_r11_olaylar_TEST.csv",
        olaylar_sha256: olayHash,
      },
      sutunlar: [
        { ad: "sayac_id" },
        { ad: "run_id" },
        { ad: "zaman" },
        { ad: "dakika" },
        { ad: "tarife_dilimi" },
        { ad: "gecerli" },
        { ad: "v_rms_V" },
        { ad: "i_rms_A" },
        { ad: "p_W" },
        { ad: "q_var" },
        { ad: "s_VA" },
        { ad: "cos_phi" },
        { ad: "e_aralik_kWh" },
        { ad: "e_toplam_kWh" },
        { ad: "e_t1_kWh" },
        { ad: "e_t2_kWh" },
        { ad: "e_t3_kWh" },
        { ad: "e_rend_kvarh" },
        { ad: "e_rkap_kvarh" },
        { ad: "role_komut" },
        { ad: "role" },
        { ad: "durum" },
        { ad: "asiri_guc_uyari" },
        { ad: "olay_sayisi" },
        { ad: "p_bat_W" },
        { ad: "soc" },
        { ad: "batarya_mod" },
      ],
      kontroller: [{ kontrol: "test", gecti: true, deger: "ok" }],
      gunluk_toplam: {
        e_toplam_kWh: 0.003833,
        e_t1_kWh: 0.003833,
        e_t2_kWh: 0,
        e_t3_kWh: 0,
        e_rend_kvarh: 0,
        e_rkap_kvarh: 0,
      },
      ornek: { aciklama: "R11 test" },
    };
    writeFileSync(join(fixtureDir, "ornek_r11_meta_TEST.json"), JSON.stringify(meta), "utf8");
    const pkg = loadSimulinkImportPackage(fixtureDir, "ornek_r11_meta_TEST.json", "SIM-0001");
    database.ingestSimulinkPackage(pkg, "operator-1");

    // 3. Command must remain pending
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");
    expect(database.getControlCommand(cmd.commandId)?.status).toBe("pending");
  });

  it("R12 — signed actorId mismatch invalidates acknowledgement and command remains pending", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", { relayState: "energized" });

    const cmd = makeCommand("deenergized", { actorId: "operator-1" });
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    // Valid HMAC signature, but with mismatched actorId
    writeAuthoritativeResponse(exchangeDir, cmd, {
      resultingRelayState: "deenergized",
      actorId: "rogue-operator",
      ackHmacKey,
    });

    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(false);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("energized");
  });

  it("R13 — signed expiresAt mismatch invalidates acknowledgement and command remains pending", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", { relayState: "energized" });

    const cmd = makeCommand("deenergized");
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    // Valid HMAC signature, but with mismatched expiresAt
    const tamperedExpiry = new Date(Date.now() + 999_000).toISOString();
    writeAuthoritativeResponse(exchangeDir, cmd, {
      resultingRelayState: "deenergized",
      expiresAt: tamperedExpiry,
      ackHmacKey,
    });

    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(false);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("energized");
  });

  it("R14 — command expired at sync time is rejected even if acknowledgedAt was pre-expiry", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", { relayState: "energized" });

    const now = Date.now();
    const cmd = makeCommand("deenergized", {
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 2_000).toISOString(),
    });
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    // Acknowledgement was signed before command expired (now + 1s)
    writeAuthoritativeResponse(exchangeDir, cmd, {
      resultingRelayState: "deenergized",
      acknowledgedAt: new Date(now + 1_000).toISOString(),
      ackHmacKey,
    });

    // But syncCommand evaluates at now + 5s (after expiry)
    const synced = adapter.syncCommand(cmd.commandId, database, new Date(now + 5_000));
    expect(synced).toBe(false);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("energized");
  });

  it("R15 — autoProcess with Node emulator does not transition command to applied in production mode", async () => {
    const { app, database, adapter, exchangeDir } = createTestEnvironment({
      autoProcess: true,
    });
    database.setMeterState("SIM-0001", { relayState: "energized" });

    const cmd = makeCommand("deenergized");
    const postRes = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });
    expect(postRes.statusCode).toBe(202);

    // Because autoProcess is true, applyRelayCommand triggered the Node emulator.
    // The response file exists in yanitlar:
    const responseFile = join(exchangeDir, "yanitlar", `${cmd.commandId}.json`);
    expect(existsSync(responseFile)).toBe(true);

    // But because Node emulator is non-authoritative, syncCommand in production mode rejects it
    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(false);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("energized");
  });

  it("N1 — standalone Node emulator launched with production HMAC env cannot produce applied", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", { relayState: "energized" });

    const cmd = makeCommand("deenergized");
    const postRes = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });
    expect(postRes.statusCode).toBe(202);

    // Launch the actual standalone Node emulator as a child process with AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX in environment
    const prodKeyHex = ackHmacKey.toString("hex");
    const scriptPath = resolve(process.cwd(), "scripts/simulink-relay-consumer.mjs");
    execFileSync(process.execPath, [scriptPath, "--exchange-dir", exchangeDir], {
      env: {
        ...process.env,
        AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX: prodKeyHex,
      },
      cwd: process.cwd(),
    });

    // Check response file written by Node emulator
    const respPath = join(exchangeDir, "yanitlar", `${cmd.commandId}.json`);
    expect(existsSync(respPath)).toBe(true);
    const resp = JSON.parse(readFileSync(respPath, "utf8")) as Record<string, unknown>;
    expect(resp.signatureBase64).toBe("");

    // syncCommand MUST refuse and remain pending
    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(false);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("energized");
  });

  it("N2 — direct Node emulator execution is non-authoritative regardless of passed key", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", { relayState: "energized" });

    const cmd = makeCommand("deenergized");
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    // Codex reproduced: runRelayConsumer invoked with hmacKeyHex
    const consumerUrl = new URL("../../../scripts/simulink-relay-consumer.mjs", import.meta.url)
      .href;
    const { runRelayConsumer } = (await import(consumerUrl)) as {
      runRelayConsumer: (opts?: Record<string, unknown>) => {
        results: Array<Record<string, unknown>>;
        status: unknown;
      };
    };

    const out = runRelayConsumer({
      exchangeDir,
      hmacKeyHex: ackHmacKey.toString("hex"),
    });
    expect(out.results.length).toBeGreaterThanOrEqual(1);

    const respPath = join(exchangeDir, "yanitlar", `${cmd.commandId}.json`);
    const resp = JSON.parse(readFileSync(respPath, "utf8")) as Record<string, unknown>;
    expect(resp.signatureBase64).toBe("");

    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(false);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("energized");
  });

  it("N3 — valid authoritative test acknowledgement transitions pending to applied", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", { relayState: "energized" });

    const cmd = makeCommand("deenergized");
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    // Dedicated test signer writes authoritative envelope
    writeAuthoritativeResponse(exchangeDir, cmd, {
      resultingRelayState: "deenergized",
      status: "applied",
      code: "APPLIED",
      ackHmacKey,
    });

    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(true);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("applied");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("deenergized");
  });

  it("N4 — signed acknowledgement predating command creation is rejected and remains pending", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", { relayState: "energized" });

    const t1 = Date.now();
    const cmd = makeCommand("deenergized", {
      createdAt: new Date(t1).toISOString(),
      expiresAt: new Date(t1 + 60_000).toISOString(),
    });
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    // Valid HMAC signature, but acknowledgedAt is before createdAt (T1 - 5000ms)
    const preCreatedAt = new Date(t1 - 5_000).toISOString();
    writeAuthoritativeResponse(exchangeDir, cmd, {
      resultingRelayState: "deenergized",
      acknowledgedAt: preCreatedAt,
      ackHmacKey,
    });

    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(false);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("energized");
  });

  it("N5 — signed acknowledgement at exact creation boundary is accepted", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", { relayState: "energized" });

    const t1 = Date.now();
    const cmd = makeCommand("deenergized", {
      createdAt: new Date(t1).toISOString(),
      expiresAt: new Date(t1 + 60_000).toISOString(),
    });
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    // acknowledgedAt == createdAt
    writeAuthoritativeResponse(exchangeDir, cmd, {
      resultingRelayState: "deenergized",
      acknowledgedAt: cmd.createdAt,
      ackHmacKey,
    });

    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(true);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("applied");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("deenergized");
  });

  it("N6 — acknowledgement at expiry boundaries follows policy deterministically", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", { relayState: "energized" });

    const now = Date.now();
    const cmd = makeCommand("deenergized", {
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 10_000).toISOString(),
    });
    await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });

    // Subcase 1: syncTime >= expiresAt -> rejected even if ack is before expiry
    writeAuthoritativeResponse(exchangeDir, cmd, {
      resultingRelayState: "deenergized",
      acknowledgedAt: new Date(now + 5_000).toISOString(),
      ackHmacKey,
    });
    const syncAtExpiry = adapter.syncCommand(cmd.commandId, database, new Date(now + 10_000));
    expect(syncAtExpiry).toBe(false);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");

    // Subcase 2: acknowledgedAt == expiresAt but syncTime < expiresAt -> valid
    writeAuthoritativeResponse(exchangeDir, cmd, {
      resultingRelayState: "deenergized",
      acknowledgedAt: cmd.expiresAt,
      ackHmacKey,
    });
    const syncBeforeExpiry = adapter.syncCommand(cmd.commandId, database, new Date(now + 9_000));
    expect(syncBeforeExpiry).toBe(true);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("applied");
  });

  it("N7 — real model-input static verification confirms MATLAB script drives connected block path and enforces fail-closed protection mask", () => {
    // 1. Inspect simulink/role_komut_tuketici.m
    const scriptPath = resolve(process.cwd(), "simulink/role_komut_tuketici.m");
    const scriptContent = readFileSync(scriptPath, "utf8");

    // Must target Kesme_Testi and Baglan_Istegi blocks via Lookup rk_t/rk_u & baglan_t/baglan_u
    expect(scriptContent).toContain("Kesme_Testi");
    expect(scriptContent).toContain("Baglan_Istegi");
    expect(scriptContent).toContain("rk_t");
    expect(scriptContent).toContain("rk_u");
    expect(scriptContent).toContain("baglan_t");
    expect(scriptContent).toContain("baglan_u");
    // Must NOT assign to disconnected base workspace variable Role_Komut
    expect(scriptContent).not.toContain("assignin('base', 'Role_Komut'");
    expect(scriptContent).not.toContain('assignin("base", "Role_Komut"');
    // Must configure logging on Koruma_Mantigi ports and require all 5 signals + valid red_maske
    expect(scriptContent).toContain("Koruma_Mantigi");
    expect(scriptContent).toContain("DataLogging");
    expect(scriptContent).toContain("red_maske");
    expect(scriptContent).toContain("maskeGecerli");
    expect(scriptContent).toContain("komutUlasi");
    expect(scriptContent).toContain("if modelRedMaske > 0");
    // Must restore model and not leave dirty .slx
    expect(scriptContent).toContain("set_param(mdl, 'Dirty', 'off')");

    // 2. Inspect simulink/Akilli_Sayac.slx XML structure (origin/main Lookup model)
    const xml = execFileSync(
      "unzip",
      ["-p", "simulink/Akilli_Sayac.slx", "simulink/systems/system_root.xml"],
      {
        encoding: "utf8",
      },
    );

    // Kesme_Saat Clock SID 256 -> Kesme_Testi Lookup_n-D SID 255 -> Goto6 SID 52 (Role_Komut)
    expect(xml).toContain('<Block BlockType="Clock" Name="Kesme_Saat" SID="256">');
    expect(xml).toContain('<Block BlockType="Lookup_n-D" Name="Kesme_Testi" SID="255">');
    expect(xml).toContain('<P Name="BreakpointsForDimension1">rk_t</P>');
    expect(xml).toContain('<P Name="Table">rk_u</P>');
    expect(xml).toContain('<P Name="Src">256#out:1</P>');
    expect(xml).toContain('<P Name="Dst">255#in:1</P>');
    expect(xml).toContain('<P Name="Src">255#out:1</P>');
    expect(xml).toContain('<P Name="Dst">52#in:1</P>');
    expect(xml).toContain('<Block BlockType="Goto" Name="Goto6" SID="52">');
    // Baglan_Istegi Lookup_n-D SID 193 -> Koruma_Mantigi SID 202
    expect(xml).toContain('<Block BlockType="Lookup_n-D" Name="Baglan_Istegi" SID="193">');
    expect(xml).toContain('<P Name="BreakpointsForDimension1">baglan_t</P>');
    expect(xml).toContain('<P Name="Table">baglan_u</P>');
    expect(xml).toContain('<Block BlockType="SubSystem" Name="Koruma_Mantigi" SID="202">');
  });

  it("N8 — protection result mismatch produces safe rejected result, never false applied energized", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    // Meter is currently deenergized, but grid is available to permit queuing for Simulink
    database.setMeterState("SIM-0001", {
      relayState: "deenergized",
      gridState: "available",
      overloadActive: false,
    });

    // Operator requests energize
    const cmd = makeCommand("energized");
    const postRes = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });
    expect(postRes.statusCode).toBe(202);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");

    // Protection logic evaluates model and rejects reconnection (e.g. overload active)
    writeAuthoritativeResponse(exchangeDir, cmd, {
      resultingRelayState: "deenergized",
      status: "rejected",
      code: "OVERLOAD_ACTIVE",
      message: "Simulink koruma mantığı aşırı yük nedeniyle yeniden bağlanmayı reddetti",
      ackHmacKey,
    });

    const synced = adapter.syncCommand(cmd.commandId, database);
    expect(synced).toBe(true);
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("rejected");
    expect(database.commandStatus(cmd.commandId)?.relay_state).toBe("deenergized");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("deenergized");
  });
});

describe("Viewer read-only isolation and decoupled relay synchronization", () => {
  it("1-3. Viewer GET /dashboard and GET /control-commands/:id never trigger relay state or audit mutations, while independent sync applies valid signed ACKs", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", {
      relayState: "energized",
      gridState: "available",
      overloadActive: false,
    });

    const cmd = makeCommand("deenergized");
    const postRes = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });
    expect(postRes.statusCode).toBe(202);
    const auditCountBefore = database.listAudit(100).length;

    // Pending valid HMAC-signed acknowledgement exists on disk
    writeAuthoritativeResponse(exchangeDir, cmd, {
      resultingRelayState: "deenergized",
      ackHmacKey,
    });

    // 1. Viewer GET /api/v1/dashboard stays strictly read-only
    const viewerDash = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: viewerHeaders,
    });
    expect(viewerDash.statusCode).toBe(200);
    expect(viewerDash.json<{ meter: { relay_state: string } }>().meter.relay_state).toBe(
      "energized",
    );
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("energized");
    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("pending");
    expect(database.listAudit(100).length).toBe(auditCountBefore);

    // 2. Viewer GET /api/v1/control-commands/:commandId stays strictly read-only
    const viewerCmd = await app.inject({
      method: "GET",
      url: `/api/v1/control-commands/${cmd.commandId}`,
      headers: viewerHeaders,
    });
    expect(viewerCmd.statusCode).toBe(200);
    expect(viewerCmd.json<{ protocol_status: string }>().protocol_status).toBe("pending");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("energized");
    expect(database.listAudit(100).length).toBe(auditCountBefore);

    // 3. Independent synchronization applies the valid signed ACK accurately
    expect(adapter.syncResponses(database)).toBe(1);
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("deenergized");
    expect(database.commandStatus(cmd.commandId)).toMatchObject({
      protocol_status: "applied",
      code: "APPLIED",
      relay_state: "deenergized",
    });
    const auditsAfter = database.listAudit(100);
    expect(auditsAfter.length).toBe(auditCountBefore + 1);
    expect(auditsAfter[0]?.action).toBe("relay.command.simulink_applied");

    // Viewer reads updated state with zero additional audit entries
    const viewerDashAfter = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: viewerHeaders,
    });
    expect(viewerDashAfter.statusCode).toBe(200);
    expect(viewerDashAfter.json<{ meter: { relay_state: string } }>().meter.relay_state).toBe(
      "deenergized",
    );
    expect(database.listAudit(100).length).toBe(auditCountBefore + 1);
  });

  it("4. Rejects forged, replayed, and expired ACKs without modifying relay or duplicating audit entries", async () => {
    const { app, database, adapter, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", {
      relayState: "energized",
      gridState: "available",
      overloadActive: false,
    });

    // Forged signature ACK is rejected
    const forgedCmd = makeCommand("deenergized");
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/control-commands",
          headers: operatorHeaders,
          payload: forgedCmd,
        })
      ).statusCode,
    ).toBe(202);
    writeAuthoritativeResponse(exchangeDir, forgedCmd, {
      resultingRelayState: "deenergized",
      ackHmacKey,
      tamperSignature: true,
    });
    expect(adapter.syncResponses(database)).toBe(0);
    expect(database.commandStatus(forgedCmd.commandId)?.protocol_status).toBe("pending");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("energized");

    // Expired ACK is rejected when synced at or after expiresAt
    const expiredSyncTime = new Date(Date.parse(forgedCmd.expiresAt) + 1_000);
    writeAuthoritativeResponse(exchangeDir, forgedCmd, {
      resultingRelayState: "deenergized",
      ackHmacKey,
    });
    expect(adapter.syncCommand(forgedCmd.commandId, database, expiredSyncTime)).toBe(false);
    expect(database.commandStatus(forgedCmd.commandId)?.protocol_status).toBe("pending");

    // Valid timely sync succeeds once and replay returns 0 without extra audit
    expect(adapter.syncResponses(database)).toBe(1);
    expect(adapter.syncResponses(database)).toBe(0);
    expect(
      database.listAudit(100).filter((entry) => entry.action === "relay.command.simulink_applied")
        .length,
    ).toBe(1);
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("deenergized");
  });

  it("5. Preserves Operator/Admin relay control and Viewer read-only access, syncing pending ACKs during authorized command submission", async () => {
    const { app, database, exchangeDir, ackHmacKey } = createTestEnvironment();
    database.setMeterState("SIM-0001", {
      relayState: "energized",
      gridState: "available",
      overloadActive: false,
    });

    // Viewer blocked from control commands, allowed on GET endpoints
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/control-commands",
          headers: viewerHeaders,
          payload: makeCommand("deenergized", { actorId: "viewer-1" }),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: "/api/v1/dashboard", headers: viewerHeaders }))
        .statusCode,
    ).toBe(200);

    // Operator queues deenergize and model writes signed ACK
    const cmd1 = makeCommand("deenergized");
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/control-commands",
          headers: operatorHeaders,
          payload: cmd1,
        })
      ).statusCode,
    ).toBe(202);
    writeAuthoritativeResponse(exchangeDir, cmd1, {
      resultingRelayState: "deenergized",
      ackHmacKey,
    });

    // Admin queues follow-up energize without any prior GET request; authorized POST syncs cmd1 first
    const cmd2 = makeCommand("energized", { actorId: "admin-1" });
    const adminPost = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: adminHeaders,
      payload: cmd2,
    });
    expect(adminPost.statusCode).toBe(202);
    expect(database.commandStatus(cmd1.commandId)?.protocol_status).toBe("applied");
    expect(database.commandStatus(cmd2.commandId)?.protocol_status).toBe("pending");
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/v1/control-commands/${cmd1.commandId}`,
          headers: viewerHeaders,
        })
      ).statusCode,
    ).toBe(200);
  });

  it("6. Independent background synchronization processes valid signed ACKs with zero GET requests", async () => {
    const { app, database, exchangeDir, ackHmacKey } = createTestEnvironment({
      relaySyncIntervalMs: 25,
    });
    database.setMeterState("SIM-0001", {
      relayState: "energized",
      gridState: "available",
      overloadActive: false,
    });

    const cmd = makeCommand("deenergized");
    const postRes = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: cmd,
    });
    expect(postRes.statusCode).toBe(202);

    writeAuthoritativeResponse(exchangeDir, cmd, {
      resultingRelayState: "deenergized",
      ackHmacKey,
    });

    // Poll DB directly in-process without issuing any HTTP GET request
    const deadline = Date.now() + 1_500;
    while (
      database.commandStatus(cmd.commandId)?.protocol_status !== "applied" &&
      Date.now() < deadline
    ) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    }

    expect(database.commandStatus(cmd.commandId)?.protocol_status).toBe("applied");
    expect(database.getMeterStatus("SIM-0001")?.relayState).toBe("deenergized");
    expect(
      database.listAudit(100).filter((entry) => entry.action === "relay.command.simulink_applied")
        .length,
    ).toBe(1);
  });
});
