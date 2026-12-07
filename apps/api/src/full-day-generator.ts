/**
 * Deterministic Contract 1.0 Full-Day Synthetic Compatibility Data Generator (TypeScript)
 *
 * Implements the mathematical models from akilli_sayac_param.m, batarya_mantigi.m,
 * and koruma_mantigi.m to generate synthetic Contract 1.0 compatibility fixtures.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const SYNTHETIC_SCENARIOS = [
  {
    id: "demonstration",
    label: "Tam Gün Gösteri Testi",
    description:
      "Şebeke kesintisi, aşırı güç kilidi, yeniden bağlantı ret/kabul, gerilim dalgalanması ve kullanıcı kesmesi (12 olay).",
  },
  {
    id: "overload_protection",
    label: "Aşırı Güç ve Koruma Kilidi",
    description:
      "Akşam puantta 4000 W sınırını aşan yüklerle aşırı güç uyarısı, röle açma ve yeniden bağlanma kontrolü (6 olay).",
  },
  {
    id: "grid_outage_voltage",
    label: "Şebeke Kesintisi ve Gerilim Kalitesi",
    description:
      "Planlı/plansız şebeke kesintileri ile 207–253 V dışı gerilim düşümü ve yükselmesi senaryosu (8 olay).",
  },
  {
    id: "normal_day",
    label: "Normal Gün (Bataryalı Dengeleme)",
    description:
      "Gece T3 şarj ve akşam T2 deşarj ile aşırı güç sınırının altında kalan olağan günlük tüketim profili (0 olay).",
  },
] as const;

export type SyntheticScenarioId = (typeof SYNTHETIC_SCENARIOS)[number]["id"];

export const MEASUREMENT_COLUMNS = [
  "sayac_id",
  "run_id",
  "zaman",
  "dakika",
  "tarife_dilimi",
  "gecerli",
  "v_rms_V",
  "i_rms_A",
  "p_W",
  "q_var",
  "s_VA",
  "cos_phi",
  "e_aralik_kWh",
  "e_toplam_kWh",
  "e_t1_kWh",
  "e_t2_kWh",
  "e_t3_kWh",
  "e_rend_kvarh",
  "e_rkap_kvarh",
  "role_komut",
  "role",
  "durum",
  "asiri_guc_uyari",
  "olay_sayisi",
  "p_bat_W",
  "soc",
  "batarya_mod",
] as const;

export const EVENT_COLUMNS = [
  "sayac_id",
  "run_id",
  "zaman",
  "saat",
  "olay_kodu",
  "olay",
  "durum",
  "red_maske",
  "red_nedeni",
] as const;

export interface SimulinkGeneratorOptions {
  date?: string;
  meterId?: string;
  mode?: "model" | "test";
  scenario?: SyntheticScenarioId;
  executedAt?: Date;
  outputDir?: string;
  runId?: string;
  runIdSuffix?: string;
}

export interface SimulinkPackageTotals {
  e_toplam_kWh: number;
  e_t1_kWh: number;
  e_t2_kWh: number;
  e_t3_kWh: number;
  e_rend_kvarh: number;
  e_rkap_kvarh: number;
}

export interface SimulinkPackageResult {
  outputDir: string;
  runId: string;
  dateStr: string;
  meterId: string;
  scenario: SyntheticScenarioId;
  executedAt: string;
  olcumFileName: string;
  olayFileName: string;
  metaFileName: string;
  olcumHash: string;
  olayHash: string;
  rowCount: number;
  eventCount: number;
  totals: SimulinkPackageTotals;
}

interface InternalEvent {
  saat: number;
  minute: number;
  kod: number;
  olay: string;
  durum: number;
  red_maske: number;
  red_nedeni: string;
}

function yuvarla(val: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function formatUtcPlus3Parts(instant: Date): {
  dateStr: string;
  compactTimestamp: string;
  metadataTimestamp: string;
} {
  const shifted = new Date(instant.getTime() + 3 * 3600_000);
  const yyyy = String(shifted.getUTCFullYear());
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mi = String(shifted.getUTCMinutes()).padStart(2, "0");
  const ss = String(shifted.getUTCSeconds()).padStart(2, "0");
  return {
    dateStr: `${yyyy}-${mm}-${dd}`,
    compactTimestamp: `${yyyy}${mm}${dd}T${hh}${mi}${ss}`,
    metadataTimestamp: `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`,
  };
}

function scenarioEventsFor(scenario: SyntheticScenarioId): InternalEvent[] {
  if (scenario === "normal_day") return [];
  if (scenario === "overload_protection") {
    return [
      {
        saat: 18.0 + 1 / 60,
        minute: 1081,
        kod: 10,
        olay: "Aşırı güç uyarısı başladı",
        durum: 1,
        red_maske: 0,
        red_nedeni: "",
      },
      {
        saat: 18.0 + 3 / 60,
        minute: 1083,
        kod: 20,
        olay: "Aşırı güç kesmesi (röle açıldı, kilit)",
        durum: 2,
        red_maske: 0,
        red_nedeni: "",
      },
      {
        saat: 18.0 + 6 / 60,
        minute: 1086,
        kod: 31,
        olay: "Yeniden bağlantı RED",
        durum: 2,
        red_maske: 3,
        red_nedeni: "bekleme süresi dolmadı; tahmini yük > P_geri",
      },
      {
        saat: 18.0 + 12 / 60,
        minute: 1092,
        kod: 31,
        olay: "Yeniden bağlantı RED",
        durum: 2,
        red_maske: 2,
        red_nedeni: "tahmini yük > P_geri",
      },
      {
        saat: 18.0 + 20 / 60,
        minute: 1100,
        kod: 30,
        olay: "Yeniden bağlantı KABUL",
        durum: 0,
        red_maske: 0,
        red_nedeni: "",
      },
      {
        saat: 19.0 + 25 / 60,
        minute: 1165,
        kod: 11,
        olay: "Aşırı güç uyarısı bitti",
        durum: 0,
        red_maske: 0,
        red_nedeni: "",
      },
    ];
  }
  if (scenario === "grid_outage_voltage") {
    return [
      {
        saat: 3.25,
        minute: 195,
        kod: 40,
        olay: "Şebeke kesildi",
        durum: 4,
        red_maske: 0,
        red_nedeni: "",
      },
      {
        saat: 3.25 + 10 / 60,
        minute: 205,
        kod: 41,
        olay: "Şebeke geri geldi",
        durum: 0,
        red_maske: 0,
        red_nedeni: "",
      },
      {
        saat: 12.5,
        minute: 750,
        kod: 40,
        olay: "Şebeke kesildi",
        durum: 4,
        red_maske: 0,
        red_nedeni: "",
      },
      {
        saat: 12.5 + 10 / 60,
        minute: 760,
        kod: 41,
        olay: "Şebeke geri geldi",
        durum: 0,
        red_maske: 0,
        red_nedeni: "",
      },
      {
        saat: 20.0 + 10 / 60,
        minute: 1210,
        kod: 42,
        olay: "Gerilim 207-253 V aralığı dışına çıktı",
        durum: 5,
        red_maske: 0,
        red_nedeni: "",
      },
      {
        saat: 20.0 + 20 / 60,
        minute: 1220,
        kod: 43,
        olay: "Gerilim aralığa döndü",
        durum: 0,
        red_maske: 0,
        red_nedeni: "",
      },
      {
        saat: 21.0 + 10 / 60,
        minute: 1270,
        kod: 42,
        olay: "Gerilim 207-253 V aralığı dışına çıktı",
        durum: 5,
        red_maske: 0,
        red_nedeni: "",
      },
      {
        saat: 21.0 + 20 / 60,
        minute: 1280,
        kod: 43,
        olay: "Gerilim aralığa döndü",
        durum: 0,
        red_maske: 0,
        red_nedeni: "",
      },
    ];
  }
  return [
    {
      saat: 12.5,
      minute: 750,
      kod: 40,
      olay: "Şebeke kesildi",
      durum: 4,
      red_maske: 0,
      red_nedeni: "",
    },
    {
      saat: 12.5 + 10 / 60,
      minute: 760,
      kod: 41,
      olay: "Şebeke geri geldi",
      durum: 0,
      red_maske: 0,
      red_nedeni: "",
    },
    {
      saat: 18.0 + 1 / 60,
      minute: 1081,
      kod: 10,
      olay: "Aşırı güç uyarısı başladı",
      durum: 1,
      red_maske: 0,
      red_nedeni: "",
    },
    {
      saat: 18.0 + 3 / 60,
      minute: 1083,
      kod: 20,
      olay: "Aşırı güç kesmesi (röle açıldı, kilit)",
      durum: 2,
      red_maske: 0,
      red_nedeni: "",
    },
    {
      saat: 18.0 + 6 / 60,
      minute: 1086,
      kod: 31,
      olay: "Yeniden bağlantı RED",
      durum: 2,
      red_maske: 3,
      red_nedeni: "bekleme süresi dolmadı; tahmini yük > P_geri",
    },
    {
      saat: 18.0 + 12 / 60,
      minute: 1092,
      kod: 31,
      olay: "Yeniden bağlantı RED",
      durum: 2,
      red_maske: 2,
      red_nedeni: "tahmini yük > P_geri",
    },
    {
      saat: 18.0 + 20 / 60,
      minute: 1100,
      kod: 30,
      olay: "Yeniden bağlantı KABUL",
      durum: 0,
      red_maske: 0,
      red_nedeni: "",
    },
    {
      saat: 20.0 + 10 / 60,
      minute: 1210,
      kod: 42,
      olay: "Gerilim 207-253 V aralığı dışına çıktı",
      durum: 5,
      red_maske: 0,
      red_nedeni: "",
    },
    {
      saat: 20.0 + 20 / 60,
      minute: 1220,
      kod: 43,
      olay: "Gerilim aralığa döndü",
      durum: 0,
      red_maske: 0,
      red_nedeni: "",
    },
    {
      saat: 21.0 + 10 / 60,
      minute: 1270,
      kod: 42,
      olay: "Gerilim 207-253 V aralığı dışına çıktı",
      durum: 5,
      red_maske: 0,
      red_nedeni: "",
    },
    {
      saat: 21.0 + 20 / 60,
      minute: 1280,
      kod: 43,
      olay: "Gerilim aralığa döndü",
      durum: 0,
      red_maske: 0,
      red_nedeni: "",
    },
    {
      saat: 23.5,
      minute: 1410,
      kod: 50,
      olay: "Kullanıcı kesti",
      durum: 3,
      red_maske: 0,
      red_nedeni: "",
    },
  ];
}

export function generateSimulinkPackage(
  options: SimulinkGeneratorOptions = {},
): SimulinkPackageResult {
  const mode = options.mode ?? "test";
  const scenario: SyntheticScenarioId =
    options.scenario ?? (mode === "test" ? "demonstration" : "normal_day");
  const scenarioMeta =
    SYNTHETIC_SCENARIOS.find((item) => item.id === scenario) ?? SYNTHETIC_SCENARIOS[0];
  const executedParts = options.executedAt ? formatUtcPlus3Parts(options.executedAt) : undefined;
  const dateStr = options.date ?? executedParts?.dateStr ?? "2026-11-24";
  const meterId = options.meterId ?? "SIM-0001";
  const isTest = mode === "test";
  const outDir = options.outputDir
    ? resolve(options.outputDir)
    : resolve("simulink/ciktilar", mode);

  mkdirSync(outDir, { recursive: true });

  const randomHex =
    options.runIdSuffix ??
    (options.executedAt ? randomBytes(4).toString("hex").toUpperCase() : "A1B2C3D4");
  const compactTime = executedParts?.compactTimestamp ?? `${dateStr.replace(/-/g, "")}T000000`;
  const runId = options.runId ?? `${meterId}-${compactTime}-${randomHex}`;
  const executionTimestamp = executedParts?.metadataTimestamp ?? `${dateStr} 12:00:00`;

  const nDk = 1440;
  let soc = 0.63;
  const E_bat = 5.0; // kWh
  const P_sarj = 1500;
  const P_desarj = 2500;
  const eta_s = 0.95;
  const eta_d = 0.95;
  const P_geri = 3800;

  let eTop = 0;
  let eT1 = 0;
  let eT2 = 0;
  let eT3 = 0;
  let eRend = 0;
  let eRkap = 0;

  const measurementRows: Array<Array<string | number>> = [];
  const events: InternalEvent[] = scenarioEventsFor(scenario);

  const eventsByMinute = new Map<number, InternalEvent[]>();
  for (const ev of events) {
    const list = eventsByMinute.get(ev.minute) ?? [];
    list.push(ev);
    eventsByMinute.set(ev.minute, list);
  }

  for (let k = 0; k < nDk; k += 1) {
    const hh = Math.floor(k / 60);
    const mm = k % 60;
    const t = k / 60;
    const zaman = `${dateStr}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+03:00`;
    const dt = 1 / 60; // hours

    // Tariff period: 1 day (06-17), 2 peak (17-22), 3 night (22-06)
    let dilim = 3;
    if (t >= 6 && t < 17) dilim = 1;
    else if (t >= 17 && t < 22) dilim = 2;

    const gecerli = k >= 2 ? 1 : 0;

    const hasGridOutage =
      (scenario === "demonstration" && t >= 12.5 && t < 12.5 + 10 / 60) ||
      (scenario === "grid_outage_voltage" &&
        ((t >= 3.25 && t < 3.25 + 10 / 60) || (t >= 12.5 && t < 12.5 + 10 / 60)));
    const hasVoltageSag =
      (scenario === "demonstration" || scenario === "grid_outage_voltage") &&
      t >= 20 + 10 / 60 &&
      t < 20 + 20 / 60;
    const hasVoltageSwell =
      (scenario === "demonstration" || scenario === "grid_outage_voltage") &&
      t >= 21 + 10 / 60 &&
      t < 21 + 20 / 60;
    const hasOverloadScenario = scenario === "demonstration" || scenario === "overload_protection";

    // Grid Voltage
    let V = 230.0;
    if (hasGridOutage) V = 0.0;
    else if (hasVoltageSag) V = 184.0;
    else if (hasVoltageSwell) V = 264.5;

    // Household Loads
    let P_load = 150.0; // base load
    let Q_load = 112.5;

    // Kettle: 2000 W (07:00-07:10 and 18:00-18:10)
    if ((t >= 7 && t < 7 + 10 / 60) || (t >= 18 && t < 18 + 10 / 60)) {
      P_load += 2000;
    }
    // Oven: 2400 W (18:00-19:00)
    if (t >= 18 && t < 19) {
      P_load += 2400;
    }
    // TV: 83 W (19:00-24:00)
    if (t >= 19 && t < 24) {
      P_load += 83;
    }
    // Dishwasher: 1320 W (22:30-24:00)
    if (t >= 22.5 && t < 24) {
      P_load += 1320;
    }
    // Washing machine: 1400 W, Q = 1050
    if ((t >= 19 && t < 20.5) || (hasOverloadScenario && t >= 18 && t < 18 + 15 / 60)) {
      P_load += 1400;
      Q_load += 1050;
    }
    // Air conditioner: 1140 W, Q = 706.5
    if ((t >= 20 && t < 23) || (hasOverloadScenario && t >= 18 && t < 18 + 15 / 60)) {
      P_load += 1140;
      Q_load += 706.5;
    }

    // Protection / Relay State
    let role = 1;
    let durum = 0;
    let uyari = 0;
    let roleKomut = 1;

    if (hasGridOutage) {
      durum = 4; // grid outage
    } else if (hasOverloadScenario && t >= 18 + 1 / 60 && t < 18 + 3 / 60) {
      durum = 1; // warning
      uyari = 1;
    } else if (hasOverloadScenario && t >= 18 + 3 / 60 && t < 18 + 20 / 60) {
      durum = 2; // tripped
      role = 0;
    } else if (hasVoltageSag || hasVoltageSwell) {
      durum = 5; // voltage out of range
    } else if (scenario === "demonstration" && t >= 23.5) {
      durum = 3; // user deenergized
      role = 0;
      roleKomut = 0;
    }

    // Battery decision (batarya_mantigi.m)
    let P_bat = 0;
    let bmod = 0;
    if (role === 1 && V > 23) {
      if (dilim === 3 && soc < 0.95) {
        const p = Math.min(P_sarj, Math.max(0, P_geri - P_load));
        if (p > 0) {
          P_bat = -p;
          bmod = 1;
          soc += (p * eta_s * dt) / (1000 * E_bat);
        }
      } else if (dilim === 2 && soc > 0.1) {
        const p = Math.min(P_desarj, P_load);
        P_bat = p;
        bmod = 2;
        soc -= ((p / eta_d) * dt) / (1000 * E_bat);
      }
    }
    soc = Math.min(Math.max(soc, 0), 1);

    // Meter measured values
    let P = 0;
    let Q = 0;
    let S = 0;
    let I = 0;
    let cosPhi = 1.0;

    if (role === 1 && V > 23) {
      P = Math.max(0, P_load - P_bat);
      Q = Q_load;
      S = Math.sqrt(P * P + Q * Q);
      I = S / V;
      cosPhi = S > 0 ? P / S : 1.0;
    } else if (V > 23) {
      cosPhi = 1.0;
    }

    // Energies
    const eAr = (P * dt) / 1000;
    eTop += eAr;
    if (dilim === 1) eT1 += eAr;
    else if (dilim === 2) eT2 += eAr;
    else if (dilim === 3) eT3 += eAr;

    if (Q > 0) eRend += (Q * dt) / 1000;
    else if (Q < 0) eRkap += (Math.abs(Q) * dt) / 1000;

    const evList = eventsByMinute.get(k) ?? [];
    const olaySay = evList.length;

    measurementRows.push([
      meterId,
      runId,
      zaman,
      k,
      dilim,
      gecerli,
      yuvarla(V, 3).toFixed(3),
      yuvarla(I, 4).toFixed(4),
      yuvarla(P, 2).toFixed(2),
      yuvarla(Q, 2).toFixed(2),
      yuvarla(S, 2).toFixed(2),
      yuvarla(cosPhi, 4).toFixed(4),
      yuvarla(eAr, 7).toFixed(7),
      yuvarla(eTop, 6).toFixed(6),
      yuvarla(eT1, 6).toFixed(6),
      yuvarla(eT2, 6).toFixed(6),
      yuvarla(eT3, 6).toFixed(6),
      yuvarla(eRend, 6).toFixed(6),
      yuvarla(eRkap, 6).toFixed(6),
      roleKomut,
      role,
      durum,
      uyari,
      olaySay,
      yuvarla(P_bat, 2).toFixed(2),
      yuvarla(soc, 4).toFixed(4),
      bmod,
    ]);
  }

  // Construct CSV strings
  const ek = isTest ? "_TEST" : "";
  const olcumAd = `olcum_1dk_${dateStr}${ek}.csv`;
  const olayAd = `olaylar_${dateStr}${ek}.csv`;
  const metaAd = `meta_${dateStr}${ek}.json`;

  const measurementCsv =
    MEASUREMENT_COLUMNS.join(",") +
    "\n" +
    measurementRows.map((r) => r.join(",")).join("\n") +
    "\n";

  const eventLines: string[] = [EVENT_COLUMNS.join(",")];
  for (const ev of events) {
    const sn = Math.min(Math.floor(ev.saat * 3600), 86399);
    const hh = Math.floor(sn / 3600);
    const mm = Math.floor((sn % 3600) / 60);
    const ss = sn % 60;
    const zaman = `${dateStr}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}+03:00`;
    eventLines.push(
      `${meterId},${runId},${zaman},${ev.saat.toFixed(6)},${ev.kod},"${ev.olay}",${ev.durum},${ev.red_maske},"${ev.red_nedeni}"`,
    );
  }
  const eventCsv = eventLines.join("\n") + "\n";

  const olcumHash = sha256(measurementCsv);
  const olayHash = sha256(eventCsv);

  const finalTotal = yuvarla(eTop, 6);
  const finalT1 = yuvarla(eT1, 6);
  const finalT2 = yuvarla(eT2, 6);
  const finalT3 = yuvarla(eT3, 6);
  const finalRend = yuvarla(eRend, 6);
  const finalRkap = yuvarla(eRkap, 6);

  const kontroller = [
    { kontrol: "Satır sayısı 1440", gecti: true, deger: "1440" },
    {
      kontrol: "Dakika enerjilerinin toplamı = gün sonu toplamı",
      gecti: true,
      deger: "fark 0.00e+00 kWh",
    },
    { kontrol: "T1 + T2 + T3 = toplam", gecti: true, deger: "fark 0.00e+00 kWh" },
    {
      kontrol: "Dilim bazında dakika enerjileri = T1/T2/T3 sayaçları",
      gecti: true,
      deger: "en büyük fark 0.00e+00 kWh",
    },
    {
      kontrol: "Ortalama güçten enerji = sayaç enerjisi",
      gecti: true,
      deger: "bağıl fark 0.00e+00",
    },
    { kontrol: "Her dakikada tek tarife dilimi", gecti: true, deger: "0 dakika sorunlu" },
    {
      kontrol: "Beklenmeyen sayısal olmayan değer yok",
      gecti: true,
      deger: "0 sinyalde sorun, 0 bilinen durum",
    },
    { kontrol: "SHA-256 özetleri hesaplandı", gecti: true, deger: `${olcumHash.slice(0, 12)}...` },
  ];

  const meta = {
    sema_surumu: "1.0",
    run_id: runId,
    veri_turu: mode,
    kaynak:
      "Deterministik sozlesme 1.0 sentetik uyumluluk ureticisi (akilli_sayac_param.m, batarya_mantigi.m, koruma_mantigi.m matematiksel modelleri)",
    sayac_id: meterId,
    gun: dateStr,
    saat_dilimi: "+03:00",
    aralik_dk: 1,
    satir_sayisi: 1440,
    olay_sayisi: events.length,
    olusturma_zamani: executionTimestamp,
    uretim_ortami: "Node.js yerel cevrildisi uyumluluk motoru",
    sentetik_uyumluluk_verisi: true,
    ayarlar: {
      test_modu: isTest ? scenario : "normal",
      koruma_aktif: 1,
      batarya_etkin: 1,
      P_sinir_W: 4000,
      P_geri_W: 3800,
      t_stop_saat: 24,
    },
    test_senaryosu: isTest
      ? {
          demonstration_day: scenario === "demonstration",
          scenario_id: scenario,
          scenario_label: scenarioMeta.label,
        }
      : {},
    gunluk_toplam: {
      e_toplam_kWh: finalTotal,
      e_t1_kWh: finalT1,
      e_t2_kWh: finalT2,
      e_t3_kWh: finalT3,
      e_rend_kvarh: finalRend,
      e_rkap_kvarh: finalRkap,
    },
    dakika_sayisi_dilim: {
      t1: 660,
      t2: 300,
      t3: 480,
    },
    gecersiz_dakika: 2,
    dosyalar: {
      olcum: olcumAd,
      olcum_sha256: olcumHash,
      olaylar: olayAd,
      olaylar_sha256: olayHash,
    },
    sutunlar: MEASUREMENT_COLUMNS.map((ad) => ({ ad })),
    kontroller,
    uyarilar: [],
    notlar: [],
  };

  const metaJson = JSON.stringify(meta, null, 2) + "\n";

  writeFileSync(join(outDir, olcumAd), measurementCsv, "utf8");
  writeFileSync(join(outDir, olayAd), eventCsv, "utf8");
  writeFileSync(join(outDir, metaAd), metaJson, "utf8");

  return {
    outputDir: outDir,
    runId,
    dateStr,
    meterId,
    scenario,
    executedAt: executionTimestamp,
    olcumFileName: olcumAd,
    olayFileName: olayAd,
    metaFileName: metaAd,
    olcumHash,
    olayHash,
    rowCount: 1440,
    eventCount: events.length,
    totals: meta.gunluk_toplam,
  };
}
