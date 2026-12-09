import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { LocalTokenAuth } from "@akilli-sayac/security";
import { buildApp } from "./app.js";
import { DEFAULT_DEMO_TARIFF_ID, MeterDatabase } from "./database.js";

interface ViewerCliModule {
  resolveLoopbackBaseUrl: (env: Record<string, string | undefined>) => string;
  selectAdminTokenRecord: (
    tokensJson: string | undefined,
    requestedActorId?: string,
  ) => { actorId: string; token: string };
  runViewerCli: (
    rawArgs: string[],
    options?: {
      fetchImpl?: typeof fetch;
      env?: Record<string, string | undefined>;
      baseUrl?: string;
      workspaceRoot?: string;
    },
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

const viewerCliUrl = new URL("../../../scripts/viewer-cli.mjs", import.meta.url).href;
const { resolveLoopbackBaseUrl, runViewerCli, selectAdminTokenRecord } = (await import(
  viewerCliUrl
)) as ViewerCliModule;

const viewerToken = "viewer-iso-test-token-01";
const operatorToken = "operator-iso-test-token1";
const adminToken = "admin-iso-test-token-001";
const secondAdminToken = "admin-iso-test-token-002";

const tempDirs: string[] = [];
const openApps: Array<{ close(): Promise<void> }> = [];
const openDatabases: MeterDatabase[] = [];

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
  for (const database of openDatabases.splice(0)) database.close();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createEnv(options: { withSecondAdmin?: boolean; now?: () => Date } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "akilli-viewer-iso-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "isolated.sqlite");
  const database = new MeterDatabase(dbPath);
  openDatabases.push(database);

  const tokens = [
    { actorId: "viewer-1", role: "viewer" as const, token: viewerToken },
    { actorId: "operator-1", role: "operator" as const, token: operatorToken },
    { actorId: "admin-1", role: "admin" as const, token: adminToken },
    ...(options.withSecondAdmin
      ? [{ actorId: "admin-2", role: "admin" as const, token: secondAdminToken }]
      : []),
  ];

  const auth = new LocalTokenAuth(tokens);
  const app = buildApp({
    database,
    auth,
    expectedMeterId: "SIM-0001",
    allowedOrigins: ["http://127.0.0.1:5173"],
    ...(options.now ? { now: options.now } : {}),
  });
  openApps.push(app);
  return { app, database, dbPath, tokens, dir };
}

function createAppFetchAdapter(app: ReturnType<typeof buildApp>): typeof fetch {
  return async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
    }
    const injectRes = await app.inject({
      method: (init?.method ?? "GET") as "GET" | "POST" | "DELETE" | "OPTIONS",
      url: `${parsed.pathname}${parsed.search}`,
      headers,
      ...(typeof init?.body === "string" ? { payload: init.body } : {}),
    });
    return new Response(injectRes.body, {
      status: injectRes.statusCode,
      headers: { "content-type": "application/json" },
    });
  };
}

describe("REQ-005 & REQ-006: Viewer simulation isolation and CLI control", () => {
  it("D1-D6, D8, D9: isolates Viewer and Operational scopes across runs, billing, meter/relay state, restarts, and concurrent runs", async () => {
    const fixedClock = new Date("2026-12-10T12:00:00+03:00");
    const { app, database, dbPath } = createEnv({ now: () => fixedClock });

    const viewerHeaders = { authorization: `Bearer ${viewerToken}` };
    const operatorHeaders = { authorization: `Bearer ${operatorToken}` };
    const adminHeaders = { authorization: `Bearer ${adminToken}` };

    // Initialize meter with safe energized state
    database.setMeterState("SIM-0001", {
      relayState: "energized",
      gridState: "available",
      overloadActive: false,
    });

    // 1. Seed Viewer scope with normal_day via Admin viewer endpoint
    const viewerRun1Res = await app.inject({
      method: "POST",
      url: "/api/v1/viewer/simulation-runs",
      headers: adminHeaders,
      payload: { scenario: "normal_day", day: "2026-12-08" },
    });
    expect(viewerRun1Res.statusCode).toBe(201);
    const viewerRun1 = viewerRun1Res.json<{ runId: string }>().runId;

    // Operational scope is still empty (D3)
    const opRunsBefore = await app.inject({
      method: "GET",
      url: "/api/v1/simulation-runs",
      headers: operatorHeaders,
    });
    expect(opRunsBefore.json<{ runs: unknown[] }>().runs).toEqual([]);

    // 2. D1 & D2: Operator and Admin run operational overload_protection + demonstration simulations -> Viewer stays on viewerRun1
    const opRunRes = await app.inject({
      method: "POST",
      url: "/api/v1/synthetic-runs",
      headers: operatorHeaders,
      payload: { scenario: "overload_protection", day: "2026-12-09" },
    });
    expect(opRunRes.statusCode).toBe(201);
    const opRunId = opRunRes.json<{ runId: string }>().runId;

    const adminRunRes = await app.inject({
      method: "POST",
      url: "/api/v1/synthetic-runs",
      headers: adminHeaders,
      payload: { scenario: "demonstration", day: "2026-12-10" },
    });
    expect(adminRunRes.statusCode).toBe(201);
    const adminRunId = adminRunRes.json<{ runId: string }>().runId;

    const viewerDashAfterOp = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: viewerHeaders,
    });
    expect(viewerDashAfterOp.statusCode).toBe(200);
    const viewerDashJson = viewerDashAfterOp.json<{
      run: { run_id: string; scenario_id: string };
      events: unknown[];
      meter: { relay_state: string; overload_active: number };
      billing: { bill: { tariffId: string } };
    }>();
    expect(viewerDashJson.run.run_id).toBe(viewerRun1);
    expect(viewerDashJson.run.scenario_id).toBe("normal_day");
    expect(viewerDashJson.events).toHaveLength(0);
    expect(viewerDashJson.meter.overload_active).toBe(0);

    // 3. D5: Viewer cannot jump to operational runId via URL query or custom headers
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/v1/dashboard?runId=${opRunId}`,
          headers: { ...viewerHeaders, "x-simulation-scope": "operational" },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/v1/simulation-runs/${adminRunId}/measurements?bucketMinutes=15`,
          headers: viewerHeaders,
        })
      ).statusCode,
    ).toBe(403);

    // 4. D6: Viewer overload_protection run does NOT mutate global operational meters table
    database.setMeterState("SIM-0001", {
      relayState: "energized",
      gridState: "available",
      overloadActive: false,
    });
    const viewerOverloadRes = await app.inject({
      method: "POST",
      url: "/api/v1/viewer/simulation-runs",
      headers: adminHeaders,
      payload: { scenario: "overload_protection", day: "2026-12-10" },
    });
    expect(viewerOverloadRes.statusCode).toBe(201);
    const viewerRun2 = viewerOverloadRes.json<{ runId: string }>().runId;

    // Global operational meter state remained energized / no overload!
    expect(database.getMeterStatus("SIM-0001")).toMatchObject({
      relayState: "energized",
      gridState: "available",
      overloadActive: false,
    });
    // Operational active run remained adminRunId
    const opDash = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: adminHeaders,
    });
    expect(opDash.json<{ run: { run_id: string } }>().run.run_id).toBe(adminRunId);

    // 5. D4 + Global Active Tariff: Operator POST /bills preserves snapshot WITHOUT altering global active tariff;
    // Admin POST /tariffs/active updates billing across BOTH scopes while runs stay isolated
    const customTariffId = randomUUID();
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/tariffs",
          headers: adminHeaders,
          payload: {
            id: customTariffId,
            name: "Operasyonel Özel Tarife",
            currency: "TRY",
            validFrom: "2026-12-10T00:00:00+03:00",
            demonstration: true,
            pricesMicroliraPerKWh: {
              t1: 4_000_000,
              t2: 5_000_000,
              t3: 2_000_000,
              distribution: 1_000_000,
            },
            taxes: [],
          },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/simulation-runs/${adminRunId}/bills`,
          headers: operatorHeaders,
          payload: { tariffId: customTariffId },
        })
      ).statusCode,
    ).toBe(200);
    // Operator's POST /bills does not alter global active tariff (still DEFAULT_DEMO_TARIFF_ID)
    const viewerDashAfterOpSnapshot = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: viewerHeaders,
    });
    expect(
      viewerDashAfterOpSnapshot.json<{ billing: { bill: { tariffId: string } } }>().billing.bill
        .tariffId,
    ).toBe(DEFAULT_DEMO_TARIFF_ID);

    // Operator cannot change global active tariff via POST /tariffs/active
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/tariffs/active",
          headers: operatorHeaders,
          payload: { tariffId: customTariffId },
        })
      ).statusCode,
    ).toBe(403);

    // Admin activates customTariffId globally -> both Viewer and Operational see it
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/tariffs/active",
          headers: adminHeaders,
          payload: { tariffId: customTariffId },
        })
      ).statusCode,
    ).toBe(200);
    const viewerDashAfterBilling = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: viewerHeaders,
    });
    expect(
      viewerDashAfterBilling.json<{ billing: { bill: { tariffId: string } } }>().billing.bill
        .tariffId,
    ).toBe(customTariffId);
    const opDashAfterBilling = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: operatorHeaders,
    });
    expect(
      opDashAfterBilling.json<{ billing: { bill: { tariffId: string } } }>().billing.bill.tariffId,
    ).toBe(customTariffId);

    // 6. D9: Concurrent operational + viewer simulation requests do not interfere
    const [concurrentOp, concurrentViewer] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/v1/synthetic-runs",
        headers: operatorHeaders,
        payload: { scenario: "grid_outage_voltage", day: "2026-12-10" },
      }),
      app.inject({
        method: "POST",
        url: "/api/v1/viewer/simulation-runs",
        headers: adminHeaders,
        payload: { scenario: "demonstration", day: "2026-12-10" },
      }),
    ]);
    expect(concurrentOp.statusCode).toBe(201);
    expect(concurrentViewer.statusCode).toBe(201);
    const finalOpRunId = concurrentOp.json<{ runId: string }>().runId;
    const finalViewerRunId = concurrentViewer.json<{ runId: string }>().runId;
    expect(finalOpRunId).not.toBe(finalViewerRunId);

    // 7. D8: Server restart preserves both scopes' active runs cleanly
    const reopenedDb = new MeterDatabase(dbPath);
    openDatabases.push(reopenedDb);
    const reopenedApp = buildApp({
      database: reopenedDb,
      auth: new LocalTokenAuth([
        { actorId: "viewer-1", role: "viewer", token: viewerToken },
        { actorId: "operator-1", role: "operator", token: operatorToken },
        { actorId: "admin-1", role: "admin", token: adminToken },
      ]),
      expectedMeterId: "SIM-0001",
    });
    openApps.push(reopenedApp);

    const reopenedViewerDash = await reopenedApp.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: viewerHeaders,
    });
    expect(reopenedViewerDash.json<{ run: { run_id: string } }>().run.run_id).toBe(
      finalViewerRunId,
    );
    const reopenedOpDash = await reopenedApp.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: operatorHeaders,
    });
    expect(reopenedOpDash.json<{ run: { run_id: string } }>().run.run_id).toBe(finalOpRunId);
    expect(viewerRun2).not.toBe(finalViewerRunId);
  });

  it("D7: migrates legacy SQLite database without losing existing runs or leaking subsequent billing/run updates across scopes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "akilli-legacy-mig-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "legacy.sqlite");

    // Create a legacy-schema SQLite DB matching pre-REQ-005 schema with an active run and billing snapshot
    const legacyDb = new DatabaseSync(dbPath);
    const legacyRunId = "SIM-0001-20261201T100000-11223344";
    legacyDb.exec(`
      CREATE TABLE meters (
        id TEXT PRIMARY KEY, relay_state TEXT NOT NULL DEFAULT 'unknown',
        grid_state TEXT NOT NULL DEFAULT 'unknown', overload_active INTEGER NOT NULL DEFAULT 0,
        last_sequence INTEGER, last_simulation_time REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE simulation_runs (
        run_id TEXT PRIMARY KEY, meter_id TEXT NOT NULL REFERENCES meters(id),
        schema_version TEXT NOT NULL, data_type TEXT NOT NULL, is_fixture INTEGER NOT NULL,
        day TEXT NOT NULL, timezone TEXT NOT NULL, interval_minutes INTEGER NOT NULL,
        measurement_count INTEGER NOT NULL, event_count INTEGER NOT NULL, source TEXT NOT NULL,
        trusted_source INTEGER NOT NULL DEFAULT 0, metadata_filename TEXT NOT NULL,
        measurement_sha256 TEXT NOT NULL, events_sha256 TEXT NOT NULL, metadata_json TEXT NOT NULL,
        imported_at TEXT NOT NULL, imported_by TEXT NOT NULL
      );
      CREATE TABLE simulation_measurements (
        run_id TEXT NOT NULL, meter_id TEXT NOT NULL, measured_at TEXT NOT NULL, minute INTEGER NOT NULL,
        tariff_period INTEGER NOT NULL, valid INTEGER NOT NULL, voltage_rms_v REAL NOT NULL,
        current_rms_a REAL NOT NULL, active_power_w REAL NOT NULL, reactive_power_var REAL NOT NULL,
        apparent_power_va REAL NOT NULL, cos_phi REAL NOT NULL, interval_energy_kwh REAL NOT NULL,
        total_energy_kwh REAL NOT NULL, t1_kwh REAL NOT NULL, t2_kwh REAL NOT NULL, t3_kwh REAL NOT NULL,
        inductive_kvarh REAL NOT NULL, capacitive_kvarh REAL NOT NULL, relay_command INTEGER NOT NULL,
        relay_closed INTEGER NOT NULL, meter_status INTEGER NOT NULL, overload_warning INTEGER NOT NULL,
        event_count INTEGER NOT NULL, battery_power_w REAL NOT NULL, state_of_charge REAL NOT NULL,
        battery_mode INTEGER NOT NULL, PRIMARY KEY (run_id, measured_at)
      );
      CREATE TABLE simulation_run_energy (
        run_id TEXT PRIMARY KEY, meter_id TEXT NOT NULL, total_kwh REAL NOT NULL,
        t1_kwh REAL NOT NULL, t2_kwh REAL NOT NULL, t3_kwh REAL NOT NULL,
        inductive_kvarh REAL NOT NULL, capacitive_kvarh REAL NOT NULL
      );
      CREATE TABLE simulation_events (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, meter_id TEXT NOT NULL, occurred_at TEXT NOT NULL,
        decimal_hour REAL NOT NULL, event_code INTEGER NOT NULL, event_name TEXT NOT NULL,
        meter_status INTEGER NOT NULL, rejection_mask INTEGER NOT NULL, rejection_reason TEXT NOT NULL
      );
      CREATE TABLE active_simulation_runs (
        meter_id TEXT PRIMARY KEY REFERENCES meters(id),
        run_id TEXT NOT NULL REFERENCES simulation_runs(run_id),
        selected_at TEXT NOT NULL,
        selected_by TEXT NOT NULL
      );
      CREATE TABLE tariff_configs (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT,
        demonstration INTEGER NOT NULL, config_json TEXT NOT NULL
      );
      CREATE TABLE billing_snapshots (
        run_id TEXT NOT NULL, tariff_id TEXT NOT NULL, calculated_at TEXT NOT NULL,
        period_started_at TEXT NOT NULL, t1_wh INTEGER NOT NULL, t2_wh INTEGER NOT NULL, t3_wh INTEGER NOT NULL,
        excluded_net_export_wh INTEGER NOT NULL, tariff_config_json TEXT NOT NULL, bill_json TEXT NOT NULL,
        PRIMARY KEY (run_id, tariff_id)
      );
    `);

    const tariffJson = JSON.stringify({
      id: DEFAULT_DEMO_TARIFF_ID,
      name: "Yerel demonstrasyon üç zamanlı tarife",
      currency: "TRY",
      validFrom: "2020-01-01T00:00:00+03:00",
      demonstration: true,
      pricesMicroliraPerKWh: {
        t1: 2_500_000,
        t2: 3_500_000,
        t3: 1_750_000,
        distribution: 1_000_000,
      },
      taxes: [{ code: "DEMO_VERGI", rateBasisPoints: 2_000 }],
    });
    const billJson = JSON.stringify({
      currency: "TRY",
      tariffId: DEFAULT_DEMO_TARIFF_ID,
      demonstration: true,
      energyMicrolira: { t1: 2_500_000, t2: 3_500_000, t3: 1_750_000 },
      distributionMicrolira: 3_000_000,
      taxesMicrolira: [{ code: "DEMO_VERGI", amount: 2_150_000 }],
      totalMicrolira: 12_900_000,
    });

    legacyDb.exec(`
      INSERT INTO meters VALUES ('SIM-0001', 'energized', 'available', 0, NULL, 23.98, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
      INSERT INTO simulation_runs VALUES (
        '${legacyRunId}', 'SIM-0001', '1.0.0', 'test', 0, '2026-12-01', '+03:00', 1, 1, 0,
        'Deterministik sentetik uretici', 0, 'meta.json', 'a', 'b', '{}', '2026-12-01T10:00:00Z', 'operator-1'
      );
      INSERT INTO simulation_measurements VALUES (
        '${legacyRunId}', 'SIM-0001', '2026-12-01T00:00:00+03:00', 0, 3, 1, 230, 2, 400, 0, 400, 1,
        0.1, 3, 1, 1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 0.5, 0
      );
      INSERT INTO simulation_run_energy VALUES ('${legacyRunId}', 'SIM-0001', 3, 1, 1, 1, 0, 0);
      INSERT INTO active_simulation_runs VALUES ('SIM-0001', '${legacyRunId}', '2026-12-01T10:00:00Z', 'operator-1');
      INSERT INTO tariff_configs VALUES ('${DEFAULT_DEMO_TARIFF_ID}', 'Yerel demonstrasyon üç zamanlı tarife', '2020-01-01T00:00:00+03:00', NULL, 1, '${tariffJson}');
      INSERT INTO billing_snapshots VALUES ('${legacyRunId}', '${DEFAULT_DEMO_TARIFF_ID}', '2026-12-01T10:00:00Z', '2026-12-01T00:00:00+03:00', 1000, 1000, 1000, 0, '${tariffJson}', '${billJson}');
    `);
    legacyDb.close();

    const migratedDb = new MeterDatabase(dbPath);
    openDatabases.push(migratedDb);
    const app = buildApp({
      database: migratedDb,
      auth: new LocalTokenAuth([
        { actorId: "viewer-1", role: "viewer", token: viewerToken },
        { actorId: "operator-1", role: "operator", token: operatorToken },
        { actorId: "admin-1", role: "admin", token: adminToken },
      ]),
      expectedMeterId: "SIM-0001",
      now: () => new Date("2026-12-01T12:00:00+03:00"),
    });
    openApps.push(app);

    // Both scopes initially see legacyRunId cleanly
    const viewerDashInit = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerDashInit.json<{ run: { run_id: string } }>().run.run_id).toBe(legacyRunId);

    // Historical billing snapshot calculation by Operator does NOT alter global active tariff
    const altTariffId = randomUUID();
    await app.inject({
      method: "POST",
      url: "/api/v1/tariffs",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        id: altTariffId,
        name: "Migrated Test Tarifesi",
        currency: "TRY",
        validFrom: "2026-12-01T00:00:00+03:00",
        demonstration: true,
        pricesMicroliraPerKWh: {
          t1: 9_000_000,
          t2: 9_000_000,
          t3: 9_000_000,
          distribution: 1_000_000,
        },
        taxes: [],
      },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/simulation-runs/${legacyRunId}/bills`,
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { tariffId: altTariffId },
    });
    const viewerDashAfterBilling = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(
      viewerDashAfterBilling.json<{ billing: { bill: { tariffId: string } } }>().billing.bill
        .tariffId,
    ).toBe(DEFAULT_DEMO_TARIFF_ID);

    // Admin global activation DOES apply across both Viewer and Operational scopes cleanly
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/tariffs/active",
          headers: { authorization: `Bearer ${adminToken}` },
          payload: { tariffId: altTariffId },
        })
      ).statusCode,
    ).toBe(200);
    const viewerDashAfterGlobal = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(
      viewerDashAfterGlobal.json<{ billing: { bill: { tariffId: string } } }>().billing.bill
        .tariffId,
    ).toBe(altTariffId);

    // Subsequent operational run does NOT change Viewer active run
    const newOpRun = await app.inject({
      method: "POST",
      url: "/api/v1/synthetic-runs",
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { scenario: "normal_day", day: "2026-12-02" },
    });
    expect(newOpRun.statusCode).toBe(201);
    const viewerDashAfterOpRun = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerDashAfterOpRun.json<{ run: { run_id: string } }>().run.run_id).toBe(legacyRunId);
  });

  it("E1-E8: exercises Viewer CLI scenarios, run for all 4 scenarios, status, auth/actor/security guards, and failed-run preservation", async () => {
    const fixedClock = new Date("2026-12-10T12:00:00+03:00");
    const { app, tokens } = createEnv({ withSecondAdmin: true, now: () => fixedClock });
    const fetchAdapter = createAppFetchAdapter(app);

    const envSingleAdmin = {
      AKILLI_SAYAC_HOST: "127.0.0.1",
      AKILLI_SAYAC_PORT: "3000",
      AKILLI_SAYAC_LOCAL_TOKENS_JSON: JSON.stringify(
        tokens.filter((item) => item.actorId !== "admin-2"),
      ),
    };
    const envMultiAdmin = {
      AKILLI_SAYAC_HOST: "127.0.0.1",
      AKILLI_SAYAC_PORT: "3000",
      AKILLI_SAYAC_LOCAL_TOKENS_JSON: JSON.stringify(tokens),
    };

    // Seed an operational run first to prove CLI never touches it
    const opSeed = await app.inject({
      method: "POST",
      url: "/api/v1/synthetic-runs",
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { scenario: "normal_day", day: "2026-12-09" },
    });
    const opRunId = opSeed.json<{ runId: string }>().runId;

    // Activate a custom global tariff before running the 4 CLI Viewer scenarios (Criterion 3)
    const cliTariffId = randomUUID();
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/tariffs",
          headers: { authorization: `Bearer ${adminToken}` },
          payload: {
            id: cliTariffId,
            name: "CLI İzolasyon Tarife B",
            currency: "TRY",
            validFrom: "2026-12-10T00:00:00+03:00",
            demonstration: true,
            pricesMicroliraPerKWh: {
              t1: 3_600_000,
              t2: 4_800_000,
              t3: 2_100_000,
              distribution: 1_050_000,
            },
            taxes: [{ code: "KDV", rateBasisPoints: 2_000 }],
          },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/tariffs/active",
          headers: { authorization: `Bearer ${adminToken}` },
          payload: { tariffId: cliTariffId },
        })
      ).statusCode,
    ).toBe(200);

    // E1: scenarios lists all 4 real scenarios without mutating state
    const scenariosRes = await runViewerCli(["scenarios"], {
      fetchImpl: fetchAdapter,
      env: envSingleAdmin,
    });
    expect(scenariosRes.exitCode).toBe(0);
    for (const id of [
      "demonstration",
      "overload_protection",
      "grid_outage_voltage",
      "normal_day",
    ]) {
      expect(scenariosRes.stdout).toContain(id);
    }
    expect(scenariosRes.stdout).not.toContain(adminToken);

    // E2: run each of the 4 scenarios cleanly (also test `--` separator from pnpm on CMD)
    let latestViewerRunId = "";
    for (const scenarioId of [
      "demonstration",
      "overload_protection",
      "grid_outage_voltage",
      "normal_day",
    ]) {
      const runRes = await runViewerCli(["--", "run", scenarioId], {
        fetchImpl: fetchAdapter,
        env: envSingleAdmin,
      });
      expect(runRes.exitCode).toBe(0);
      expect(runRes.stdout).toContain(scenarioId);
      expect(runRes.stdout).toContain("SIM-0001-");
      expect(runRes.stdout).not.toContain(adminToken);
      const match = /Run ID:\s+(SIM-\S+)/.exec(runRes.stdout);
      expect(match?.[1]).toBeDefined();
      latestViewerRunId = match?.[1] ?? "";
    }

    // status reports the latest active Viewer run and does not leak token
    const statusRes = await runViewerCli(["status"], {
      fetchImpl: fetchAdapter,
      env: envSingleAdmin,
    });
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.stdout).toContain(latestViewerRunId);
    expect(statusRes.stdout).toContain("normal_day");
    expect(statusRes.stdout).not.toContain(adminToken);

    // Operational run stayed unchanged throughout CLI operations
    const opDashAfterCli = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: { authorization: `Bearer ${operatorToken}` },
    });
    expect(opDashAfterCli.json<{ run: { run_id: string } }>().run.run_id).toBe(opRunId);
    expect(
      opDashAfterCli.json<{ billing: { bill: { tariffId: string } } }>().billing.bill.tariffId,
    ).toBe(cliTariffId);

    // E5 & E6: invalid scenario rejected and preserves both active runs
    const badScenarioRes = await runViewerCli(["run", "nonexistent_scenario"], {
      fetchImpl: fetchAdapter,
      env: envSingleAdmin,
    });
    expect(badScenarioRes.exitCode).toBe(1);
    expect(badScenarioRes.stderr).toContain("Geçersiz senaryo ID");
    expect(badScenarioRes.stderr).not.toContain(adminToken);

    const viewerDashStill = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerDashStill.json<{ run: { run_id: string } }>().run.run_id).toBe(latestViewerRunId);
    expect(
      viewerDashStill.json<{ billing: { bill: { tariffId: string } } }>().billing.bill.tariffId,
    ).toBe(cliTariffId);

    // Security & ambiguity checks: multiple admins require explicit actor selection; --token rejected; loopback enforced
    const ambiguousAdmin = await runViewerCli(["status"], {
      fetchImpl: fetchAdapter,
      env: envMultiAdmin,
    });
    expect(ambiguousAdmin.exitCode).toBe(1);
    expect(ambiguousAdmin.stderr).toContain("admin-1");
    expect(ambiguousAdmin.stderr).toContain("admin-2");
    expect(ambiguousAdmin.stderr).not.toContain(adminToken);
    expect(ambiguousAdmin.stderr).not.toContain(secondAdminToken);

    const explicitAdmin = await runViewerCli(["status", "--actor", "admin-2"], {
      fetchImpl: fetchAdapter,
      env: envMultiAdmin,
    });
    expect(explicitAdmin.exitCode).toBe(0);
    expect(explicitAdmin.stdout).toContain(latestViewerRunId);

    const tokenArgRejected = await runViewerCli(["status", "--token", adminToken], {
      fetchImpl: fetchAdapter,
      env: envSingleAdmin,
    });
    expect(tokenArgRejected.exitCode).toBe(1);
    expect(tokenArgRejected.stderr).toContain("Token komut satırı argümanı olarak geçilemez");
    expect(tokenArgRejected.stderr).not.toContain(adminToken);

    expect(() =>
      resolveLoopbackBaseUrl({ AKILLI_SAYAC_HOST: "192.168.1.50", AKILLI_SAYAC_PORT: "3000" }),
    ).toThrow();
    expect(() =>
      selectAdminTokenRecord(
        JSON.stringify([{ actorId: "viewer-1", role: "viewer", token: viewerToken }]),
      ),
    ).toThrow();

    // E8: Viewer and Operator tokens cannot call Admin viewer simulation endpoints directly
    for (const nonAdminToken of [viewerToken, operatorToken]) {
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/viewer/simulation-runs",
            headers: { authorization: `Bearer ${nonAdminToken}` },
            payload: { scenario: "normal_day" },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/viewer/simulation-status",
            headers: { authorization: `Bearer ${nonAdminToken}` },
          })
        ).statusCode,
      ).toBe(403);
    }
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/viewer/simulation-runs",
          payload: { scenario: "normal_day" },
        })
      ).statusCode,
    ).toBe(401);
  });
});
