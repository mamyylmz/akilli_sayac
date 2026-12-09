import { istanbulCalendarDate, isTariffStartDateInPast } from "@akilli-sayac/contracts/tariff-soc";

export interface TariffTaxItem {
  code: string;
  rateBasisPoints: number;
}

export interface TariffItem {
  id: string;
  name: string;
  currency: "TRY";
  validFrom: string;
  validUntil?: string | undefined;
  demonstration: boolean;
  pricesMicroliraPerKWh: {
    t1: number;
    t2: number;
    t3: number;
    distribution: number;
  };
  taxes: TariffTaxItem[];
}

export interface TariffTaxDraft {
  code: string;
  ratePercent: string;
}

export interface TariffFormDraft {
  draftId: string;
  name: string;
  t1TlPerKwh: string;
  t2TlPerKwh: string;
  t3TlPerKwh: string;
  distributionTlPerKwh: string;
  validFrom: string;
  validUntil: string;
  demonstration: boolean;
  taxes: TariffTaxDraft[];
}

export type TariffFieldErrorKey =
  | "name"
  | "t1TlPerKwh"
  | "t2TlPerKwh"
  | "t3TlPerKwh"
  | "distributionTlPerKwh"
  | "validFrom"
  | "validUntil"
  | "taxes";

export type TariffFieldErrors = Partial<Record<TariffFieldErrorKey, string>> & {
  taxRows?: Record<number, { code?: string; ratePercent?: string }>;
};

const MICROLIRA_PER_LIRA = 1_000_000n;
const MAX_SAFE_MICROLIRA = BigInt(Number.MAX_SAFE_INTEGER);
const DECIMAL_PATTERN = /^(\d+)(?:[.,](\d+))?$/;
const TAX_CODE_PATTERN = /^[A-Z0-9_]{2,32}$/;

export const TARIFF_START_DATE_IN_PAST_MESSAGE =
  "Yeni tarifeler geçmiş bir tarihten itibaren geçerli olacak şekilde oluşturulamaz.";

/** Generates an RFC 4122 v4 UUID using Web Crypto when available. */
export function generateTariffUuid(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new Error("Secure random UUID generator is unavailable");
}

/** Returns the current calendar date (`YYYY-MM-DD`) in Turkey time (`Europe/Istanbul`). */
export function todayTurkeyDateString(now = new Date()): string {
  return istanbulCalendarDate(now);
}

/** Creates an empty tariff form draft with a fresh UUID and today's +03:00 date. */
export function createEmptyTariffDraft(now = new Date()): TariffFormDraft {
  return {
    draftId: generateTariffUuid(),
    name: "",
    t1TlPerKwh: "",
    t2TlPerKwh: "",
    t3TlPerKwh: "",
    distributionTlPerKwh: "",
    validFrom: todayTurkeyDateString(now),
    validUntil: "",
    demonstration: true,
    taxes: [],
  };
}

/**
 * Parses a TL/kWh decimal string (supporting both `,` and `.` Turkish/standard decimal separators)
 * into an exact non-negative safe integer microlira value without floating-point arithmetic.
 */
export function parseTlPerKwhToMicrolira(
  rawValue: string,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { ok: false, error: "Bu fiyat alanı zorunludur." };
  }
  if (trimmed.startsWith("-")) {
    return { ok: false, error: "Negatif fiyat değeri girilemez." };
  }
  const match = DECIMAL_PATTERN.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      error: "Geçerli bir sayısal TL/kWh değeri girin (ör. 2,50 veya 2.50).",
    };
  }
  const intPart = match[1] ?? "0";
  const fracPart = match[2] ?? "";
  if (fracPart.length > 6) {
    return {
      ok: false,
      error: "En fazla 6 ondalık basamak (1 mikrolira hassasiyeti) girilebilir.",
    };
  }
  const paddedFrac = fracPart.padEnd(6, "0");
  const microlira = BigInt(intPart) * MICROLIRA_PER_LIRA + BigInt(paddedFrac);
  if (microlira > MAX_SAFE_MICROLIRA) {
    return {
      ok: false,
      error: "Fiyat değeri API güvenli tamsayı sınırını aşıyor.",
    };
  }
  return { ok: true, value: Number(microlira) };
}

/**
 * Formats an integer microlira amount as Turkish TL/kWh string while preserving
 * exact sub-kuruş digits (minimum 2, up to 6 fractional digits) without float rounding.
 */
export function formatMicroliraAsTlPerKwh(
  microlira: number | undefined | null,
): string | undefined {
  if (
    microlira === undefined ||
    microlira === null ||
    !Number.isSafeInteger(microlira) ||
    microlira < 0
  ) {
    return undefined;
  }
  const whole = Math.floor(microlira / 1_000_000);
  const rem = microlira % 1_000_000;
  const wholeFormatted = new Intl.NumberFormat("tr-TR").format(whole);
  const fullFrac = String(rem).padStart(6, "0");
  const trimmedFrac = fullFrac.replace(/0+$/, "");
  const fracDisplay = trimmedFrac.length >= 2 ? trimmedFrac : fullFrac.slice(0, 2);
  return `${wholeFormatted},${fracDisplay}`;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * Parses a validity date/datetime string (`YYYY-AA-GG`, `GG.AA.YYYY`, `YYYY-AA-GG SS:DD`,
 * or full ISO 8601 datetime with offset) into an ISO datetime string with offset.
 */
export function parseValidityInput(
  rawValue: string,
): { ok: true; iso: string } | { ok: false; error: string } {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { ok: false, error: "Tarih alanı zorunludur." };
  }

  const isoDateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (isoDateMatch) {
    const year = Number(isoDateMatch[1]);
    const month = Number(isoDateMatch[2]);
    const day = Number(isoDateMatch[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return { ok: false, error: "Geçerli bir takvim tarihi girin (ör. 2026-12-09)." };
    }
    return {
      ok: true,
      iso: `${isoDateMatch[1]}-${isoDateMatch[2]}-${isoDateMatch[3]}T00:00:00+03:00`,
    };
  }

  const trDateMatch = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(trimmed);
  if (trDateMatch) {
    const day = Number(trDateMatch[1]);
    const month = Number(trDateMatch[2]);
    const year = Number(trDateMatch[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return { ok: false, error: "Geçerli bir takvim tarihi girin (ör. 09.12.2026)." };
    }
    return {
      ok: true,
      iso: `${trDateMatch[3]}-${trDateMatch[2]}-${trDateMatch[1]}T00:00:00+03:00`,
    };
  }

  const naiveDateTimeMatch = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    trimmed,
  );
  if (naiveDateTimeMatch) {
    const year = Number(naiveDateTimeMatch[1]);
    const month = Number(naiveDateTimeMatch[2]);
    const day = Number(naiveDateTimeMatch[3]);
    const hour = Number(naiveDateTimeMatch[4]);
    const minute = Number(naiveDateTimeMatch[5]);
    const second = Number(naiveDateTimeMatch[6] ?? "00");
    if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
      return { ok: false, error: "Geçerli bir tarih ve saat girin (ör. 2026-12-09 00:00)." };
    }
    const secStr = (naiveDateTimeMatch[6] ?? "00").padStart(2, "0");
    return {
      ok: true,
      iso: `${naiveDateTimeMatch[1]}-${naiveDateTimeMatch[2]}-${naiveDateTimeMatch[3]}T${naiveDateTimeMatch[4]}:${naiveDateTimeMatch[5]}:${secStr}+03:00`,
    };
  }

  const offsetDateTimeMatch =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(trimmed);
  if (offsetDateTimeMatch) {
    const year = Number(offsetDateTimeMatch[1]);
    const month = Number(offsetDateTimeMatch[2]);
    const day = Number(offsetDateTimeMatch[3]);
    const hour = Number(offsetDateTimeMatch[4]);
    const minute = Number(offsetDateTimeMatch[5]);
    const second = Number(offsetDateTimeMatch[6]);
    const parsed = Date.parse(trimmed);
    if (
      !isValidCalendarDate(year, month, day) ||
      hour > 23 ||
      minute > 59 ||
      second > 59 ||
      !Number.isFinite(parsed)
    ) {
      return { ok: false, error: "Geçerli bir ISO tarih-saat değeri girin." };
    }
    return { ok: true, iso: trimmed };
  }

  return {
    ok: false,
    error: "Tarihi YYYY-AA-GG (ör. 2026-12-09) veya GG.AA.YYYY biçiminde girin.",
  };
}

/**
 * Parses a tax percentage string (`0`–`100`, up to 2 decimal places) into integer basis points (`0`–`10000`).
 */
export function parseTaxPercentToBasisPoints(
  rawValue: string,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { ok: false, error: "Vergi oranı zorunludur." };
  }
  if (trimmed.startsWith("-")) {
    return { ok: false, error: "Negatif vergi oranı girilemez." };
  }
  const match = DECIMAL_PATTERN.exec(trimmed);
  if (!match) {
    return { ok: false, error: "Geçerli bir yüzde oranı girin (ör. 20 veya 10,5)." };
  }
  const intPart = match[1] ?? "0";
  const fracPart = match[2] ?? "";
  if (fracPart.length > 2) {
    return { ok: false, error: "Vergi oranı en fazla 2 ondalık basamak içerebilir." };
  }
  const basisPoints = BigInt(intPart) * 100n + BigInt(fracPart.padEnd(2, "0"));
  if (basisPoints > 10_000n) {
    return { ok: false, error: "Vergi oranı %100 (10.000 baz puan) sınırını aşamaz." };
  }
  return { ok: true, value: Number(basisPoints) };
}

/** Validates a tariff form draft against the backend `tariffConfigSchema` rules and builds the payload. */
export function validateTariffDraft(
  draft: TariffFormDraft,
  now: Date = new Date(),
):
  | { ok: true; payload: TariffItem }
  | { ok: false; fieldErrors: TariffFieldErrors; formError: string } {
  const fieldErrors: TariffFieldErrors = {};

  const trimmedName = draft.name.trim();
  if (trimmedName.length === 0) {
    fieldErrors.name = "Tarife adı zorunludur.";
  } else if (trimmedName.length > 128) {
    fieldErrors.name = "Tarife adı en fazla 128 karakter olabilir.";
  }

  const t1 = parseTlPerKwhToMicrolira(draft.t1TlPerKwh);
  if (!t1.ok) fieldErrors.t1TlPerKwh = t1.error;

  const t2 = parseTlPerKwhToMicrolira(draft.t2TlPerKwh);
  if (!t2.ok) fieldErrors.t2TlPerKwh = t2.error;

  const t3 = parseTlPerKwhToMicrolira(draft.t3TlPerKwh);
  if (!t3.ok) fieldErrors.t3TlPerKwh = t3.error;

  const distribution = parseTlPerKwhToMicrolira(draft.distributionTlPerKwh);
  if (!distribution.ok) fieldErrors.distributionTlPerKwh = distribution.error;

  const validFrom = parseValidityInput(draft.validFrom);
  let validFromNotPast = false;
  if (!validFrom.ok) {
    fieldErrors.validFrom = validFrom.error;
  } else if (isTariffStartDateInPast(validFrom.iso, now)) {
    fieldErrors.validFrom = TARIFF_START_DATE_IN_PAST_MESSAGE;
  } else {
    validFromNotPast = true;
  }

  let validUntilIso: string | undefined;
  if (draft.validUntil.trim().length > 0) {
    const validUntil = parseValidityInput(draft.validUntil);
    if (!validUntil.ok) {
      fieldErrors.validUntil = validUntil.error;
    } else if (validFrom.ok && Date.parse(validUntil.iso) <= Date.parse(validFrom.iso)) {
      fieldErrors.validUntil = "Geçerlilik bitiş tarihi başlangıç tarihinden sonra olmalıdır.";
    } else {
      validUntilIso = validUntil.iso;
    }
  }

  const parsedTaxes: TariffTaxItem[] = [];
  if (draft.taxes.length > 10) {
    fieldErrors.taxes = "En fazla 10 vergi kalemi eklenebilir.";
  } else {
    const taxRowErrors: Record<number, { code?: string; ratePercent?: string }> = {};
    draft.taxes.forEach((tax, index) => {
      const rowErr: { code?: string; ratePercent?: string } = {};
      const code = tax.code.trim();
      if (!TAX_CODE_PATTERN.test(code)) {
        rowErr.code = "Vergi kodu 2–32 karakter (A–Z, 0–9, _) olmalıdır.";
      }
      const rate = parseTaxPercentToBasisPoints(tax.ratePercent);
      if (!rate.ok) {
        rowErr.ratePercent = rate.error;
      }
      if (rowErr.code || rowErr.ratePercent) {
        taxRowErrors[index] = rowErr;
      } else if (rate.ok) {
        parsedTaxes.push({ code, rateBasisPoints: rate.value });
      }
    });
    if (Object.keys(taxRowErrors).length > 0) {
      fieldErrors.taxRows = taxRowErrors;
    }
  }

  if (
    Object.keys(fieldErrors).length > 0 ||
    !t1.ok ||
    !t2.ok ||
    !t3.ok ||
    !distribution.ok ||
    !validFrom.ok ||
    !validFromNotPast
  ) {
    return {
      ok: false,
      fieldErrors,
      formError: "Lütfen formdaki eksik veya geçersiz alanları düzeltin.",
    };
  }

  const payload: TariffItem = {
    id: draft.draftId,
    name: trimmedName,
    currency: "TRY",
    validFrom: validFrom.iso,
    ...(validUntilIso ? { validUntil: validUntilIso } : {}),
    demonstration: draft.demonstration,
    pricesMicroliraPerKWh: {
      t1: t1.value,
      t2: t2.value,
      t3: t3.value,
      distribution: distribution.value,
    },
    taxes: parsedTaxes,
  };

  return { ok: true, payload };
}

/**
 * Checks whether a tariff covers the billing period start (`YYYY-MM-DDT00:00:00+03:00`)
 * matching the backend `calculateRunBill` and `calculateBill` validity rule.
 */
export function isTariffValidForDay(
  tariff: Pick<TariffItem, "validFrom" | "validUntil">,
  day: string | undefined | null,
): boolean | undefined {
  if (!day) return undefined;
  const periodMs = Date.parse(`${day.trim()}T00:00:00+03:00`);
  const validFromMs = Date.parse(tariff.validFrom);
  if (!Number.isFinite(periodMs) || !Number.isFinite(validFromMs)) return undefined;
  if (periodMs < validFromMs) return false;
  if (tariff.validUntil) {
    const validUntilMs = Date.parse(tariff.validUntil);
    if (!Number.isFinite(validUntilMs) || periodMs >= validUntilMs) return false;
  }
  return true;
}

/**
 * Checks whether a tariff is currently valid at `now`, matching the global
 * active tariff validation (`now >= validFrom && now < validUntil`).
 */
export function isTariffCurrentlyValid(
  tariff: Pick<TariffItem, "validFrom" | "validUntil">,
  now: Date = new Date(),
): boolean {
  const nowMs = now.getTime();
  const validFromMs = Date.parse(tariff.validFrom);
  if (!Number.isFinite(nowMs) || !Number.isFinite(validFromMs)) return false;
  if (nowMs < validFromMs) return false;
  if (tariff.validUntil) {
    const validUntilMs = Date.parse(tariff.validUntil);
    if (!Number.isFinite(validUntilMs) || nowMs >= validUntilMs) return false;
  }
  return true;
}

/** Formats basis points (e.g. `2000`) as Turkish percentage string (`%20`). */
export function formatBasisPointsPercent(rateBasisPoints: number): string {
  const whole = Math.floor(rateBasisPoints / 100);
  const rem = rateBasisPoints % 100;
  if (rem === 0) return `%${whole}`;
  return `%${whole},${String(rem).padStart(2, "0").replace(/0+$/, "")}`;
}
