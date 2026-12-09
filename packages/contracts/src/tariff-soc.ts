export type TariffPeriodKey = "gece" | "gunduz" | "puant";

export interface TariffBand {
  id: string;
  period: TariffPeriodKey;
  label: string;
  startMinute: number;
  endMinute: number;
}

/**
 * Authoritative year-round Turkey (+03:00) multi-tariff time windows within [0, 1440):
 * - Gece-1: 00:00–06:00 (0..360)
 * - Gündüz: 06:00–17:00 (360..1020)
 * - Puant:  17:00–22:00 (1020..1320)
 * - Gece-2: 22:00–24:00 (1320..1440)
 */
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

export const EXPECTED_TARIFF_MINUTES: Record<TariffPeriodKey | "daily", number> = {
  daily: 1440,
  gece: 480,
  gunduz: 660,
  puant: 300,
};

/**
 * Classifies a minute of day (`0 <= minute < 1440`, UTC+3 year-round Turkey multi-tariff)
 * with start-inclusive, end-exclusive boundaries:
 * - [00:00, 06:00) and [22:00, 24:00) -> `gece`
 * - [06:00, 17:00) -> `gunduz`
 * - [17:00, 22:00) -> `puant`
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

const ISTANBUL_OFFSET_MS = 180 * 60_000;

/**
 * Returns the `YYYY-MM-DD` calendar date in `Europe/Istanbul` (UTC+03:00 year-round).
 */
export function istanbulCalendarDate(input: Date | number | string = new Date()): string {
  const ms =
    input instanceof Date ? input.getTime() : typeof input === "number" ? input : Date.parse(input);
  if (!Number.isFinite(ms)) {
    throw new RangeError("Invalid date value for Istanbul calendar conversion");
  }
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  if (year && month && day) {
    return `${year}-${month}-${day}`;
  }
  const shifted = new Date(ms + ISTANBUL_OFFSET_MS);
  return `${String(shifted.getUTCFullYear()).padStart(4, "0")}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-${String(shifted.getUTCDate()).padStart(2, "0")}`;
}

/**
 * Returns `true` when `validFromIso` falls on a calendar day strictly before `now`
 * in `Europe/Istanbul` (`00:00+03:00` on today's date is NOT in the past).
 */
export function isTariffStartDateInPast(validFromIso: string, now: Date = new Date()): boolean {
  return istanbulCalendarDate(validFromIso) < istanbulCalendarDate(now);
}

export interface SocSampleInput {
  /** Minute offset within the day (`0 <= minute < 1440`). */
  minute: number;
  /** Validity flag (`false` or `0` excludes the sample cleanly). */
  valid?: boolean | number | undefined;
  /** Raw state-of-charge value (`0..1` fraction by default, or `0..100` when `unit: "percent"`). */
  stateOfCharge: number | null | undefined;
  /** Optional explicit interval duration in minutes (defaults to `defaultIntervalMinutes` = 1). */
  durationMinutes?: number | undefined;
}

export interface SocPeriodStats {
  averagePercent: number | null;
  validMinutes: number;
  expectedMinutes: number;
  sampleCount: number;
}

export interface BatterySocSummary {
  daily: SocPeriodStats;
  gece: SocPeriodStats;
  gunduz: SocPeriodStats;
  puant: SocPeriodStats;
  isPartialDay: boolean;
  totalExpectedMinutes: number;
  totalValidMinutes: number;
}

export interface ComputeSocOptions {
  /** Whether input values use `0..1` Contract 1.0 fraction or `0..100` percent. Default: `"fraction"`. */
  unit?: "fraction" | "percent" | undefined;
  /** Default sample duration in minutes when `durationMinutes` is omitted on a sample. Default: `1`. */
  defaultIntervalMinutes?: number | undefined;
}

function toPercentOrNull(
  rawValue: number | null | undefined,
  unit: "fraction" | "percent",
): number | null {
  if (rawValue === null || rawValue === undefined || !Number.isFinite(rawValue)) return null;
  if (unit === "percent") {
    if (rawValue < 0 || rawValue > 100) return null;
    return rawValue;
  }
  if (rawValue < 0 || rawValue > 1) return null;
  return rawValue * 100;
}

function finalizePeriodStats(
  weightedSum: number,
  validMinutes: number,
  sampleCount: number,
  expectedMinutes: number,
): SocPeriodStats {
  return {
    averagePercent: validMinutes > 0 ? weightedSum / validMinutes : null,
    validMinutes,
    expectedMinutes,
    sampleCount,
  };
}

/**
 * Computes time-weighted battery SOC averages (`00:00–24:00` daily and unified `Gece`,
 * `Gündüz`, `Puant` periods) directly from day measurements without early rounding,
 * splitting variable-duration intervals cleanly across tariff boundaries while excluding
 * missing, invalid, NaN, infinite, or out-of-range values.
 */
export function computeBatterySocSummary(
  samples: ReadonlyArray<SocSampleInput>,
  options?: ComputeSocOptions,
): BatterySocSummary {
  const unit = options?.unit ?? "fraction";
  const defaultDuration = options?.defaultIntervalMinutes ?? 1;

  const accumulators: Record<
    TariffPeriodKey,
    { weightedSum: number; duration: number; count: number }
  > = {
    gece: { weightedSum: 0, duration: 0, count: 0 },
    gunduz: { weightedSum: 0, duration: 0, count: 0 },
    puant: { weightedSum: 0, duration: 0, count: 0 },
  };

  for (const sample of samples) {
    if (sample.valid === false || sample.valid === 0) continue;
    if (!Number.isFinite(sample.minute) || sample.minute < 0 || sample.minute >= 1440) continue;

    const socPercent = toPercentOrNull(sample.stateOfCharge, unit);
    if (socPercent === null) continue;

    const rawDuration = sample.durationMinutes ?? defaultDuration;
    if (!Number.isFinite(rawDuration) || rawDuration <= 0) continue;

    const spanStart = sample.minute;
    const spanEnd = Math.min(1440, spanStart + rawDuration);
    if (spanEnd <= spanStart) continue;

    const innerBoundaries = TARIFF_BOUNDARIES.filter(
      (boundary) => boundary > spanStart && boundary < spanEnd,
    );
    const stops = [spanStart, ...innerBoundaries, spanEnd];
    const seenPeriods = new Set<TariffPeriodKey>();

    for (let i = 0; i < stops.length - 1; i += 1) {
      const segStart = stops[i];
      const segEnd = stops[i + 1];
      if (segStart === undefined || segEnd === undefined || segEnd <= segStart) continue;

      const sliceDuration = segEnd - segStart;
      const period = classifyTariffPeriod((segStart + segEnd) / 2);
      const acc = accumulators[period];
      acc.weightedSum += socPercent * sliceDuration;
      acc.duration += sliceDuration;
      if (!seenPeriods.has(period)) {
        acc.count += 1;
        seenPeriods.add(period);
      }
    }
  }

  const gece = finalizePeriodStats(
    accumulators.gece.weightedSum,
    accumulators.gece.duration,
    accumulators.gece.count,
    EXPECTED_TARIFF_MINUTES.gece,
  );
  const gunduz = finalizePeriodStats(
    accumulators.gunduz.weightedSum,
    accumulators.gunduz.duration,
    accumulators.gunduz.count,
    EXPECTED_TARIFF_MINUTES.gunduz,
  );
  const puant = finalizePeriodStats(
    accumulators.puant.weightedSum,
    accumulators.puant.duration,
    accumulators.puant.count,
    EXPECTED_TARIFF_MINUTES.puant,
  );

  const totalWeightedSum =
    accumulators.gece.weightedSum +
    accumulators.gunduz.weightedSum +
    accumulators.puant.weightedSum;
  const totalValidMinutes =
    accumulators.gece.duration + accumulators.gunduz.duration + accumulators.puant.duration;
  const totalSamples =
    accumulators.gece.count + accumulators.gunduz.count + accumulators.puant.count;

  const daily = finalizePeriodStats(
    totalWeightedSum,
    totalValidMinutes,
    totalSamples,
    EXPECTED_TARIFF_MINUTES.daily,
  );

  return {
    daily,
    gece,
    gunduz,
    puant,
    isPartialDay: totalValidMinutes > 0 && totalValidMinutes < EXPECTED_TARIFF_MINUTES.daily,
    totalExpectedMinutes: EXPECTED_TARIFF_MINUTES.daily,
    totalValidMinutes,
  };
}
