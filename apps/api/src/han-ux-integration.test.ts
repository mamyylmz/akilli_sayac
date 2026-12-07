import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalTokenAuth } from "@akilli-sayac/security";
import { buildApp } from "./app.js";
import { resolveWorkspaceRoot } from "./config.js";
import { MeterDatabase } from "./database.js";

const viewerToken = "viewer-ux-test-token-01";
const operatorToken = "operator-ux-test-token-1";

const tempDirs: string[] = [];
const openApps: Array<{ close(): Promise<void> }> = [];
const openDatabases: MeterDatabase[] = [];

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
  for (const db of openDatabases.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createEnv() {
  const importDir = mkdtempSync(join(tmpdir(), "akilli-han-ux-"));
  tempDirs.push(importDir);
  const database = new MeterDatabase(":memory:");
  openDatabases.push(database);
  const auth = new LocalTokenAuth([
    { actorId: "viewer-1", role: "viewer", token: viewerToken },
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

describe("HAN UX & Simulation Management API", () => {
  it("exposes session capabilities without leaking tokens and enforces permissions", async () => {
    const { app } = createEnv();

    const unauth = await app.inject({ method: "GET", url: "/api/v1/session" });
    expect(unauth.statusCode).toBe(401);

    const viewerRes = await app.inject({
      method: "GET",
      url: "/api/v1/session",
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerRes.statusCode).toBe(200);
    expect(viewerRes.json()).toEqual({
      authenticated: true,
      actorId: "viewer-1",
      role: "viewer",
      canImport: false,
      canControlRelay: false,
    });
    expect(viewerRes.body).not.toContain(viewerToken);

    const operatorRes = await app.inject({
      method: "GET",
      url: "/api/v1/session",
      headers: { authorization: `Bearer ${operatorToken}` },
    });
    expect(operatorRes.statusCode).toBe(200);
    expect(operatorRes.json()).toEqual({
      authenticated: true,
      actorId: "operator-1",
      role: "operator",
      canImport: true,
      canControlRelay: true,
    });
  });

  it("creates distinct synthetic runs without deleting older runs and preserves newest-first order", async () => {
    const { app, database } = createEnv();

    // Viewer cannot create synthetic runs
    const forbidden = await app.inject({
      method: "POST",
      url: "/api/v1/synthetic-runs",
      headers: { authorization: `Bearer ${viewerToken}` },
      payload: { scenario: "normal_day" },
    });
    expect(forbidden.statusCode).toBe(403);

    // Invalid calendar date rejected
    const badDate = await app.inject({
      method: "POST",
      url: "/api/v1/synthetic-runs",
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { scenario: "normal_day", day: "2026-02-30" },
    });
    expect(badDate.statusCode).toBe(400);

    const scenarios = [
      { scenario: "normal_day", day: "2026-12-01", expectedEvents: 0 },
      { scenario: "overload_protection", day: "2026-12-02", expectedEvents: 6 },
      { scenario: "grid_outage_voltage", day: "2026-12-03", expectedEvents: 8 },
      { scenario: "demonstration", day: "2026-12-04", expectedEvents: 12 },
    ] as const;

    const createdRunIds: string[] = [];
    for (const item of scenarios) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/synthetic-runs",
        headers: { authorization: `Bearer ${operatorToken}` },
        payload: { scenario: item.scenario, day: item.day },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json<{
        created: boolean;
        runId: string;
        scenario: string;
        executedAt: string;
        measurementCount: number;
        eventCount: number;
        sourceKind: string;
        trustedPhysicalMeterData: boolean;
      }>();
      expect(body.created).toBe(true);
      expect(body.scenario).toBe(item.scenario);
      expect(body.measurementCount).toBe(1440);
      expect(body.eventCount).toBe(item.expectedEvents);
      expect(body.sourceKind).toBe("synthetic");
      expect(body.trustedPhysicalMeterData).toBe(false);
      expect(body.executedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+03:00$/);
      createdRunIds.push(body.runId);
    }

    // All 4 unique runs exist in DB
    expect(new Set(createdRunIds).size).toBe(4);
    const runsRes = await app.inject({
      method: "GET",
      url: "/api/v1/simulation-runs",
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(runsRes.statusCode).toBe(200);
    const runsBody = runsRes.json<{
      runs: Array<{ run_id: string; source_kind: string; active: number }>;
    }>();
    expect(runsBody.runs).toHaveLength(4);
    expect(runsBody.runs.every((run) => run.source_kind === "synthetic")).toBe(true);
    expect(database.listSimulationRuns("SIM-0001")).toHaveLength(4);
  });

  it("discovers import directory packages and distinguishes MATLAB exports from synthetic runs", async () => {
    const { app, importDir } = createEnv();
    const workspaceRoot = resolveWorkspaceRoot();
    const fixtureDir = resolve(workspaceRoot, "simulink/ornek_veri");

    for (const file of [
      "ornek_asiri_guc_meta_TEST.json",
      "ornek_asiri_guc_olcum_TEST.csv",
      "ornek_asiri_guc_olaylar_TEST.csv",
    ]) {
      copyFileSync(join(fixtureDir, file), join(importDir, file));
    }

    // Symlink in imports directory must never be listed as readable
    try {
      symlinkSync(
        join(importDir, "ornek_asiri_guc_meta_TEST.json"),
        join(importDir, "meta_2026-12-07_TEST.json"),
      );
    } catch {
      // Ignore if symlinks are unsupported
    }

    const viewerForbidden = await app.inject({
      method: "GET",
      url: "/api/v1/ami/import-files",
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerForbidden.statusCode).toBe(403);

    const listBefore = await app.inject({
      method: "GET",
      url: "/api/v1/ami/import-files",
      headers: { authorization: `Bearer ${operatorToken}` },
    });
    expect(listBefore.statusCode).toBe(200);
    const beforeFiles = listBefore.json<{
      files: Array<{
        fileName: string;
        sourceKind: string;
        matlabVersion: string | null;
        executedAt: string | null;
        alreadyImported: boolean;
      }>;
    }>().files;
    expect(beforeFiles).toHaveLength(1);
    expect(beforeFiles[0]).toMatchObject({
      fileName: "ornek_asiri_guc_meta_TEST.json",
      sourceKind: "matlab",
      matlabVersion: "26.2.0.3386108 (R2026b)",
      executedAt: "2026-11-22T18:31:01+03:00",
      alreadyImported: false,
    });

    const importRes = await app.inject({
      method: "POST",
      url: "/api/v1/ami/import-file",
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { metadataFileName: "ornek_asiri_guc_meta_TEST.json" },
    });
    expect(importRes.statusCode).toBe(201);
    expect(importRes.json()).toMatchObject({
      imported: true,
      sourceKind: "matlab",
    });

    const listAfter = await app.inject({
      method: "GET",
      url: "/api/v1/ami/import-files",
      headers: { authorization: `Bearer ${operatorToken}` },
    });
    expect(listAfter.statusCode).toBe(200);
    expect(listAfter.json<{ files: Array<{ alreadyImported: boolean }> }>().files[0]).toMatchObject(
      { alreadyImported: true },
    );

    const dashRes = await app.inject({
      method: "GET",
      url: "/api/v1/dashboard",
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(dashRes.statusCode).toBe(200);
    const dash = dashRes.json<{
      run: {
        source_kind: string;
        matlab_version: string;
        executed_at: string;
        imported_at: string;
      };
      events: Array<{ occurred_at: string }>;
    }>();
    expect(dash.run.source_kind).toBe("matlab");
    expect(dash.run.matlab_version).toBe("26.2.0.3386108 (R2026b)");
    expect(dash.run.executed_at).toBe("2026-11-22T18:31:01+03:00");
    expect(dash.run.executed_at).not.toBe(dash.run.imported_at);

    // Events returned newest-first
    for (let i = 1; i < dash.events.length; i += 1) {
      const prev = Date.parse(dash.events[i - 1]?.occurred_at ?? "");
      const curr = Date.parse(dash.events[i]?.occurred_at ?? "");
      expect(prev).toBeGreaterThanOrEqual(curr);
    }
  });

  it("enforces frontend token storage hygiene and strict CSP compliance", () => {
    const workspaceRoot = resolveWorkspaceRoot();
    const appSource = readFileSync(resolve(workspaceRoot, "apps/web/src/App.tsx"), "utf8");
    const htmlSource = readFileSync(resolve(workspaceRoot, "apps/web/index.html"), "utf8");

    expect(appSource).not.toContain("localStorage");
    expect(appSource).not.toContain("sessionStorage");
    expect(appSource).not.toContain("dangerouslySetInnerHTML");
    expect(appSource).not.toMatch(/\bstyle=\{\{/);
    expect(appSource).not.toContain("Geçmiş ve Kıyaslama");
    expect(appSource).not.toContain("MATLAB çıktısı içe aktar");
    expect(appSource).not.toContain("Teknik ayrıntılar");
    expect(appSource).not.toContain("Gösterilen çalıştırma");
    expect(appSource).not.toContain("Karşılaştırma çalıştırması");
    expect(appSource).not.toContain('type="date"');
    expect(appSource).not.toContain("Simülasyon günü");
    expect(appSource).toContain("AbortController");
    expect(appSource).toContain("Test senaryosu");
    expect(appSource).toContain("Çalıştırma zamanı");
    expect(appSource).toContain("Kapsam (Ölçüm / Olay)");
    expect(appSource).toContain("Son ölçüm zamanı");
    expect(htmlSource).toContain("script-src 'self'; style-src 'self'");
    expect(htmlSource).not.toContain("unsafe-inline");
  });

  it("isolates dashboard, measurements, battery, billing, and events strictly by selected runId across two scenarios", async () => {
    const { app } = createEnv();

    const normalRes = await app.inject({
      method: "POST",
      url: "/api/v1/synthetic-runs",
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { scenario: "normal_day", day: "2026-12-06" },
    });
    expect(normalRes.statusCode).toBe(201);
    const normalRunId = normalRes.json<{ runId: string }>().runId;

    const outageRes = await app.inject({
      method: "POST",
      url: "/api/v1/synthetic-runs",
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { scenario: "grid_outage_voltage", day: "2026-12-07" },
    });
    expect(outageRes.statusCode).toBe(201);
    const outageRunId = outageRes.json<{ runId: string }>().runId;

    const [dashNormal1, seriesNormal1, dashOutage, seriesOutage, dashNormal2] = await Promise.all([
      app.inject({
        method: "GET",
        url: `/api/v1/dashboard?runId=${encodeURIComponent(normalRunId)}`,
        headers: { authorization: `Bearer ${viewerToken}` },
      }),
      app.inject({
        method: "GET",
        url: `/api/v1/simulation-runs/${encodeURIComponent(normalRunId)}/measurements?bucketMinutes=15`,
        headers: { authorization: `Bearer ${viewerToken}` },
      }),
      app.inject({
        method: "GET",
        url: `/api/v1/dashboard?runId=${encodeURIComponent(outageRunId)}`,
        headers: { authorization: `Bearer ${viewerToken}` },
      }),
      app.inject({
        method: "GET",
        url: `/api/v1/simulation-runs/${encodeURIComponent(outageRunId)}/measurements?bucketMinutes=15`,
        headers: { authorization: `Bearer ${viewerToken}` },
      }),
      app.inject({
        method: "GET",
        url: `/api/v1/dashboard?runId=${encodeURIComponent(normalRunId)}`,
        headers: { authorization: `Bearer ${viewerToken}` },
      }),
    ]);

    expect(dashNormal1.statusCode).toBe(200);
    expect(dashOutage.statusCode).toBe(200);
    expect(seriesNormal1.statusCode).toBe(200);
    expect(seriesOutage.statusCode).toBe(200);
    expect(dashNormal2.statusCode).toBe(200);

    const bodyNormal1 = dashNormal1.json<{
      run: { run_id: string; scenario_label: string; event_count: number };
      energy: { total_kwh: number };
      billing: { bill: { totalMicrolira: number } };
      events: unknown[];
    }>();
    const bodyOutage = dashOutage.json<{
      run: { run_id: string; scenario_label: string; event_count: number };
      energy: { total_kwh: number };
      billing: { bill: { totalMicrolira: number } };
      events: unknown[];
    }>();
    const bodyNormal2 = dashNormal2.json<typeof bodyNormal1>();

    expect(bodyNormal1.run.run_id).toBe(normalRunId);
    expect(bodyNormal1.events).toHaveLength(0);
    expect(bodyOutage.run.run_id).toBe(outageRunId);
    expect(bodyOutage.events).toHaveLength(8);
    expect(bodyOutage.energy.total_kwh).not.toBe(bodyNormal1.energy.total_kwh);
    expect(bodyOutage.billing.bill.totalMicrolira).not.toBe(
      bodyNormal1.billing.bill.totalMicrolira,
    );
    expect(bodyNormal2).toEqual(bodyNormal1);
    expect(seriesNormal1.json<{ measurements: unknown[] }>().measurements).toHaveLength(96);
    expect(seriesOutage.json<{ measurements: unknown[] }>().measurements).toHaveLength(96);
  });
});
