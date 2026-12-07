import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  App,
  BatteryManagementCard,
  DEFAULT_SCENARIOS,
  formatTurkishPercent,
  PowerChart,
} from "./App.js";
import {
  buildContinuousTariffSegments,
  buildTariffChartSeries,
  classifyTariffPeriod,
  computeBatterySocSummary,
  formatApiErrorMessage,
  formatRunPrimaryTime,
  formatRunTimestamp,
  paginateEvents,
  sortEventsNewestFirst,
  TARIFF_AXIS_TICKS,
  TARIFF_BANDS,
  tariffPeriodLabel,
  type SimulationEventItem,
  type SimulationRun,
  type SocSampleInput,
  type TariffSeriesInputPoint,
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

  it("renders App cleanly with all test scenario options and without date picker, inline styles, or removed sections", () => {
    expect(DEFAULT_SCENARIOS.map((s) => s.id)).toEqual([
      "demonstration",
      "overload_protection",
      "grid_outage_voltage",
      "normal_day",
    ]);

    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain("Enerji ve Simülasyon Konsolu");
    expect(html).toContain("Yerel API oturumu açın");
    expect(html).toContain("HAN ekranı bağlantı bekliyor");
    expect(html).not.toContain('type="date"');
    expect(html).not.toContain("Simülasyon günü");
    expect(html).not.toContain("Görüntülenen senaryoyu seçin");
    expect(html).not.toContain("segmented-control");
    expect(html).not.toContain('style="');
    expect(html).not.toContain("Geçmiş ve Kıyaslama");
    expect(html).not.toContain("MATLAB çıktısı içe aktar");
    expect(html).not.toContain("Teknik ayrıntılar");
  });

  it("classifies Gece (00-06, 22-24), Gündüz (06-17), and Puant (17-22) boundaries and axis ticks accurately", () => {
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

    expect(TARIFF_AXIS_TICKS).toEqual([
      { minute: 0, label: "00:00" },
      { minute: 360, label: "06:00" },
      { minute: 1020, label: "17:00" },
      { minute: 1320, label: "22:00" },
      { minute: 1440, label: "24:00" },
    ]);
  });

  it("maintains continuous matching join coordinates at 06:00, 17:00, and 22:00 across 1m, 15m, and 60m resolutions", () => {
    for (const step of [1, 15, 60] as const) {
      const count = 1440 / step;
      const raw: TariffSeriesInputPoint[] = Array.from({ length: count }, (_, idx) => {
        const minute = idx * step;
        return {
          minute,
          measured_at: `2026-12-06T${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00+03:00`,
          // Include positive, zero, and negative power across tariff boundaries
          active_power_w: minute === 1020 ? 0 : minute < 600 ? -250 + idx * 5 : 400 + idx * 10,
          battery_power_w: 0,
        };
      });

      const segments = buildContinuousTariffSegments(raw, { bucketMinutes: step });
      expect(segments).toHaveLength(4);
      expect(segments.map((segment) => segment.period)).toEqual([
        "gece",
        "gunduz",
        "puant",
        "gece",
      ]);

      // Exact matching join coordinates at 06:00 (360), 17:00 (1020), and 22:00 (1320)
      expect(segments[0]?.points.at(-1)?.minute).toBe(360);
      expect(segments[1]?.points[0]?.minute).toBe(360);
      expect(segments[0]?.points.at(-1)?.value).toBe(segments[1]?.points[0]?.value);

      expect(segments[1]?.points.at(-1)?.minute).toBe(1020);
      expect(segments[2]?.points[0]?.minute).toBe(1020);
      expect(segments[1]?.points.at(-1)?.value).toBe(segments[2]?.points[0]?.value);

      expect(segments[2]?.points.at(-1)?.minute).toBe(1320);
      expect(segments[3]?.points[0]?.minute).toBe(1320);
      expect(segments[2]?.points.at(-1)?.value).toBe(segments[3]?.points[0]?.value);

      // No fabricated 24:00 (1440) endpoint beyond last actual bucket
      expect(segments[3]?.points.at(-1)?.minute).toBe(1440 - step);
    }
  });

  it("interpolates visual boundary splits without inventing measurement records and preserves real gaps", () => {
    // Boundary split across missing timestamp inside continuous valid sparse span (355 -> 365)
    const sparse: TariffSeriesInputPoint[] = [
      {
        minute: 355,
        measured_at: "2026-12-06T05:55:00+03:00",
        active_power_w: 100,
        battery_power_w: 0,
      },
      {
        minute: 365,
        measured_at: "2026-12-06T06:05:00+03:00",
        active_power_w: 200,
        battery_power_w: 0,
      },
    ];
    expect(buildTariffChartSeries(sparse)).toHaveLength(2);
    const sparseSegments = buildContinuousTariffSegments(sparse);
    expect(sparseSegments).toHaveLength(2);
    expect(sparseSegments[0]?.period).toBe("gece");
    expect(sparseSegments[0]?.points.at(-1)).toEqual({
      minute: 360,
      value: 150,
      period: "gece",
      interpolated: true,
    });
    expect(sparseSegments[1]?.period).toBe("gunduz");
    expect(sparseSegments[1]?.points[0]).toEqual({
      minute: 360,
      value: 150,
      period: "gunduz",
      interpolated: true,
    });

    // Real null invalid gap at 06:00 (360) must NOT be bridged
    const withNullGap: TariffSeriesInputPoint[] = [
      {
        minute: 345,
        measured_at: "2026-12-06T05:45:00+03:00",
        active_power_w: 400,
        battery_power_w: 0,
      },
      {
        minute: 360,
        measured_at: "2026-12-06T06:00:00+03:00",
        active_power_w: null,
        battery_power_w: null,
      },
      {
        minute: 375,
        measured_at: "2026-12-06T06:15:00+03:00",
        active_power_w: 700,
        battery_power_w: 0,
      },
    ];
    const gapSegments = buildContinuousTariffSegments(withNullGap, { bucketMinutes: 15 });
    expect(gapSegments).toHaveLength(2);
    expect(gapSegments[0]?.points.map((p) => p.minute)).toEqual([345]);
    expect(gapSegments[1]?.points.map((p) => p.minute)).toEqual([375]);

    // Real missing buckets (e.g., 15-min cadence skipping 345) must NOT be bridged
    const omittedBucket: TariffSeriesInputPoint[] = Array.from({ length: 12 }, (_, idx) => {
      const minute = 270 + idx * 15;
      return {
        minute,
        measured_at: `2026-12-06T00:00:00+03:00`,
        active_power_w: 500 + idx * 20,
        battery_power_w: 0,
      };
    }).filter((pt) => pt.minute !== 345);
    const omittedSegments = buildContinuousTariffSegments(omittedBucket, { bucketMinutes: 15 });
    expect(omittedSegments).toHaveLength(2);
    expect(omittedSegments[0]?.points.at(-1)?.minute).toBe(330);
    expect(omittedSegments[1]?.points[0]?.minute).toBe(360);

    // Empty dataset produces zero segments
    expect(buildContinuousTariffSegments([])).toEqual([]);
  });

  it("renders continuous SVG polyline joins, 00/06/17/22/24 axis ticks, identical Gece styling, and mandatory distinct tokens", () => {
    const points = Array.from({ length: 96 }, (_, idx) => {
      const minute = idx * 15;
      return {
        minute,
        measured_at: `2026-12-06T${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00+03:00`,
        valid_count: 15,
        invalid_count: 0,
        active_power_w: 600 + idx * 12,
        interval_energy_kwh: 0.6,
        battery_power_w: minute >= 1020 && minute < 1320 ? 400 : 0,
        state_of_charge: 0.7,
        overload_warning: 0,
      };
    });

    const chartHtml = renderToStaticMarkup(
      createElement(PowerChart, {
        points,
        day: "2026-12-06",
        showBatteryOverlay: true,
        bucketMinutes: 15,
      }),
    );

    expect((chartHtml.match(/class="tariff-band band-gece"/g) ?? []).length).toBe(2);
    expect((chartHtml.match(/class="tariff-band band-gunduz"/g) ?? []).length).toBe(1);
    expect((chartHtml.match(/class="tariff-band band-puant"/g) ?? []).length).toBe(1);
    expect((chartHtml.match(/class="power-line-gece"/g) ?? []).length).toBe(2);
    expect((chartHtml.match(/class="power-line-gunduz"/g) ?? []).length).toBe(1);
    expect((chartHtml.match(/class="power-line-puant"/g) ?? []).length).toBe(1);

    // Adjacent SVG polylines must share the exact SVG join vertex at 06:00, 17:00, and 22:00
    const coordsMatches = [
      ...chartHtml.matchAll(/<polyline points="([^"]+)" class="power-line-(gece|gunduz|puant)"/g),
    ];
    expect(coordsMatches).toHaveLength(4);
    const gece1Pts = coordsMatches[0]?.[1]?.split(" ") ?? [];
    const gunduzPts = coordsMatches[1]?.[1]?.split(" ") ?? [];
    const puantPts = coordsMatches[2]?.[1]?.split(" ") ?? [];
    const gece2Pts = coordsMatches[3]?.[1]?.split(" ") ?? [];
    expect(gece1Pts.at(-1)).toBe(gunduzPts[0]);
    expect(gunduzPts.at(-1)).toBe(puantPts[0]);
    expect(puantPts.at(-1)).toBe(gece2Pts[0]);

    // Tariff background bands must match exact 6h, 11h, 5h, 2h proportions with zero gaps
    const bandMatches = [
      ...chartHtml.matchAll(
        /<rect x="([^"]+)" y="[^"]+" width="([^"]+)" height="[^"]+" class="tariff-band/g,
      ),
    ];
    expect(bandMatches).toHaveLength(4);
    const bandBoxes = bandMatches.map((m) => ({
      x: Number(m[1]),
      width: Number(m[2]),
    }));
    expect(bandBoxes[0]!.x + bandBoxes[0]!.width).toBeCloseTo(bandBoxes[1]!.x, 5);
    expect(bandBoxes[1]!.x + bandBoxes[1]!.width).toBeCloseTo(bandBoxes[2]!.x, 5);
    expect(bandBoxes[2]!.x + bandBoxes[2]!.width).toBeCloseTo(bandBoxes[3]!.x, 5);
    expect(bandBoxes[1]!.width / bandBoxes[0]!.width).toBeCloseTo(11 / 6, 5);
    expect(bandBoxes[2]!.width / bandBoxes[0]!.width).toBeCloseTo(5 / 6, 5);
    expect(bandBoxes[3]!.width / bandBoxes[0]!.width).toBeCloseTo(2 / 6, 5);

    // Required X-axis labels only (00:00 — 06:00 — 17:00 — 22:00 — 24:00)
    expect(chartHtml).toContain(">00:00<");
    expect(chartHtml).toContain(">06:00<");
    expect(chartHtml).not.toContain(">12:00<");
    expect(chartHtml).toContain(">17:00<");
    expect(chartHtml).toContain(">22:00<");
    expect(chartHtml).toContain(">24:00<");
    expect(chartHtml).toContain("Gece (00:00–06:00, 22:00–24:00)");
    expect(chartHtml).toContain("Gündüz (06:00–17:00)");
    expect(chartHtml).toContain("Puant (17:00–22:00)");
    expect(chartHtml).not.toContain('style="');

    // Verify mandatory CSS tokens exist and distinguish Gece, Gündüz, and Puant
    const stylesPath = resolve(dirname(fileURLToPath(import.meta.url)), "styles.css");
    const stylesSource = readFileSync(stylesPath, "utf8");
    expect(stylesSource).toContain("--tariff-night-bg: rgba(99, 102, 184, 0.16);");
    expect(stylesSource).toMatch(/--tariff-day-bg:\s*rgba\(231,\s*179,\s*62,\s*0\.20?\);/);
    expect(stylesSource).toContain("--tariff-peak-bg: rgba(211, 93, 69, 0.16);");
    expect(stylesSource).toContain("--tariff-night-line: #494c99;");
    expect(stylesSource).toContain("--tariff-day-line: #946200;");
    expect(stylesSource).toContain("--tariff-peak-line: #b04430;");
  });

  it("matches the deterministic 1440-minute fixture for daily, Gece, Gündüz, and Puant SOC averages", () => {
    const fixture: SocSampleInput[] = Array.from({ length: 1440 }, (_, minute) => {
      let stateOfCharge = 0.8;
      if (minute >= 360 && minute < 1020) stateOfCharge = 0.6;
      else if (minute >= 1020 && minute < 1320) stateOfCharge = 0.4;
      else if (minute >= 1320) stateOfCharge = 1.0;
      return { minute, valid: true, stateOfCharge };
    });

    const summary = computeBatterySocSummary(fixture, { unit: "fraction" });
    expect(summary.gece.averagePercent).toBeCloseTo(85.0, 10);
    expect(summary.gunduz.averagePercent).toBeCloseTo(60.0, 10);
    expect(summary.puant.averagePercent).toBeCloseTo(40.0, 10);
    expect(summary.daily.averagePercent).toBeCloseTo(64.1666666667, 8);
    expect(summary.isPartialDay).toBe(false);
    expect(summary.totalValidMinutes).toBe(1440);

    expect(formatTurkishPercent(summary.gece.averagePercent, 1)).toBe("%85,0");
    expect(formatTurkishPercent(summary.gunduz.averagePercent, 1)).toBe("%60,0");
    expect(formatTurkishPercent(summary.puant.averagePercent, 1)).toBe("%40,0");
    expect(formatTurkishPercent(summary.daily.averagePercent, 1)).toBe("%64,2");
    expect(formatTurkishPercent(null, 1)).toBe("—");

    const cardHtml = renderToStaticMarkup(
      createElement(BatteryManagementCard, {
        socSummary: summary,
        instantSocPercent: 100,
        batteryPowerW: -1200,
        batteryMode: 1,
        relayCommand: 1,
      }),
    );
    expect(cardHtml).toContain("Günlük ortalama doluluk (00:00–24:00)");
    expect(cardHtml).toContain("Anlık doluluk (son ölçüm)");
    expect(cardHtml).toContain("%64,2");
    expect(cardHtml).toContain("%100,0");
    expect(cardHtml).toContain("%85,0");
    expect(cardHtml).toContain("%60,0");
    expect(cardHtml).toContain("%40,0");
    expect(cardHtml).toContain("22:00–06:00");
    expect(cardHtml).toContain("06:00–17:00");
    expect(cardHtml).toContain("17:00–22:00");
    expect(cardHtml).toContain("Batarya gücü");
    expect(cardHtml).toContain("Röle komutu");
    expect(cardHtml).not.toContain('style="');
  });

  it("handles variable durations, boundary splits, 0%/100%, invalid/missing values, empty sets, and partial days", () => {
    // Variable durations + interval crossing 06:00 boundary (350..370)
    const boundaryCrossing: SocSampleInput[] = [
      { minute: 350, durationMinutes: 20, stateOfCharge: 0.5 }, // 10 min gece + 10 min gunduz
      { minute: 370, durationMinutes: 30, stateOfCharge: 0.9 }, // 30 min gunduz
    ];
    const crossed = computeBatterySocSummary(boundaryCrossing);
    expect(crossed.gece.validMinutes).toBe(10);
    expect(crossed.gece.averagePercent).toBeCloseTo(50, 10);
    expect(crossed.gunduz.validMinutes).toBe(40);
    // (10*50 + 30*90) / 40 = 3200 / 40 = 80
    expect(crossed.gunduz.averagePercent).toBeCloseTo(80, 10);
    expect(crossed.puant.averagePercent).toBeNull();
    // (10*50 + 40*80?) wait total = (20*50 + 30*90)/50 = 3700/50 = 74
    expect(crossed.daily.averagePercent).toBeCloseTo(74, 10);
    expect(crossed.isPartialDay).toBe(true);

    // Invalid, NaN, Infinity, out-of-range (-0.2, 1.2) excluded without silent clamping; real 0% and 100% preserved
    const mixedValidity: SocSampleInput[] = [
      { minute: 0, valid: true, stateOfCharge: 0 },
      { minute: 1, valid: true, stateOfCharge: 1 },
      { minute: 2, valid: false, stateOfCharge: 0.5 },
      { minute: 3, valid: true, stateOfCharge: Number.NaN },
      { minute: 4, valid: true, stateOfCharge: Number.POSITIVE_INFINITY },
      { minute: 5, valid: true, stateOfCharge: -0.2 },
      { minute: 6, valid: true, stateOfCharge: 1.2 },
      { minute: 7, valid: true, stateOfCharge: null },
    ];
    const filtered = computeBatterySocSummary(mixedValidity);
    expect(filtered.gece.validMinutes).toBe(2);
    expect(filtered.gece.averagePercent).toBeCloseTo(50, 10);
    expect(filtered.gunduz.averagePercent).toBeNull();
    expect(filtered.puant.averagePercent).toBeNull();

    // Empty dataset produces null averages and "—" in UI (never "%0")
    const empty = computeBatterySocSummary([]);
    expect(empty.daily.averagePercent).toBeNull();
    expect(empty.gece.averagePercent).toBeNull();
    expect(empty.isPartialDay).toBe(false);
    const emptyCardHtml = renderToStaticMarkup(
      createElement(BatteryManagementCard, {
        socSummary: empty,
        instantSocPercent: undefined,
        batteryPowerW: undefined,
        batteryMode: undefined,
        relayCommand: undefined,
      }),
    );
    expect(emptyCardHtml).not.toContain("%0");
    expect(emptyCardHtml).toContain("Veri yok");
    expect(emptyCardHtml).toContain("—");
  });
});
