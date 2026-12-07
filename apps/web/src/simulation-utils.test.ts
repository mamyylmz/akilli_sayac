import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App, PowerChart } from "./App.js";
import {
  buildTariffChartSeries,
  classifyTariffPeriod,
  extractContiguousPeriodSegments,
  formatApiErrorMessage,
  formatRunPrimaryTime,
  formatRunTimestamp,
  paginateEvents,
  sortEventsNewestFirst,
  TARIFF_BANDS,
  tariffPeriodLabel,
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

describe("HAN simulation formatting and pagination helpers", () => {
  it("formats execution timestamp as GG.AA.YYYY SS:DD in +03:00 and never invents missing time", () => {
    expect(formatRunTimestamp("2026-12-06 19:30:45", "+03:00")).toBe("06.12.2026 19:30");
    expect(formatRunTimestamp("2026-12-06T16:30:00Z", "+03:00")).toBe("06.12.2026 19:30");
    expect(formatRunTimestamp(null, "+03:00")).toBeNull();

    const noTime = formatRunPrimaryTime(makeRun({ executed_at: null, day: "2026-11-22" }));
    expect(noTime.hasExactTime).toBe(false);
    expect(noTime.label).toBe("22.11.2026");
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

  it("renders App cleanly without scenario switcher, date picker, inline styles, or removed sections", () => {
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain("Enerji ve Simülasyon Konsolu");
    expect(html).toContain("Yerel API oturumu açın");
    expect(html).toContain("HAN ekranı bağlantı bekliyor");
    expect(html).not.toContain('type="date"');
    expect(html).not.toContain("Simülasyon günü");
    expect(html).not.toContain("Test senaryosu");
    expect(html).not.toContain("Görüntülenen senaryoyu seçin");
    expect(html).not.toContain("segmented-control");
    expect(html).not.toContain('style="');
    expect(html).not.toContain("Geçmiş ve Kıyaslama");
    expect(html).not.toContain("MATLAB çıktısı içe aktar");
    expect(html).not.toContain("Teknik ayrıntılar");
  });

  it("classifies Gece (00-06, 22-24), Gündüz (06-17), and Puant (17-22) boundaries accurately", () => {
    expect(classifyTariffPeriod(0)).toBe("gece");
    expect(classifyTariffPeriod(359)).toBe("gece");
    expect(classifyTariffPeriod(360)).toBe("gunduz");
    expect(classifyTariffPeriod(1019)).toBe("gunduz");
    expect(classifyTariffPeriod(1020)).toBe("puant");
    expect(classifyTariffPeriod(1319)).toBe("puant");
    expect(classifyTariffPeriod(1320)).toBe("gece");
    expect(classifyTariffPeriod(1439)).toBe("gece");

    expect(tariffPeriodLabel("gece")).toBe("Gece");
    expect(tariffPeriodLabel("gunduz")).toBe("Gündüz");
    expect(tariffPeriodLabel("puant")).toBe("Puant");

    expect(TARIFF_BANDS).toEqual([
      { id: "gece-1", period: "gece", label: "Gece", startMinute: 0, endMinute: 360 },
      { id: "gunduz", period: "gunduz", label: "Gündüz", startMinute: 360, endMinute: 1020 },
      { id: "puant", period: "puant", label: "Puant", startMinute: 1020, endMinute: 1320 },
      { id: "gece-2", period: "gece", label: "Gece", startMinute: 1320, endMinute: 1440 },
    ]);
  });

  it("splits derived tariff series so Gece renders as two separate segments without bridging across daytime", () => {
    const raw = Array.from({ length: 96 }, (_, idx) => {
      const minute = idx * 15;
      return {
        minute,
        measured_at: `2026-12-06T${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00+03:00`,
        active_power_w: 500 + idx * 10,
        battery_power_w: 0,
      };
    });
    const derived = buildTariffChartSeries(raw);
    expect(derived[0]?.gece).toBe(500);
    expect(derived[0]?.gunduz).toBeNull();
    expect(derived[0]?.puant).toBeNull();

    const geceSegments = extractContiguousPeriodSegments(derived, "gece");
    const gunduzSegments = extractContiguousPeriodSegments(derived, "gunduz");
    const puantSegments = extractContiguousPeriodSegments(derived, "puant");

    expect(geceSegments).toHaveLength(2);
    expect(geceSegments[0]?.[0]?.minute).toBe(0);
    expect(geceSegments[0]?.at(-1)?.minute).toBe(345);
    expect(geceSegments[1]?.[0]?.minute).toBe(1320);
    expect(geceSegments[1]?.at(-1)?.minute).toBe(1425);

    expect(gunduzSegments).toHaveLength(1);
    expect(gunduzSegments[0]?.[0]?.minute).toBe(360);
    expect(gunduzSegments[0]?.at(-1)?.minute).toBe(1005);

    expect(puantSegments).toHaveLength(1);
    expect(puantSegments[0]?.[0]?.minute).toBe(1020);
    expect(puantSegments[0]?.at(-1)?.minute).toBe(1305);
  });

  it("renders PowerChart with 4 background bands, 3 tariff line series, 5 clean X-axis ticks, and legend", () => {
    const points = Array.from({ length: 24 }, (_, hour) => ({
      minute: hour * 60,
      measured_at: `2026-12-06T${String(hour).padStart(2, "0")}:00:00+03:00`,
      valid_count: 60,
      invalid_count: 0,
      active_power_w: 600 + hour * 50,
      interval_energy_kwh: 0.6,
      battery_power_w: hour >= 17 && hour < 22 ? 400 : 0,
      state_of_charge: 0.7,
      overload_warning: 0,
    }));

    const chartHtml = renderToStaticMarkup(
      createElement(PowerChart, { points, day: "2026-12-06", showBatteryOverlay: true }),
    );
    expect(chartHtml).toContain("band-gece");
    expect(chartHtml).toContain("band-gunduz");
    expect(chartHtml).toContain("band-puant");
    expect((chartHtml.match(/class="power-line-gece"/g) ?? []).length).toBe(2);
    expect((chartHtml.match(/class="power-line-gunduz"/g) ?? []).length).toBe(1);
    expect((chartHtml.match(/class="power-line-puant"/g) ?? []).length).toBe(1);
    expect(chartHtml).toContain("00:00");
    expect(chartHtml).toContain("06:00");
    expect(chartHtml).toContain("12:00");
    expect(chartHtml).toContain("17:00");
    expect(chartHtml).toContain("22:00");
    expect(chartHtml).toContain("Gece (00:00–06:00, 22:00–24:00)");
    expect(chartHtml).toContain("Gündüz (06:00–17:00)");
    expect(chartHtml).toContain("Puant (17:00–22:00)");
    expect(chartHtml).not.toContain('style="');
  });
});
