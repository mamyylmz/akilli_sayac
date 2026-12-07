export interface SimulationRun {
  run_id: string;
  meter_id?: string;
  schema_version?: string;
  data_type: "model" | "test";
  is_fixture: number;
  day: string;
  timezone?: string;
  measurement_count: number;
  event_count: number;
  source: string;
  trusted_source: number;
  imported_at?: string;
  executed_at?: string | null;
  source_kind?: "matlab" | "synthetic" | "unknown";
  matlab_version?: string | null;
  scenario_id?: string | null;
  scenario_label?: string | null;
  active: number;
}

export interface SimulationEventItem {
  id?: string;
  occurred_at?: string;
  decimal_hour?: number;
  event_code?: number;
  event_name?: string;
  meter_status?: number;
  rejection_mask?: number;
  rejection_reason?: string;
  severity?: string;
  message?: string;
  exported_at?: string;
}

export type PageSize = 10 | 20 | 50;

export type TariffPeriodKey = "gece" | "gunduz" | "puant";

export interface TariffBand {
  id: string;
  period: TariffPeriodKey;
  label: string;
  startMinute: number;
  endMinute: number;
}

export const TARIFF_BANDS: readonly TariffBand[] = [
  { id: "gece-1", period: "gece", label: "Gece", startMinute: 0, endMinute: 360 },
  { id: "gunduz", period: "gunduz", label: "Gündüz", startMinute: 360, endMinute: 1020 },
  { id: "puant", period: "puant", label: "Puant", startMinute: 1020, endMinute: 1320 },
  { id: "gece-2", period: "gece", label: "Gece", startMinute: 1320, endMinute: 1440 },
] as const;

export const TARIFF_AXIS_TICKS: ReadonlyArray<{ minute: number; label: string }> = [
  { minute: 0, label: "00:00" },
  { minute: 360, label: "06:00" },
  { minute: 720, label: "12:00" },
  { minute: 1020, label: "17:00" },
  { minute: 1320, label: "22:00" },
] as const;

/**
 * Classifies a minute of day (`0..1439`, UTC+3 year-round Turkey multi-tariff)
 * into `gece` (00:00–06:00, 22:00–24:00), `gunduz` (06:00–17:00), or `puant` (17:00–22:00).
 */
export function classifyTariffPeriod(minute: number): TariffPeriodKey {
  const normalized = ((Math.trunc(minute) % 1440) + 1440) % 1440;
  if (normalized >= 360 && normalized < 1020) return "gunduz";
  if (normalized >= 1020 && normalized < 1320) return "puant";
  return "gece";
}

export function tariffPeriodLabel(period: TariffPeriodKey): string {
  if (period === "gunduz") return "Gündüz";
  if (period === "puant") return "Puant";
  return "Gece";
}

export interface TariffSeriesInputPoint {
  minute: number;
  measured_at: string;
  active_power_w: number | null;
  battery_power_w: number | null;
}

export interface TariffChartSeriesPoint extends TariffSeriesInputPoint {
  period: TariffPeriodKey;
  gece: number | null;
  gunduz: number | null;
  puant: number | null;
}

export function buildTariffChartSeries<T extends TariffSeriesInputPoint>(
  points: T[],
): Array<T & TariffChartSeriesPoint> {
  return [...points]
    .sort((left, right) => left.minute - right.minute)
    .map((point) => {
      const period = classifyTariffPeriod(point.minute);
      const value = point.active_power_w;
      return {
        ...point,
        period,
        gece: period === "gece" ? value : null,
        gunduz: period === "gunduz" ? value : null,
        puant: period === "puant" ? value : null,
      };
    });
}

export interface ChartSegmentPoint {
  minute: number;
  measured_at: string;
  value: number;
  period: TariffPeriodKey;
}

/**
 * Splits a tariff series into contiguous non-null segments so separate intervals
 * (such as Gece 00:00–06:00 and Gece 22:00–24:00, or invalid gaps) are never bridged.
 */
export function extractContiguousPeriodSegments(
  series: TariffChartSeriesPoint[],
  period: TariffPeriodKey,
): ChartSegmentPoint[][] {
  const segments: ChartSegmentPoint[][] = [];
  let current: ChartSegmentPoint[] = [];

  for (const point of series) {
    const value = point[period];
    if (value !== null && Number.isFinite(value)) {
      current.push({
        minute: point.minute,
        measured_at: point.measured_at,
        value,
        period,
      });
    } else if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  }
  if (current.length > 0) {
    segments.push(current);
  }
  return segments;
}

export function parseTimezoneOffsetMinutes(timezone?: string | null): number {
  if (!timezone) return 180; // Default Contract 1.0 +03:00
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(timezone.trim());
  if (!match) return 180;
  const sign = match[1] === "-" ? -1 : 1;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  return sign * (hours * 60 + minutes);
}

function formatShiftedUtcComponents(
  epochMs: number,
  offsetMinutes: number,
): { dd: string; mm: string; yyyy: string; hh: string; min: string } {
  const shifted = new Date(epochMs + offsetMinutes * 60_000);
  return {
    dd: String(shifted.getUTCDate()).padStart(2, "0"),
    mm: String(shifted.getUTCMonth() + 1).padStart(2, "0"),
    yyyy: String(shifted.getUTCFullYear()),
    hh: String(shifted.getUTCHours()).padStart(2, "0"),
    min: String(shifted.getUTCMinutes()).padStart(2, "0"),
  };
}

export function formatCalendarDay(day: string | undefined | null): string {
  if (!day) return "Tarih bilinmiyor";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim());
  if (!match) return day;
  return `${match[3]}.${match[2]}.${match[1]}`;
}

/**
 * Formats an ISO or Contract 1.0 timestamp into `GG.AA.YYYY SS:DD` in the explicit target timezone
 * (defaulting to Contract 1.0 `+03:00`). Never invents a clock time if only a date is present.
 */
export function formatRunTimestamp(
  timestamp: string | undefined | null,
  timezone = "+03:00",
): string | null {
  if (!timestamp) return null;
  const trimmed = timestamp.trim();
  if (!trimmed) return null;

  const naiveMatch = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2})?$/.exec(trimmed);
  if (naiveMatch) {
    return `${naiveMatch[3]}.${naiveMatch[2]}.${naiveMatch[1]} ${naiveMatch[4]}:${naiveMatch[5]}`;
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return null;
  const offsetMinutes = parseTimezoneOffsetMinutes(timezone);
  const parts = formatShiftedUtcComponents(parsedMs, offsetMinutes);
  return `${parts.dd}.${parts.mm}.${parts.yyyy} ${parts.hh}:${parts.min}`;
}

export function formatRunPrimaryTime(
  run: Pick<SimulationRun, "executed_at" | "day" | "timezone">,
): {
  label: string;
  hasExactTime: boolean;
  timezoneLabel: string;
} {
  const timezone = run.timezone || "+03:00";
  const formatted = formatRunTimestamp(run.executed_at, timezone);
  if (formatted) {
    return {
      label: formatted,
      hasExactTime: true,
      timezoneLabel: `UTC${timezone}`,
    };
  }
  return {
    label: formatCalendarDay(run.day),
    hasExactTime: false,
    timezoneLabel: `UTC${timezone}`,
  };
}

export function sortEventsNewestFirst(events: SimulationEventItem[]): SimulationEventItem[] {
  return events
    .map((event, index) => ({ event, index }))
    .sort((left, right) => {
      const leftTs = left.event.occurred_at ?? left.event.exported_at ?? "";
      const rightTs = right.event.occurred_at ?? right.event.exported_at ?? "";
      const leftMs = Date.parse(leftTs);
      const rightMs = Date.parse(rightTs);
      if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && rightMs !== leftMs) {
        return rightMs - leftMs;
      }
      if (rightTs !== leftTs) return rightTs.localeCompare(leftTs);
      const leftHour = left.event.decimal_hour ?? -1;
      const rightHour = right.event.decimal_hour ?? -1;
      if (rightHour !== leftHour) return rightHour - leftHour;
      const leftCode = left.event.event_code ?? -1;
      const rightCode = right.event.event_code ?? -1;
      if (rightCode !== leftCode) return rightCode - leftCode;
      const leftId = left.event.id ?? "";
      const rightId = right.event.id ?? "";
      if (leftId !== rightId) return leftId.localeCompare(rightId);
      return left.index - right.index;
    })
    .map((entry) => entry.event);
}

export function paginateEvents(
  events: SimulationEventItem[],
  requestedPage: number,
  pageSize: PageSize,
): {
  items: SimulationEventItem[];
  page: number;
  pageSize: PageSize;
  totalItems: number;
  totalPages: number;
  startItem: number;
  endItem: number;
} {
  const sorted = sortEventsNewestFirst(events);
  const totalItems = sorted.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const page = Math.min(Math.max(1, Math.trunc(requestedPage)), totalPages);
  if (totalItems === 0) {
    return {
      items: [],
      page: 1,
      pageSize,
      totalItems: 0,
      totalPages: 1,
      startItem: 0,
      endItem: 0,
    };
  }
  const offset = (page - 1) * pageSize;
  const items = sorted.slice(offset, offset + pageSize);
  return {
    items,
    page,
    pageSize,
    totalItems,
    totalPages,
    startItem: offset + 1,
    endItem: offset + items.length,
  };
}

export function formatApiErrorMessage(status: number, code?: string, message?: string): string {
  if (status === 401 || code === "UNAUTHENTICATED") {
    return "Yerel erişim belirteci geçersiz veya eksik. Lütfen .env dosyasındaki geçerli belirteci kontrol edin.";
  }
  if (status === 403 && code === "FORBIDDEN") {
    return "Bu işlem için yetkiniz yok.";
  }
  if (status === 403 && code === "ORIGIN_NOT_ALLOWED") {
    return "Sayfa kökeni API tarafından reddedildi. Uygulamayı http://127.0.0.1:5173 üzerinden açtığınızdan emin olun.";
  }
  if (status === 429) {
    return "Çok fazla istek gönderildi. Lütfen kısa bir süre bekleyip tekrar deneyin.";
  }
  const detail = [code, message].filter(Boolean).join(" — ");
  return `API isteği başarısız (${status}${detail ? `: ${detail}` : ""})`;
}
