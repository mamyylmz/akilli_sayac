import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App } from "./App.js";
import {
  formatApiErrorMessage,
  formatRunPrimaryTime,
  formatRunTimestamp,
  paginateEvents,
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
});
