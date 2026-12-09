import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App } from "./App.js";
import {
  createHanSessionController,
  SESSION_EXPIRED_ERROR_MESSAGE,
  type DashboardResponse,
  type SeriesPoint,
  type SessionInfo,
} from "./session-controller.js";
import type { SimulationRun } from "./simulation-utils.js";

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

    const controller = createHanSessionController({ fetchImpl: fetchMock });

    // Viewer connects and views dashboard + billing + chart + battery + events read-only
    await controller.connect("viewer-token-valid-1");
    expect(controller.getSnapshot().connected).toBe(true);
    expect(controller.getSnapshot().session?.role).toBe("viewer");
    expect(controller.getSnapshot().session?.canImport).toBe(false);
    expect(controller.getSnapshot().dashboard?.billing?.bill?.totalMicrolira).toBe(48_500_000);

    const viewerHtml = renderToStaticMarkup(createElement(App, { controller }));
    expect(viewerHtml).toContain("Bağlı · viewer");
    expect(viewerHtml).toContain("salt okunur");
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
    expect(operatorHtml).toContain("Testi başlat");
    await controller.runSyntheticTest();
    expect(controller.getSnapshot().selectedRunId).toBe(createdRunId);

    // Admin connects and can also run synthetic test
    await controller.connect("admin-token-valid-01");
    expect(controller.getSnapshot().session?.role).toBe("admin");
    expect(controller.getSnapshot().session?.canImport).toBe(true);
    const adminHtml = renderToStaticMarkup(createElement(App, { controller }));
    expect(adminHtml).toContain("Bağlı · admin");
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

    const controller = createHanSessionController({ fetchImpl: fetchMock });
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

    const controller = createHanSessionController({ fetchImpl: fetchMock });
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

    const controller = createHanSessionController({ fetchImpl: fetchMock });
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
    const controller = createHanSessionController({ fetchImpl: fetchMock });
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
