import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalTokenAuth } from "@akilli-sayac/security";
import { buildApp } from "./app.js";
import { loadConfig, resolveWorkspaceRoot } from "./config.js";
import { MeterDatabase } from "./database.js";
import {
  EVENT_COLUMNS,
  loadSimulinkImportPackage,
  MEASUREMENT_COLUMNS,
} from "./simulink-import.js";
import { FileRelaySimulatorAdapter } from "./simulator-adapter.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function makePackage(options: { fullDay?: boolean; brokenDigest?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "akilli-sayac-import-"));
  directories.push(directory);
  const fullDay = options.fullDay ?? false;
  const count = fullDay ? 1440 : 3;
  const startMinute = fullDay ? 0 : 10;
  const runId = "SIM-0001-20261122T183044-E5E0ACFB";
  const rows: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const minute = startMinute + index;
    const hour = Math.floor(minute / 60)
      .toString()
      .padStart(2, "0");
    const minutePart = (minute % 60).toString().padStart(2, "0");
    const total = fullDay ? (index + 1) * 0.001 : 1 + (index + 1) * 0.001;
    rows.push(
      [
        "SIM-0001",
        runId,
        `2026-11-22T${hour}:${minutePart}:00+03:00`,
        minute,
        1,
        fullDay && index < 2 ? 0 : 1,
        230,
        1,
        60,
        10,
        230,
        0.99,
        0.001,
        total.toFixed(6),
        total.toFixed(6),
        0,
        0,
        0,
        0,
        1,
        1,
        0,
        0,
        0,
        0,
        0.5,
        0,
      ].join(","),
    );
  }
  const measurementCsv = `${MEASUREMENT_COLUMNS.join(",")}\n${rows.join("\n")}\n`;
  const eventCsv = `${EVENT_COLUMNS.join(",")}\n`;
  const measurementFileName = fullDay
    ? "olcum_1dk_2026-11-22_TEST.csv"
    : "ornek_yazilim_olcum_TEST.csv";
  const eventFileName = fullDay ? "olaylar_2026-11-22_TEST.csv" : "ornek_yazilim_olaylar_TEST.csv";
  const metadataFileName = fullDay ? "meta_2026-11-22_TEST.json" : "ornek_yazilim_meta_TEST.json";
  writeFileSync(join(directory, measurementFileName), measurementCsv, "utf8");
  writeFileSync(join(directory, eventFileName), eventCsv, "utf8");
  const finalTotal = fullDay ? count * 0.001 : 1 + count * 0.001;
  const metadata = {
    sema_surumu: "1.0",
    run_id: runId,
    veri_turu: "test",
    kaynak: "Simulink simülasyonu; test fixture",
    sayac_id: "SIM-0001",
    gun: "2026-11-22",
    saat_dilimi: "+03:00",
    aralik_dk: 1,
    satir_sayisi: count,
    olay_sayisi: 0,
    dosyalar: {
      olcum: measurementFileName,
      olcum_sha256: options.brokenDigest ? "0".repeat(64) : digest(measurementCsv),
      olaylar: eventFileName,
      olaylar_sha256: digest(eventCsv),
    },
    sutunlar: MEASUREMENT_COLUMNS.map((ad) => ({ ad })),
    kontroller: [{ kontrol: "test", gecti: true, deger: "ok" }],
    gunluk_toplam: {
      e_toplam_kWh: finalTotal,
      e_t1_kWh: finalTotal,
      e_t2_kWh: 0,
      e_t3_kWh: 0,
      e_rend_kvarh: 0,
      e_rkap_kvarh: 0,
    },
    ...(fullDay ? {} : { ornek: { aciklama: "kısa yazılım fixture" } }),
  };
  writeFileSync(join(directory, metadataFileName), `${JSON.stringify(metadata)}\n`, "utf8");
  return { directory, metadataFileName, runId };
}

describe("Simulink contract 1.0 importer", () => {
  it("accepts a marked short fixture and stores it atomically by run_id", () => {
    const fixture = makePackage();
    const imported = loadSimulinkImportPackage(
      fixture.directory,
      fixture.metadataFileName,
      "SIM-0001",
    );
    expect(imported.fixture).toBe(true);
    expect(imported.measurements.length).toBe(3);

    const database = new MeterDatabase(":memory:");
    const first = database.ingestSimulinkPackage(imported, "operator-1");
    const duplicate = database.ingestSimulinkPackage(imported, "operator-1");
    expect(first).toMatchObject({ inserted: true, measurements: 3, events: 0 });
    expect(duplicate).toMatchObject({ inserted: false, runId: fixture.runId });
    expect(database.dashboard("SIM-0001", fixture.runId).run).toMatchObject({
      run_id: fixture.runId,
      trusted_source: 0,
    });
    database.close();
  });

  it("accepts a complete 1440-row day with the first two quality flags unset", () => {
    const fixture = makePackage({ fullDay: true });
    const imported = loadSimulinkImportPackage(
      fixture.directory,
      fixture.metadataFileName,
      "SIM-0001",
    );
    expect(imported.fixture).toBe(false);
    expect(imported.measurements.length).toBe(1440);
    expect(imported.measurements.slice(0, 2).every((row) => !row.valid)).toBe(true);
  });

  it("rejects a digest mismatch before any database write", () => {
    const fixture = makePackage({ brokenDigest: true });
    expect(() =>
      loadSimulinkImportPackage(fixture.directory, fixture.metadataFileName, "SIM-0001"),
    ).toThrow();
    try {
      loadSimulinkImportPackage(fixture.directory, fixture.metadataFileName, "SIM-0001");
    } catch (error) {
      expect(error).toMatchObject({ code: "CHECKSUM_MISMATCH" });
    }
  });

  it("imports through the authorized HTTP endpoint and rejects a replayed run", async () => {
    const fixture = makePackage();
    const database = new MeterDatabase(":memory:");
    const importToken = "operator-import-token-01";
    const auth = new LocalTokenAuth([
      { actorId: "operator-1", role: "operator", token: importToken },
    ]);
    const app = buildApp({
      database,
      auth,
      expectedMeterId: "SIM-0001",
      importDirectory: fixture.directory,
    });
    const request = {
      method: "POST" as const,
      url: "/api/v1/ami/import-file",
      headers: { authorization: `Bearer ${importToken}` },
      payload: { metadataFileName: fixture.metadataFileName },
    };
    const first = await app.inject(request);
    const replay = await app.inject(request);
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({
      imported: true,
      runId: fixture.runId,
      trustedPhysicalMeterData: false,
    });
    expect(replay.statusCode).toBe(409);
    await app.close();
    database.close();
  });

  it("imports committed MATLAB R2026b Contract 1.0 fixtures and verifies dashboard, measurements, and duplicate run_id rejection", async () => {
    const workspaceRoot = resolveWorkspaceRoot();
    const fixtureDir = resolve(workspaceRoot, "simulink/ornek_veri");
    const importDir = mkdtempSync(join(tmpdir(), "akilli-sayac-real-fixture-"));
    directories.push(importDir);

    for (const file of [
      "ornek_asiri_guc_meta_TEST.json",
      "ornek_asiri_guc_olcum_TEST.csv",
      "ornek_asiri_guc_olaylar_TEST.csv",
      "ornek_kesinti_meta_TEST.json",
      "ornek_kesinti_olcum_TEST.csv",
      "ornek_kesinti_olaylar_TEST.csv",
    ]) {
      copyFileSync(join(fixtureDir, file), join(importDir, file));
    }

    const database = new MeterDatabase(":memory:");
    const operatorToken = "operator-real-fixture-01";
    const auth = new LocalTokenAuth([
      { actorId: "operator-1", role: "operator", token: operatorToken },
    ]);
    const app = buildApp({
      database,
      auth,
      expectedMeterId: "SIM-0001",
      importDirectory: importDir,
    });
    const headers = { authorization: `Bearer ${operatorToken}` };

    const importRes = await app.inject({
      method: "POST",
      url: "/api/v1/ami/import-file",
      headers,
      payload: { metadataFileName: "ornek_asiri_guc_meta_TEST.json" },
    });
    expect(importRes.statusCode).toBe(201);
    const importBody = importRes.json<{
      imported: boolean;
      runId: string;
      measurementCount: number;
      eventCount: number;
      dataSource: string;
      trustedPhysicalMeterData: boolean;
    }>();
    expect(importBody).toMatchObject({
      imported: true,
      runId: "SIM-0001-20261122T183044-E5E0ACFB",
      measurementCount: 36,
      eventCount: 6,
      trustedPhysicalMeterData: false,
    });
    expect(importBody.dataSource).toContain("Simulink simülasyonu");

    // Second fixture from the same simulation run_id must be rejected cleanly with 409
    const dupRes = await app.inject({
      method: "POST",
      url: "/api/v1/ami/import-file",
      headers,
      payload: { metadataFileName: "ornek_kesinti_meta_TEST.json" },
    });
    expect(dupRes.statusCode).toBe(409);

    const runsRes = await app.inject({
      method: "GET",
      url: "/api/v1/simulation-runs",
      headers,
    });
    expect(runsRes.statusCode).toBe(200);
    expect(runsRes.json<{ runs: Array<{ run_id: string; is_fixture: number }> }>().runs).toEqual([
      expect.objectContaining({
        run_id: "SIM-0001-20261122T183044-E5E0ACFB",
        is_fixture: 1,
      }),
    ]);

    const dashRes = await app.inject({
      method: "GET",
      url: `/api/v1/dashboard?runId=${importBody.runId}`,
      headers,
    });
    expect(dashRes.statusCode).toBe(200);
    const dash = dashRes.json<{
      dataStatus: string;
      trustedPhysicalMeterData: boolean;
      run: { run_id: string; is_fixture: number; trusted_source: number };
      measurement: { voltage_rms_v: number; relay_closed: number; relay_command: number };
      events: Array<{ event_code: number }>;
    }>();
    expect(dash.dataStatus).toBe("Simulated");
    expect(dash.trustedPhysicalMeterData).toBe(false);
    expect(dash.run).toMatchObject({
      run_id: importBody.runId,
      is_fixture: 1,
      trusted_source: 0,
    });
    expect(dash.measurement.voltage_rms_v).toBeGreaterThan(200);
    expect(dash.events).toHaveLength(6);

    const series1m = await app.inject({
      method: "GET",
      url: `/api/v1/simulation-runs/${importBody.runId}/measurements?bucketMinutes=1`,
      headers,
    });
    expect(series1m.statusCode).toBe(200);
    expect(series1m.json<{ measurements: unknown[] }>().measurements).toHaveLength(36);

    const series15m = await app.inject({
      method: "GET",
      url: `/api/v1/simulation-runs/${importBody.runId}/measurements?bucketMinutes=15`,
      headers,
    });
    expect(series15m.statusCode).toBe(200);
    expect(
      series15m.json<{ measurements: unknown[] }>().measurements.length,
    ).toBeGreaterThanOrEqual(2);

    await app.close();
    database.close();
  });

  it("imports ornek_kesinti_meta_TEST.json cleanly and resolves workspace-root paths independent of cwd", () => {
    const workspaceRoot = resolveWorkspaceRoot();
    const pkg = loadSimulinkImportPackage(
      resolve(workspaceRoot, "simulink/ornek_veri"),
      "ornek_kesinti_meta_TEST.json",
      "SIM-0001",
    );
    expect(pkg.fixture).toBe(true);
    expect(pkg.measurements).toHaveLength(21);
    expect(pkg.events).toHaveLength(4);
    expect(pkg.measurements.some((row) => row.status === 4)).toBe(true);

    // Workspace-root config & relay exchange directory resolve to repo root even when cwd is apps/api
    const apiDistDir = resolve(workspaceRoot, "apps/api/dist");
    expect(resolveWorkspaceRoot(apiDistDir)).toBe(workspaceRoot);
    const cfg = loadConfig(
      { AKILLI_SAYAC_DB_PATH: "./data/akilli-sayac.sqlite", AKILLI_SAYAC_IMPORT_DIR: "./imports" },
      resolveWorkspaceRoot(apiDistDir),
    );
    expect(cfg.databasePath).toBe(resolve(workspaceRoot, "data/akilli-sayac.sqlite"));
    expect(cfg.importDirectory).toBe(resolve(workspaceRoot, "imports"));
    const adapter = new FileRelaySimulatorAdapter();
    expect(adapter.exchangeDir).toBe(resolve(workspaceRoot, "simulink/role_komutlari"));

    // Web index.html keeps strict production CSP without unsafe-inline
    const webHtml = readFileSync(resolve(workspaceRoot, "apps/web/index.html"), "utf8");
    expect(webHtml).toContain("script-src 'self'; style-src 'self'");
    expect(webHtml).not.toContain("unsafe-inline");
  });
});
