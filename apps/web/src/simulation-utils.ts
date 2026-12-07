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
  metadata_filename?: string;
  measurement_sha256?: string;
  events_sha256?: string;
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

export interface SourceClassification {
  kind: "matlab" | "synthetic" | "unknown";
  badgeLabel: string;
  shortTag: string;
  description: string;
  isFixture: boolean;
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

export function classifyRunSource(
  run: Pick<
    SimulationRun,
    "source" | "source_kind" | "is_fixture" | "matlab_version" | "data_type"
  >,
): SourceClassification {
  const isFixture = Boolean(run.is_fixture);
  const sourceLower = (run.source ?? "").toLowerCase();
  const isSynthetic =
    run.source_kind === "synthetic" ||
    (run.source_kind !== "matlab" && sourceLower.includes("sentetik"));
  const isMatlab =
    !isSynthetic &&
    (run.source_kind === "matlab" ||
      Boolean(run.matlab_version) ||
      (run.source ?? "").includes("Simulink simülasyonu"));

  if (isSynthetic) {
    return {
      kind: "synthetic",
      badgeLabel: isFixture ? "Sentetik Test Verisi (Kesit)" : "Sentetik Test Verisi",
      shortTag: isFixture ? "Sentetik Kesit" : "Sentetik",
      description: `Kaynak: ${run.source}. Bu veri Node.js Sözleşme 1.0 sentetik uyumluluk motoru tarafından üretilmiştir; gerçek MATLAB/Simulink simülasyonu veya fiziksel sayaç verisi değildir.`,
      isFixture,
    };
  }

  if (isMatlab) {
    const versionSuffix = run.matlab_version ? ` (${run.matlab_version})` : "";
    return {
      kind: "matlab",
      badgeLabel: isFixture
        ? "MATLAB / Simulink Exportu (Kısa Kesit)"
        : "Gerçek MATLAB / Simulink Exportu",
      shortTag: isFixture ? "MATLAB Kesit" : "MATLAB",
      description: `Kaynak: ${run.source}${versionSuffix}. SHA-256 dosya bütünlüğü doğrulanmış Simulink exportudur; fiziksel sayaç verisi değildir.`,
      isFixture,
    };
  }

  return {
    kind: "unknown",
    badgeLabel: "Simülasyon Verisi",
    shortTag: "Simülasyon",
    description: `Kaynak: ${run.source || "Belirtilmemiş"}. Yerel simülasyon verisidir; fiziksel sayaç verisi değildir.`,
    isFixture,
  };
}

function shortRunSuffix(runId: string): string {
  const parts = runId.split("-");
  const tail = parts.at(-1);
  return tail && tail.length >= 4 ? tail.slice(0, 6) : runId.slice(-6);
}

/**
 * Builds consistent, concise labels starting with `GG.AA.YYYY SS:DD` (when exact time exists)
 * for both the main run selector and comparison selector, disambiguating runs that share
 * the exact same minute.
 */
export function buildRunOptionLabels(runs: SimulationRun[]): Map<string, string> {
  const baseByRunId = new Map<string, string>();
  const timeBucketCounts = new Map<string, number>();

  for (const run of runs) {
    const primary = formatRunPrimaryTime(run);
    const key = primary.hasExactTime ? primary.label : `${primary.label} (saat yok)`;
    baseByRunId.set(run.run_id, key);
    timeBucketCounts.set(key, (timeBucketCounts.get(key) ?? 0) + 1);
  }

  const labels = new Map<string, string>();
  const renderedCounts = new Map<string, number>();

  for (const run of runs) {
    const base = baseByRunId.get(run.run_id) ?? formatCalendarDay(run.day);
    const sourceInfo = classifyRunSource(run);
    const scenarioPart = run.scenario_label ? ` · ${run.scenario_label}` : "";
    const hasCollision = (timeBucketCounts.get(base) ?? 0) > 1;
    const candidate = hasCollision
      ? `${base} · ${sourceInfo.shortTag}${scenarioPart} (#${shortRunSuffix(run.run_id)})`
      : `${base} · ${sourceInfo.shortTag}${scenarioPart}`;
    const seen = (renderedCounts.get(candidate) ?? 0) + 1;
    renderedCounts.set(candidate, seen);
    labels.set(run.run_id, seen > 1 ? `${candidate} [${seen}]` : candidate);
  }

  return labels;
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
    return "Bu işlem için yetkiniz yok (salt okunur viewer belirteci ile içe aktarma veya yeni test oluşturulamaz).";
  }
  if (status === 403 && code === "ORIGIN_NOT_ALLOWED") {
    return "Sayfa kökeni API tarafından reddedildi. Uygulamayı http://127.0.0.1:5173 adresinden açtığınızdan emin olun.";
  }
  if (status === 409 && code === "RUN_ALREADY_IMPORTED") {
    return "Bu simülasyon paketi zaten içe aktarılmış; mükerrer kayıt engellendi.";
  }
  if (status === 409 && code === "OPERATION_IN_PROGRESS") {
    return "Devam eden bir sentetik test işlemi zaten mevcut; lütfen tamamlanmasını bekleyin.";
  }
  if (status === 422) {
    return `Paket doğrulaması başarısız (${code ?? "INVALID_PACKAGE"})${message ? `: ${message}` : ""}`;
  }
  if (status === 429) {
    return "Çok fazla istek gönderildi. Lütfen kısa bir süre bekleyip tekrar deneyin.";
  }
  const detail = [code, message].filter(Boolean).join(" — ");
  return `API isteği başarısız (${status}${detail ? `: ${detail}` : ""})`;
}
