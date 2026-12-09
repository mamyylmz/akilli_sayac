import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AmiEnvelope,
  ControlCommand,
  MeterStatus,
  SignedAmiPacket,
} from "@akilli-sayac/contracts";
import { LocalTokenAuth, signAmiEnvelope } from "@akilli-sayac/security";
import { buildApp } from "./app.js";
import { DEFAULT_DEMO_TARIFF_ID, MeterDatabase } from "./database.js";
import { resolveImportFile } from "./file-import.js";
import type { SimulatorAdapter } from "./simulator-adapter.js";

const hmacKey = Buffer.alloc(32, 9);
const viewerToken = "viewer-test-token-0001";
const operatorToken = "operator-test-token-01";
const adminToken = "admin-test-token-00001";
const openApps: Array<{ close(): Promise<void> }> = [];
const openDatabases: MeterDatabase[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
  for (const database of openDatabases.splice(0)) database.close();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createEnvelope(
  sequence = 1,
  statusOverrides: Partial<Pick<MeterStatus, "gridState" | "relayState" | "overloadActive">> = {},
  meterId = "meter-demo-001",
): AmiEnvelope {
  const exportedAt = "2026-11-19T15:00:00.000Z";
  const metadata = { schemaVersion: "1.0.0" as const, meterId };
  const simulation = {
    simulationTimeHours: 3.5,
    exportedAt,
    provenance: { kind: "simulated" as const, trusted: true },
  };
  const packetId = randomUUID();
  return {
    ...metadata,
    id: packetId,
    packetId,
    sequence,
    simulationTimeHours: 3.5,
    generatedAt: exportedAt,
    transferredAt: exportedAt,
    measurement: {
      ...metadata,
      ...simulation,
      id: randomUUID(),
      voltageRmsV: 230,
      currentRmsA: 0.81,
      activePowerW: 149,
      reactivePowerVar: 111,
      apparentPowerVa: 185.8,
      displacementPowerFactor: 0.804,
      truePowerFactor: 0.804,
    },
    energy: {
      ...metadata,
      ...simulation,
      id: randomUUID(),
      totalActiveEnergyKWh: 0.52,
      inductiveReactiveEnergyKvarh: 0.1,
      capacitiveReactiveEnergyKvarh: 0,
    },
    tariff: {
      ...metadata,
      ...simulation,
      id: randomUUID(),
      t1KWh: 0,
      t2KWh: 0,
      t3KWh: 0.52,
    },
    status: {
      ...metadata,
      ...simulation,
      id: randomUUID(),
      relayState: "deenergized",
      gridState: "available",
      overloadActive: false,
      ...statusOverrides,
    },
    events: [],
  };
}

function signedPacket(envelope = createEnvelope()): SignedAmiPacket {
  return {
    envelope,
    algorithm: "HMAC-SHA256",
    signatureBase64: signAmiEnvelope(envelope, hmacKey),
  };
}

function command(
  requestedRelayState: "energized" | "deenergized" = "energized",
  overrides: Partial<ControlCommand> = {},
): ControlCommand {
  const commandId = randomUUID();
  const now = Date.now();
  return {
    schemaVersion: "1.0.0",
    id: commandId,
    commandId,
    meterId: "meter-demo-001",
    actorId: "operator-1",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    requestedRelayState,
    reason: "Local adversarial test",
    ...overrides,
  };
}

function createTestApp(
  options: { adapter?: SimulatorAdapter; bodyLimit?: number; rateLimitMax?: number } = {},
) {
  const database = new MeterDatabase(":memory:");
  const auth = new LocalTokenAuth([
    { actorId: "viewer-1", role: "viewer", token: viewerToken },
    { actorId: "operator-1", role: "operator", token: operatorToken },
    { actorId: "admin-1", role: "admin", token: adminToken },
  ]);
  const app = buildApp({
    database,
    auth,
    expectedMeterId: "meter-demo-001",
    hmacKey,
    allowedOrigins: ["http://127.0.0.1:5173"],
    ...(options.adapter ? { simulatorAdapter: options.adapter } : {}),
    ...(options.bodyLimit ? { bodyLimit: options.bodyLimit } : {}),
    ...(options.rateLimitMax ? { rateLimitMax: options.rateLimitMax } : {}),
  });
  openApps.push(app);
  openDatabases.push(database);
  return { app, database };
}

const operatorHeaders = { authorization: `Bearer ${operatorToken}` };

async function importStatus(app: ReturnType<typeof createTestApp>["app"], envelope: AmiEnvelope) {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/ami/import",
    headers: operatorHeaders,
    payload: signedPacket(envelope),
  });
  expect(response.statusCode).toBe(201);
}

describe("HTTP security", () => {
  it("serves a local smoke-test health endpoint", async () => {
    const { app } = createTestApp();
    const response = await app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "ok" });
  });

  it("returns 401 without authentication and 403 for a viewer relay request", async () => {
    const { app } = createTestApp();
    const noAuth = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      payload: command(),
    });
    expect(noAuth.statusCode).toBe(401);
    const viewer = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: { authorization: `Bearer ${viewerToken}` },
      payload: command(),
    });
    expect(viewer.statusCode).toBe(403);
  });

  it("does not treat CORS as authentication", async () => {
    const { app } = createTestApp();
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: { origin: "http://127.0.0.1:5173" },
    });
    expect(response.statusCode).toBe(401);
  });

  it("rejects disallowed origins and rate limits repeated requests", async () => {
    const first = createTestApp().app;
    const cors = await first.inject({
      method: "GET",
      url: "/health",
      headers: { origin: "https://attacker.example" },
    });
    expect(cors.statusCode).toBe(403);

    const limited = createTestApp({ rateLimitMax: 1 }).app;
    expect((await limited.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    expect((await limited.inject({ method: "GET", url: "/health" })).statusCode).toBe(429);
  });

  it("rejects malformed JSON and oversized payloads without a stack trace", async () => {
    const malformedApp = createTestApp().app;
    const malformed = await malformedApp.inject({
      method: "POST",
      url: "/api/v1/ami/import",
      headers: { ...operatorHeaders, "content-type": "application/json" },
      payload: "{broken",
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.body).not.toContain("at ");

    const smallApp = createTestApp({ bodyLimit: 100 }).app;
    const oversized = await smallApp.inject({
      method: "POST",
      url: "/api/v1/ami/import",
      headers: operatorHeaders,
      payload: { padding: "x".repeat(500) },
    });
    expect(oversized.statusCode).toBe(413);
  });
});

describe("AMI security and SQLite idempotency", () => {
  it("imports once and blocks replay by packet/sequence", async () => {
    const { app, database } = createTestApp();
    const packet = signedPacket();
    const first = await app.inject({
      method: "POST",
      url: "/api/v1/ami/import",
      headers: operatorHeaders,
      payload: packet,
    });
    const replay = await app.inject({
      method: "POST",
      url: "/api/v1/ami/import",
      headers: operatorHeaders,
      payload: packet,
    });
    expect(first.statusCode).toBe(201);
    expect(replay.statusCode).toBe(409);
    expect(database.dashboard("meter-demo-001").measurement).toBeDefined();
  });

  it("rejects wrong HMAC, changed data, and wrong meter identity", async () => {
    const { app } = createTestApp();
    const badHmac = signedPacket();
    badHmac.signatureBase64 = Buffer.alloc(32, 1).toString("base64");
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/ami/import",
          headers: operatorHeaders,
          payload: badHmac,
        })
      ).statusCode,
    ).toBe(401);

    const changed = signedPacket();
    changed.envelope.measurement.activePowerW = 9000;
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/ami/import",
          headers: operatorHeaders,
          payload: changed,
        })
      ).statusCode,
    ).toBe(401);

    const wrongMeter = signedPacket(createEnvelope(2, {}, "meter-other-001"));
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/ami/import",
          headers: operatorHeaders,
          payload: wrongMeter,
        })
      ).statusCode,
    ).toBe(400);
  });

  it("rejects SQL injection-shaped identifiers at the schema boundary", async () => {
    const { app } = createTestApp();
    const packet = signedPacket();
    const hostile = "meter-demo-001' OR 1=1--";
    const raw = JSON.parse(JSON.stringify(packet)) as SignedAmiPacket;
    raw.envelope.meterId = hostile;
    raw.envelope.measurement.meterId = hostile;
    raw.envelope.energy.meterId = hostile;
    raw.envelope.tariff.meterId = hostile;
    raw.envelope.status.meterId = hostile;
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/ami/import",
      headers: operatorHeaders,
      payload: raw,
    });
    expect(response.statusCode).toBe(400);
  });

  it("blocks path traversal before any file read", () => {
    expect(() => resolveImportFile("/tmp/allowed", "../../etc/passwd.json")).toThrow();
    expect(() => resolveImportFile("/tmp/allowed", "meter.exe")).toThrow();
  });
});

describe("relay control safety", () => {
  it("queues a placeholder command once without claiming relay application", async () => {
    const { app } = createTestApp();
    await importStatus(app, createEnvelope());
    const payload = command();
    const first = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload,
    });
    const duplicate = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload,
    });
    expect(first.statusCode).toBe(202);
    expect(first.json()).toMatchObject({
      outcome: "pending",
      code: "QUEUED_FOR_SIMULINK",
      relayState: "unknown",
    });
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json()).toMatchObject({ outcome: "duplicate", code: "DUPLICATE_COMMAND" });
  });

  it("rejects expired commands and actor spoofing", async () => {
    const { app } = createTestApp();
    await importStatus(app, createEnvelope());
    const expired = command("energized", {
      createdAt: new Date(Date.now() - 120_000).toISOString(),
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const expiredResponse = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: expired,
    });
    expect(expiredResponse.statusCode).toBe(409);
    expect(expiredResponse.json()).toMatchObject({ code: "EXPIRED_COMMAND" });

    const spoofed = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: command("deenergized", { actorId: "admin-1" }),
    });
    expect(spoofed.statusCode).toBe(403);
  });

  it.each([
    [{ gridState: "unavailable" as const }, "GRID_UNAVAILABLE"],
    [{ overloadActive: true }, "OVERLOAD_ACTIVE"],
  ])("blocks unsafe reconnection for status %j", async (status, code) => {
    const { app } = createTestApp();
    await importStatus(app, createEnvelope(1, status));
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: command("energized"),
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code });
  });

  it("rejects simultaneous conflicting commands", async () => {
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const adapter: SimulatorAdapter = {
      async applyRelayCommand(request) {
        started?.();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          status: "applied",
          code: "APPLIED",
          relayState: request.requestedRelayState,
          message: "test adapter",
        };
      },
    };
    const { app } = createTestApp({ adapter });
    await importStatus(app, createEnvelope());
    const firstPromise = app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: command("energized"),
    });
    await startedPromise;
    const conflicting = await app.inject({
      method: "POST",
      url: "/api/v1/control-commands",
      headers: operatorHeaders,
      payload: command("deenergized"),
    });
    expect(conflicting.statusCode).toBe(409);
    expect(conflicting.json()).toMatchObject({ code: "CONFLICTING_COMMAND" });
    release?.();
    expect((await firstPromise).statusCode).toBe(202);
  });
});

describe("RBAC permissions and write protections (SEC-001, SEC-002)", () => {
  const viewerHeaders = { authorization: `Bearer ${viewerToken}` };
  const adminHeaders = { authorization: `Bearer ${adminToken}` };

  function createIsolatedRbacApp() {
    const dir = mkdtempSync(join(tmpdir(), "akilli-rbac-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "rbac.sqlite");
    const database = new MeterDatabase(dbPath);
    openDatabases.push(database);
    const auth = new LocalTokenAuth([
      { actorId: "viewer-1", role: "viewer", token: viewerToken },
      { actorId: "operator-1", role: "operator", token: operatorToken },
      { actorId: "admin-1", role: "admin", token: adminToken },
    ]);
    const app = buildApp({
      database,
      auth,
      expectedMeterId: "SIM-0001",
      hmacKey,
      allowedOrigins: ["http://127.0.0.1:5173"],
    });
    openApps.push(app);
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    return { app, database, rawDb };
  }

  it("enforces viewer read-only contract and operator/admin write permissions", async () => {
    const { app, database, rawDb } = createIsolatedRbacApp();
    try {
      // Seed two runs as operator
      const firstRunRes = await app.inject({
        method: "POST",
        url: "/api/v1/synthetic-runs",
        headers: operatorHeaders,
        payload: { scenario: "normal_day", day: "2026-12-01" },
      });
      expect(firstRunRes.statusCode).toBe(201);
      const run1 = firstRunRes.json<{ runId: string }>().runId;

      const secondRunRes = await app.inject({
        method: "POST",
        url: "/api/v1/synthetic-runs",
        headers: operatorHeaders,
        payload: { scenario: "overload_protection", day: "2026-12-02" },
      });
      expect(secondRunRes.statusCode).toBe(201);
      const run2 = secondRunRes.json<{ runId: string }>().runId;

      // Active run is currently run2
      const activeBefore = rawDb
        .prepare("SELECT run_id FROM active_simulation_runs WHERE meter_id = ?")
        .get("SIM-0001") as { run_id: string };
      expect(activeBefore.run_id).toBe(run2);

      // Unauthenticated requests return 401 and mutate nothing
      expect(
        (await app.inject({ method: "POST", url: `/api/v1/simulation-runs/${run1}/select` }))
          .statusCode,
      ).toBe(401);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/simulation-runs/${run1}/bills`,
            payload: { tariffId: DEFAULT_DEMO_TARIFF_ID },
          })
        ).statusCode,
      ).toBe(401);
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/synthetic-runs",
            payload: { scenario: "normal_day" },
          })
        ).statusCode,
      ).toBe(401);

      // Tariff management: viewer=403, operator=403, admin=201
      const customTariffId = randomUUID();
      const customTariff = {
        id: customTariffId,
        name: "Test Yönetici Tarifesi",
        currency: "TRY",
        validFrom: "2026-01-01T00:00:00+03:00",
        demonstration: true,
        pricesMicroliraPerKWh: {
          t1: 3_000_000,
          t2: 4_000_000,
          t3: 2_000_000,
          distribution: 1_000_000,
        },
        taxes: [{ code: "DEMO_VERGI", rateBasisPoints: 2_000 }],
      };

      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/tariffs",
            headers: viewerHeaders,
            payload: customTariff,
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/tariffs",
            headers: operatorHeaders,
            payload: customTariff,
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/tariffs",
            headers: adminHeaders,
            payload: customTariff,
          })
        ).statusCode,
      ).toBe(201);

      // SEC-001: Viewer cannot select active simulation run; active run & audit remain untouched
      const auditCountBefore = (
        rawDb
          .prepare(
            "SELECT COUNT(*) AS count FROM audit_events WHERE action = 'simulink.run.selected'",
          )
          .get() as { count: number }
      ).count;
      const viewerSelect = await app.inject({
        method: "POST",
        url: `/api/v1/simulation-runs/${run1}/select`,
        headers: viewerHeaders,
      });
      expect(viewerSelect.statusCode).toBe(403);
      expect(
        (
          rawDb
            .prepare("SELECT run_id FROM active_simulation_runs WHERE meter_id = ?")
            .get("SIM-0001") as { run_id: string }
        ).run_id,
      ).toBe(run2);
      expect(
        (
          rawDb
            .prepare(
              "SELECT COUNT(*) AS count FROM audit_events WHERE action = 'simulink.run.selected'",
            )
            .get() as { count: number }
        ).count,
      ).toBe(auditCountBefore);

      // Operator and Admin CAN select active simulation run
      const operatorSelect = await app.inject({
        method: "POST",
        url: `/api/v1/simulation-runs/${run1}/select`,
        headers: operatorHeaders,
      });
      expect(operatorSelect.statusCode).toBe(200);
      expect(
        (
          rawDb
            .prepare("SELECT run_id FROM active_simulation_runs WHERE meter_id = ?")
            .get("SIM-0001") as { run_id: string }
        ).run_id,
      ).toBe(run1);

      const adminSelect = await app.inject({
        method: "POST",
        url: `/api/v1/simulation-runs/${run2}/select`,
        headers: adminHeaders,
      });
      expect(adminSelect.statusCode).toBe(200);
      expect(
        (
          rawDb
            .prepare("SELECT run_id FROM active_simulation_runs WHERE meter_id = ?")
            .get("SIM-0001") as { run_id: string }
        ).run_id,
      ).toBe(run2);

      // SEC-002: Viewer cannot persist bills; billing_snapshots remains unchanged
      const snapshotsBeforeViewer = (
        rawDb.prepare("SELECT COUNT(*) AS count FROM billing_snapshots").get() as { count: number }
      ).count;
      const viewerBill = await app.inject({
        method: "POST",
        url: `/api/v1/simulation-runs/${run1}/bills`,
        headers: viewerHeaders,
        payload: { tariffId: customTariffId },
      });
      expect(viewerBill.statusCode).toBe(403);
      expect(
        (
          rawDb.prepare("SELECT COUNT(*) AS count FROM billing_snapshots").get() as {
            count: number;
          }
        ).count,
      ).toBe(snapshotsBeforeViewer);

      // Viewer CAN read dashboard, existing billing snapshot, runs, measurements, tariffs
      const viewerDash = await app.inject({
        method: "GET",
        url: `/api/v1/dashboard?runId=${run1}`,
        headers: viewerHeaders,
      });
      expect(viewerDash.statusCode).toBe(200);
      expect(
        viewerDash.json<{ billing?: { bill?: { totalMicrolira?: number } } }>().billing?.bill
          ?.totalMicrolira,
      ).toBeTypeOf("number");
      expect(
        (
          rawDb.prepare("SELECT COUNT(*) AS count FROM billing_snapshots").get() as {
            count: number;
          }
        ).count,
      ).toBe(snapshotsBeforeViewer);
      expect(
        (await app.inject({ method: "GET", url: "/api/v1/tariffs", headers: viewerHeaders }))
          .statusCode,
      ).toBe(200);

      // Operator and Admin CAN create persistent billing snapshots
      const operatorBill = await app.inject({
        method: "POST",
        url: `/api/v1/simulation-runs/${run1}/bills`,
        headers: operatorHeaders,
        payload: { tariffId: customTariffId },
      });
      expect(operatorBill.statusCode).toBe(200);
      expect(
        operatorBill.json<{ bill: { totalMicrolira: number } }>().bill.totalMicrolira,
      ).toBeGreaterThan(0);

      const adminBill = await app.inject({
        method: "POST",
        url: `/api/v1/simulation-runs/${run2}/bills`,
        headers: adminHeaders,
        payload: { tariffId: customTariffId },
      });
      expect(adminBill.statusCode).toBe(200);
      expect(
        (
          rawDb
            .prepare("SELECT COUNT(*) AS count FROM billing_snapshots WHERE tariff_id = ?")
            .get(customTariffId) as { count: number }
        ).count,
      ).toBe(2);

      // Viewer cannot run synthetic tests, control relay, or read audit
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/synthetic-runs",
            headers: viewerHeaders,
            payload: { scenario: "normal_day", day: "2026-12-03" },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/control-commands",
            headers: viewerHeaders,
            payload: command("deenergized", { meterId: "SIM-0001", actorId: "viewer-1" }),
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (await app.inject({ method: "GET", url: "/api/v1/audit-events", headers: viewerHeaders }))
          .statusCode,
      ).toBe(403);

      // Admin can run synthetic tests and read audit events
      const adminSynth = await app.inject({
        method: "POST",
        url: "/api/v1/synthetic-runs",
        headers: adminHeaders,
        payload: { scenario: "normal_day", day: "2026-12-04" },
      });
      expect(adminSynth.statusCode).toBe(201);
      expect(
        (await app.inject({ method: "GET", url: "/api/v1/audit-events", headers: adminHeaders }))
          .statusCode,
      ).toBe(200);
      expect(database.listAudit(50).length).toBeGreaterThan(0);
    } finally {
      rawDb.close();
    }
  });

  it("enforces tariff validation, duplicate ID rejection, period validity, and preserves prior billing snapshots", async () => {
    const { app, rawDb } = createIsolatedRbacApp();
    try {
      // Unauthenticated requests to tariff endpoints return 401
      expect((await app.inject({ method: "GET", url: "/api/v1/tariffs" })).statusCode).toBe(401);
      expect(
        (await app.inject({ method: "POST", url: "/api/v1/tariffs", payload: {} })).statusCode,
      ).toBe(401);

      // Seed a simulation run on 2026-12-05 (gets default demo tariff billing snapshot)
      const synthRes = await app.inject({
        method: "POST",
        url: "/api/v1/synthetic-runs",
        headers: operatorHeaders,
        payload: { scenario: "normal_day", day: "2026-12-05" },
      });
      expect(synthRes.statusCode).toBe(201);
      const runId = synthRes.json<{ runId: string }>().runId;

      const defaultSnapshotBefore = rawDb
        .prepare("SELECT * FROM billing_snapshots WHERE run_id = ? AND tariff_id = ?")
        .get(runId, DEFAULT_DEMO_TARIFF_ID) as Record<string, unknown>;
      expect(defaultSnapshotBefore).toBeDefined();

      // Reject negative / non-integer / invalid period range tariffs with 400
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/tariffs",
            headers: adminHeaders,
            payload: {
              id: randomUUID(),
              name: "Negatif Fiyat",
              currency: "TRY",
              validFrom: "2026-12-01T00:00:00+03:00",
              demonstration: true,
              pricesMicroliraPerKWh: { t1: -10, t2: 100, t3: 100, distribution: 100 },
              taxes: [],
            },
          })
        ).statusCode,
      ).toBe(400);

      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/tariffs",
            headers: adminHeaders,
            payload: {
              id: randomUUID(),
              name: "Geçersiz Tarih",
              currency: "TRY",
              validFrom: "2026-12-10T00:00:00+03:00",
              validUntil: "2026-12-01T00:00:00+03:00",
              demonstration: true,
              pricesMicroliraPerKWh: { t1: 100, t2: 100, t3: 100, distribution: 100 },
              taxes: [],
            },
          })
        ).statusCode,
      ).toBe(400);

      // Create valid future tariff (not valid for 2026-12-05)
      const futureTariffId = randomUUID();
      const futureTariffRes = await app.inject({
        method: "POST",
        url: "/api/v1/tariffs",
        headers: adminHeaders,
        payload: {
          id: futureTariffId,
          name: "Gelecek Tarife",
          currency: "TRY",
          validFrom: "2027-01-01T00:00:00+03:00",
          demonstration: false,
          pricesMicroliraPerKWh: {
            t1: 3_000_000,
            t2: 4_000_000,
            t3: 2_000_000,
            distribution: 1_000_000,
          },
          taxes: [],
        },
      });
      expect(futureTariffRes.statusCode).toBe(201);

      // Duplicate tariff ID is rejected with 409
      const dupTariffRes = await app.inject({
        method: "POST",
        url: "/api/v1/tariffs",
        headers: adminHeaders,
        payload: {
          id: futureTariffId,
          name: "Gelecek Tarife",
          currency: "TRY",
          validFrom: "2027-01-01T00:00:00+03:00",
          demonstration: false,
          pricesMicroliraPerKWh: {
            t1: 3_000_000,
            t2: 4_000_000,
            t3: 2_000_000,
            distribution: 1_000_000,
          },
          taxes: [],
        },
      });
      expect(dupTariffRes.statusCode).toBe(409);

      // Existing billing snapshot is unchanged after creating new tariffs
      const snapshotCountAfterCreate = (
        rawDb.prepare("SELECT COUNT(*) AS count FROM billing_snapshots").get() as { count: number }
      ).count;
      expect(snapshotCountAfterCreate).toBe(1);

      // Applying future tariff to 2026-12-05 run fails with 422 TARIFF_NOT_VALID_FOR_PERIOD
      const invalidPeriodBill = await app.inject({
        method: "POST",
        url: `/api/v1/simulation-runs/${runId}/bills`,
        headers: adminHeaders,
        payload: { tariffId: futureTariffId },
      });
      expect(invalidPeriodBill.statusCode).toBe(422);
      expect(invalidPeriodBill.json()).toMatchObject({ error: "TARIFF_NOT_VALID_FOR_PERIOD" });

      // Create tariff valid for 2026-12-05 and apply it explicitly
      const validTariffId = randomUUID();
      const validTariffRes = await app.inject({
        method: "POST",
        url: "/api/v1/tariffs",
        headers: adminHeaders,
        payload: {
          id: validTariffId,
          name: "2026 Aralık Tarifesi",
          currency: "TRY",
          validFrom: "2026-12-01T00:00:00+03:00",
          validUntil: "2026-12-31T00:00:00+03:00",
          demonstration: true,
          pricesMicroliraPerKWh: {
            t1: 2_750_000,
            t2: 3_900_000,
            t3: 1_600_000,
            distribution: 1_100_000,
          },
          taxes: [{ code: "KDV", rateBasisPoints: 2_000 }],
        },
      });
      expect(validTariffRes.statusCode).toBe(201);

      const newBillRes = await app.inject({
        method: "POST",
        url: `/api/v1/simulation-runs/${runId}/bills`,
        headers: adminHeaders,
        payload: { tariffId: validTariffId },
      });
      expect(newBillRes.statusCode).toBe(200);
      expect(
        newBillRes.json<{ bill: { tariffId: string; totalMicrolira: number } }>().bill.tariffId,
      ).toBe(validTariffId);

      // Prior default billing snapshot row remains completely intact
      const defaultSnapshotAfter = rawDb
        .prepare("SELECT * FROM billing_snapshots WHERE run_id = ? AND tariff_id = ?")
        .get(runId, DEFAULT_DEMO_TARIFF_ID) as Record<string, unknown>;
      expect(defaultSnapshotAfter).toEqual(defaultSnapshotBefore);

      // Dashboard reflects the newly calculated bill
      const dashAfter = await app.inject({
        method: "GET",
        url: `/api/v1/dashboard?runId=${runId}`,
        headers: viewerHeaders,
      });
      expect(dashAfter.statusCode).toBe(200);
      expect(
        dashAfter.json<{ billing: { bill: { tariffId: string } } }>().billing.bill.tariffId,
      ).toBe(validTariffId);
    } finally {
      rawDb.close();
    }
  });
});
