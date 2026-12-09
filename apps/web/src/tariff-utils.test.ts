import { describe, expect, it } from "vitest";
import {
  createEmptyTariffDraft,
  formatBasisPointsPercent,
  formatMicroliraAsTlPerKwh,
  isTariffValidForDay,
  parseTaxPercentToBasisPoints,
  parseTlPerKwhToMicrolira,
  parseValidityInput,
  validateTariffDraft,
} from "./tariff-utils.js";

describe("tariff-utils", () => {
  it("parses Turkish and standard decimal TL/kWh inputs into exact integer microlira", () => {
    expect(parseTlPerKwhToMicrolira("2,50")).toEqual({ ok: true, value: 2_500_000 });
    expect(parseTlPerKwhToMicrolira("2.50")).toEqual({ ok: true, value: 2_500_000 });
    expect(parseTlPerKwhToMicrolira("0")).toEqual({ ok: true, value: 0 });
    expect(parseTlPerKwhToMicrolira("0,000001")).toEqual({ ok: true, value: 1 });
    expect(parseTlPerKwhToMicrolira("19,99")).toEqual({ ok: true, value: 19_990_000 });
    expect(parseTlPerKwhToMicrolira("3,123456")).toEqual({ ok: true, value: 3_123_456 });
  });

  it("rejects empty, negative, non-numeric, and over-precision price inputs", () => {
    expect(parseTlPerKwhToMicrolira("").ok).toBe(false);
    expect(parseTlPerKwhToMicrolira("   ").ok).toBe(false);
    expect(parseTlPerKwhToMicrolira("-1,25").ok).toBe(false);
    expect(parseTlPerKwhToMicrolira("abc").ok).toBe(false);
    expect(parseTlPerKwhToMicrolira("1e4").ok).toBe(false);
    expect(parseTlPerKwhToMicrolira("1.234,56").ok).toBe(false);
    expect(parseTlPerKwhToMicrolira("2,1234567").ok).toBe(false);
    expect(parseTlPerKwhToMicrolira("9007199255").ok).toBe(false);
  });

  it("formats microlira values in Turkish TL/kWh without losing sub-kuruş digits", () => {
    expect(formatMicroliraAsTlPerKwh(2_500_000)).toBe("2,50");
    expect(formatMicroliraAsTlPerKwh(1_750_000)).toBe("1,75");
    expect(formatMicroliraAsTlPerKwh(2_123_456)).toBe("2,123456");
    expect(formatMicroliraAsTlPerKwh(0)).toBe("0,00");
    expect(formatMicroliraAsTlPerKwh(-1)).toBeUndefined();
  });

  it("validates calendar dates, datetimes, and validity ranges", () => {
    expect(parseValidityInput("2026-12-09")).toEqual({
      ok: true,
      iso: "2026-12-09T00:00:00+03:00",
    });
    expect(parseValidityInput("09.12.2026")).toEqual({
      ok: true,
      iso: "2026-12-09T00:00:00+03:00",
    });
    expect(parseValidityInput("2026-12-09 08:30")).toEqual({
      ok: true,
      iso: "2026-12-09T08:30:00+03:00",
    });
    expect(parseValidityInput("2026-02-30").ok).toBe(false);
    expect(parseValidityInput("gecersiz").ok).toBe(false);
  });

  it("parses and formats tax percentages in basis points", () => {
    expect(parseTaxPercentToBasisPoints("20")).toEqual({ ok: true, value: 2_000 });
    expect(parseTaxPercentToBasisPoints("10,5")).toEqual({ ok: true, value: 1_050 });
    expect(parseTaxPercentToBasisPoints("101").ok).toBe(false);
    expect(parseTaxPercentToBasisPoints("-5").ok).toBe(false);
    expect(parseTaxPercentToBasisPoints("10,123").ok).toBe(false);
    expect(formatBasisPointsPercent(2_000)).toBe("%20");
    expect(formatBasisPointsPercent(1_050)).toBe("%10,5");
  });

  it("validates complete tariff drafts, enforces non-past start date in Europe/Istanbul, and checks billing day validity", () => {
    const fixedNow = new Date("2026-12-01T23:55:00+03:00");
    const draft = createEmptyTariffDraft(fixedNow);
    expect(draft.validFrom).toBe("2026-12-01");
    const invalidEmpty = validateTariffDraft(draft, fixedNow);
    expect(invalidEmpty.ok).toBe(false);
    if (!invalidEmpty.ok) {
      expect(invalidEmpty.fieldErrors.name).toBeDefined();
      expect(invalidEmpty.fieldErrors.t1TlPerKwh).toBeDefined();
      expect(invalidEmpty.fieldErrors.t2TlPerKwh).toBeDefined();
      expect(invalidEmpty.fieldErrors.t3TlPerKwh).toBeDefined();
      expect(invalidEmpty.fieldErrors.distributionTlPerKwh).toBeDefined();
    }

    const pastStart = validateTariffDraft(
      {
        ...draft,
        name: "Geçmiş Başlangıç",
        t1TlPerKwh: "2,5",
        t2TlPerKwh: "3,5",
        t3TlPerKwh: "1,75",
        distributionTlPerKwh: "1,0",
        validFrom: "2026-11-30",
      },
      fixedNow,
    );
    expect(pastStart.ok).toBe(false);
    if (!pastStart.ok) {
      expect(pastStart.fieldErrors.validFrom).toBe(
        "Yeni tarifeler geçmiş bir tarihten itibaren geçerli olacak şekilde oluşturulamaz.",
      );
    }

    const badRange = validateTariffDraft(
      {
        ...draft,
        name: "Geçersiz aralık",
        t1TlPerKwh: "2,5",
        t2TlPerKwh: "3,5",
        t3TlPerKwh: "1,75",
        distributionTlPerKwh: "1,0",
        validFrom: "2026-12-10",
        validUntil: "2026-12-10",
      },
      fixedNow,
    );
    expect(badRange.ok).toBe(false);
    if (!badRange.ok) {
      expect(badRange.fieldErrors.validUntil).toContain("sonra");
    }

    const valid = validateTariffDraft(
      {
        ...draft,
        name: "2026 Kış Tarifesi",
        t1TlPerKwh: "2,80",
        t2TlPerKwh: "4,10",
        t3TlPerKwh: "1,65",
        distributionTlPerKwh: "1,10",
        validFrom: "2026-12-01",
        validUntil: "2027-01-01",
        demonstration: true,
        taxes: [{ code: "KDV", ratePercent: "20" }],
      },
      fixedNow,
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.payload.pricesMicroliraPerKWh).toEqual({
        t1: 2_800_000,
        t2: 4_100_000,
        t3: 1_650_000,
        distribution: 1_100_000,
      });
      expect(valid.payload.taxes).toEqual([{ code: "KDV", rateBasisPoints: 2_000 }]);
      expect(isTariffValidForDay(valid.payload, "2026-12-06")).toBe(true);
      expect(isTariffValidForDay(valid.payload, "2026-11-30")).toBe(false);
      expect(isTariffValidForDay(valid.payload, "2027-01-01")).toBe(false);
    }
  });
});
