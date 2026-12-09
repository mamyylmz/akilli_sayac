import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";
import {
  createHanSessionController,
  SESSION_EXPIRED_ERROR_MESSAGE,
  type DashboardResponse,
  type SeriesPoint,
  type SessionInfo,
} from "./session-controller.js";
import type { SimulationRun } from "./simulation-utils.js";
import type { TariffItem } from "./tariff-utils.js";

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRun(runId = "SIM-0001-20261206T193000-A1B2C3D4"): SimulationRun {
  return {
    run_id: runId,
    meter_id: "SIM-0001",
    data_type: "test",
    is_fixture: 0,
    day: "2026-12-06",
    timezone: "+03:00",
    measurement_count: 1440,
    event_count: 1,
    source: "Deterministik sentetik uretici",
    trusted_source: 0,
    executed_at: "2026-12-06T19:30:00+03:00",
    imported_at: "2026-12-06T19:31:00.000Z",
    source_kind: "synthetic",
    scenario_id: "demonstration",
    scenario_label: "Tam Gün Gösteri Testi",
    active: 1,
  };
}

function makeDashboard(runId = "SIM-0001-20261206T193000-A1B2C3D4"): DashboardResponse {
  return {
    dataStatus: "Simulated",
    trustedPhysicalMeterData: false,
    run: makeRun(runId),
    meter: {
      id: "SIM-0001",
      relay_state: "energized",
      grid_state: "available",
      overload_active: 0,
    },
    measurement: {
      measured_at: "2026-12-06T23:59:00+03:00",
      valid: 1,
      voltage_rms_v: 230.5,
      current_rms_a: 4.2,
      active_power_w: 920,
      reactive_power_var: 110,
      apparent_power_va: 926.5,
      cos_phi: 0.993,
      relay_closed: 1,
      relay_command: 1,
      battery_power_w: -250,
      state_of_charge: 0.72,
      battery_mode: 1,
    },
    energy: {
      total_kwh: 12.45,
      t1_kwh: 4.1,
      t2_kwh: 5.2,
      t3_kwh: 3.15,
      inductive_kvarh: 0.4,
      capacitive_kvarh: 0.1,
    },
    billing: {
      excluded_net_export_wh: 0,
      tariff: {
        name: "Yerel demonstrasyon üç zamanlı tarife",
        demonstration: true,
        pricesMicroliraPerKWh: {
          t1: 2_500_000,
          t2: 3_500_000,
          t3: 1_750_000,
          distribution: 1_000_000,
        },
      },
      bill: {
        totalMicrolira: 48_500_000,
        demonstration: true,
        tariffId: "00000000-0000-4000-8000-000000000001",
      },
    },
    events: [
      {
        id: "ev-1",
        occurred_at: "2026-12-06T18:10:00+03:00",
        event_code: 11,
        event_name: "Şebeke normale döndü",
      },
    ],
  };
}

function makeSeries(): SeriesPoint[] {
  return [
    {
      minute: 0,
      measured_at: "2026-12-06T00:00:00+03:00",
      valid_count: 15,
      invalid_count: 0,
      active_power_w: 500,
      interval_energy_kwh: 0.125,
      battery_power_w: -100,
      state_of_charge: 0.6,
      overload_warning: 0,
    },
    {
      minute: 360,
      measured_at: "2026-12-06T06:00:00+03:00",
      valid_count: 15,
      invalid_count: 0,
      active_power_w: 900,
      interval_energy_kwh: 0.225,
      battery_power_w: 0,
      state_of_charge: 0.75,
      overload_warning: 0,
    },
  ];
}

function sessionForRole(role: "viewer" | "operator" | "admin"): SessionInfo {
  const canWrite = role === "operator" || role === "admin";
  return {
    authenticated: true,
    actorId: `local-${role}`,
    role,
    canImport: canWrite,
    canControlRelay: canWrite,
  };
}

describe("Frontend session management and RBAC UI (SEC-003)", () => {
  it("renders read-only dashboard for viewer and enables synthetic test execution for operator and admin", async () => {
    const tokens: Record<string, "viewer" | "operator" | "admin"> = {
      "viewer-token-valid-1": "viewer",
      "operator-token-valid": "operator",
      "admin-token-valid-01": "admin",
    };

    const runId = "SIM-0001-20261206T193000-A1B2C3D4";
    const createdRunId = "SIM-0001-20261207T100000-CAFEBABE";
    const runs = [makeRun(runId)];

    const fetchMock: typeof fetch = (input, init) => {
      const url = requestUrl(input);
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      const token = auth.replace(/^Bearer /, "");
      const role = tokens[token];
      if (!role) return Promise.resolve(jsonResponse({ error: "UNAUTHENTICATED" }, 401));

      if (url.endsWith("/api/v1/session"))
        return Promise.resolve(jsonResponse(sessionForRole(role)));
      if (url.endsWith("/api/v1/simulation-runs")) return Promise.resolve(jsonResponse({ runs }));
      if (url.endsWith("/api/v1/synthetic-scenarios")) {
        return Promise.resolve(jsonResponse({ scenarios: [] }));
      }
      if (url.includes("/api/v1/dashboard")) {
        const currentRunId = url.includes(createdRunId) ? createdRunId : runId;
        return Promise.resolve(jsonResponse(makeDashboard(currentRunId)));
      }
      if (url.includes("/measurements")) {
        return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
      }
      if (url.endsWith("/api/v1/synthetic-runs") && init?.method === "POST") {
        if (role === "viewer") {
          return Promise.resolve(
            jsonResponse({ error: "FORBIDDEN", message: "Permission is required" }, 403),
          );
        }
        runs.unshift(makeRun(createdRunId));
        return Promise.resolve(
          jsonResponse({ runId: createdRunId, measurementCount: 1440, eventCount: 0 }, 201),
        );
      }
      return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
    };

    const controller = createHanSessionController({
      fetchImpl: fetchMock,
      now: () => new Date("2026-12-01T12:00:00+03:00"),
    });

    // Viewer connects and views dashboard + billing + chart + battery + events read-only
    await controller.connect("viewer-token-valid-1");
    expect(controller.getSnapshot().connected).toBe(true);
    expect(controller.getSnapshot().session?.role).toBe("viewer");
    expect(controller.getSnapshot().session?.canImport).toBe(false);
    expect(controller.getSnapshot().dashboard?.billing?.bill?.totalMicrolira).toBe(48_500_000);

    const viewerHtml = renderToStaticMarkup(createElement(App, { controller }));
    expect(viewerHtml).toContain("Bağlı · viewer");
    expect(viewerHtml).toContain("Salt okunur izleme");
    expect(viewerHtml).not.toContain("Simülasyon Yönetimi");
    expect(viewerHtml).not.toContain("Yeni test oluştur");
    expect(viewerHtml).not.toContain("new-test-title");
    expect(viewerHtml).not.toContain("Testi başlat");
    expect(viewerHtml).toContain("Faturalandırma");
    expect(viewerHtml).toContain("48,50");
    expect(viewerHtml).toContain("Batarya yönetimi");
    expect(viewerHtml).toContain("Şebeke olayları");

    // Operator connects and runs synthetic test
    await controller.connect("operator-token-valid");
    expect(controller.getSnapshot().session?.role).toBe("operator");
    expect(controller.getSnapshot().session?.canImport).toBe(true);
    const operatorHtml = renderToStaticMarkup(createElement(App, { controller }));
    expect(operatorHtml).toContain("Simülasyon Yönetimi");
    expect(operatorHtml).toContain("Testi başlat");
    await controller.runSyntheticTest();
    expect(controller.getSnapshot().selectedRunId).toBe(createdRunId);

    // Admin connects and can also run synthetic test
    await controller.connect("admin-token-valid-01");
    expect(controller.getSnapshot().session?.role).toBe("admin");
    expect(controller.getSnapshot().session?.canImport).toBe(true);
    const adminHtml = renderToStaticMarkup(createElement(App, { controller }));
    expect(adminHtml).toContain("Bağlı · admin");
    expect(adminHtml).toContain("Simülasyon Yönetimi");
    expect(adminHtml).toContain("Testi başlat");
  });

  it("clears session, token, and protected data on HTTP 401 and ignores delayed stale responses", async () => {
    let tokenValid = true;
    let delayedDashboard = deferred<Response>();
    const observedSignals: AbortSignal[] = [];

    const fetchMock: typeof fetch = (input, init) => {
      const url = requestUrl(input);
      if (init?.signal) observedSignals.push(init.signal);
      if (!tokenValid && url.endsWith("/api/v1/session")) {
        return Promise.resolve(
          jsonResponse({ error: "UNAUTHENTICATED", message: "Invalid token" }, 401),
        );
      }
      if (!tokenValid && url.includes("/api/v1/simulation-runs")) {
        // Simulates a slower parallel response that arrives AFTER 401 cleanup
        return delayedDashboard.promise;
      }
      if (url.endsWith("/api/v1/session")) {
        return Promise.resolve(jsonResponse(sessionForRole("operator")));
      }
      if (url.endsWith("/api/v1/simulation-runs")) {
        return Promise.resolve(jsonResponse({ runs: [makeRun()] }));
      }
      if (url.endsWith("/api/v1/synthetic-scenarios")) {
        return Promise.resolve(jsonResponse({ scenarios: [] }));
      }
      if (url.includes("/api/v1/dashboard")) return Promise.resolve(jsonResponse(makeDashboard()));
      if (url.includes("/measurements")) {
        return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
      }
      return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
    };

    const controller = createHanSessionController({
      fetchImpl: fetchMock,
      now: () => new Date("2026-12-01T12:00:00+03:00"),
    });
    await controller.connect("operator-token-valid");
    expect(controller.getSnapshot().connected).toBe(true);
    expect(controller.getSnapshot().dashboard).toBeDefined();

    // Revoke token on server and trigger refresh
    tokenValid = false;
    observedSignals.length = 0;
    await controller.refresh();

    const cleared = controller.getSnapshot();
    expect(cleared.connected).toBe(false);
    expect(cleared.token).toBe("");
    expect(cleared.tokenDraft).toBe("");
    expect(cleared.session).toBeUndefined();
    expect(cleared.runs).toEqual([]);
    expect(cleared.selectedRunId).toBe("");
    expect(cleared.dashboard).toBeUndefined();
    expect(cleared.series).toEqual([]);
    expect(cleared.error).toBe(SESSION_EXPIRED_ERROR_MESSAGE);
    expect(observedSignals.some((signal) => signal.aborted)).toBe(true);

    const expiredHtml = renderToStaticMarkup(createElement(App, { controller }));
    expect(expiredHtml).toContain("Yerel API oturumu açın");
    expect(expiredHtml).toContain(SESSION_EXPIRED_ERROR_MESSAGE);
    expect(expiredHtml).not.toContain("Tam Gün Gösteri Testi");
    expect(expiredHtml).not.toContain("48,50");

    // Now resolve the delayed parallel 200 OK response from the invalidated refresh
    delayedDashboard.resolve(jsonResponse({ runs: [makeRun()] }));
    await Promise.resolve();
    await Promise.resolve();

    const afterDelayed = controller.getSnapshot();
    expect(afterDelayed.connected).toBe(false);
    expect(afterDelayed.session).toBeUndefined();
    expect(afterDelayed.dashboard).toBeUndefined();
    expect(afterDelayed.runs).toEqual([]);

    // Reconnecting with a valid token restores session cleanly
    tokenValid = true;
    delayedDashboard = deferred<Response>();
    await controller.connect("operator-token-valid");
    expect(controller.getSnapshot().connected).toBe(true);
    expect(controller.getSnapshot().session?.role).toBe("operator");
    expect(controller.getSnapshot().dashboard).toBeDefined();
  });

  it("clears session on 401 from bucket resolution change without unhandled rejection", async () => {
    let tokenValid = true;
    const fetchMock: typeof fetch = (input) => {
      const url = requestUrl(input);
      if (!tokenValid) return Promise.resolve(jsonResponse({ error: "UNAUTHENTICATED" }, 401));
      if (url.endsWith("/api/v1/session")) {
        return Promise.resolve(jsonResponse(sessionForRole("viewer")));
      }
      if (url.endsWith("/api/v1/simulation-runs")) {
        return Promise.resolve(jsonResponse({ runs: [makeRun()] }));
      }
      if (url.endsWith("/api/v1/synthetic-scenarios")) {
        return Promise.resolve(jsonResponse({ scenarios: [] }));
      }
      if (url.includes("/api/v1/dashboard")) return Promise.resolve(jsonResponse(makeDashboard()));
      if (url.includes("/measurements")) {
        return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
      }
      return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
    };

    const controller = createHanSessionController({
      fetchImpl: fetchMock,
      now: () => new Date("2026-12-01T12:00:00+03:00"),
    });
    await controller.connect("viewer-token-valid-1");
    tokenValid = false;

    await controller.changeBucketMinutes(60);
    const snap = controller.getSnapshot();
    expect(snap.connected).toBe(false);
    expect(snap.token).toBe("");
    expect(snap.session).toBeUndefined();
    expect(snap.dashboard).toBeUndefined();
    expect(snap.error).toBe(SESSION_EXPIRED_ERROR_MESSAGE);
  });

  it("preserves valid session and dashboard data after HTTP 403", async () => {
    const fetchMock: typeof fetch = (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/api/v1/session")) {
        return Promise.resolve(jsonResponse(sessionForRole("viewer")));
      }
      if (url.endsWith("/api/v1/simulation-runs")) {
        return Promise.resolve(jsonResponse({ runs: [makeRun()] }));
      }
      if (url.endsWith("/api/v1/synthetic-scenarios")) {
        return Promise.resolve(jsonResponse({ scenarios: [] }));
      }
      if (url.includes("/api/v1/dashboard")) return Promise.resolve(jsonResponse(makeDashboard()));
      if (url.includes("/measurements")) {
        return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
      }
      if (url.endsWith("/api/v1/synthetic-runs") && init?.method === "POST") {
        return Promise.resolve(
          jsonResponse({ error: "FORBIDDEN", message: "Permission is required" }, 403),
        );
      }
      return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
    };

    const controller = createHanSessionController({
      fetchImpl: fetchMock,
      now: () => new Date("2026-12-01T12:00:00+03:00"),
    });
    await controller.connect("viewer-token-valid-1");
    const beforeDash = controller.getSnapshot().dashboard;

    await controller.runSyntheticTest();

    const after = controller.getSnapshot();
    expect(after.connected).toBe(true);
    expect(after.token).toBe("viewer-token-valid-1");
    expect(after.session?.role).toBe("viewer");
    expect(after.dashboard).toBe(beforeDash);
    expect(after.error).toBe("Bu işlem için yetkiniz yok.");
  });

  it("does not let a late 401 from an old token clear a newly opened valid session", async () => {
    const oldRefreshGate = deferred<Response>();

    const fetchMock: typeof fetch = (input, init) => {
      const url = requestUrl(input);
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      const token = auth.replace(/^Bearer /, "");

      // First call with old token connects normally; subsequent refresh waits on oldRefreshGate
      if (token === "old-token-00000001") {
        if (url.endsWith("/api/v1/session") && oldSessionConnected) {
          return oldRefreshGate.promise;
        }
        if (url.endsWith("/api/v1/session")) {
          return Promise.resolve(jsonResponse(sessionForRole("viewer")));
        }
        if (url.endsWith("/api/v1/simulation-runs")) {
          return Promise.resolve(jsonResponse({ runs: [makeRun()] }));
        }
        if (url.endsWith("/api/v1/synthetic-scenarios")) {
          return Promise.resolve(jsonResponse({ scenarios: [] }));
        }
        if (url.includes("/api/v1/dashboard"))
          return Promise.resolve(jsonResponse(makeDashboard()));
        if (url.includes("/measurements")) {
          return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
        }
      }
      if (token === "new-operator-token-1") {
        if (url.endsWith("/api/v1/session")) {
          return Promise.resolve(jsonResponse(sessionForRole("operator")));
        }
        if (url.endsWith("/api/v1/simulation-runs")) {
          return Promise.resolve(jsonResponse({ runs: [makeRun()] }));
        }
        if (url.endsWith("/api/v1/synthetic-scenarios")) {
          return Promise.resolve(jsonResponse({ scenarios: [] }));
        }
        if (url.includes("/api/v1/dashboard"))
          return Promise.resolve(jsonResponse(makeDashboard()));
        if (url.includes("/measurements")) {
          return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
        }
      }
      return Promise.resolve(jsonResponse({ error: "UNAUTHENTICATED" }, 401));
    };

    let oldSessionConnected = false;
    const controller = createHanSessionController({
      fetchImpl: fetchMock,
      now: () => new Date("2026-12-01T12:00:00+03:00"),
    });
    await controller.connect("old-token-00000001");
    oldSessionConnected = true;

    // Start slow refresh using old token (in flight)
    const staleRefreshPromise = controller.refresh();

    // Before old refresh finishes, user switches to valid new operator token
    await controller.connect("new-operator-token-1");
    expect(controller.getSnapshot().connected).toBe(true);
    expect(controller.getSnapshot().session?.role).toBe("operator");

    // Old token's delayed request now returns HTTP 401
    oldRefreshGate.resolve(jsonResponse({ error: "UNAUTHENTICATED" }, 401));
    await staleRefreshPromise;

    // New operator session MUST remain untouched
    const finalSnap = controller.getSnapshot();
    expect(finalSnap.connected).toBe(true);
    expect(finalSnap.token).toBe("new-operator-token-1");
    expect(finalSnap.session?.role).toBe("operator");
    expect(finalSnap.dashboard).toBeDefined();
    expect(finalSnap.error).toBeUndefined();
  });
});

describe("Admin-only Tariff Management UI & Session Lifecycle", () => {
  const defaultTariff: TariffItem = {
    id: "00000000-0000-4000-8000-000000000001",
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
  };

  it("shows Tarife Yönetimi button and panel only to admin, lists tariffs, creates new tariff, and updates billing on explicit calculation", async () => {
    const tokens: Record<string, "viewer" | "operator" | "admin"> = {
      "viewer-token-valid-1": "viewer",
      "operator-token-valid": "operator",
      "admin-token-valid-01": "admin",
    };

    const tariffs: TariffItem[] = [defaultTariff];
    let currentDashboard = makeDashboard();
    let tariffGetCalls = 0;

    const fetchMock: typeof fetch = (input, init) => {
      const url = requestUrl(input);
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      const token = auth.replace(/^Bearer /, "");
      const role = tokens[token];
      if (!role) return Promise.resolve(jsonResponse({ error: "UNAUTHENTICATED" }, 401));

      if (url.endsWith("/api/v1/session"))
        return Promise.resolve(jsonResponse(sessionForRole(role)));
      if (url.endsWith("/api/v1/simulation-runs")) {
        return Promise.resolve(jsonResponse({ runs: [makeRun()] }));
      }
      if (url.endsWith("/api/v1/synthetic-scenarios")) {
        return Promise.resolve(jsonResponse({ scenarios: [] }));
      }
      if (url.includes("/api/v1/dashboard")) {
        return Promise.resolve(jsonResponse(currentDashboard));
      }
      if (url.includes("/measurements")) {
        return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
      }
      if (url.endsWith("/api/v1/tariffs") && (!init?.method || init.method === "GET")) {
        tariffGetCalls += 1;
        return Promise.resolve(jsonResponse({ tariffs }));
      }
      if (url.endsWith("/api/v1/tariffs") && init?.method === "POST") {
        if (role !== "admin") {
          return Promise.resolve(
            jsonResponse({ error: "FORBIDDEN", message: "Permission is required" }, 403),
          );
        }
        const rawBody = typeof init.body === "string" ? init.body : "";
        const created = JSON.parse(rawBody) as TariffItem;
        tariffs.unshift(created);
        return Promise.resolve(jsonResponse({ created: true, tariff: created }, 201));
      }
      if (url.endsWith("/api/v1/tariffs/active") && init?.method === "POST") {
        const rawBody = typeof init?.body === "string" ? init.body : "";
        const body = JSON.parse(rawBody) as { tariffId: string };
        const matched = tariffs.find((item) => item.id === body.tariffId);
        if (!matched) {
          return Promise.resolve(jsonResponse({ error: "TARIFF_NOT_FOUND" }, 404));
        }
        const nextBilling = {
          excluded_net_export_wh: 0,
          pricing_mode: "current_demonstration" as const,
          tariff: {
            id: matched.id,
            name: matched.name,
            demonstration: matched.demonstration,
            pricesMicroliraPerKWh: matched.pricesMicroliraPerKWh,
          },
          bill: {
            totalMicrolira: 61_250_000,
            demonstration: matched.demonstration,
            tariffId: matched.id,
          },
        };
        currentDashboard = {
          ...currentDashboard,
          billing: nextBilling,
        };
        return Promise.resolve(
          jsonResponse(
            {
              tariffId: matched.id,
              tariff: matched,
              selectedAt: "2026-12-01T12:00:00Z",
              selectedBy: "admin-1",
            },
            200,
          ),
        );
      }
      return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
    };

    const controller = createHanSessionController({
      fetchImpl: fetchMock,
      now: () => new Date("2026-12-01T12:00:00+03:00"),
    });

    // Viewer: no button, cannot open panel
    await controller.connect("viewer-token-valid-1");
    const viewerHtml = renderToStaticMarkup(createElement(App, { controller }));
    expect(viewerHtml).not.toContain("Tarife Yönetimi");
    expect(viewerHtml).not.toContain("tariff-management-panel");
    await controller.openTariffPanel();
    expect(controller.getSnapshot().showTariffPanel).toBe(false);
    expect(tariffGetCalls).toBe(0);

    // Operator: no button, cannot open panel
    await controller.connect("operator-token-valid");
    const operatorHtml = renderToStaticMarkup(createElement(App, { controller }));
    expect(operatorHtml).not.toContain("Tarife Yönetimi");
    expect(operatorHtml).not.toContain("tariff-management-panel");
    await controller.openTariffPanel();
    expect(controller.getSnapshot().showTariffPanel).toBe(false);
    expect(tariffGetCalls).toBe(0);

    // Admin: sees button, opens panel, sees active billing tariff
    await controller.connect("admin-token-valid-01");
    const adminClosedHtml = renderToStaticMarkup(createElement(App, { controller }));
    expect(adminClosedHtml).toContain("Tarife Yönetimi");
    expect(adminClosedHtml).not.toContain('id="tariff-management-panel"');

    await controller.openTariffPanel();
    expect(controller.getSnapshot().showTariffPanel).toBe(true);
    expect(controller.getSnapshot().tariffs).toHaveLength(1);
    const adminOpenHtml = renderToStaticMarkup(createElement(App, { controller }));
    expect(adminOpenHtml).toContain('id="tariff-management-panel"');
    expect(adminOpenHtml).toContain("Mevcut tarifeler");
    expect(adminOpenHtml).toContain("Yeni tarife oluştur");
    expect(adminOpenHtml).toContain("Aktif tarife");
    expect(adminOpenHtml).toContain("2,50 TL/kWh");
    expect(adminOpenHtml).toContain("3,50 TL/kWh");
    expect(adminOpenHtml).toContain("1,75 TL/kWh");

    // Admin submits invalid empty form -> rejected locally without POST
    const invalidResult = await controller.createTariff();
    expect(invalidResult).toBe(false);
    expect(controller.getSnapshot().tariffFieldErrors.name).toBeDefined();
    expect(tariffs).toHaveLength(1);

    // Admin creates valid tariff with Turkish comma decimals -> list updates, billing unchanged until explicitly calculated
    controller.updateTariffDraft({
      name: "2026 Kış Tarifesi",
      t1TlPerKwh: "2,80",
      t2TlPerKwh: "4,20",
      t3TlPerKwh: "1,60",
      distributionTlPerKwh: "1,05",
      validFrom: "2026-12-01",
      validUntil: "2027-03-01",
      demonstration: true,
    });
    const createdOk = await controller.createTariff();
    expect(createdOk).toBe(true);
    expect(controller.getSnapshot().tariffs).toHaveLength(2);
    const panelWithActivateBtn = renderToStaticMarkup(createElement(App, { controller }));
    expect(panelWithActivateBtn).toContain("Aktif Tarife Yap");
    expect(panelWithActivateBtn).not.toContain("Bu tarife ile fatura hesapla");
    const newTariff = controller.getSnapshot().tariffs[0];
    expect(newTariff?.name).toBe("2026 Kış Tarifesi");
    expect(newTariff?.pricesMicroliraPerKWh).toEqual({
      t1: 2_800_000,
      t2: 4_200_000,
      t3: 1_600_000,
      distribution: 1_050_000,
    });
    // Existing bill snapshot was NOT silently overwritten by creating the tariff
    expect(controller.getSnapshot().dashboard?.billing?.bill?.tariffId).toBe(defaultTariff.id);
    // Draft was reset cleanly after creation
    expect(controller.getSnapshot().tariffDraft.name).toBe("");

    // Admin explicitly activates the new tariff globally across the system
    const activatedOk = await controller.activateTariff(newTariff!.id);
    expect(activatedOk).toBe(true);
    expect(controller.getSnapshot().activeTariffId).toBe(newTariff!.id);
    expect(controller.getSnapshot().dashboard?.billing?.bill?.tariffId).toBe(newTariff!.id);
    const updatedHtml = renderToStaticMarkup(createElement(App, { controller }));
    expect(updatedHtml).toContain("2026 Kış Tarifesi");
    expect(updatedHtml).toContain("61,25");
  });

  it("prevents duplicate tariff submissions while request is in flight and after form reset", async () => {
    let postCount = 0;
    const postGate = deferred<Response>();

    const fetchMock: typeof fetch = (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/api/v1/session")) {
        return Promise.resolve(jsonResponse(sessionForRole("admin")));
      }
      if (url.endsWith("/api/v1/simulation-runs")) {
        return Promise.resolve(jsonResponse({ runs: [makeRun()] }));
      }
      if (url.endsWith("/api/v1/synthetic-scenarios")) {
        return Promise.resolve(jsonResponse({ scenarios: [] }));
      }
      if (url.includes("/api/v1/dashboard")) {
        return Promise.resolve(jsonResponse(makeDashboard()));
      }
      if (url.includes("/measurements")) {
        return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
      }
      if (url.endsWith("/api/v1/tariffs") && (!init?.method || init.method === "GET")) {
        return Promise.resolve(jsonResponse({ tariffs: [] }));
      }
      if (url.endsWith("/api/v1/tariffs") && init?.method === "POST") {
        postCount += 1;
        return postGate.promise;
      }
      return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
    };

    const controller = createHanSessionController({
      fetchImpl: fetchMock,
      now: () => new Date("2026-12-01T12:00:00+03:00"),
    });
    await controller.connect("admin-token-valid-01");
    await controller.openTariffPanel();

    controller.updateTariffDraft({
      name: "Çift Gönderim Testi",
      t1TlPerKwh: "2,50",
      t2TlPerKwh: "3,50",
      t3TlPerKwh: "1,75",
      distributionTlPerKwh: "1,00",
      validFrom: "2026-12-01",
    });

    const firstPromise = controller.createTariff();
    expect(controller.getSnapshot().creatingTariff).toBe(true);
    const secondImmediateResult = await controller.createTariff();
    expect(secondImmediateResult).toBe(false);
    expect(postCount).toBe(1);

    const payloadTariff: TariffItem = {
      id: controller.getSnapshot().tariffDraft.draftId,
      name: "Çift Gönderim Testi",
      currency: "TRY",
      validFrom: "2026-12-01T00:00:00+03:00",
      demonstration: true,
      pricesMicroliraPerKWh: {
        t1: 2_500_000,
        t2: 3_500_000,
        t3: 1_750_000,
        distribution: 1_000_000,
      },
      taxes: [],
    };
    postGate.resolve(jsonResponse({ created: true, tariff: payloadTariff }, 201));
    expect(await firstPromise).toBe(true);
    expect(postCount).toBe(1);

    // Immediate extra submit after reset does not resubmit
    expect(await controller.createTariff()).toBe(false);
    expect(postCount).toBe(1);
  });

  it("closes tariff panel, clears protected form state, and ignores delayed admin responses on disconnect, 401, and role switch", async () => {
    const delayedAdminTariffsGate = deferred<Response>();
    let delayAdminTariffs = false;

    const fetchMock: typeof fetch = (input, init) => {
      const url = requestUrl(input);
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      const token = auth.replace(/^Bearer /, "");

      if (token === "admin-token-valid-01") {
        if (url.endsWith("/api/v1/session")) {
          return Promise.resolve(jsonResponse(sessionForRole("admin")));
        }
        if (url.endsWith("/api/v1/tariffs")) {
          if (delayAdminTariffs) return delayedAdminTariffsGate.promise;
          return Promise.resolve(
            jsonResponse({
              tariffs: [
                {
                  id: "00000000-0000-4000-8000-000000000001",
                  name: "Admin Gizli Tarife",
                  currency: "TRY",
                  validFrom: "2026-01-01T00:00:00+03:00",
                  demonstration: true,
                  pricesMicroliraPerKWh: { t1: 1, t2: 2, t3: 3, distribution: 4 },
                  taxes: [],
                },
              ],
            }),
          );
        }
      } else if (token === "operator-token-valid") {
        if (url.endsWith("/api/v1/session")) {
          return Promise.resolve(jsonResponse(sessionForRole("operator")));
        }
      } else if (token === "viewer-token-valid-1") {
        if (url.endsWith("/api/v1/session")) {
          return Promise.resolve(jsonResponse(sessionForRole("viewer")));
        }
      } else {
        return Promise.resolve(jsonResponse({ error: "UNAUTHENTICATED" }, 401));
      }

      if (url.endsWith("/api/v1/simulation-runs")) {
        return Promise.resolve(jsonResponse({ runs: [makeRun()] }));
      }
      if (url.endsWith("/api/v1/synthetic-scenarios")) {
        return Promise.resolve(jsonResponse({ scenarios: [] }));
      }
      if (url.includes("/api/v1/dashboard")) {
        return Promise.resolve(jsonResponse(makeDashboard()));
      }
      if (url.includes("/measurements")) {
        return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
      }
      return Promise.resolve(jsonResponse({ error: "UNAUTHENTICATED" }, 401));
    };

    const controller = createHanSessionController({
      fetchImpl: fetchMock,
      now: () => new Date("2026-12-01T12:00:00+03:00"),
    });

    // 1. Admin opens panel and enters form draft, then switches to operator while a tariff request is in flight
    await controller.connect("admin-token-valid-01");
    await controller.openTariffPanel();
    controller.updateTariffDraft({ name: "Taslak Tarife", t1TlPerKwh: "2,99" });

    delayAdminTariffs = true;
    const staleAdminLoad = controller.loadTariffs();

    await controller.connect("operator-token-valid");
    const operatorSnap = controller.getSnapshot();
    expect(operatorSnap.session?.role).toBe("operator");
    expect(operatorSnap.showTariffPanel).toBe(false);
    expect(operatorSnap.tariffs).toEqual([]);
    expect(operatorSnap.tariffDraft.name).toBe("");
    expect(operatorSnap.tariffDraft.t1TlPerKwh).toBe("");

    // Stale Admin tariff response resolves AFTER switching to operator
    delayedAdminTariffsGate.resolve(
      jsonResponse({
        tariffs: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Gecikmiş Admin Yanıtı",
            currency: "TRY",
            validFrom: "2026-01-01T00:00:00+03:00",
            demonstration: true,
            pricesMicroliraPerKWh: { t1: 1, t2: 2, t3: 3, distribution: 4 },
            taxes: [],
          },
        ],
      }),
    );
    await staleAdminLoad;

    const afterStale = controller.getSnapshot();
    expect(afterStale.session?.role).toBe("operator");
    expect(afterStale.showTariffPanel).toBe(false);
    expect(afterStale.tariffs).toEqual([]);

    // 2. Admin reconnects, opens panel, enters draft, then disconnects -> state cleared
    delayAdminTariffs = false;
    await controller.connect("admin-token-valid-01");
    await controller.openTariffPanel();
    controller.updateTariffDraft({ name: "Silinecek Taslak", t1TlPerKwh: "4,50" });
    controller.disconnect();
    const afterDisconnect = controller.getSnapshot();
    expect(afterDisconnect.connected).toBe(false);
    expect(afterDisconnect.showTariffPanel).toBe(false);
    expect(afterDisconnect.tariffs).toEqual([]);
    expect(afterDisconnect.tariffDraft.name).toBe("");
    expect(afterDisconnect.tariffDraft.t1TlPerKwh).toBe("");

    // 3. Admin gets HTTP 401 during tariff load -> session cleared, panel closed, form cleared
    let fail401 = false;
    const auth401Fetch: typeof fetch = (input, init) => {
      const url = requestUrl(input);
      if (fail401 && url.endsWith("/api/v1/tariffs")) {
        return Promise.resolve(jsonResponse({ error: "UNAUTHENTICATED" }, 401));
      }
      return fetchMock(input, init);
    };
    const controller401 = createHanSessionController({ fetchImpl: auth401Fetch });
    await controller401.connect("admin-token-valid-01");
    await controller401.openTariffPanel();
    controller401.updateTariffDraft({ name: "401 Taslak", t2TlPerKwh: "5,00" });
    fail401 = true;
    await controller401.loadTariffs();

    const after401 = controller401.getSnapshot();
    expect(after401.connected).toBe(false);
    expect(after401.showTariffPanel).toBe(false);
    expect(after401.tariffs).toEqual([]);
    expect(after401.tariffDraft.name).toBe("");
    expect(after401.tariffDraft.t2TlPerKwh).toBe("");
    expect(after401.error).toBe(SESSION_EXPIRED_ERROR_MESSAGE);
  });

  it("supports tariff list edit mode, delete confirmation, past start-date rejection, and repeated A->B->A->C->B switching", async () => {
    const tariffB: TariffItem = {
      ...defaultTariff,
      id: "22222222-2222-4222-8222-222222222222",
      name: "Tarife B",
      validFrom: "2026-12-01T00:00:00+03:00",
    };
    const tariffC: TariffItem = {
      ...defaultTariff,
      id: "33333333-3333-4333-8333-333333333333",
      name: "Tarife C",
      validFrom: "2026-12-01T00:00:00+03:00",
    };
    const tariffs: TariffItem[] = [defaultTariff, tariffB, tariffC];
    let activeTariff: TariffItem = defaultTariff;
    let deleteCalls = 0;

    const fetchMock: typeof fetch = (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/api/v1/session"))
        return Promise.resolve(jsonResponse(sessionForRole("admin")));
      if (url.endsWith("/api/v1/simulation-runs")) {
        return Promise.resolve(jsonResponse({ runs: [makeRun()] }));
      }
      if (url.endsWith("/api/v1/synthetic-scenarios")) {
        return Promise.resolve(jsonResponse({ scenarios: [] }));
      }
      if (url.includes("/api/v1/dashboard")) {
        return Promise.resolve(
          jsonResponse({
            ...makeDashboard(),
            billing: {
              excluded_net_export_wh: 0,
              tariff: {
                name: activeTariff.name,
                demonstration: activeTariff.demonstration,
                pricesMicroliraPerKWh: activeTariff.pricesMicroliraPerKWh,
              },
              bill: {
                totalMicrolira: 48_500_000,
                demonstration: activeTariff.demonstration,
                tariffId: activeTariff.id,
              },
            },
          }),
        );
      }
      if (url.includes("/measurements")) {
        return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
      }
      if (url.endsWith("/api/v1/tariffs") && (!init?.method || init.method === "GET")) {
        return Promise.resolve(jsonResponse({ tariffs, activeTariffId: activeTariff.id }));
      }
      if (url.includes("/api/v1/tariffs/") && init?.method === "DELETE") {
        deleteCalls += 1;
        const targetId = url.split("/").pop() ?? "";
        if (targetId === activeTariff.id) {
          return Promise.resolve(
            jsonResponse(
              {
                error: "TARIFF_IN_ACTIVE_USE",
                message: "Aktif simülasyon faturasında kullanılan tarife kaldırılamaz.",
              },
              409,
            ),
          );
        }
        const idx = tariffs.findIndex((item) => item.id === targetId);
        if (idx === -1) return Promise.resolve(jsonResponse({ error: "TARIFF_NOT_FOUND" }, 404));
        const [removed] = tariffs.splice(idx, 1);
        return Promise.resolve(
          jsonResponse({
            removed: true,
            action: "deleted",
            tariffId: targetId,
            name: removed!.name,
          }),
        );
      }
      if (url.endsWith("/api/v1/tariffs/active") && init?.method === "POST") {
        const rawBody = typeof init.body === "string" ? init.body : "";
        const body = JSON.parse(rawBody) as { tariffId: string };
        const matched = tariffs.find((item) => item.id === body.tariffId);
        if (!matched) {
          return Promise.resolve(jsonResponse({ error: "TARIFF_NOT_FOUND" }, 404));
        }
        activeTariff = matched;
        return Promise.resolve(
          jsonResponse(
            {
              tariffId: matched.id,
              tariff: matched,
              selectedAt: "2026-12-01T12:00:00Z",
              selectedBy: "admin-1",
            },
            200,
          ),
        );
      }
      return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
    };

    const controller = createHanSessionController({
      fetchImpl: fetchMock,
      now: () => new Date("2026-12-01T12:00:00+03:00"),
    });
    await controller.connect("admin-token-valid-01");
    await controller.openTariffPanel();

    // Past start date rejected locally before POST
    controller.updateTariffDraft({
      name: "Geçmiş Tarife",
      t1TlPerKwh: "2,50",
      t2TlPerKwh: "3,50",
      t3TlPerKwh: "1,75",
      distributionTlPerKwh: "1,00",
      validFrom: "2026-11-30",
    });
    expect(await controller.createTariff()).toBe(false);
    expect(controller.getSnapshot().tariffFieldErrors.validFrom).toBe(
      "Yeni tarifeler geçmiş bir tarihten itibaren geçerli olacak şekilde oluşturulamaz.",
    );

    // Repeated global switching A -> B -> A -> C -> B
    for (const nextId of [tariffB.id, defaultTariff.id, tariffC.id, tariffB.id]) {
      expect(await controller.activateTariff(nextId)).toBe(true);
      expect(controller.getSnapshot().activeTariffId).toBe(nextId);
      expect(controller.getSnapshot().dashboard?.billing?.bill?.tariffId).toBe(nextId);
    }

    // Edit mode & confirmation flow
    controller.toggleTariffEditMode();
    expect(controller.getSnapshot().editingTariffList).toBe(true);
    const editModeHtml = renderToStaticMarkup(createElement(App, { controller }));
    expect(editModeHtml).toContain("Düzenlemeyi Bitir");
    expect(editModeHtml).toContain("Kaldır");
    expect(editModeHtml).not.toContain("Aktif Tarife Yap");
    expect(editModeHtml).not.toContain("Bu tarife ile fatura hesapla");

    // Request delete -> inline confirmation shown, cancel works without DELETE
    controller.requestDeleteTariff(tariffC.id);
    const confirmHtml = renderToStaticMarkup(createElement(App, { controller }));
    expect(confirmHtml).toContain("Kaldırmayı onayla");
    expect(confirmHtml).toContain("Vazgeç");
    controller.cancelDeleteTariff();
    expect(deleteCalls).toBe(0);

    // Confirm delete on unused tariffC -> succeeds and removes from list
    controller.requestDeleteTariff(tariffC.id);
    expect(await controller.deleteTariff(tariffC.id)).toBe(true);
    expect(deleteCalls).toBe(1);
    expect(controller.getSnapshot().tariffs.map((t) => t.id)).toEqual([
      defaultTariff.id,
      tariffB.id,
    ]);

    // Attempting to delete currently active tariffB -> shows 409 error
    controller.requestDeleteTariff(tariffB.id);
    expect(await controller.deleteTariff(tariffB.id)).toBe(false);
    expect(controller.getSnapshot().tariffError).toContain("kaldırılamaz");

    // Exit edit mode cleanly
    controller.toggleTariffEditMode();
    expect(controller.getSnapshot().editingTariffList).toBe(false);
  });

  it("synchronizes live Viewer dashboard on CLI run updates via controlled polling and stops on disconnect/401", async () => {
    const run1 = makeRun("SIM-0001-20261206T193000-A1B2C3D4");
    const run2 = {
      ...makeRun("SIM-0001-20261206T200000-CAFEBABE"),
      scenario_id: "overload_protection",
      scenario_label: "Aşırı Güç ve Koruma Kilidi",
    };

    let activeRuns: SimulationRun[] = [run1];
    let currentActiveTariffId = "00000000-0000-4000-8000-000000000001";
    let return401 = false;
    let return500 = false;
    let runsGetCount = 0;

    const fetchMock: typeof fetch = (input) => {
      const url = requestUrl(input);
      if (return401 && url.endsWith("/api/v1/simulation-runs")) {
        return Promise.resolve(jsonResponse({ error: "UNAUTHENTICATED" }, 401));
      }
      if (return500 && url.endsWith("/api/v1/simulation-runs")) {
        return Promise.resolve(jsonResponse({ error: "TEMP_ERROR" }, 500));
      }
      if (url.endsWith("/api/v1/session")) {
        return Promise.resolve(jsonResponse(sessionForRole("viewer")));
      }
      if (url.endsWith("/api/v1/simulation-runs")) {
        runsGetCount += 1;
        return Promise.resolve(
          jsonResponse({ runs: activeRuns, activeTariffId: currentActiveTariffId }),
        );
      }
      if (url.endsWith("/api/v1/synthetic-scenarios")) {
        return Promise.resolve(jsonResponse({ scenarios: [] }));
      }
      if (url.includes("/api/v1/dashboard")) {
        const targetId = url.includes(run2.run_id) ? run2.run_id : run1.run_id;
        return Promise.resolve(
          jsonResponse({
            ...makeDashboard(targetId),
            billing: {
              excluded_net_export_wh: 0,
              pricing_mode: "current_demonstration",
              tariff: {
                id: currentActiveTariffId,
                name:
                  currentActiveTariffId === "00000000-0000-4000-8000-000000000001"
                    ? "Tarife A"
                    : "Tarife B",
                demonstration: true,
                pricesMicroliraPerKWh: {
                  t1: 2_500_000,
                  t2: 3_500_000,
                  t3: 1_750_000,
                  distribution: 1_000_000,
                },
              },
              bill: {
                totalMicrolira:
                  currentActiveTariffId === "00000000-0000-4000-8000-000000000001"
                    ? 48_500_000
                    : 72_000_000,
                demonstration: true,
                tariffId: currentActiveTariffId,
              },
            },
          }),
        );
      }
      if (url.includes("/measurements")) {
        return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
      }
      return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
    };

    const controller = createHanSessionController({ fetchImpl: fetchMock });
    await controller.connect("viewer-token-valid-1");
    expect(controller.getSnapshot().selectedRunId).toBe(run1.run_id);

    // No change -> does not re-fetch dashboard or measurements
    const beforeRunsGet = runsGetCount;
    expect(await controller.pollViewerActiveRun()).toBe(true);
    expect(runsGetCount).toBe(beforeRunsGet + 1);
    expect(controller.getSnapshot().selectedRunId).toBe(run1.run_id);

    // CLI triggers a new Viewer active run -> polling switches atomically to run2
    activeRuns = [
      { ...run2, active: 1 },
      { ...run1, active: 0 },
    ];
    expect(await controller.pollViewerActiveRun()).toBe(true);
    expect(controller.getSnapshot().selectedRunId).toBe(run2.run_id);
    expect(controller.getSnapshot().dashboard?.run?.run_id).toBe(run2.run_id);

    // Admin activates global Tariff B while Viewer stays on run2 -> poll reloads billing cleanly
    currentActiveTariffId = "00000000-0000-4000-8000-000000000099";
    expect(await controller.pollViewerActiveRun()).toBe(true);
    expect(controller.getSnapshot().selectedRunId).toBe(run2.run_id);
    expect(controller.getSnapshot().activeTariffId).toBe(currentActiveTariffId);
    expect(controller.getSnapshot().dashboard?.billing?.bill?.tariffId).toBe(currentActiveTariffId);
    expect(controller.getSnapshot().dashboard?.billing?.bill?.totalMicrolira).toBe(72_000_000);

    // Transient 500 error preserves Viewer dashboard and session
    return500 = true;
    expect(await controller.pollViewerActiveRun()).toBe(false);
    expect(controller.getSnapshot().connected).toBe(true);
    expect(controller.getSnapshot().selectedRunId).toBe(run2.run_id);
    return500 = false;

    // 401 during poll clears session and stops polling
    const stop = controller.startViewerPolling(2500);
    return401 = true;
    expect(await controller.pollViewerActiveRun()).toBe(false);
    expect(controller.getSnapshot().connected).toBe(false);
    expect(controller.getSnapshot().error).toBe(SESSION_EXPIRED_ERROR_MESSAGE);
    stop();
  });

  it("displays explicit error banner on billing card when global active tariff is unusable instead of silent fallback", async () => {
    const fetchMock: typeof fetch = (input) => {
      const url = requestUrl(input);
      if (url.endsWith("/api/v1/session")) {
        return Promise.resolve(jsonResponse(sessionForRole("viewer")));
      }
      if (url.endsWith("/api/v1/simulation-runs")) {
        return Promise.resolve(
          jsonResponse({
            runs: [makeRun()],
            activeTariffId: "00000000-0000-4000-8000-000000000088",
          }),
        );
      }
      if (url.endsWith("/api/v1/synthetic-scenarios")) {
        return Promise.resolve(jsonResponse({ scenarios: [] }));
      }
      if (url.includes("/api/v1/dashboard")) {
        return Promise.resolve(
          jsonResponse({
            ...makeDashboard(),
            billing: {
              excluded_net_export_wh: 0,
              pricing_mode: "unusable",
              active_tariff_status: "expired",
              active_tariff_error:
                "Aktif tarifenin geçerlilik süresi dolmuştur. Yönetici tarafından yeni bir aktif tarife seçilmelidir.",
            },
          }),
        );
      }
      if (url.includes("/measurements")) {
        return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
      }
      return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
    };

    const controller = createHanSessionController({ fetchImpl: fetchMock });
    await controller.connect("viewer-token-valid-1");
    const html = renderToStaticMarkup(createElement(App, { controller }));
    expect(html).toContain("Aktif tarife kullanılamıyor:");
    expect(html).toContain("Aktif tarifenin geçerlilik süresi dolmuştur.");
  });

  describe("Global active tariff polling synchronization across Viewer, Operator, and Admin sessions", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("synchronizes A -> B -> A across concurrent Viewer, Operator, and Admin sessions on 2.5s ticks without altering active runs or refetches when unchanged", async () => {
      vi.useFakeTimers();

      const tariffA = {
        id: "00000000-0000-4000-8000-000000000001",
        name: "Tarife A",
        totalMicrolira: 48_500_000,
      };
      const tariffB = {
        id: "00000000-0000-4000-8000-000000000002",
        name: "Tarife B",
        totalMicrolira: 79_200_000,
      };

      const viewerRun1 = makeRun("SIM-0001-20261210T010000-VIEW0001");
      const viewerRun2 = {
        ...makeRun("SIM-0001-20261210T020000-VIEW0002"),
        scenario_id: "overload_protection",
        scenario_label: "Aşırı Güç ve Koruma Kilidi",
      };
      const opRun1 = {
        ...makeRun("SIM-0001-20261210T010000-OPER0001"),
        active: 0,
      };
      const opRun2 = {
        ...makeRun("SIM-0001-20261210T020000-OPER0002"),
        scenario_id: "normal_day",
        active: 1,
      };

      let viewerRuns: SimulationRun[] = [{ ...viewerRun1, active: 1 }];
      let opRuns: SimulationRun[] = [{ ...opRun1, active: 1 }];
      let serverActiveTariff = tariffA;

      const counters = {
        viewer: { runs: 0, dashboard: 0, measurements: 0, writes: 0 },
        operator: { runs: 0, dashboard: 0, measurements: 0, writes: 0 },
        admin: { runs: 0, dashboard: 0, measurements: 0, writes: 0 },
      };

      const makeRoleFetch =
        (role: "viewer" | "operator" | "admin"): typeof fetch =>
        (input, init) => {
          const url = requestUrl(input);
          const method = init?.method ?? "GET";
          if (method !== "GET") {
            counters[role].writes += 1;
            return Promise.resolve(jsonResponse({ error: "METHOD_NOT_ALLOWED" }, 405));
          }
          if (url.endsWith("/api/v1/session")) {
            return Promise.resolve(jsonResponse(sessionForRole(role)));
          }
          if (url.endsWith("/api/v1/simulation-runs")) {
            counters[role].runs += 1;
            return Promise.resolve(
              jsonResponse({
                runs: role === "viewer" ? viewerRuns : opRuns,
                activeTariffId: serverActiveTariff.id,
              }),
            );
          }
          if (url.endsWith("/api/v1/synthetic-scenarios")) {
            return Promise.resolve(jsonResponse({ scenarios: [] }));
          }
          if (url.includes("/api/v1/dashboard")) {
            counters[role].dashboard += 1;
            const urlObj = new URL(url, "http://127.0.0.1");
            const runIdParam = urlObj.searchParams.get("runId") ?? undefined;
            const resolvedRunId =
              runIdParam ?? (role === "viewer" ? viewerRun1.run_id : opRun2.run_id);
            return Promise.resolve(
              jsonResponse({
                ...makeDashboard(resolvedRunId),
                billing: {
                  excluded_net_export_wh: 0,
                  pricing_mode: "current_demonstration",
                  tariff: {
                    id: serverActiveTariff.id,
                    name: serverActiveTariff.name,
                    demonstration: true,
                    pricesMicroliraPerKWh: {
                      t1: 2_500_000,
                      t2: 3_500_000,
                      t3: 1_750_000,
                      distribution: 1_000_000,
                    },
                  },
                  bill: {
                    totalMicrolira: serverActiveTariff.totalMicrolira,
                    demonstration: true,
                    tariffId: serverActiveTariff.id,
                  },
                },
              }),
            );
          }
          if (url.includes("/measurements")) {
            counters[role].measurements += 1;
            return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
          }
          return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
        };

      const viewerController = createHanSessionController({ fetchImpl: makeRoleFetch("viewer") });
      const operatorController = createHanSessionController({
        fetchImpl: makeRoleFetch("operator"),
      });
      const adminController = createHanSessionController({ fetchImpl: makeRoleFetch("admin") });

      // Operator connects while opRun1 is active, then server activates opRun2 and Admin connects
      await Promise.all([
        viewerController.connect("viewer-token-valid-1"),
        operatorController.connect("operator-token-valid"),
      ]);
      opRuns = [opRun2, opRun1];
      await adminController.connect("admin-token-valid-01");

      expect(operatorController.getSnapshot().selectedRunId).toBe(opRun1.run_id);
      expect(adminController.getSnapshot().selectedRunId).toBe(opRun2.run_id);
      expect(viewerController.getSnapshot().selectedRunId).toBe(viewerRun1.run_id);

      const stopViewer = viewerController.startSessionPolling(2500);
      const stopOperator = operatorController.startSessionPolling(2500);
      const stopAdmin = adminController.startSessionPolling(2500);
      // Calling startSessionPolling again on the same session replaces (does not duplicate) loop
      const stopAdminSingle = adminController.startSessionPolling(2500);

      // Criterion 4: Without changes across a 2.5s tick, only lightweight /simulation-runs polls run (0 dashboard/measurements reloads)
      const dashBeforeStable = {
        viewer: counters.viewer.dashboard,
        operator: counters.operator.dashboard,
        admin: counters.admin.dashboard,
      };
      const measBeforeStable = {
        viewer: counters.viewer.measurements,
        operator: counters.operator.measurements,
        admin: counters.admin.measurements,
      };
      const runsBeforeStable = {
        viewer: counters.viewer.runs,
        operator: counters.operator.runs,
        admin: counters.admin.runs,
      };

      await vi.advanceTimersByTimeAsync(2500);

      expect(counters.viewer.runs).toBe(runsBeforeStable.viewer + 1);
      expect(counters.operator.runs).toBe(runsBeforeStable.operator + 1);
      expect(counters.admin.runs).toBe(runsBeforeStable.admin + 1); // single loop only
      expect(counters.viewer.dashboard).toBe(dashBeforeStable.viewer);
      expect(counters.operator.dashboard).toBe(dashBeforeStable.operator);
      expect(counters.admin.dashboard).toBe(dashBeforeStable.admin);
      expect(counters.viewer.measurements).toBe(measBeforeStable.viewer);
      expect(counters.operator.measurements).toBe(measBeforeStable.operator);
      expect(counters.admin.measurements).toBe(measBeforeStable.admin);

      // Criterion 1: Another Admin changes global tariff A -> B; at 1.2s it has NOT fired early, at 2.5s all 3 sessions update to B
      serverActiveTariff = tariffB;
      await vi.advanceTimersByTimeAsync(1200);
      expect(viewerController.getSnapshot().activeTariffId).toBe(tariffA.id);
      expect(operatorController.getSnapshot().activeTariffId).toBe(tariffA.id);
      expect(adminController.getSnapshot().activeTariffId).toBe(tariffA.id);

      await vi.advanceTimersByTimeAsync(1300);
      for (const ctrl of [viewerController, operatorController, adminController]) {
        expect(ctrl.getSnapshot().activeTariffId).toBe(tariffB.id);
        expect(ctrl.getSnapshot().dashboard?.billing?.bill?.tariffId).toBe(tariffB.id);
        expect(ctrl.getSnapshot().dashboard?.billing?.tariff?.name).toBe("Tarife B");
      }

      // Criterion 3: Run selections remained untouched & measurements were NOT refetched for tariff-only change
      expect(viewerController.getSnapshot().selectedRunId).toBe(viewerRun1.run_id);
      expect(operatorController.getSnapshot().selectedRunId).toBe(opRun1.run_id);
      expect(adminController.getSnapshot().selectedRunId).toBe(opRun2.run_id);
      expect(counters.viewer.measurements).toBe(measBeforeStable.viewer);
      expect(counters.operator.measurements).toBe(measBeforeStable.operator);
      expect(counters.admin.measurements).toBe(measBeforeStable.admin);

      // Criterion 2: Switching back B -> A synchronizes all 3 sessions to A on next 2.5s tick
      serverActiveTariff = tariffA;
      await vi.advanceTimersByTimeAsync(2500);
      for (const ctrl of [viewerController, operatorController, adminController]) {
        expect(ctrl.getSnapshot().activeTariffId).toBe(tariffA.id);
        expect(ctrl.getSnapshot().dashboard?.billing?.bill?.tariffId).toBe(tariffA.id);
        expect(ctrl.getSnapshot().dashboard?.billing?.tariff?.name).toBe("Tarife A");
      }

      // Criterion 6: Viewer CLI triggers viewerRun2 -> Viewer session atomically updates run + measurements; Operator & Admin stay untouched
      viewerRuns = [
        { ...viewerRun2, active: 1 },
        { ...viewerRun1, active: 0 },
      ];
      await vi.advanceTimersByTimeAsync(2500);
      expect(viewerController.getSnapshot().selectedRunId).toBe(viewerRun2.run_id);
      expect(viewerController.getSnapshot().dashboard?.run?.run_id).toBe(viewerRun2.run_id);
      expect(counters.viewer.measurements).toBe(measBeforeStable.viewer + 1);
      expect(operatorController.getSnapshot().selectedRunId).toBe(opRun1.run_id);
      expect(adminController.getSnapshot().selectedRunId).toBe(opRun2.run_id);

      // Read-only invariant: polling never issued write requests
      expect(counters.viewer.writes + counters.operator.writes + counters.admin.writes).toBe(0);

      stopViewer();
      stopOperator();
      stopAdmin();
      stopAdminSingle();
    });

    it("stops polling on disconnect and role switch and discards stale in-flight polling responses", async () => {
      vi.useFakeTimers();

      const tariffAId = "00000000-0000-4000-8000-000000000001";
      const tariffBId = "00000000-0000-4000-8000-000000000002";
      let serverTariffId = tariffAId;
      let operatorPollCount = 0;
      let holdNextOperatorDash = false;
      const staleDashDeferred = deferred<Response>();

      const fetchMock: typeof fetch = (input, init) => {
        const url = requestUrl(input);
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const role = auth.includes("admin")
          ? "admin"
          : auth.includes("operator")
            ? "operator"
            : "viewer";

        if (url.endsWith("/api/v1/session")) {
          return Promise.resolve(jsonResponse(sessionForRole(role)));
        }
        if (url.endsWith("/api/v1/simulation-runs")) {
          if (role === "operator") operatorPollCount += 1;
          return Promise.resolve(
            jsonResponse({
              runs: [makeRun()],
              activeTariffId: serverTariffId,
            }),
          );
        }
        if (url.endsWith("/api/v1/synthetic-scenarios")) {
          return Promise.resolve(jsonResponse({ scenarios: [] }));
        }
        if (url.includes("/api/v1/dashboard")) {
          if (role === "operator" && holdNextOperatorDash) {
            holdNextOperatorDash = false;
            return staleDashDeferred.promise;
          }
          return Promise.resolve(
            jsonResponse({
              ...makeDashboard(),
              billing: {
                excluded_net_export_wh: 0,
                pricing_mode: "current_demonstration",
                tariff: {
                  id: serverTariffId,
                  name: serverTariffId === tariffAId ? "Tarife A" : "Tarife B",
                  demonstration: true,
                  pricesMicroliraPerKWh: {
                    t1: 2_500_000,
                    t2: 3_500_000,
                    t3: 1_750_000,
                    distribution: 1_000_000,
                  },
                },
                bill: {
                  totalMicrolira: serverTariffId === tariffAId ? 48_500_000 : 88_000_000,
                  demonstration: true,
                  tariffId: serverTariffId,
                },
              },
            }),
          );
        }
        if (url.includes("/measurements")) {
          return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
        }
        return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
      };

      const controller = createHanSessionController({ fetchImpl: fetchMock });
      await controller.connect("operator-token-valid");
      controller.startSessionPolling(2500);
      const pollsAtConnect = operatorPollCount;

      // Start an Operator poll that sees serverTariffId = tariffBId, then pause its /dashboard response
      serverTariffId = tariffBId;
      holdNextOperatorDash = true;
      await vi.advanceTimersByTimeAsync(2500);
      expect(operatorPollCount).toBe(pollsAtConnect + 1);

      // Role switch to Admin (which loads tariffBId -> tariffAId independently) while Operator dash response is still in-flight
      serverTariffId = tariffAId;
      await controller.connect("admin-token-valid-01");
      expect(controller.getSnapshot().session?.role).toBe("admin");
      expect(controller.getSnapshot().activeTariffId).toBe(tariffAId);

      // Resolving stale Operator dashboard response with tariffBId must NOT overwrite Admin session
      staleDashDeferred.resolve(
        jsonResponse({
          ...makeDashboard(),
          billing: {
            excluded_net_export_wh: 0,
            tariff: { id: tariffBId, name: "Bayat Tarife B", demonstration: true },
            bill: { totalMicrolira: 99_999_999, demonstration: true, tariffId: tariffBId },
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(controller.getSnapshot().session?.role).toBe("admin");
      expect(controller.getSnapshot().activeTariffId).toBe(tariffAId);
      expect(controller.getSnapshot().dashboard?.billing?.bill?.tariffId).toBe(tariffAId);
      // Old Operator poll timer stopped completely after role switch
      expect(operatorPollCount).toBe(pollsAtConnect + 1);

      // Re-start polling for Admin, verify disconnect stops timer permanently
      const stopAdmin = controller.startSessionPolling(2500);
      controller.disconnect();
      expect(controller.getSnapshot().connected).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(controller.getSnapshot().connected).toBe(false);
      stopAdmin();
    });

    it("P01-P04, P07: rejects stale polling responses after stop/unmount and stop->start transitions even when AbortSignal is ignored", async () => {
      vi.useFakeTimers();

      const tariffAId = "00000000-0000-4000-8000-000000000001";
      const tariffBId = "00000000-0000-4000-8000-000000000002";
      const tariffCId = "00000000-0000-4000-8000-000000000003";
      const run1 = makeRun("SIM-0001-20261210T010000-RUN00001");
      const run2 = {
        ...makeRun("SIM-0001-20261210T020000-RUN00002"),
        scenario_id: "overload_protection",
      };

      const buildTariffDash = (runId: string, tariffId: string, tariffName: string) => ({
        ...makeDashboard(runId),
        billing: {
          excluded_net_export_wh: 0,
          pricing_mode: "current_demonstration" as const,
          tariff: {
            id: tariffId,
            name: tariffName,
            demonstration: true,
            pricesMicroliraPerKWh: {
              t1: 2_500_000,
              t2: 3_500_000,
              t3: 1_750_000,
              distribution: 1_000_000,
            },
          },
          bill: {
            totalMicrolira: tariffId === tariffBId ? 77_000_000 : 48_500_000,
            demonstration: true,
            tariffId,
          },
        },
      });

      // Scenario A (P01 & P02 & P04): Operator polling gets stopped (unmount) while /dashboard is suspended,
      // then restarted (startSessionPolling); new poll finishes with tariffC, THEN stale G1 resolves with tariffB ignoring AbortSignal.
      let operatorDashCalls = 0;
      const g1DashDeferred = deferred<Response>();
      let activeServerTariff = { id: tariffBId, name: "Bayat Tarife B" };
      let serverTariffAfterInit = false;

      const operatorFetchMock: typeof fetch = (input) => {
        const url = requestUrl(input);
        if (url.endsWith("/api/v1/session")) {
          return Promise.resolve(jsonResponse(sessionForRole("operator")));
        }
        if (url.endsWith("/api/v1/simulation-runs")) {
          return Promise.resolve(
            jsonResponse({
              runs: [run1],
              activeTariffId: serverTariffAfterInit ? activeServerTariff.id : tariffAId,
            }),
          );
        }
        if (url.endsWith("/api/v1/synthetic-scenarios")) {
          return Promise.resolve(jsonResponse({ scenarios: [] }));
        }
        if (url.includes("/api/v1/dashboard")) {
          operatorDashCalls += 1;
          // Call 1: initial connect (tariffA); Call 2: G1 poll suspended (intentionally ignores AbortSignal!);
          // Call 3+: G2 poll resolves immediately with tariffC
          if (operatorDashCalls === 1) {
            return Promise.resolve(
              jsonResponse(buildTariffDash(run1.run_id, tariffAId, "Tarife A")),
            );
          }
          if (operatorDashCalls === 2) {
            return g1DashDeferred.promise;
          }
          return Promise.resolve(
            jsonResponse(
              buildTariffDash(run1.run_id, activeServerTariff.id, activeServerTariff.name),
            ),
          );
        }
        if (url.includes("/measurements")) {
          return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
        }
        return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
      };

      const opController = createHanSessionController({ fetchImpl: operatorFetchMock });
      await opController.connect("operator-token-valid");
      serverTariffAfterInit = true;

      // Start G1 and let its tick reach suspended g1DashDeferred (/dashboard)
      const stopG1 = opController.startSessionPolling(2500);
      await vi.advanceTimersByTimeAsync(2500);
      expect(operatorDashCalls).toBe(2);

      // Unmount / stop G1 while g1DashDeferred is still pending (P01)
      stopG1();

      // Remount / start G2 for new polling lifecycle -> G2 observes tariffC and commits tariffC first (P02)
      activeServerTariff = { id: tariffCId, name: "Güncel Tarife C" };
      const stopG2 = opController.startSessionPolling(2500);
      await vi.advanceTimersByTimeAsync(2500);
      expect(opController.getSnapshot().activeTariffId).toBe(tariffCId);
      expect(opController.getSnapshot().dashboard?.billing?.bill?.tariffId).toBe(tariffCId);

      // Now delayed G1 response resolves with stale tariffB (without AbortError, testing P04)
      g1DashDeferred.resolve(
        jsonResponse(buildTariffDash(run1.run_id, tariffBId, "Bayat Tarife B")),
      );
      await vi.advanceTimersByTimeAsync(0);

      expect(opController.getSnapshot().activeTariffId).toBe(tariffCId);
      expect(opController.getSnapshot().dashboard?.billing?.bill?.tariffId).toBe(tariffCId);
      expect(opController.getSnapshot().dashboard?.billing?.tariff?.name).toBe("Güncel Tarife C");
      stopG2();

      // Scenario B (P03 & P07): Viewer stop during multi-step (dashboard + measurements) load + stop -> start (old resolves BEFORE new)
      let viewerDashCalls = 0;
      let viewerMeasCalls = 0;
      const g1ViewerRunsDeferred = deferred<Response>();
      const g1ViewerMeasDeferred = deferred<Response>();
      const g2ViewerRunsDeferred = deferred<Response>();
      let activeViewerRunId = run1.run_id;
      let viewerPollIdx = 0;

      const viewerFetchMock: typeof fetch = (input) => {
        const url = requestUrl(input);
        if (url.endsWith("/api/v1/session")) {
          return Promise.resolve(jsonResponse(sessionForRole("viewer")));
        }
        if (url.endsWith("/api/v1/simulation-runs")) {
          viewerPollIdx += 1;
          if (viewerPollIdx === 1) {
            return Promise.resolve(jsonResponse({ runs: [run1], activeTariffId: tariffAId }));
          }
          if (viewerPollIdx === 2) {
            // P03 G1 runs call suspended (ignores AbortSignal)
            return g1ViewerRunsDeferred.promise;
          }
          if (viewerPollIdx === 3) {
            // P03 G2 runs call suspended
            return g2ViewerRunsDeferred.promise;
          }
          return Promise.resolve(
            jsonResponse({
              runs: [
                { ...run2, active: 1 },
                { ...run1, active: 0 },
              ],
              activeTariffId: tariffBId,
            }),
          );
        }
        if (url.endsWith("/api/v1/synthetic-scenarios")) {
          return Promise.resolve(jsonResponse({ scenarios: [] }));
        }
        if (url.includes("/api/v1/dashboard")) {
          viewerDashCalls += 1;
          return Promise.resolve(
            jsonResponse(
              buildTariffDash(
                activeViewerRunId,
                activeViewerRunId === run2.run_id ? tariffBId : tariffAId,
                activeViewerRunId === run2.run_id ? "Tarife B" : "Tarife A",
              ),
            ),
          );
        }
        if (url.includes("/measurements")) {
          viewerMeasCalls += 1;
          // Call 1: connect, Call 2: G2 or P07 suspended measurements
          if (viewerMeasCalls === 2) {
            return g1ViewerMeasDeferred.promise;
          }
          return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
        }
        return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
      };

      const viewerController = createHanSessionController({ fetchImpl: viewerFetchMock });
      await viewerController.connect("viewer-token-valid-1");
      expect(viewerController.getSnapshot().selectedRunId).toBe(run1.run_id);

      // P03: Start G1 (tick suspends g1ViewerRunsDeferred) -> Stop G1 -> Start G2 (tick suspends g2ViewerRunsDeferred)
      const stopV1 = viewerController.startSessionPolling(2500);
      await vi.advanceTimersByTimeAsync(2500);
      stopV1();

      activeViewerRunId = run2.run_id;
      const stopV2 = viewerController.startSessionPolling(2500);
      await vi.advanceTimersByTimeAsync(2500);
      expect(viewerPollIdx).toBe(3);

      // Stale G1 resolves FIRST with run1/tariffC -> must be discarded without updating run or tariff!
      g1ViewerRunsDeferred.resolve(
        jsonResponse({ runs: [{ ...run1, active: 1 }], activeTariffId: tariffCId }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(viewerController.getSnapshot().activeTariffId).toBe(tariffAId);

      // Now G2 resolves with run2/tariffB, and mid-flight stop occurs during measurements (P07)
      g2ViewerRunsDeferred.resolve(
        jsonResponse({
          runs: [
            { ...run2, active: 1 },
            { ...run1, active: 0 },
          ],
          activeTariffId: tariffBId,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      // G2 is now waiting on g1ViewerMeasDeferred; stop G2 before measurements finishes (P07)
      expect(viewerMeasCalls).toBe(2);
      stopV2();

      // Finish suspended measurements after stop -> partial/canceled update MUST NOT commit run2 or tariffB
      g1ViewerMeasDeferred.resolve(jsonResponse({ measurements: makeSeries() }));
      await vi.advanceTimersByTimeAsync(0);
      expect(viewerController.getSnapshot().selectedRunId).toBe(run1.run_id);
      expect(viewerController.getSnapshot().activeTariffId).toBe(tariffAId);

      // P03 continuation: Starting G3 works normally and loads run2 + tariffB cleanly
      const stopV3 = viewerController.startSessionPolling(2500);
      await vi.advanceTimersByTimeAsync(2500);
      expect(viewerController.getSnapshot().selectedRunId).toBe(run2.run_id);
      expect(viewerController.getSnapshot().activeTariffId).toBe(tariffBId);
      expect(viewerDashCalls).toBeGreaterThanOrEqual(2);
      stopV3();
    });

    it("P05, P06, P08: isolates delayed 401/error/finally of stopped generation and prevents duplicate timers on repeated effect cycles", async () => {
      vi.useFakeTimers();

      const tariffAId = "00000000-0000-4000-8000-000000000001";
      const g1Runs401Deferred = deferred<Response>();
      const g2Runs500Deferred = deferred<Response>();
      let runsCallCount = 0;

      const fetchMock: typeof fetch = (input) => {
        const url = requestUrl(input);
        if (url.endsWith("/api/v1/session")) {
          return Promise.resolve(jsonResponse(sessionForRole("operator")));
        }
        if (url.endsWith("/api/v1/simulation-runs")) {
          runsCallCount += 1;
          if (runsCallCount === 1) {
            return Promise.resolve(jsonResponse({ runs: [makeRun()], activeTariffId: tariffAId }));
          }
          if (runsCallCount === 2) {
            return g1Runs401Deferred.promise;
          }
          if (runsCallCount === 3) {
            return g2Runs500Deferred.promise;
          }
          return Promise.resolve(jsonResponse({ runs: [makeRun()], activeTariffId: tariffAId }));
        }
        if (url.endsWith("/api/v1/synthetic-scenarios")) {
          return Promise.resolve(jsonResponse({ scenarios: [] }));
        }
        if (url.includes("/api/v1/dashboard")) {
          return Promise.resolve(jsonResponse(makeDashboard()));
        }
        if (url.includes("/measurements")) {
          return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
        }
        return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
      };

      const controller = createHanSessionController({ fetchImpl: fetchMock });
      await controller.connect("operator-token-valid");

      // P08: StrictMode unmount/remount & out-of-order stop calls leave only 1 timer loop
      const cleanup1 = controller.startSessionPolling(2500);
      cleanup1();
      const cleanup2 = controller.startSessionPolling(2500);
      // Calling stale cleanup1 again must NOT stop cleanup2's loop
      cleanup1();

      // Advance 2500ms -> single poll fires (runsCallCount === 2, paused at g1Runs401Deferred)
      await vi.advanceTimersByTimeAsync(2500);
      expect(runsCallCount).toBe(2);

      // Stop old loop & start fresh G3
      cleanup2();
      const cleanup3 = controller.startSessionPolling(2500);

      // Advance 2500ms -> G3 fires (runsCallCount === 3, paused at g2Runs500Deferred)
      await vi.advanceTimersByTimeAsync(2500);
      expect(runsCallCount).toBe(3);

      // P05: Stale G2 returns delayed HTTP 401 -> MUST NOT clear connected session!
      g1Runs401Deferred.resolve(jsonResponse({ error: "UNAUTHENTICATED" }, 401));
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.getSnapshot().connected).toBe(true);
      expect(controller.getSnapshot().error).toBeUndefined();

      // P06: Stop G3 while g2Runs500Deferred pending -> Start G4 -> stale G3 rejects with 500 -> G4 backoff stays 2500ms (not 5000ms)
      cleanup3();
      const cleanup4 = controller.startSessionPolling(2500);
      g2Runs500Deferred.resolve(jsonResponse({ error: "SERVER_ERROR" }, 500));
      await vi.advanceTimersByTimeAsync(0);

      const beforeHealthyTick = runsCallCount;
      await vi.advanceTimersByTimeAsync(2500);
      expect(runsCallCount).toBe(beforeHealthyTick + 1);

      cleanup4();
      cleanup4(); // repeated stop is safe no-op
    });

    it("P09, P10: prevents in-generation polling response from reverting newer Admin tariff activation or newer active simulation run", async () => {
      vi.useFakeTimers();

      const tariffAId = "00000000-0000-4000-8000-000000000001";
      const tariffBId = "00000000-0000-4000-8000-000000000002";
      const tariffCId = "00000000-0000-4000-8000-000000000003";
      const run1 = makeRun("SIM-0001-20261210T010000-RUN00001");
      const run2 = {
        ...makeRun("SIM-0001-20261210T020000-RUN00002"),
        scenario_id: "normal_day",
      };

      const makeDashWithTariff = (runId: string, tariffId: string, name: string) => ({
        ...makeDashboard(runId),
        billing: {
          excluded_net_export_wh: 0,
          pricing_mode: "current_demonstration" as const,
          tariff: {
            id: tariffId,
            name,
            demonstration: true,
            pricesMicroliraPerKWh: {
              t1: 2_500_000,
              t2: 3_500_000,
              t3: 1_750_000,
              distribution: 1_000_000,
            },
          },
          bill: { totalMicrolira: 48_500_000, demonstration: true, tariffId },
        },
      });

      // P09: Admin poll starts seeing tariffB -> waits on pollDashDeferred -> meanwhile Admin activates tariffC ->
      // delayed pollDashDeferred resolving with tariffB must NOT overwrite tariffC.
      let holdNextDash: ReturnType<typeof deferred<Response>> | null = null;
      let serverTariff = { id: tariffAId, name: "Tarife A" };
      let currentRunOnServer = run1;
      let dashCalls = 0;

      const adminFetchMock: typeof fetch = (input, init) => {
        const url = requestUrl(input);
        if (url.endsWith("/api/v1/session")) {
          return Promise.resolve(jsonResponse(sessionForRole("admin")));
        }
        if (url.endsWith("/api/v1/simulation-runs")) {
          return Promise.resolve(
            jsonResponse({
              runs: [currentRunOnServer],
              activeTariffId: serverTariff.id,
            }),
          );
        }
        if (url.endsWith("/api/v1/synthetic-scenarios")) {
          return Promise.resolve(jsonResponse({ scenarios: [] }));
        }
        if (url.endsWith("/api/v1/tariffs/active") && init?.method === "POST") {
          const rawBody = typeof init.body === "string" ? init.body : "{}";
          const body = JSON.parse(rawBody) as { tariffId: string };
          serverTariff = { id: body.tariffId, name: "Yeni Tarife C" };
          return Promise.resolve(
            jsonResponse({
              tariffId: serverTariff.id,
              tariff: {
                id: serverTariff.id,
                name: serverTariff.name,
                currency: "TRY",
                validFrom: "2026-12-01T00:00:00+03:00",
                demonstration: true,
                pricesMicroliraPerKWh: {
                  t1: 3_000_000,
                  t2: 4_000_000,
                  t3: 2_000_000,
                  distribution: 1_000_000,
                },
                taxes: [],
              },
              selectedAt: "2026-12-10T01:40:00Z",
              selectedBy: "admin-1",
            }),
          );
        }
        if (url.endsWith("/api/v1/synthetic-runs") && init?.method === "POST") {
          currentRunOnServer = run2;
          return Promise.resolve(
            jsonResponse({ runId: run2.run_id, measurementCount: 1440, eventCount: 1 }, 201),
          );
        }
        if (url.includes("/api/v1/dashboard")) {
          dashCalls += 1;
          if (holdNextDash) {
            const pending = holdNextDash;
            holdNextDash = null;
            return pending.promise;
          }
          return Promise.resolve(
            jsonResponse(
              makeDashWithTariff(currentRunOnServer.run_id, serverTariff.id, serverTariff.name),
            ),
          );
        }
        if (url.includes("/measurements")) {
          return Promise.resolve(jsonResponse({ measurements: makeSeries() }));
        }
        return Promise.resolve(jsonResponse({ error: "NOT_FOUND" }, 404));
      };

      const adminController = createHanSessionController({ fetchImpl: adminFetchMock });
      await adminController.connect("admin-token-valid-01");
      const stopAdmin = adminController.startSessionPolling(2500);

      // P09: Server changes tariff to tariffB; poll pauses at p09Deferred; meanwhile Admin activates tariffC
      const p09Deferred = deferred<Response>();
      serverTariff = { id: tariffBId, name: "Tarife B" };
      holdNextDash = p09Deferred;
      await vi.advanceTimersByTimeAsync(2500);
      expect(dashCalls).toBe(2);

      expect(await adminController.activateTariff(tariffCId)).toBe(true);
      expect(adminController.getSnapshot().activeTariffId).toBe(tariffCId);
      expect(adminController.getSnapshot().dashboard?.billing?.bill?.tariffId).toBe(tariffCId);

      // Delayed poll response for tariffB on run1 arrives -> must NOT revert tariffC!
      p09Deferred.resolve(
        jsonResponse(makeDashWithTariff(run1.run_id, tariffBId, "Bayat Tarife B")),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(adminController.getSnapshot().activeTariffId).toBe(tariffCId);
      expect(adminController.getSnapshot().dashboard?.billing?.bill?.tariffId).toBe(tariffCId);

      // P10: Server changes tariff to tariffB; poll starts for run1 -> pauses at p10Deferred -> Admin creates run2 ->
      // stale run1 response arrives -> must NOT overwrite run2!
      const p10Deferred = deferred<Response>();
      serverTariff = { id: tariffBId, name: "Tarife B" };
      holdNextDash = p10Deferred;
      await vi.advanceTimersByTimeAsync(2500);

      await adminController.runSyntheticTest();
      expect(adminController.getSnapshot().selectedRunId).toBe(run2.run_id);

      p10Deferred.resolve(
        jsonResponse(makeDashWithTariff(run1.run_id, tariffBId, "Bayat Tarife B")),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(adminController.getSnapshot().selectedRunId).toBe(run2.run_id);
      expect(adminController.getSnapshot().dashboard?.run?.run_id).toBe(run2.run_id);

      stopAdmin();
    });
  });
});
