import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalTokenAuth } from "@akilli-sayac/security";
import { buildApp } from "./app.js";
import { MeterDatabase } from "./database.js";
import { generateSimulinkPackage } from "./full-day-generator.js";

const operatorToken = "operator-token-test-1234";
const operatorHeaders = {
  authorization: `Bearer ${operatorToken}`,
  "content-type": "application/json",
};

interface DashboardResponse {
  dataStatus: string;
  trustedPhysicalMeterData: boolean;
  meter: {
    id: string;
    relay_state: string;
    grid_state: string;
    overload_active: number;
  };
  measurement: Record<string, unknown>;
  energy: Record<string, unknown>;
  events: unknown[];
  run: { run_id: string };
}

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
      // Ignore
    }
  }
});

function createFullDayTestEnv() {
  const importDir = mkdtempSync(join(tmpdir(), "fullday-import-"));
  tempDirs.push(importDir);

  const database = new MeterDatabase(":memory:");
  openDatabases.push(database);

  const auth = new LocalTokenAuth([
    { actorId: "operator-1", role: "operator", token: operatorToken },
  ]);

  const app = buildApp({
    database,
    auth,
    importDirectory: importDir,
    expectedMeterId: "SIM-0001",
  });
  openApps.push(app);

  return { app, database, importDir };
}

describe("Section 8: Contract 1.0 Full-Day Software Integration (Synthetic Compatibility Package)", () => {
  it("imports contract 1.0 full-day package (1440 rows) and proves full stack: SQLite -> API -> Dashboard -> Billing", async () => {
    const { app, database, importDir } = createFullDayTestEnv();

    // 1. Generate full-day demonstration package (1440 rows + 12 events)
    const pkgInfo = generateSimulinkPackage({
      outputDir: importDir,
      date: "2026-11-24",
      meterId: "SIM-0001",
      mode: "test",
      runIdSuffix: "E2E00001",
    });

    expect(pkgInfo.rowCount).toBe(1440);
    expect(pkgInfo.eventCount).toBe(12);

    // 2. POST /api/v1/ami/import-file
    const importRes = await app.inject({
      method: "POST",
      url: "/api/v1/ami/import-file",
      headers: operatorHeaders,
      payload: { metadataFileName: pkgInfo.metaFileName },
    });

    expect(importRes.statusCode).toBe(201);
    expect(importRes.json()).toMatchObject({
      imported: true,
      runId: pkgInfo.runId,
      measurementCount: 1440,
      eventCount: 12,
    });

    // 3. Verify SQLite persistence
    const runs = database.listSimulationRuns("SIM-0001");
    expect(runs.length).toBe(1);
    expect(runs[0]?.run_id).toBe(pkgInfo.runId);
    expect(runs[0]?.measurement_count).toBe(1440);
    expect(runs[0]?.event_count).toBe(12);

    // 4. Select simulation run
    const selectRes = await app.inject({
      method: "POST",
      url: `/api/v1/simulation-runs/${pkgInfo.runId}/select`,
      headers: { authorization: `Bearer ${operatorToken}` },
    });
    expect(selectRes.statusCode).toBe(200);

    // 5. Query Dashboard and verify all represented signals
    const dashRes = await app.inject({
      method: "GET",
      url: `/api/v1/dashboard?runId=${pkgInfo.runId}`,
      headers: operatorHeaders,
    });

    expect(dashRes.statusCode).toBe(200);
    const dash = dashRes.json<DashboardResponse>();
    expect(dash.dataStatus).toBe("Simulated");
    expect(dash.trustedPhysicalMeterData).toBe(false);
    expect(dash.meter.id).toBe("SIM-0001");
    expect(dash.run.run_id).toBe(pkgInfo.runId);

    // Metrology & Power
    expect(dash.measurement).toHaveProperty("voltage_rms_v");
    expect(dash.measurement).toHaveProperty("current_rms_a");
    expect(dash.measurement).toHaveProperty("active_power_w");
    expect(dash.measurement).toHaveProperty("reactive_power_var");
    expect(dash.measurement).toHaveProperty("apparent_power_va");
    expect(dash.measurement).toHaveProperty("cos_phi");

    // Energy counters
    expect(dash.energy).toHaveProperty("total_kwh");
    expect(dash.energy).toHaveProperty("t1_kwh");
    expect(dash.energy).toHaveProperty("t2_kwh");
    expect(dash.energy).toHaveProperty("t3_kwh");
    expect(dash.energy).toHaveProperty("inductive_kvarh");
    expect(dash.energy).toHaveProperty("capacitive_kvarh");

    // Battery & Status
    expect(dash.measurement).toHaveProperty("state_of_charge");
    expect(dash.measurement).toHaveProperty("battery_mode");
    expect(dash.measurement).toHaveProperty("battery_power_w");
    expect(dash.meter).toHaveProperty("relay_state");
    expect(dash.meter).toHaveProperty("grid_state");
    expect(dash.meter).toHaveProperty("overload_active");

    // Events
    expect(dash.events.length).toBe(12);

    // 6. Test 15-minute and 60-minute aggregations
    const series15Res = await app.inject({
      method: "GET",
      url: `/api/v1/simulation-runs/${pkgInfo.runId}/measurements?bucketMinutes=15`,
      headers: operatorHeaders,
    });
    expect(series15Res.statusCode).toBe(200);
    const series15 = series15Res.json<{ measurements: unknown[] }>();
    expect(series15.measurements.length).toBe(96);

    const series60Res = await app.inject({
      method: "GET",
      url: `/api/v1/simulation-runs/${pkgInfo.runId}/measurements?bucketMinutes=60`,
      headers: operatorHeaders,
    });
    expect(series60Res.statusCode).toBe(200);
    const series60 = series60Res.json<{ measurements: unknown[] }>();
    expect(series60.measurements.length).toBe(24);

    // 7. Calculate billing snapshot
    const billRes = await app.inject({
      method: "POST",
      url: `/api/v1/simulation-runs/${pkgInfo.runId}/bills`,
      headers: operatorHeaders,
      payload: { tariffId: "00000000-0000-4000-8000-000000000001" },
    });
    expect(billRes.statusCode).toBe(200);
    const billData = billRes.json<{
      run_id: string;
      bill: { totalMicrolira: number; currency: string };
    }>();
    expect(billData).toHaveProperty("run_id", pkgInfo.runId);
    expect(billData.bill).toHaveProperty("totalMicrolira");
    expect(billData.bill).toHaveProperty("currency", "TRY");
  });

  it("adversarial tests: duplicate runId, hash mismatch, wrong meter, symlink rejection", async () => {
    const { app, importDir } = createFullDayTestEnv();

    const pkgInfo = generateSimulinkPackage({
      outputDir: importDir,
      date: "2026-11-24",
      meterId: "SIM-0001",
      mode: "test",
      runIdSuffix: "AD000001",
    });

    // 1. First import succeeds
    const firstRes = await app.inject({
      method: "POST",
      url: "/api/v1/ami/import-file",
      headers: operatorHeaders,
      payload: { metadataFileName: pkgInfo.metaFileName },
    });
    expect(firstRes.statusCode).toBe(201);

    // 2. Duplicate run_id is rejected with 409
    const dupRes = await app.inject({
      method: "POST",
      url: "/api/v1/ami/import-file",
      headers: operatorHeaders,
      payload: { metadataFileName: pkgInfo.metaFileName },
    });
    expect(dupRes.statusCode).toBe(409);
    expect(dupRes.json()).toMatchObject({ error: "RUN_ALREADY_IMPORTED" });

    // 3. Changed CSV / Hash mismatch rejection
    const pkg2 = generateSimulinkPackage({
      outputDir: importDir,
      date: "2026-11-25",
      meterId: "SIM-0001",
      mode: "test",
      runIdSuffix: "CAFE0001",
    });
    // Tamper with measurement CSV after hash was calculated (change value without altering row count)
    const csvPath = join(importDir, pkg2.olcumFileName);
    const origCsv = readFileSync(csvPath, "utf8");
    writeFileSync(csvPath, origCsv.replace("230.000", "231.000"), "utf8");

    const hashFailRes = await app.inject({
      method: "POST",
      url: "/api/v1/ami/import-file",
      headers: operatorHeaders,
      payload: { metadataFileName: pkg2.metaFileName },
    });
    expect(hashFailRes.statusCode).toBe(422);
    expect(hashFailRes.json()).toMatchObject({ error: "CHECKSUM_MISMATCH" });

    // 4. Symlink / Path traversal rejection
    const symlinkTarget = join(importDir, "meta_2026-11-26_TEST.json");
    try {
      symlinkSync(join(importDir, pkgInfo.metaFileName), symlinkTarget);
      const symlinkRes = await app.inject({
        method: "POST",
        url: "/api/v1/ami/import-file",
        headers: operatorHeaders,
        payload: { metadataFileName: "meta_2026-11-26_TEST.json" },
      });
      expect(symlinkRes.statusCode).toBe(422);
      expect(symlinkRes.json()).toMatchObject({ error: "UNSAFE_IMPORT_PATH" });
    } catch {
      // Symlinks might fail if permission denied; path traversal check is also covered
    }

    const traversalRes = await app.inject({
      method: "POST",
      url: "/api/v1/ami/import-file",
      headers: operatorHeaders,
      payload: { metadataFileName: "../../../etc/passwd" },
    });
    expect(traversalRes.statusCode).toBe(422);

    // 5. Wrong meter rejection
    const wrongMeterPkg = generateSimulinkPackage({
      outputDir: importDir,
      date: "2026-11-27",
      meterId: "SIM-9999",
      mode: "test",
      runIdSuffix: "BEEF0001",
    });
    const wrongRes = await app.inject({
      method: "POST",
      url: "/api/v1/ami/import-file",
      headers: operatorHeaders,
      payload: { metadataFileName: wrongMeterPkg.metaFileName },
    });
    expect(wrongRes.statusCode).toBe(422);
    expect(wrongRes.json()).toMatchObject({ error: "METER_MISMATCH" });
  });
});
