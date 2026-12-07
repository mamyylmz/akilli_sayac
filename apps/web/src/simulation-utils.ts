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

export const TARIFF_BOUNDARIES = [360, 1020, 1320] as const;

export const TARIFF_AXIS_TICKS: ReadonlyArray<{ minute: number; label: string }> = [
  { minute: 0, label: "00:00" },
  { minute: 360, label: "06:00" },
  { minute: 1020, label: "17:00" },
  { minute: 1320, label: "22:00" },
  { minute: 1440, label: "24:00" },
] as const;

/**
 * Classifies a minute of day (`0 <= minute < 1440`, UTC+3 year-round Turkey multi-tariff)
 * into `gece` (00:00–06:00, 22:00–24:00), `gunduz` (06:00–17:00), or `puant` (17:00–22:00).
 */
export function classifyTariffPeriod(minute: number): TariffPeriodKey {
  const normalized = ((minute % 1440) + 1440) % 1440;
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
}

export function buildTariffChartSeries<T extends TariffSeriesInputPoint>(
  points: T[],
): Array<T & TariffChartSeriesPoint> {
  return [...points]
    .sort((left, right) => left.minute - right.minute)
    .map((point) => ({
      ...point,
      period: classifyTariffPeriod(point.minute),
    }));
}

export interface TariffSegmentVertex {
  minute: number;
  value: number;
  period: TariffPeriodKey;
  interpolated: boolean;
}

export interface TariffPolylineSegment {
  period: TariffPeriodKey;
  points: TariffSegmentVertex[];
}

function inferSamplingCadence(
  sortedPoints: ReadonlyArray<TariffSeriesInputPoint>,
  explicitBucketMinutes?: 1 | 15 | 60,
): number | null {
  if (explicitBucketMinutes) return explicitBucketMinutes;
  if (sortedPoints.length < 6) return null;

  const diffCounts = new Map<number, number>();
  let totalPositive = 0;
  for (let i = 1; i < sortedPoints.length; i += 1) {
    const prev = sortedPoints[i - 1];
    const curr = sortedPoints[i];
    if (!prev || !curr) continue;
    const diff = Math.round((curr.minute - prev.minute) * 1000) / 1000;
    if (diff > 0) {
      totalPositive += 1;
      diffCounts.set(diff, (diffCounts.get(diff) ?? 0) + 1);
    }
  }
  if (totalPositive === 0) return null;

  let modeDiff: number | null = null;
  let modeCount = 0;
  for (const [diff, count] of diffCounts.entries()) {
    if (count > modeCount || (count === modeCount && modeDiff !== null && diff < modeDiff)) {
      modeDiff = diff;
      modeCount = count;
    }
  }
  if (modeDiff !== null && modeDiff > 0 && modeDiff <= 60 && modeCount / totalPositive >= 0.5) {
    return modeDiff;
  }
  return null;
}

function interpolateValue(
  aMinute: number,
  aValue: number,
  bMinute: number,
  bValue: number,
  targetMinute: number,
): number {
  if (targetMinute === aMinute || bMinute === aMinute) return aValue;
  if (targetMinute === bMinute) return bValue;
  const ratio = (targetMinute - aMinute) / (bMinute - aMinute);
  return aValue + ratio * (bValue - aValue);
}

/**
 * Splits a chronological series into continuous tariff-colored segments joined cleanly at
 * 06:00 (360), 17:00 (1020), and 22:00 (1320) boundaries while preserving real invalid/missing gaps.
 */
export function buildContinuousTariffSegments(
  points: ReadonlyArray<TariffSeriesInputPoint>,
  options?: { bucketMinutes?: 1 | 15 | 60 | undefined },
): TariffPolylineSegment[] {
  const sorted = [...points].sort((left, right) => left.minute - right.minute);
  if (sorted.length === 0) return [];

  const cadence = inferSamplingCadence(sorted, options?.bucketMinutes);

  // Step 1: Partition chronological series into maximal gap-free runs of finite valid measurements.
  type ValidPoint = { minute: number; value: number };
  const validRuns: ValidPoint[][] = [];
  let currentRun: ValidPoint[] = [];

  for (const pt of sorted) {
    const isValid = pt.active_power_w !== null && Number.isFinite(pt.active_power_w);
    if (!isValid) {
      if (currentRun.length > 0) {
        validRuns.push(currentRun);
        currentRun = [];
      }
      continue;
    }

    const validPt: ValidPoint = { minute: pt.minute, value: pt.active_power_w as number };
    const prevPt = currentRun.at(-1);
    if (prevPt && cadence !== null && validPt.minute - prevPt.minute > cadence * 1.5) {
      validRuns.push(currentRun);
      currentRun = [validPt];
    } else if (!prevPt || validPt.minute !== prevPt.minute) {
      currentRun.push(validPt);
    } else {
      currentRun[currentRun.length - 1] = validPt;
    }
  }
  if (currentRun.length > 0) {
    validRuns.push(currentRun);
  }

  // Step 2: Geometrically split each contiguous valid run at exact tariff boundaries without gaps.
  const segments: TariffPolylineSegment[] = [];

  for (const run of validRuns) {
    if (run.length === 1) {
      const single = run[0];
      if (single) {
        segments.push({
          period: classifyTariffPeriod(single.minute),
          points: [
            {
              minute: single.minute,
              value: single.value,
              period: classifyTariffPeriod(single.minute),
              interpolated: false,
            },
          ],
        });
      }
      continue;
    }

    let activeSegment: TariffPolylineSegment | null = null;

    for (let i = 0; i < run.length - 1; i += 1) {
      const start = run[i];
      const end = run[i + 1];
      if (!start || !end || end.minute <= start.minute) continue;

      const innerBoundaries = TARIFF_BOUNDARIES.filter(
        (boundary) => boundary > start.minute && boundary < end.minute,
      );
      const stops = [start.minute, ...innerBoundaries, end.minute];

      for (let j = 0; j < stops.length - 1; j += 1) {
        const m0 = stops[j];
        const m1 = stops[j + 1];
        if (m0 === undefined || m1 === undefined || m1 <= m0) continue;

        const v0 = interpolateValue(start.minute, start.value, end.minute, end.value, m0);
        const v1 = interpolateValue(start.minute, start.value, end.minute, end.value, m1);
        const edgePeriod = classifyTariffPeriod((m0 + m1) / 2);

        const vertex0: TariffSegmentVertex = {
          minute: m0,
          value: v0,
          period: edgePeriod,
          interpolated: m0 !== start.minute && m0 !== end.minute,
        };
        const vertex1: TariffSegmentVertex = {
          minute: m1,
          value: v1,
          period: edgePeriod,
          interpolated: m1 !== start.minute && m1 !== end.minute,
        };

        if (activeSegment && activeSegment.period === edgePeriod) {
          activeSegment.points.push(vertex1);
        } else {
          activeSegment = {
            period: edgePeriod,
            points: [vertex0, vertex1],
          };
          segments.push(activeSegment);
        }
      }
    }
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
