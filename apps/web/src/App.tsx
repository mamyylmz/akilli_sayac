import { useMemo, useState, type FormEvent } from "react";
import {
  buildRunOptionLabels,
  classifyRunSource,
  formatApiErrorMessage,
  formatCalendarDay,
  formatRunPrimaryTime,
  formatRunTimestamp,
  paginateEvents,
  type PageSize,
  type SimulationEventItem,
  type SimulationRun,
} from "./simulation-utils";

interface SessionInfo {
  authenticated: boolean;
  actorId: string;
  role: "viewer" | "operator" | "admin";
  canImport: boolean;
  canControlRelay: boolean;
}

interface SyntheticScenarioOption {
  id: "demonstration" | "overload_protection" | "grid_outage_voltage" | "normal_day";
  label: string;
  description: string;
}

interface ImportFileEntry {
  fileName: string;
  readable: boolean;
  runId: string | null;
  day: string | null;
  dataType: "model" | "test" | null;
  isFixture: boolean;
  measurementCount: number | null;
  eventCount: number | null;
  source: string;
  sourceKind: "matlab" | "synthetic" | "unknown";
  matlabVersion: string | null;
  executedAt: string | null;
  alreadyImported: boolean;
}

interface DashboardResponse {
  dataStatus: string;
  trustedPhysicalMeterData: boolean;
  run?: SimulationRun & { meter_id?: string; schema_version?: string };
  meter?: { id?: string; relay_state?: string; grid_state?: string; overload_active?: number };
  measurement?: {
    measured_at?: string;
    valid?: number;
    voltage_rms_v?: number;
    current_rms_a?: number;
    active_power_w?: number;
    reactive_power_var?: number;
    apparent_power_va?: number;
    cos_phi?: number;
    true_power_factor?: number;
    relay_closed?: 0 | 1;
    relay_command?: 0 | 1;
    total_energy_kwh?: number;
    t1_kwh?: number;
    t2_kwh?: number;
    t3_kwh?: number;
    inductive_kvarh?: number;
    capacitive_kvarh?: number;
    battery_power_w?: number;
    state_of_charge?: number;
    battery_mode?: number;
  };
  energy?: {
    total_kwh?: number;
    total_active_kwh?: number;
    t1_kwh?: number;
    t2_kwh?: number;
    t3_kwh?: number;
    inductive_kvarh?: number;
    capacitive_kvarh?: number;
  };
  billing?: {
    excluded_net_export_wh?: number;
    tariff?: {
      name?: string;
      demonstration?: boolean;
      pricesMicroliraPerKWh?: { t1?: number; t2?: number; t3?: number; distribution?: number };
    };
    bill?: { totalMicrolira?: number; demonstration?: boolean; tariffId?: string };
  };
  events?: SimulationEventItem[];
}

interface SeriesPoint {
  minute: number;
  measured_at: string;
  valid_count: number;
  invalid_count: number;
  active_power_w: number | null;
  interval_energy_kwh: number;
  battery_power_w: number | null;
  state_of_charge: number | null;
  overload_warning: number;
}

const DEFAULT_SCENARIOS: SyntheticScenarioOption[] = [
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
];

function todayInUtcPlus3(): string {
  const shifted = new Date(Date.now() + 3 * 3600_000);
  const yyyy = String(shifted.getUTCFullYear());
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function formatNumber(value: number | undefined | null, digits = 2): string | undefined {
  return value === undefined || value === null || !Number.isFinite(value)
    ? undefined
    : value.toFixed(digits);
}

function formatMoney(microlira: number | undefined): string | undefined {
  return microlira === undefined
    ? undefined
    : new Intl.NumberFormat("tr-TR", { style: "currency", currency: "TRY" }).format(
        microlira / 1_000_000,
      );
}

function formatBatteryMode(mode: number | undefined): string | undefined {
  return mode === 1 ? "Şarj" : mode === 2 ? "Deşarj" : mode === 0 ? "Bekleme" : undefined;
}

function formatRelayState(state: string | undefined): string {
  if (state === "energized") return "Enerjili (Kapalı)";
  if (state === "deenergized") return "Kesik (Açık)";
  return state ?? "Bilinmiyor";
}

function formatGridState(state: string | undefined): string {
  if (state === "available") return "Şebeke Var";
  if (state === "unavailable" || state === "outage") return "Kesinti";
  return state ?? "Bilinmiyor";
}

interface MetricProps {
  label: string;
  value: number | string | undefined;
  unit?: string | undefined;
  note?: string | undefined;
}

function Metric({ label, value, unit, note }: MetricProps) {
  return (
    <article className="metric">
      <h3>{label}</h3>
      <p className="metric-value">
        {value ?? "—"} {value !== undefined && unit ? <small>{unit}</small> : null}
      </p>
      {note ? <span className="metric-note">{note}</span> : null}
    </article>
  );
}

function PowerChart({
  points,
  showBatteryOverlay,
}: {
  points: SeriesPoint[];
  showBatteryOverlay: boolean;
}) {
  const usable = points.filter((point) => point.active_power_w !== null);
  if (usable.length < 2) {
    return (
      <div className="empty-inline">
        Grafik çizimi için yeterli geçerli ölçüm aralığı bulunmuyor.
      </div>
    );
  }

  const gridValues = usable.map((point) => point.active_power_w ?? 0);
  const batteryValues = showBatteryOverlay ? usable.map((point) => point.battery_power_w ?? 0) : [];
  const combinedValues = [...gridValues, ...batteryValues];
  const minVal = Math.min(0, ...combinedValues);
  const maxVal = Math.max(100, ...combinedValues);
  const range = maxVal - minVal || 1;

  const padLeft = 56;
  const padRight = 16;
  const padTop = 16;
  const padBottom = 28;
  const width = 1000;
  const height = 260;
  const plotWidth = width - padLeft - padRight;
  const plotHeight = height - padTop - padBottom;

  const toX = (minute: number) => padLeft + (minute / 1439) * plotWidth;
  const toY = (val: number) => padTop + plotHeight - ((val - minVal) / range) * plotHeight;

  const gridCoords = usable
    .map((point) => `${toX(point.minute).toFixed(2)},${toY(point.active_power_w ?? 0).toFixed(2)}`)
    .join(" ");

  const batteryCoords = showBatteryOverlay
    ? usable
        .map(
          (point) =>
            `${toX(point.minute).toFixed(2)},${toY(point.battery_power_w ?? 0).toFixed(2)}`,
        )
        .join(" ")
    : "";

  const zeroY = toY(0);
  const midVal = (maxVal + minVal) / 2;
  const invalid = points.filter((point) => point.invalid_count > 0);
  const peakPower = Math.max(...gridValues);
  const avgPower = gridValues.reduce((acc, value) => acc + value, 0) / gridValues.length;
  const minPower = Math.min(...gridValues);

  return (
    <div className="chart-wrap">
      <div className="chart-stats">
        <span>
          Tepe şebeke gücü: <strong>{peakPower.toFixed(0)} W</strong>
        </span>
        <span>
          Ortalama: <strong>{avgPower.toFixed(0)} W</strong>
        </span>
        <span>
          En düşük: <strong>{minPower.toFixed(0)} W</strong>
        </span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="Seçilen günün şebekeden net aktif güç grafiği"
      >
        <line x1={padLeft} y1={padTop} x2={width - padRight} y2={padTop} className="grid-line" />
        <line
          x1={padLeft}
          y1={toY(midVal)}
          x2={width - padRight}
          y2={toY(midVal)}
          className="grid-line"
        />
        <line x1={padLeft} y1={zeroY} x2={width - padRight} y2={zeroY} className="axis" />
        <line x1={padLeft} y1={padTop} x2={padLeft} y2={padTop + plotHeight} className="axis" />

        <text x={padLeft - 8} y={padTop + 4} textAnchor="end" className="axis-text">
          {Math.round(maxVal)} W
        </text>
        <text x={padLeft - 8} y={toY(midVal) + 4} textAnchor="end" className="axis-text">
          {Math.round(midVal)} W
        </text>
        <text x={padLeft - 8} y={zeroY + 4} textAnchor="end" className="axis-text">
          0 W
        </text>
        {minVal < 0 ? (
          <text x={padLeft - 8} y={padTop + plotHeight + 4} textAnchor="end" className="axis-text">
            {Math.round(minVal)} W
          </text>
        ) : null}

        <polyline points={gridCoords} className="power-line" />
        {showBatteryOverlay && batteryCoords ? (
          <polyline points={batteryCoords} className="battery-line" />
        ) : null}
        {invalid.map((point) => (
          <circle
            key={point.minute}
            cx={toX(point.minute)}
            cy={padTop + plotHeight + 12}
            r="4.5"
            className="invalid-point"
          />
        ))}
      </svg>
      <div className="chart-footer">
        <div className="chart-labels" aria-hidden="true">
          <span>00:00</span>
          <span>06:00</span>
          <span>12:00</span>
          <span>18:00</span>
          <span>24:00</span>
        </div>
        <div className="chart-legend">
          <span className="legend-item">
            <span className="legend-swatch power" aria-hidden="true" /> Şebeke net aktif gücü (W)
          </span>
          {showBatteryOverlay ? (
            <span className="legend-item">
              <span className="legend-swatch battery" aria-hidden="true" /> Batarya gücü (W, +
              deşarj / − şarj)
            </span>
          ) : null}
          {invalid.length ? (
            <span className="legend-item warning-text">
              <span className="legend-swatch invalid" aria-hidden="true" /> {invalid.length}{" "}
              geçersiz pencere aralığı (ortalamaya katılmadı)
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

class ApiClientError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

export function App() {
  const [token, setToken] = useState("");
  const [tokenDraft, setTokenDraft] = useState("");
  const [showTokenEditor, setShowTokenEditor] = useState(false);
  const [connected, setConnected] = useState(false);
  const [session, setSession] = useState<SessionInfo>();

  const [runs, setRuns] = useState<SimulationRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState("");
  const [comparisonRunId, setComparisonRunId] = useState("");
  const [dashboard, setDashboard] = useState<DashboardResponse>();
  const [comparison, setComparison] = useState<DashboardResponse>();
  const [series, setSeries] = useState<SeriesPoint[]>([]);
  const [bucketMinutes, setBucketMinutes] = useState<15 | 60>(15);
  const [showBatteryOverlay, setShowBatteryOverlay] = useState(true);

  const [scenarios, setScenarios] = useState<SyntheticScenarioOption[]>(DEFAULT_SCENARIOS);
  const [selectedScenario, setSelectedScenario] =
    useState<SyntheticScenarioOption["id"]>("demonstration");
  const [syntheticDay, setSyntheticDay] = useState<string>(todayInUtcPlus3);

  const [importFiles, setImportFiles] = useState<ImportFileEntry[]>([]);
  const [metadataFileName, setMetadataFileName] = useState("");
  const [createTab, setCreateTab] = useState<"synthetic" | "matlab">("synthetic");

  const [eventPage, setEventPage] = useState(1);
  const [eventPageSize, setEventPageSize] = useState<PageSize>(10);

  const [loading, setLoading] = useState(false);
  const [operationBusy, setOperationBusy] = useState<"synthetic" | "import" | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>();
  const [error, setError] = useState<string>();

  async function requestJson<T>(url: string, bearerToken: string, init?: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:3000${url}`, {
        ...init,
        headers: {
          authorization: `Bearer ${bearerToken}`,
          ...(init?.headers ?? {}),
        },
      });
    } catch {
      throw new ApiClientError(
        0,
        "NETWORK_ERROR",
        "API sunucusuna (http://127.0.0.1:3000) bağlanılamadı. Sunucunun çalıştığını ve sayfanın http://127.0.0.1:5173 üzerinden açıldığını doğrulayın.",
      );
    }
    if (!response.ok) {
      let code: string | undefined;
      let rawMessage: string | undefined;
      try {
        const body = (await response.json()) as { error?: string; message?: string };
        code = body.error;
        rawMessage = body.message;
      } catch {
        // Ignore non-JSON error bodies
      }
      throw new ApiClientError(
        response.status,
        code,
        formatApiErrorMessage(response.status, code, rawMessage),
      );
    }
    return (await response.json()) as T;
  }

  async function loadRun(runId: string, bearerToken = token, resolution: 15 | 60 = bucketMinutes) {
    const [snapshot, timeline] = await Promise.all([
      requestJson<DashboardResponse>(
        `/api/v1/dashboard?runId=${encodeURIComponent(runId)}`,
        bearerToken,
      ),
      requestJson<{ measurements: SeriesPoint[] }>(
        `/api/v1/simulation-runs/${encodeURIComponent(runId)}/measurements?bucketMinutes=${resolution}`,
        bearerToken,
      ),
    ]);
    setSelectedRunId(runId);
    setEventPage(1);
    setDashboard(snapshot);
    setSeries(timeline.measurements);
  }

  async function refreshWorkspace(bearerToken = token, preferredRunId?: string) {
    const [sessionInfo, runsResponse] = await Promise.all([
      requestJson<SessionInfo>("/api/v1/session", bearerToken),
      requestJson<{ runs: SimulationRun[] }>("/api/v1/simulation-runs", bearerToken),
    ]);
    setSession(sessionInfo);
    setRuns(runsResponse.runs);
    setConnected(true);

    const sideFetches: Array<Promise<void>> = [
      requestJson<{ scenarios: SyntheticScenarioOption[] }>(
        "/api/v1/synthetic-scenarios",
        bearerToken,
      )
        .then((res) => {
          if (res.scenarios?.length) setScenarios(res.scenarios);
        })
        .catch(() => {
          // Fallback to default scenario list if unavailable
        }),
    ];

    if (sessionInfo.canImport) {
      sideFetches.push(
        requestJson<{ files: ImportFileEntry[] }>("/api/v1/ami/import-files", bearerToken)
          .then((res) => {
            setImportFiles(res.files);
          })
          .catch(() => {
            setImportFiles([]);
          }),
      );
    } else {
      setImportFiles([]);
    }

    const target =
      (preferredRunId
        ? runsResponse.runs.find((run) => run.run_id === preferredRunId)
        : undefined) ??
      runsResponse.runs.find((run) => run.active === 1) ??
      runsResponse.runs[0];

    if (target) {
      await Promise.all([loadRun(target.run_id, bearerToken), ...sideFetches]);
      if (comparisonRunId && comparisonRunId !== target.run_id) {
        const compExists = runsResponse.runs.some((run) => run.run_id === comparisonRunId);
        if (!compExists) {
          setComparisonRunId("");
          setComparison(undefined);
        }
      } else {
        setComparisonRunId("");
        setComparison(undefined);
      }
    } else {
      await Promise.all(sideFetches);
      setSelectedRunId("");
      setComparisonRunId("");
      setComparison(undefined);
      setSeries([]);
      setEventPage(1);
      setDashboard(await requestJson<DashboardResponse>("/api/v1/dashboard", bearerToken));
    }
  }

  async function handleConnect(event: FormEvent) {
    event.preventDefault();
    const candidate = tokenDraft.trim();
    if (!candidate) return;
    setLoading(true);
    setError(undefined);
    setStatusMessage(undefined);
    try {
      await refreshWorkspace(candidate);
      setToken(candidate);
      setTokenDraft("");
      setShowTokenEditor(false);
    } catch (caught) {
      if (!connected) {
        setSession(undefined);
      }
      setError(caught instanceof Error ? caught.message : "Bağlantı kurulamadı.");
    } finally {
      setLoading(false);
    }
  }

  function handleDisconnect() {
    setToken("");
    setTokenDraft("");
    setConnected(false);
    setShowTokenEditor(false);
    setSession(undefined);
    setRuns([]);
    setSelectedRunId("");
    setComparisonRunId("");
    setDashboard(undefined);
    setComparison(undefined);
    setSeries([]);
    setImportFiles([]);
    setEventPage(1);
    setError(undefined);
    setStatusMessage("Oturum sonlandırıldı ve yerel belirteç bellekten temizlendi.");
  }

  async function handleRefresh() {
    if (!token) return;
    setLoading(true);
    setError(undefined);
    setStatusMessage(undefined);
    try {
      await refreshWorkspace(token, selectedRunId || undefined);
      setStatusMessage("Simülasyon verileri ve içe aktarma klasörü güncellendi.");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Veriler yenilenemedi.");
    } finally {
      setLoading(false);
    }
  }

  async function handleRefreshImportFiles() {
    if (!token || !session?.canImport) return;
    setError(undefined);
    try {
      const res = await requestJson<{ files: ImportFileEntry[] }>(
        "/api/v1/ami/import-files",
        token,
      );
      setImportFiles(res.files);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "İçe aktarma klasörü okunamadı.");
    }
  }

  async function handleRunSyntheticTest(event: FormEvent) {
    event.preventDefault();
    if (!token || operationBusy) return;
    setOperationBusy("synthetic");
    setError(undefined);
    setStatusMessage(undefined);
    try {
      const created = await requestJson<{
        runId: string;
        measurementCount: number;
        eventCount: number;
      }>("/api/v1/synthetic-runs", token, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scenario: selectedScenario,
          ...(syntheticDay ? { day: syntheticDay } : {}),
        }),
      });
      await refreshWorkspace(token, created.runId);
      setStatusMessage(
        `Yeni sentetik test oluşturuldu ve yüklendi (${created.measurementCount} ölçüm, ${created.eventCount} olay). Önceki çalıştırmalar korundu.`,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Sentetik test oluşturulamadı.");
    } finally {
      setOperationBusy(null);
    }
  }

  async function handleImportFile(fileName: string) {
    const trimmed = fileName.trim();
    if (!trimmed || !token || operationBusy) return;
    setOperationBusy("import");
    setError(undefined);
    setStatusMessage(undefined);
    try {
      const result = await requestJson<{
        runId: string;
        measurementCount: number;
        eventCount: number;
        sourceKind?: string;
      }>("/api/v1/ami/import-file", token, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ metadataFileName: trimmed }),
      });
      setMetadataFileName("");
      await refreshWorkspace(token, result.runId);
      setStatusMessage(
        `${result.sourceKind === "matlab" ? "MATLAB/Simulink çıktısı" : "Sözleşme 1.0 paketi"} içe aktarıldı (${result.measurementCount} ölçüm, ${result.eventCount} olay).`,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Paket içe aktarılamadı.");
    } finally {
      setOperationBusy(null);
    }
  }

  async function chooseRun(runId: string) {
    if (!token) return;
    setLoading(true);
    setError(undefined);
    try {
      await requestJson(`/api/v1/simulation-runs/${encodeURIComponent(runId)}/select`, token, {
        method: "POST",
      });
      await loadRun(runId, token, bucketMinutes);
      if (comparisonRunId === runId) {
        setComparisonRunId("");
        setComparison(undefined);
      }
      setRuns((previous) =>
        previous.map((item) => ({ ...item, active: item.run_id === runId ? 1 : 0 })),
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Çalıştırma seçilemedi.");
    } finally {
      setLoading(false);
    }
  }

  async function chooseComparison(runId: string) {
    if (!token) return;
    setError(undefined);
    try {
      setComparisonRunId(runId);
      setComparison(
        runId
          ? await requestJson<DashboardResponse>(
              `/api/v1/dashboard?runId=${encodeURIComponent(runId)}`,
              token,
            )
          : undefined,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Karşılaştırma yüklenemedi.");
    }
  }

  const runOptionLabels = useMemo(() => buildRunOptionLabels(runs), [runs]);
  const currentRun = dashboard?.run;
  const activeRunMeta = useMemo(
    () => runs.find((run) => run.run_id === selectedRunId) ?? currentRun,
    [runs, selectedRunId, currentRun],
  );
  const sourceInfo = useMemo(
    () => (activeRunMeta ? classifyRunSource(activeRunMeta) : undefined),
    [activeRunMeta],
  );
  const primaryTime = useMemo(
    () => (activeRunMeta ? formatRunPrimaryTime(activeRunMeta) : undefined),
    [activeRunMeta],
  );

  const pagedEvents = useMemo(
    () => paginateEvents(dashboard?.events ?? [], eventPage, eventPageSize),
    [dashboard?.events, eventPage, eventPageSize],
  );

  const measurement = dashboard?.measurement;
  const energy = dashboard?.energy;
  const meter = dashboard?.meter;
  const tariff = dashboard?.billing?.tariff;
  const bill = dashboard?.billing?.bill;
  const energyTotal = energy?.total_kwh ?? energy?.total_active_kwh;
  const comparisonEnergyTotal =
    comparison?.energy?.total_kwh ?? comparison?.energy?.total_active_kwh;

  const costDifference =
    bill?.totalMicrolira !== undefined && comparison?.billing?.bill?.totalMicrolira !== undefined
      ? bill.totalMicrolira - comparison.billing.bill.totalMicrolira
      : undefined;
  const energyDifference =
    energyTotal !== undefined && comparisonEnergyTotal !== undefined
      ? energyTotal - comparisonEnergyTotal
      : undefined;

  const lastMeasurementFormatted = useMemo(() => {
    if (!measurement?.measured_at) return undefined;
    return (
      formatRunTimestamp(measurement.measured_at, activeRunMeta?.timezone ?? "+03:00") ??
      measurement.measured_at
    );
  }, [measurement?.measured_at, activeRunMeta?.timezone]);

  const runRelayState =
    currentRun && measurement?.relay_closed !== undefined
      ? measurement.relay_closed === 1
        ? "energized"
        : "deenergized"
      : undefined;

  const socPercent =
    measurement?.state_of_charge !== undefined
      ? Math.max(0, Math.min(100, measurement.state_of_charge * 100))
      : undefined;

  const viewState: "disconnected" | "loading" | "error" | "empty" | "loaded" = !connected
    ? loading
      ? "loading"
      : error
        ? "error"
        : "disconnected"
    : loading && !currentRun && runs.length === 0
      ? "loading"
      : runs.length === 0
        ? "empty"
        : "loaded";

  const activeScenarioInfo = scenarios.find((item) => item.id === selectedScenario);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <p className="eyebrow">Akıllı Sayaç · Yerel HAN İzleme</p>
          <div className="brand-row">
            <h1>Enerji ve Simülasyon Konsolu</h1>
            {connected && activeRunMeta?.meter_id ? (
              <span className="chip neutral">{activeRunMeta.meter_id}</span>
            ) : null}
          </div>
        </div>

        <div className="connection-bar" aria-label="API bağlantı durumu">
          <span
            className={`status-pill ${
              loading ? "loading" : connected ? "connected" : error ? "error" : "disconnected"
            }`}
          >
            <span className="status-dot" aria-hidden="true" />
            {loading
              ? "Bağlanıyor…"
              : connected
                ? `Bağlı${session ? ` · ${session.role}` : ""}`
                : error
                  ? "Bağlantı Hatası"
                  : "Bağlantı Yok"}
          </span>

          {connected ? (
            <div className="connection-actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleRefresh()}
                disabled={loading || Boolean(operationBusy)}
              >
                Yenile
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  setShowTokenEditor((prev) => !prev);
                  setTokenDraft("");
                }}
              >
                {showTokenEditor ? "İptal" : "Belirteci değiştir"}
              </button>
              <button
                type="button"
                className="btn-ghost danger"
                onClick={handleDisconnect}
                disabled={loading || Boolean(operationBusy)}
              >
                Bağlantıyı kes
              </button>
            </div>
          ) : null}
        </div>
      </header>

      <main>
        {(!connected || showTokenEditor) && (
          <section className="panel auth-panel" aria-labelledby="auth-title">
            <div className="auth-copy">
              <h2 id="auth-title">
                {connected ? "Yerel erişim belirtecini güncelle" : "Yerel API oturumu açın"}
              </h2>
              <p>
                {connected
                  ? "Yeni bir rol veya belirteçle oturumu güncellemek için geçerli token değerini girin. Mevcut belirteç hiçbir zaman ekranda gösterilmez."
                  : "Kayıtlı simülasyon verilerini görüntülemek, karşılaştırmak veya yeni testler başlatmak için .env dosyasındaki yerel erişim belirtecini girin."}
              </p>
            </div>
            <form onSubmit={(event) => void handleConnect(event)} className="token-form">
              <label htmlFor="local-token">Yerel erişim belirteci (Bearer token)</label>
              <div className="token-input-row">
                <input
                  id="local-token"
                  type="password"
                  autoComplete="off"
                  placeholder="Yerel erişim belirtecini yapıştırın"
                  value={tokenDraft}
                  onChange={(event) => setTokenDraft(event.target.value)}
                  required
                />
                <button type="submit" disabled={loading || !tokenDraft.trim()}>
                  {loading ? "Doğrulanıyor…" : connected ? "Belirteci güncelle" : "Bağlan"}
                </button>
              </div>
              <p className="field-hint">
                Belirteç yalnızca bellek içinde tutulur; tarayıcının kalıcı depolamasına veya
                günlüklere yazılmaz.
              </p>
            </form>
          </section>
        )}

        {error ? (
          <div role="alert" className="banner banner-error">
            <strong>İşlem tamamlanamadı:</strong> {error}
          </div>
        ) : null}

        {statusMessage ? (
          <div role="status" className="banner banner-info">
            {statusMessage}
          </div>
        ) : null}

        {viewState === "disconnected" && (
          <section className="panel empty-state" aria-label="Bağlantı bekleniyor">
            <h2>HAN ekranı bağlantı bekliyor</h2>
            <p>
              Güvenlik politikası gereği sayaç ölçümleri ve simülasyon çalıştırmaları yalnızca
              kimlik doğrulaması yapılmış yerel oturumda yüklenir. Yukarıdaki alana yerel erişim
              belirtecinizi girerek bağlanabilirsiniz.
            </p>
          </section>
        )}

        {viewState === "loading" && !currentRun && (
          <section className="panel loading-state" aria-live="polite">
            <p>Simülasyon kayıtları ve sayaç ölçümleri API üzerinden yükleniyor…</p>
          </section>
        )}

        {connected && viewState === "empty" && (
          <section className="panel empty-state" aria-label="Simülasyon verisi bulunamadı">
            <span className="chip warning">Veri yok (0 çalıştırma)</span>
            <h2>Sistemde henüz yüklü simülasyon verisi bulunmuyor</h2>
            <p>
              Yerel SQLite veritabanında kayıtlı bir Sözleşme 1.0 simülasyon çalıştırması yok. Hemen
              aşağıdan yeni bir <strong>Sentetik test</strong> oluşturabilir veya{" "}
              <code>imports/</code> klasöründeki bir <strong>MATLAB/Simulink çıktısını</strong> içe
              aktarabilirsiniz.
            </p>
          </section>
        )}

        {connected && viewState === "loaded" && activeRunMeta && sourceInfo && primaryTime && (
          <>
            <section className="panel run-summary-banner" aria-labelledby="active-run-heading">
              <div className="run-summary-top">
                <div>
                  <div className="run-badges">
                    <span className="chip ok">Veri Yüklendi</span>
                    <span
                      className={`chip ${
                        sourceInfo.kind === "matlab"
                          ? "matlab"
                          : sourceInfo.kind === "synthetic"
                            ? "warning"
                            : "neutral"
                      }`}
                    >
                      {sourceInfo.badgeLabel}
                    </span>
                    <span className="chip neutral">
                      {activeRunMeta.data_type === "model" ? "Model Modu" : "Test Senaryosu"}
                    </span>
                  </div>
                  <h2 id="active-run-heading">
                    {activeRunMeta.scenario_label ?? "Aktif Simülasyon Çalıştırması"} ·{" "}
                    <span className="tabular">{primaryTime.label}</span>
                    {!primaryTime.hasExactTime ? (
                      <small className="time-missing"> (saat bilgisi metadata’da yok)</small>
                    ) : null}
                  </h2>
                </div>

                <nav className="quick-jump" aria-label="Bölüm bağlantıları">
                  <a href="#electric-section">Ölçümler</a>
                  <a href="#power-section">Güç Grafiği</a>
                  <a href="#battery-section">Batarya</a>
                  <a href="#events-section">Olaylar ({activeRunMeta.event_count})</a>
                </nav>
              </div>

              <div className="summary-facts">
                <div>
                  <span className="fact-label">Çalıştırma zamanı</span>
                  <strong className="tabular">
                    {primaryTime.label} ({primaryTime.timezoneLabel})
                  </strong>
                </div>
                <div>
                  <span className="fact-label">Kapsam (Ölçüm / Olay)</span>
                  <strong className="tabular">
                    {activeRunMeta.measurement_count.toLocaleString("tr-TR")} ölçüm ·{" "}
                    {activeRunMeta.event_count.toLocaleString("tr-TR")} olay
                  </strong>
                </div>
                <div>
                  <span className="fact-label">Son ölçüm zamanı</span>
                  <strong className="tabular">{lastMeasurementFormatted ?? "—"}</strong>
                </div>
                <div>
                  <span className="fact-label">Veri kaynağı</span>
                  <strong>
                    {sourceInfo.kind === "matlab"
                      ? `MATLAB / Simulink${activeRunMeta.matlab_version ? ` (${activeRunMeta.matlab_version})` : ""}`
                      : sourceInfo.kind === "synthetic"
                        ? "Node.js Sentetik Uyumluluk Motoru"
                        : activeRunMeta.source}
                  </strong>
                </div>
              </div>

              <p className="provenance-note">{sourceInfo.description}</p>

              <details className="tech-details">
                <summary>Teknik ayrıntılar (run_id, dosya özeti ve içe aktarma bilgisi)</summary>
                <dl className="tech-grid">
                  <div>
                    <dt>Run ID</dt>
                    <dd className="mono">{activeRunMeta.run_id}</dd>
                  </div>
                  <div>
                    <dt>Simüle edilen gün</dt>
                    <dd className="tabular">{formatCalendarDay(activeRunMeta.day)}</dd>
                  </div>
                  <div>
                    <dt>İçe aktarma zamanı</dt>
                    <dd className="tabular">
                      {formatRunTimestamp(activeRunMeta.imported_at, "+03:00") ??
                        activeRunMeta.imported_at ??
                        "—"}
                    </dd>
                  </div>
                  <div>
                    <dt>Metadata dosyası</dt>
                    <dd className="mono">{activeRunMeta.metadata_filename ?? "—"}</dd>
                  </div>
                  <div>
                    <dt>Ölçüm SHA-256</dt>
                    <dd className="mono">{activeRunMeta.measurement_sha256 ?? "—"}</dd>
                  </div>
                  <div>
                    <dt>Olaylar SHA-256</dt>
                    <dd className="mono">{activeRunMeta.events_sha256 ?? "—"}</dd>
                  </div>
                </dl>
              </details>
            </section>

            <section className="panel selector-panel" aria-labelledby="run-title">
              <div className="section-heading">
                <div>
                  <p className="eyebrow">Geçmiş ve Kıyaslama</p>
                  <h2 id="run-title">Simülasyon çalıştırması seçimi</h2>
                </div>
                <span className="muted-count tabular">{runs.length} kayıtlı çalıştırma</span>
              </div>
              <div className="selector-grid">
                <label>
                  Gösterilen çalıştırma
                  <select
                    value={selectedRunId}
                    onChange={(event) => void chooseRun(event.target.value)}
                    disabled={loading || Boolean(operationBusy)}
                  >
                    {runs.map((run) => (
                      <option key={run.run_id} value={run.run_id}>
                        {runOptionLabels.get(run.run_id) ?? run.run_id}
                      </option>
                    ))}
                  </select>
                </label>

                <label>
                  Karşılaştırma çalıştırması
                  <select
                    value={comparisonRunId}
                    onChange={(event) => void chooseComparison(event.target.value)}
                    disabled={loading || Boolean(operationBusy) || runs.length < 2}
                  >
                    <option value="">
                      {runs.length < 2
                        ? "Karşılaştırma için en az 2 çalıştırma gerekir"
                        : "Karşılaştırma seçilmedi"}
                    </option>
                    {runs
                      .filter((run) => run.run_id !== selectedRunId)
                      .map((run) => (
                        <option key={run.run_id} value={run.run_id}>
                          {runOptionLabels.get(run.run_id) ?? run.run_id}
                        </option>
                      ))}
                  </select>
                </label>
              </div>
            </section>
          </>
        )}

        {connected && (
          <section className="panel workspace-panel" aria-labelledby="new-test-title">
            <div className="section-heading">
              <div>
                <p className="eyebrow">Simülasyon Yönetimi</p>
                <h2 id="new-test-title">Yeni test oluştur veya MATLAB çıktısı içe aktar</h2>
              </div>
              <div className="tab-group" role="tablist" aria-label="Veri oluşturma yöntemi">
                <button
                  type="button"
                  role="tab"
                  aria-selected={createTab === "synthetic"}
                  className={createTab === "synthetic" ? "tab active" : "tab"}
                  onClick={() => setCreateTab("synthetic")}
                >
                  Sentetik test oluştur
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={createTab === "matlab"}
                  className={createTab === "matlab" ? "tab active" : "tab"}
                  onClick={() => setCreateTab("matlab")}
                >
                  MATLAB çıktısı içe aktar
                </button>
              </div>
            </div>

            {!session?.canImport ? (
              <div className="banner banner-warning">
                Bu oturum salt okunur <strong>{session?.role}</strong> yetkisiyle açık. Yeni
                sentetik test başlatmak veya MATLAB paketi içe aktarmak için <code>operator</code>{" "}
                veya <code>admin</code> belirteci kullanın.
              </div>
            ) : createTab === "synthetic" ? (
              <form
                onSubmit={(event) => void handleRunSyntheticTest(event)}
                className="synthetic-form"
              >
                <div className="form-grid">
                  <label>
                    Sentetik test senaryosu
                    <select
                      value={selectedScenario}
                      onChange={(event) =>
                        setSelectedScenario(event.target.value as SyntheticScenarioOption["id"])
                      }
                      disabled={Boolean(operationBusy)}
                    >
                      {scenarios.map((scenario) => (
                        <option key={scenario.id} value={scenario.id}>
                          {scenario.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Simülasyon günü
                    <input
                      type="date"
                      value={syntheticDay}
                      onChange={(event) => setSyntheticDay(event.target.value)}
                      disabled={Boolean(operationBusy)}
                      required
                    />
                  </label>
                  <div className="form-submit-cell">
                    <button
                      type="submit"
                      disabled={Boolean(operationBusy) || loading}
                      className="btn-primary"
                    >
                      {operationBusy === "synthetic"
                        ? "Test çalıştırılıyor…"
                        : "Sentetik testi çalıştır"}
                    </button>
                  </div>
                </div>
                {activeScenarioInfo ? (
                  <p className="scenario-desc">
                    <strong>Senaryo kapsamı:</strong> {activeScenarioInfo.description}{" "}
                    <span className="muted-inline">
                      (Node.js Sözleşme 1.0 sentetik üreticisi ile 1440 dakikalık yeni veri üretir;
                      gerçek MATLAB çalıştırması değildir.)
                    </span>
                  </p>
                ) : null}
              </form>
            ) : (
              <div className="matlab-import-area">
                <p className="scenario-desc">
                  Gerçek <code>Akilli_Sayac.slx</code> simülasyonları Windows üzerinde MATLAB R2026b
                  ile çalıştırılır (<code>veri_aktar</code> veya{" "}
                  <code>gosteri_gunu(&apos;veri&apos;)</code>). Üretilen 3 Sözleşme 1.0 dosyasını{" "}
                  <code>imports/</code> klasörüne kopyaladıktan sonra sunucuyu yeniden başlatmadan
                  aşağıdan içe aktarabilirsiniz.
                </p>

                <div className="import-list-header">
                  <h3>
                    <code>imports/</code> klasöründeki paketler
                  </h3>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => void handleRefreshImportFiles()}
                    disabled={Boolean(operationBusy)}
                  >
                    Klasörü tara
                  </button>
                </div>

                {importFiles.length ? (
                  <ul className="import-file-list">
                    {importFiles.map((file) => {
                      const isMatlabPkg = file.sourceKind === "matlab";
                      return (
                        <li key={file.fileName} className="import-file-item">
                          <div className="import-file-meta">
                            <div className="import-file-title">
                              <strong className="mono">{file.fileName}</strong>
                              <span
                                className={`chip ${
                                  isMatlabPkg
                                    ? "matlab"
                                    : file.sourceKind === "synthetic"
                                      ? "warning"
                                      : "neutral"
                                }`}
                              >
                                {isMatlabPkg
                                  ? `MATLAB${file.isFixture ? " Kesit" : ""}`
                                  : file.sourceKind === "synthetic"
                                    ? "Sentetik"
                                    : "Sözleşme 1.0"}
                              </span>
                              {file.alreadyImported ? (
                                <span className="chip ok">İçe aktarıldı</span>
                              ) : null}
                            </div>
                            <span className="import-file-sub">
                              {file.readable
                                ? `${formatCalendarDay(file.day)} · ${file.measurementCount ?? "?"} ölçüm · ${file.eventCount ?? "?"} olay${file.executedAt ? ` · ${formatRunTimestamp(file.executedAt)}` : ""}`
                                : "Metadata dosyası okunamadı veya Sözleşme 1.0 formatıyla uyuşmuyor."}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="btn-secondary"
                            disabled={
                              !file.readable || file.alreadyImported || Boolean(operationBusy)
                            }
                            onClick={() => void handleImportFile(file.fileName)}
                          >
                            {file.alreadyImported
                              ? "Kayıtlı"
                              : operationBusy === "import"
                                ? "Aktarılıyor…"
                                : "İçe aktar"}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <div className="empty-inline">
                    <code>imports/</code> klasöründe taranabilir Sözleşme 1.0 meta dosyası
                    bulunamadı.
                  </div>
                )}

                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleImportFile(metadataFileName);
                  }}
                  className="manual-import-form"
                >
                  <label htmlFor="import-meta-file">Dosya adıyla manuel içe aktar</label>
                  <div className="manual-import-row">
                    <input
                      id="import-meta-file"
                      type="text"
                      placeholder="meta_2026-12-07.json"
                      value={metadataFileName}
                      onChange={(event) => setMetadataFileName(event.target.value)}
                      disabled={Boolean(operationBusy)}
                      required
                    />
                    <button
                      type="submit"
                      className="btn-secondary"
                      disabled={Boolean(operationBusy) || !metadataFileName.trim()}
                    >
                      {operationBusy === "import" ? "Aktarılıyor…" : "Paketi içe aktar"}
                    </button>
                  </div>
                </form>
              </div>
            )}
          </section>
        )}

        {connected && viewState === "loaded" && (
          <>
            <section className="kpi-grid" aria-label="Temel durum göstergeleri">
              <article className="kpi-card">
                <span className="kpi-label">Toplam net tüketim</span>
                <p className="kpi-number tabular">
                  {formatNumber(energyTotal, 3) ?? "—"} <small>kWh</small>
                </p>
                <span className="kpi-sub tabular">
                  T1: {formatNumber(energy?.t1_kwh, 2) ?? "—"} · T2:{" "}
                  {formatNumber(energy?.t2_kwh, 2) ?? "—"} · T3:{" "}
                  {formatNumber(energy?.t3_kwh, 2) ?? "—"} kWh
                </span>
              </article>

              <article className="kpi-card">
                <span className="kpi-label">Hesaplanan fatura</span>
                <p className="kpi-number tabular">{formatMoney(bill?.totalMicrolira) ?? "—"}</p>
                <span className="kpi-sub">
                  {tariff?.name ?? "Tarife yok"}
                  {tariff?.demonstration ? " · Demonstrasyon fiyatı" : ""}
                </span>
              </article>

              <article className="kpi-card">
                <span className="kpi-label">Batarya doluluğu (SOC)</span>
                <p className="kpi-number tabular">
                  {socPercent !== undefined ? `${socPercent.toFixed(1)}` : "—"}{" "}
                  {socPercent !== undefined ? <small>%</small> : null}
                </p>
                <progress
                  className="soc-progress"
                  value={socPercent ?? 0}
                  max={100}
                  aria-label="Batarya doluluk oranı"
                />
                <span className="kpi-sub tabular">
                  Mod: {formatBatteryMode(measurement?.battery_mode) ?? "—"} · Güç:{" "}
                  {formatNumber(measurement?.battery_power_w, 0) ?? "—"} W
                </span>
              </article>

              <article className="kpi-card">
                <span className="kpi-label">Röle ve şebeke durumu</span>
                <p className="kpi-number">
                  {runRelayState
                    ? formatRelayState(runRelayState)
                    : formatRelayState(meter?.relay_state)}
                </p>
                <span className="kpi-sub">
                  Şebeke: {formatGridState(meter?.grid_state)} · Aşırı güç:{" "}
                  {meter?.overload_active ? "Aktif" : "Yok"}
                </span>
              </article>
            </section>

            <section id="power-section" className="panel" aria-labelledby="consumption-title">
              <div className="section-heading">
                <div>
                  <p className="eyebrow">Güç Profili</p>
                  <h2 id="consumption-title">Şebekeden net aktif güç ve batarya desteği</h2>
                </div>
                <div className="chart-controls">
                  <label className="checkbox-inline">
                    <input
                      type="checkbox"
                      checked={showBatteryOverlay}
                      onChange={(event) => setShowBatteryOverlay(event.target.checked)}
                    />
                    Batarya gücünü göster
                  </label>
                  <label className="inline-select">
                    Aralık
                    <select
                      value={bucketMinutes}
                      onChange={(event) => {
                        const value = Number(event.target.value) as 15 | 60;
                        setBucketMinutes(value);
                        if (selectedRunId) void loadRun(selectedRunId, token, value);
                      }}
                    >
                      <option value={15}>15 dakika</option>
                      <option value={60}>Saatlik</option>
                    </select>
                  </label>
                </div>
              </div>
              <PowerChart points={series} showBatteryOverlay={showBatteryOverlay} />
            </section>

            {comparison ? (
              <section id="comparison-section" className="panel" aria-labelledby="compare-title">
                <div className="section-heading">
                  <div>
                    <p className="eyebrow">Senaryo Kıyaslaması</p>
                    <h2 id="compare-title">Aktif çalıştırma ve karşılaştırma farkları</h2>
                  </div>
                </div>
                <div className="metrics compact">
                  <Metric
                    label="Seçilen çalıştırma"
                    value={runOptionLabels.get(selectedRunId) ?? selectedRunId}
                  />
                  <Metric
                    label="Karşılaştırılan"
                    value={runOptionLabels.get(comparisonRunId) ?? comparisonRunId}
                  />
                  <Metric
                    label="Net enerji farkı"
                    value={
                      energyDifference !== undefined
                        ? `${energyDifference >= 0 ? "+" : ""}${energyDifference.toFixed(3)}`
                        : undefined
                    }
                    unit="kWh"
                    note="Aktif eksi karşılaştırılan"
                  />
                  <Metric
                    label="Maliyet farkı"
                    value={formatMoney(costDifference)}
                    note="Aktif eksi karşılaştırılan"
                  />
                </div>
              </section>
            ) : null}

            <div className="two-col-panels">
              <section id="electric-section" className="panel" aria-labelledby="electric-title">
                <div className="section-heading">
                  <div>
                    <p className="eyebrow">Elektriksel Ölçümler</p>
                    <h2 id="electric-title">Son dakika kaydı</h2>
                  </div>
                  <span
                    className={
                      measurement?.valid === 0 || measurement?.valid === undefined
                        ? "chip warning"
                        : "chip ok"
                    }
                  >
                    {measurement?.valid === 1
                      ? "Ölçüm geçerli"
                      : measurement?.valid === 0
                        ? "Ölçüm geçersiz"
                        : "Kalite bayrağı yok"}
                  </span>
                </div>
                <div className="metrics">
                  <Metric
                    label="Gerilim"
                    value={formatNumber(measurement?.voltage_rms_v)}
                    unit="V rms"
                  />
                  <Metric
                    label="Akım"
                    value={formatNumber(measurement?.current_rms_a)}
                    unit="A rms"
                  />
                  <Metric
                    label="Aktif güç"
                    value={formatNumber(measurement?.active_power_w)}
                    unit="W"
                    note="Şebekeden net çekilen"
                  />
                  <Metric
                    label="Reaktif güç"
                    value={formatNumber(measurement?.reactive_power_var)}
                    unit="var"
                  />
                  <Metric
                    label="Görünür güç"
                    value={formatNumber(measurement?.apparent_power_va)}
                    unit="VA"
                  />
                  <Metric
                    label="cosφ"
                    value={formatNumber(measurement?.cos_phi, 3)}
                    note="İşareti aktif gücü izler"
                  />
                  <Metric
                    label="Endüktif / kapasitif"
                    value={
                      energy
                        ? `${formatNumber(energy.inductive_kvarh, 3)} / ${formatNumber(energy.capacitive_kvarh, 3)}`
                        : undefined
                    }
                    unit="kVArh"
                  />
                  <Metric
                    label="Çalıştırma rölesi"
                    value={runRelayState ? formatRelayState(runRelayState) : undefined}
                    note={
                      measurement?.relay_command !== undefined
                        ? `Komut: ${measurement.relay_command} (1: enerji ver, 0: kes)`
                        : undefined
                    }
                  />
                </div>
              </section>

              <div className="stacked-col">
                <section id="battery-section" className="panel" aria-labelledby="battery-title">
                  <p className="eyebrow">Batarya Yönetimi</p>
                  <h2 id="battery-title">Depolama durumu</h2>
                  <div className="metrics compact">
                    <Metric
                      label="Doluluk (SOC)"
                      value={socPercent !== undefined ? socPercent.toFixed(1) : undefined}
                      unit="%"
                    />
                    <Metric
                      label="Çalışma modu"
                      value={formatBatteryMode(measurement?.battery_mode)}
                    />
                    <Metric
                      label="Batarya gücü"
                      value={formatNumber(measurement?.battery_power_w)}
                      unit="W"
                      note="+ deşarj, − şarj"
                    />
                  </div>
                </section>

                <section className="panel" aria-labelledby="billing-title">
                  <div className="section-heading">
                    <div>
                      <p className="eyebrow">Faturalandırma</p>
                      <h2 id="billing-title">Sabitlenmiş tarife snapshot’ı</h2>
                    </div>
                    {tariff?.demonstration ? (
                      <span className="chip warning">Demonstrasyon fiyatı</span>
                    ) : null}
                  </div>
                  <div className="metrics compact">
                    <Metric
                      label="T1 / T2 / T3 fiyatı"
                      value={
                        tariff?.pricesMicroliraPerKWh
                          ? `${formatNumber((tariff.pricesMicroliraPerKWh.t1 ?? 0) / 1_000_000, 2)} / ${formatNumber((tariff.pricesMicroliraPerKWh.t2 ?? 0) / 1_000_000, 2)} / ${formatNumber((tariff.pricesMicroliraPerKWh.t3 ?? 0) / 1_000_000, 2)}`
                          : undefined
                      }
                      unit="TL/kWh"
                    />
                    <Metric
                      label="Dağıtım bedeli"
                      value={
                        tariff?.pricesMicroliraPerKWh?.distribution === undefined
                          ? undefined
                          : formatNumber(tariff.pricesMicroliraPerKWh.distribution / 1_000_000, 2)
                      }
                      unit="TL/kWh"
                    />
                    <Metric
                      label="Fiyatlanmayan ihracat"
                      value={dashboard?.billing?.excluded_net_export_wh}
                      unit="Wh"
                      note="Otomatik indirim uygulanmaz"
                    />
                  </div>
                </section>
              </div>
            </div>

            <section id="events-section" className="panel events" aria-labelledby="events-title">
              <div className="section-heading">
                <div>
                  <p className="eyebrow">Olay Geçmişi</p>
                  <h2 id="events-title">Koruma ve şebeke olayları</h2>
                </div>
                <div className="events-controls">
                  <label className="inline-select">
                    Sayfa boyutu
                    <select
                      value={eventPageSize}
                      onChange={(event) => {
                        setEventPageSize(Number(event.target.value) as PageSize);
                        setEventPage(1);
                      }}
                    >
                      <option value={10}>10 olay</option>
                      <option value={20}>20 olay</option>
                      <option value={50}>50 olay</option>
                    </select>
                  </label>
                </div>
              </div>

              {pagedEvents.totalItems ? (
                <>
                  <ul className="events-list">
                    {pagedEvents.items.map((event, index) => (
                      <li key={event.id ?? `${event.occurred_at}-${index}`}>
                        <time className="tabular">
                          {formatRunTimestamp(
                            event.occurred_at ?? event.exported_at,
                            activeRunMeta?.timezone ?? "+03:00",
                          ) ??
                            event.occurred_at ??
                            event.exported_at}
                        </time>
                        <strong className="event-code">
                          {event.event_code !== undefined
                            ? `Kod ${event.event_code}`
                            : (event.severity ?? "Bilgi")}
                        </strong>
                        <span>
                          {event.event_name ?? event.message ?? "Açıklama yok"}
                          {event.rejection_reason ? ` — ${event.rejection_reason}` : ""}
                        </span>
                      </li>
                    ))}
                  </ul>

                  <div className="pagination-bar" aria-label="Olay sayfalama kontrolleri">
                    <span className="pagination-info tabular">
                      Sayfa {pagedEvents.page} / {pagedEvents.totalPages} · Toplam{" "}
                      {pagedEvents.totalItems} olay ({pagedEvents.startItem}–{pagedEvents.endItem}{" "}
                      gösteriliyor)
                    </span>
                    <div className="pagination-buttons">
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={pagedEvents.page <= 1}
                        onClick={() => setEventPage((prev) => Math.max(1, prev - 1))}
                      >
                        Önceki
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={pagedEvents.page >= pagedEvents.totalPages}
                        onClick={() =>
                          setEventPage((prev) => Math.min(pagedEvents.totalPages, prev + 1))
                        }
                      >
                        Sonraki
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <div className="empty-inline">
                  Seçilen simülasyon çalıştırmasında kaydedilmiş koruma veya şebeke olayı
                  bulunmuyor.
                </div>
              )}
            </section>
          </>
        )}
      </main>
    </div>
  );
}
