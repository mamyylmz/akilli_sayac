import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App } from "./App.js";
import {
  buildScenarioOptions,
  classifyMinimalSourceLabel,
  formatApiErrorMessage,
  formatRunPrimaryTime,
  formatRunTimestamp,
  paginateEvents,
  resolveSelectedScenarioRunId,
  sortEventsNewestFirst,
  type SimulationEventItem,
  type SimulationRun,
} from "./simulation-utils.js";

function makeRun(overrides: Partial<SimulationRun> = {}): SimulationRun {
  return {
    run_id: "SIM-0001-20261206T193000-A1B2C3D4",
    data_type: "test",
    is_fixture: 0,
    day: "2026-12-06",
    timezone: "+03:00",
    measurement_count: 1440,
    event_count: 12,
    source: "Deterministik sozlesme 1.0 sentetik uyumluluk ureticisi",
    trusted_source: 0,
    executed_at: "2026-12-06T19:30:00+03:00",
    imported_at: "2026-12-07T10:00:00.000Z",
    source_kind: "synthetic",
    scenario_id: "demonstration",
    scenario_label: "Tam Gün Gösteri Testi",
    active: 1,
    ...overrides,
  };
}

describe("HAN simulation formatting, scenario selection, and pagination helpers", () => {
  it("formats execution timestamp as GG.AA.YYYY SS:DD in +03:00 and never invents missing time", () => {
    expect(formatRunTimestamp("2026-12-06 19:30:45", "+03:00")).toBe("06.12.2026 19:30");
    expect(formatRunTimestamp("2026-12-06T16:30:00Z", "+03:00")).toBe("06.12.2026 19:30");
    expect(formatRunTimestamp(null, "+03:00")).toBeNull();

    const noTime = formatRunPrimaryTime(makeRun({ executed_at: null, day: "2026-11-22" }));
    expect(noTime.hasExactTime).toBe(false);
    expect(noTime.label).toBe("22.11.2026");
  });

  it("builds scenario options from real runs, selects latest valid run per scenario, and never fabricates missing scenarios", () => {
    const single = buildScenarioOptions([
      makeRun({
        run_id: "SIM-0001-20261122T183044-E5E0ACFB",
        source: "Simulink simülasyonu (Akilli_Sayac.slx); gerçek sayaç verisi değildir",
        source_kind: "matlab",
        matlab_version: "26.2.0.3386108 (R2026b)",
        scenario_id: null,
        scenario_label: "Örnek kesit (Aşırı güç)",
        measurement_count: 36,
      }),
    ]);
    expect(single).toHaveLength(1);
    expect(single[0]?.sourceLabel).toBe("MATLAB/Simulink çıktısı");

    const newestNormal = makeRun({
      run_id: "SIM-0001-20261207T200000-BBBB2222",
      scenario_id: "normal_day",
      scenario_label: "Normal Gün (Bataryalı Dengeleme)",
      event_count: 0,
      active: 0,
    });
    const olderNormal = makeRun({
      run_id: "SIM-0001-20261206T200000-AAAA1111",
      scenario_id: "normal_day",
      scenario_label: "Normal Gün (Bataryalı Dengeleme)",
      event_count: 0,
      active: 0,
    });
    const outage = makeRun({
      run_id: "SIM-0001-20261207T210000-CCCC3333",
      scenario_id: "grid_outage_voltage",
      scenario_label: "Şebeke Kesintisi ve Gerilim Kalitesi",
      event_count: 8,
      active: 1,
    });
    const zeroRowInvalid = makeRun({
      run_id: "SIM-0001-20261207T220000-DDDD4444",
      scenario_id: "overload_protection",
      scenario_label: "Aşırı Güç ve Koruma Kilidi",
      measurement_count: 0,
      active: 0,
    });

    const options = buildScenarioOptions([zeroRowInvalid, outage, newestNormal, olderNormal]);
    expect(options).toHaveLength(2);
    expect(options.map((item) => item.runId)).toEqual([
      "SIM-0001-20261207T210000-CCCC3333",
      "SIM-0001-20261207T200000-BBBB2222",
    ]);
    expect(resolveSelectedScenarioRunId(options)).toBe("SIM-0001-20261207T210000-CCCC3333");
    expect(resolveSelectedScenarioRunId(options, "SIM-0001-20261207T200000-BBBB2222")).toBe(
      "SIM-0001-20261207T200000-BBBB2222",
    );
  });

  it("distinguishes MATLAB outputs from synthetic runs accurately", () => {
    expect(
      classifyMinimalSourceLabel({
        source: "Simulink simülasyonu (Akilli_Sayac.slx); gerçek sayaç verisi değildir",
        source_kind: "matlab",
        matlab_version: "26.2.0.3386108 (R2026b)",
      }),
    ).toBe("MATLAB/Simulink çıktısı");

    expect(
      classifyMinimalSourceLabel({
        source: "Deterministik sozlesme 1.0 sentetik uyumluluk ureticisi",
        source_kind: "synthetic",
        matlab_version: null,
      }),
    ).toBe("Sentetik test verisi");
  });

  it("paginates and sorts grid events deterministically from newest to oldest", () => {
    const events: SimulationEventItem[] = Array.from({ length: 25 }, (_, idx) => {
      const minute = idx;
      return {
        id: `ev-${String(idx).padStart(2, "0")}`,
        occurred_at: `2026-12-06T12:${String(minute).padStart(2, "0")}:00+03:00`,
        decimal_hour: 12 + minute / 60,
        event_code: 40,
        event_name: `Olay ${idx}`,
      };
    });

    const sorted = sortEventsNewestFirst(events);
    expect(sorted[0]?.event_name).toBe("Olay 24");
    expect(sorted[24]?.event_name).toBe("Olay 0");

    const page1 = paginateEvents(events, 1, 10);
    expect(page1.page).toBe(1);
    expect(page1.totalPages).toBe(3);
    expect(page1.totalItems).toBe(25);
    expect(page1.startItem).toBe(1);
    expect(page1.endItem).toBe(10);
    expect(page1.items[0]?.event_name).toBe("Olay 24");

    const page3 = paginateEvents(events, 3, 10);
    expect(page3.items).toHaveLength(5);
    expect(page3.startItem).toBe(21);
    expect(page3.endItem).toBe(25);
    expect(page3.items[4]?.event_name).toBe("Olay 0");

    const pageSize20 = paginateEvents(events, 2, 20);
    expect(pageSize20.totalPages).toBe(2);
    expect(pageSize20.items).toHaveLength(5);

    const empty = paginateEvents([], 4, 10);
    expect(empty.totalItems).toBe(0);
    expect(empty.page).toBe(1);
    expect(empty.items).toEqual([]);
  });

  it("formats clear Turkish error messages without exposing tokens", () => {
    const authErr = formatApiErrorMessage(401, "UNAUTHENTICATED");
    expect(authErr).toContain("belirteci geçersiz");
    const rateErr = formatApiErrorMessage(429, "RATE_LIMITED");
    expect(rateErr).toContain("Çok fazla istek");
  });

  it("renders App cleanly without date picker, inline styles, or removed sections", () => {
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain("Enerji ve Simülasyon Konsolu");
    expect(html).toContain("Yerel API oturumu açın");
    expect(html).toContain("HAN ekranı bağlantı bekliyor");
    expect(html).not.toContain('type="date"');
    expect(html).not.toContain("Simülasyon günü");
    expect(html).not.toContain('style="');
    expect(html).not.toContain("Geçmiş ve Kıyaslama");
    expect(html).not.toContain("MATLAB çıktısı içe aktar");
    expect(html).not.toContain("Teknik ayrıntılar");
  });
});
