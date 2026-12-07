import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  buildScenarioOptions,
  formatApiErrorMessage,
  formatCalendarDay,
  formatRunPrimaryTime,
  formatRunTimestamp,
  paginateEvents,
  resolveSelectedScenarioRunId,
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

interface ActiveRunData {
  runId: string;
  dashboard: DashboardResponse;
  series: SeriesPoint[];
}

function formatNumber(value: number | undefined | null, digits = 2): string | undefined {
  if (value === undefined || value === null || !Number.isFinite(value)) return undefined;
  return new Intl.NumberFormat("tr-TR", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
}

function formatMoney(microlira: number | undefined): string | undefined {
  return microlira === undefined
    ? undefined
    : new Intl.NumberFormat("tr-TR", { style: "currency", currency: "TRY" }).format(
        microlira / 1_000_000,
      );
}

function formatBatteryMode(mode: number | undefined): {
  label: string;
  tone: "brand" | "success" | "neutral";
} {
  if (mode === 1) return { label: "Şarj Oluyor", tone: "brand" };
  if (mode === 2) return { label: "Deşarj (Evi Besliyor)", tone: "success" };
  if (mode === 0) return { label: "Beklemede", tone: "neutral" };
  return { label: "Bilgi Yok", tone: "neutral" };
}

function formatRelayState(state: string | undefined): string {
  if (state === "energized") return "Enerjili";
  if (state === "deenergized") return "Kesik";
  return state ?? "Bilinmiyor";
}

function formatGridState(state: string | undefined): string {
  if (state === "available") return "Şebeke Var";
  if (state === "unavailable" || state === "outage") return "Kesinti";
  return state ?? "Bilinmiyor";
}

function formatMinuteOfDay(minute: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.trunc(minute)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, "0");
  const mm = String(clamped % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function eventSeverityTone(code: number | undefined): "danger" | "warning" | "success" | "neutral" {
  if (code === 20 || code === 40) return "danger";
  if (code === 10 || code === 31 || code === 42) return "warning";
  if (code === 11 || code === 30 || code === 41 || code === 43 || code === 51) return "success";
  return "neutral";
}

interface MetricCardProps {
  title: string;
  value: string | undefined;
  unit?: string | undefined;
  note?: string | undefined;
  statusStyle?: boolean | undefined;
}

function MetricCard({ title, value, unit, note, statusStyle }: MetricCardProps) {
  return (
    <article className="metric-card">
      <span className="metric-card-title">{title}</span>
      <p className={statusStyle ? "metric-card-value status-value" : "metric-card-value"}>
        {value ?? "—"}
        {value !== undefined && unit ? <span className="metric-unit">{unit}</span> : null}
      </p>
      {note ? <span className="metric-card-note">{note}</span> : null}
    </article>
  );
}

function PowerChart({
  points,
  day,
  showBatteryOverlay,
}: {
  points: SeriesPoint[];
  day?: string;
  showBatteryOverlay: boolean;
}) {
  const usable = points.filter((point) => point.active_power_w !== null);
  if (usable.length < 2) {
    return (
      <div className="empty-inline">
        Bu senaryoda grafik çizimi için yeterli geçerli ölçüm aralığı bulunmuyor.
      </div>
    );
  }

  const gridValues = usable.map((point) => point.active_power_w ?? 0);
  const hasBatteryData = usable.some((point) => point.battery_power_w !== null);
  const batteryValues =
    showBatteryOverlay && hasBatteryData ? usable.map((point) => point.battery_power_w ?? 0) : [];
  const combinedValues = [...gridValues, ...batteryValues];
  const minVal = Math.min(0, ...combinedValues);
  const maxVal = Math.max(100, ...combinedValues);
  const range = maxVal - minVal || 1;

  const padLeft = 58;
  const padRight = 16;
  const padTop = 18;
  const padBottom = 28;
  const width = 1000;
  const height = 264;
  const plotWidth = width - padLeft - padRight;
  const plotHeight = height - padTop - padBottom;

  const toX = (minute: number) => padLeft + (minute / 1439) * plotWidth;
  const toY = (val: number) => padTop + plotHeight - ((val - minVal) / range) * plotHeight;

  const gridCoords = usable
    .map((point) => `${toX(point.minute).toFixed(2)},${toY(point.active_power_w ?? 0).toFixed(2)}`)
    .join(" ");

  const batteryCoords =
    showBatteryOverlay && hasBatteryData
      ? usable
          .filter((point) => point.battery_power_w !== null)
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
  const firstPoint = usable[0];
  const lastPoint = usable.at(-1);

  return (
    <div className="chart-wrap">
      <div className="chart-stats">
        <span>
          Tepe şebeke gücü: <strong>{formatNumber(peakPower, 0)} W</strong>
        </span>
        <span>
          Ortalama: <strong>{formatNumber(avgPower, 0)} W</strong>
        </span>
        <span>
          En düşük: <strong>{formatNumber(minPower, 0)} W</strong>
        </span>
        {day && firstPoint && lastPoint ? (
          <span>
            Simülasyon aralığı:{" "}
            <strong>
              {formatCalendarDay(day)} · {formatMinuteOfDay(firstPoint.minute)}–
              {formatMinuteOfDay(lastPoint.minute)}
            </strong>
          </span>
        ) : null}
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
          {formatNumber(maxVal, 0)} W
        </text>
        <text x={padLeft - 8} y={toY(midVal) + 4} textAnchor="end" className="axis-text">
          {formatNumber(midVal, 0)} W
        </text>
        <text x={padLeft - 8} y={zeroY + 4} textAnchor="end" className="axis-text">
          0 W
        </text>
        {minVal < 0 ? (
          <text x={padLeft - 8} y={padTop + plotHeight + 4} textAnchor="end" className="axis-text">
            {formatNumber(minVal, 0)} W
          </text>
        ) : null}

        <polyline points={gridCoords} className="power-line" />
        {batteryCoords ? <polyline points={batteryCoords} className="battery-line" /> : null}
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
          {batteryCoords ? (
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

function isAbortError(caught: unknown): boolean {
  return caught instanceof DOMException && caught.name === "AbortError";
}

export function App() {
  const [token, setToken] = useState("");
  const [tokenDraft, setTokenDraft] = useState("");
  const [showTokenEditor, setShowTokenEditor] = useState(false);
  const [connected, setConnected] = useState(false);
  const [session, setSession] = useState<SessionInfo>();

  const [runs, setRuns] = useState<SimulationRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState("");
  const [activeRunData, setActiveRunData] = useState<ActiveRunData>();
  const [bucketMinutes, setBucketMinutes] = useState<15 | 60>(15);
  const [showBatteryOverlay, setShowBatteryOverlay] = useState(true);

  const [eventPage, setEventPage] = useState(1);
  const [eventPageSize, setEventPageSize] = useState<PageSize>(10);

  const [loading, setLoading] = useState(false);
  const [loadingRun, setLoadingRun] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>();
  const [error, setError] = useState<string>();

  const activeRunAbortRef = useRef<AbortController | null>(null);
  const loadSequenceRef = useRef(0);

  useEffect(() => {
    return () => {
      activeRunAbortRef.current?.abort();
    };
  }, []);

  const scenarioOptions = useMemo(() => buildScenarioOptions(runs), [runs]);
  const selectedScenarioOption = useMemo(
    () => scenarioOptions.find((option) => option.runId === selectedRunId),
    [scenarioOptions, selectedRunId],
  );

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
    } catch (caught) {
      if (isAbortError(caught)) throw caught;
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

  async function loadScenarioRun(
    runId: string,
    bearerToken = token,
    resolution: 15 | 60 = bucketMinutes,
    persistSelection = false,
  ) {
    activeRunAbortRef.current?.abort();
    const controller = new AbortController();
    activeRunAbortRef.current = controller;
    const seq = ++loadSequenceRef.current;

    setSelectedRunId(runId);
    setEventPage(1);
    setLoadingRun(true);
    setError(undefined);

    try {
      const [snapshot, timeline] = await Promise.all([
        requestJson<DashboardResponse>(
          `/api/v1/dashboard?runId=${encodeURIComponent(runId)}`,
          bearerToken,
          { signal: controller.signal },
        ),
        requestJson<{ measurements: SeriesPoint[] }>(
          `/api/v1/simulation-runs/${encodeURIComponent(runId)}/measurements?bucketMinutes=${resolution}`,
          bearerToken,
          { signal: controller.signal },
        ),
        persistSelection
          ? requestJson(
              `/api/v1/simulation-runs/${encodeURIComponent(runId)}/select`,
              bearerToken,
              { method: "POST", signal: controller.signal },
            )
          : Promise.resolve(undefined),
      ]);
      if (controller.signal.aborted || seq !== loadSequenceRef.current) return;

      setActiveRunData({
        runId,
        dashboard: snapshot,
        series: timeline.measurements,
      });
      if (persistSelection) {
        setRuns((previous) =>
          previous.map((item) => ({ ...item, active: item.run_id === runId ? 1 : 0 })),
        );
      }
      setLoadingRun(false);
    } catch (caught) {
      if (isAbortError(caught) || controller.signal.aborted || seq !== loadSequenceRef.current) {
        return;
      }
      // Never retain stale data from another scenario under a failed selection
      setActiveRunData(undefined);
      setLoadingRun(false);
      setError(caught instanceof Error ? caught.message : "Senaryo verileri yüklenemedi.");
    }
  }

  async function refreshWorkspace(bearerToken = token, preferredRunId?: string) {
    const [sessionInfo, runsResponse] = await Promise.all([
      requestJson<SessionInfo>("/api/v1/session", bearerToken),
      requestJson<{ runs: SimulationRun[] }>("/api/v1/simulation-runs", bearerToken),
    ]);
    setSession(sessionInfo);
    setRuns(runsResponse.runs);
    setConnected(true);

    const options = buildScenarioOptions(runsResponse.runs);
    const targetRunId = resolveSelectedScenarioRunId(options, preferredRunId);
    if (targetRunId) {
      await loadScenarioRun(targetRunId, bearerToken, bucketMinutes, false);
    } else {
      activeRunAbortRef.current?.abort();
      loadSequenceRef.current += 1;
      setSelectedRunId("");
      setActiveRunData(undefined);
      setEventPage(1);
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
      await refreshWorkspace(candidate, selectedRunId || undefined);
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
    activeRunAbortRef.current?.abort();
    loadSequenceRef.current += 1;
    setToken("");
    setTokenDraft("");
    setConnected(false);
    setShowTokenEditor(false);
    setSession(undefined);
    setRuns([]);
    setSelectedRunId("");
    setActiveRunData(undefined);
    setEventPage(1);
    setLoadingRun(false);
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
      setStatusMessage("Senaryo verileri güncellendi.");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Veriler yenilenemedi.");
    } finally {
      setLoading(false);
    }
  }

  const isActiveDataSynced = Boolean(activeRunData && activeRunData.runId === selectedRunId);
  const currentDashboard = isActiveDataSynced ? activeRunData?.dashboard : undefined;
  const currentSeries = isActiveDataSynced ? (activeRunData?.series ?? []) : [];

  const currentRun = currentDashboard?.run;
  const activeRunMeta = useMemo(
    () =>
      (selectedRunId ? runs.find((run) => run.run_id === selectedRunId) : undefined) ?? currentRun,
    [runs, selectedRunId, currentRun],
  );
  const primaryTime = useMemo(
    () => (activeRunMeta ? formatRunPrimaryTime(activeRunMeta) : undefined),
    [activeRunMeta],
  );

  const pagedEvents = useMemo(
    () => paginateEvents(currentDashboard?.events ?? [], eventPage, eventPageSize),
    [currentDashboard?.events, eventPage, eventPageSize],
  );

  const measurement = currentDashboard?.measurement;
  const energy = currentDashboard?.energy;
  const meter = currentDashboard?.meter;
  const tariff = currentDashboard?.billing?.tariff;
  const bill = currentDashboard?.billing?.bill;
  const energyTotal = energy?.total_kwh ?? energy?.total_active_kwh;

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

  const batteryModeInfo = formatBatteryMode(measurement?.battery_mode);

  const viewState: "disconnected" | "loading" | "error" | "empty" | "loaded" = !connected
    ? loading
      ? "loading"
      : error
        ? "error"
        : "disconnected"
    : scenarioOptions.length === 0
      ? loading
        ? "loading"
        : "empty"
      : loadingRun && !isActiveDataSynced
        ? "loading"
        : isActiveDataSynced
          ? "loaded"
          : error
            ? "error"
            : "loading";

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <p className="brand-eyebrow">Akıllı Sayaç · Yerel HAN İzleme</p>
          <div className="brand-row">
            <h1>Enerji ve Simülasyon Konsolu</h1>
            {connected && activeRunMeta?.meter_id ? (
              <span className="meter-tag tabular">{activeRunMeta.meter_id}</span>
            ) : null}
          </div>
        </div>

        <div className="connection-bar" aria-label="API bağlantı durumu">
          <span
            className={`status-pill ${
              loading || loadingRun
                ? "loading"
                : connected
                  ? "connected"
                  : error
                    ? "error"
                    : "disconnected"
            }`}
          >
            <span className="status-dot" aria-hidden="true" />
            {loading || loadingRun
              ? "Yükleniyor…"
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
                disabled={loading}
              >
                Yenile
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setShowTokenEditor((prev) => !prev);
                  setTokenDraft("");
                }}
              >
                {showTokenEditor ? "İptal" : "Belirteci değiştir"}
              </button>
              <button
                type="button"
                className="btn-danger-outline"
                onClick={handleDisconnect}
                disabled={loading}
              >
                Bağlantıyı kes
              </button>
            </div>
          ) : null}
        </div>
      </header>

      <main>
        {(!connected || showTokenEditor) && (
          <section className="card auth-card" aria-labelledby="auth-title">
            <div className="auth-copy">
              <h2 id="auth-title">
                {connected ? "Yerel erişim belirtecini güncelle" : "Yerel API oturumu açın"}
              </h2>
              <p>
                {connected
                  ? "Oturumu farklı bir belirteçle güncellemek için geçerli token değerini girin. Mevcut belirteç ekranda gösterilmez."
                  : "Kayıtlı test senaryolarını ve sayaç ölçümlerini görüntülemek için .env dosyasındaki yerel erişim belirtecini girin."}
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
          <section className="card state-card" aria-label="Bağlantı bekleniyor">
            <h2>HAN ekranı bağlantı bekliyor</h2>
            <p>
              Sayaç ölçümleri ve test senaryosu sonuçları yalnızca kimlik doğrulaması yapılmış yerel
              oturumda yüklenir. Yukarıdaki alana yerel erişim belirtecinizi girerek
              bağlanabilirsiniz.
            </p>
          </section>
        )}

        {connected && scenarioOptions.length > 0 && (
          <section className="card scenario-bar" aria-labelledby="scenario-selector-title">
            <div className="scenario-bar-copy">
              <span className="eyebrow-label">Test senaryosu</span>
              <h2 id="scenario-selector-title">Görüntülenen senaryoyu seçin</h2>
              {selectedScenarioOption ? (
                <p className="scenario-source-note">
                  Veri kaynağı: <strong>{selectedScenarioOption.sourceLabel}</strong>
                </p>
              ) : null}
            </div>

            <div className="scenario-control-area">
              {scenarioOptions.length === 2 ? (
                <div className="segmented-control" role="tablist" aria-label="Test senaryosu">
                  {scenarioOptions.map((option) => {
                    const active = option.runId === selectedRunId;
                    return (
                      <button
                        key={option.runId}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className={active ? "segment-btn active" : "segment-btn"}
                        onClick={() =>
                          void loadScenarioRun(option.runId, token, bucketMinutes, true)
                        }
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              ) : scenarioOptions.length > 2 ? (
                <label className="scenario-select-label">
                  Test senaryosu
                  <select
                    value={selectedRunId}
                    onChange={(event) =>
                      void loadScenarioRun(event.target.value, token, bucketMinutes, true)
                    }
                  >
                    {scenarioOptions.map((option) => (
                      <option key={option.runId} value={option.runId}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <div className="single-scenario-info">
                  <span className="status-chip brand">{scenarioOptions[0]?.label}</span>
                  <span className="single-scenario-hint">
                    Sistemde şu anda yalnızca 1 test senaryosu kayıtlı; ikinci senaryo verisi henüz
                    yüklenmemiş.
                  </span>
                </div>
              )}
            </div>
          </section>
        )}

        {viewState === "loading" && (
          <section className="card state-card" aria-live="polite">
            <p>Seçilen test senaryosunun ölçümleri ve olay kayıtları yükleniyor…</p>
          </section>
        )}

        {connected && viewState === "empty" && (
          <section className="card state-card" aria-label="Simülasyon verisi bulunamadı">
            <span className="status-chip warning">Veri yok (0 senaryo)</span>
            <h2>Sistemde henüz yüklü test senaryosu bulunmuyor</h2>
            <p>
              Yerel SQLite veritabanında görüntülenebilecek geçerli bir simülasyon çalıştırması
              kayıtlı değil.
            </p>
          </section>
        )}

        {connected && viewState === "loaded" && activeRunMeta && primaryTime && (
          <>
            <section className="card run-overview" aria-labelledby="active-run-heading">
              <div className="run-overview-title">
                <span className="eyebrow-label">Aktif Senaryo</span>
                <h2 id="active-run-heading">
                  {selectedScenarioOption?.label ??
                    activeRunMeta.scenario_label ??
                    "Seçili Test Senaryosu"}
                </h2>
              </div>

              <div className="run-facts-grid">
                <div className="run-fact">
                  <span className="run-fact-label">Çalıştırma zamanı</span>
                  <strong className="run-fact-value tabular">
                    {primaryTime.label}
                    {primaryTime.hasExactTime ? ` (${primaryTime.timezoneLabel})` : ""}
                  </strong>
                </div>
                <div className="run-fact">
                  <span className="run-fact-label">Kapsam (Ölçüm / Olay)</span>
                  <strong className="run-fact-value tabular">
                    {activeRunMeta.measurement_count.toLocaleString("tr-TR")} ölçüm ·{" "}
                    {activeRunMeta.event_count.toLocaleString("tr-TR")} olay
                  </strong>
                </div>
                <div className="run-fact">
                  <span className="run-fact-label">Son ölçüm zamanı</span>
                  <strong className="run-fact-value tabular">
                    {lastMeasurementFormatted ?? "—"}
                  </strong>
                </div>
              </div>
            </section>

            <section
              id="electric-section"
              className="section-block"
              aria-labelledby="electric-title"
            >
              <div className="section-header-bar">
                <div>
                  <h2 id="electric-title">Elektriksel ölçümler</h2>
                  <p className="section-subtitle">
                    Seçilen senaryonun son dakika metrologi okumaları ve enerji toplamları
                  </p>
                </div>
                <span
                  className={
                    measurement?.valid === 1
                      ? "status-chip success"
                      : measurement?.valid === 0
                        ? "status-chip warning"
                        : "status-chip"
                  }
                >
                  {measurement?.valid === 1
                    ? "Ölçüm geçerli"
                    : measurement?.valid === 0
                      ? "Ölçüm geçersiz"
                      : "Kalite bayrağı yok"}
                </span>
              </div>

              <div className="measurements-grid">
                <MetricCard
                  title="Gerilim"
                  value={formatNumber(measurement?.voltage_rms_v)}
                  unit="V RMS"
                />
                <MetricCard
                  title="Akım"
                  value={formatNumber(measurement?.current_rms_a)}
                  unit="A RMS"
                />
                <MetricCard
                  title="Aktif güç"
                  value={formatNumber(measurement?.active_power_w)}
                  unit="W"
                  note="Şebekeden net çekilen"
                />
                <MetricCard
                  title="Reaktif güç"
                  value={formatNumber(measurement?.reactive_power_var)}
                  unit="var"
                  note={
                    energy
                      ? `End: ${formatNumber(energy.inductive_kvarh, 3)} / Kap: ${formatNumber(energy.capacitive_kvarh, 3)} kVArh`
                      : undefined
                  }
                />
                <MetricCard
                  title="Görünür güç"
                  value={formatNumber(measurement?.apparent_power_va)}
                  unit="VA"
                />
                <MetricCard
                  title="Güç faktörü (cosφ)"
                  value={formatNumber(measurement?.cos_phi, 3)}
                  note="İşareti aktif gücü izler"
                />
                <MetricCard
                  title="Toplam net enerji"
                  value={formatNumber(energyTotal, 2)}
                  unit="kWh"
                  note={
                    energy
                      ? `T1 ${formatNumber(energy.t1_kwh, 2)} · T2 ${formatNumber(energy.t2_kwh, 2)} · T3 ${formatNumber(energy.t3_kwh, 2)} kWh`
                      : undefined
                  }
                />
                <MetricCard
                  title="Röle ve şebeke"
                  value={
                    runRelayState
                      ? formatRelayState(runRelayState)
                      : formatRelayState(meter?.relay_state)
                  }
                  statusStyle
                  note={`Şebeke: ${formatGridState(meter?.grid_state)} · Aşırı güç: ${
                    meter?.overload_active ? "Aktif" : "Yok"
                  }`}
                />
              </div>
            </section>

            <section id="power-section" className="card" aria-labelledby="consumption-title">
              <div className="section-header-bar">
                <div>
                  <h2 id="consumption-title">Şebekeden net aktif güç ve tüketim profili</h2>
                  <p className="section-subtitle">
                    Seçili senaryonun net şebeke gücü ve batarya güç eğrisi
                  </p>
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
                        if (selectedRunId) {
                          void loadScenarioRun(selectedRunId, token, value, false);
                        }
                      }}
                    >
                      <option value={15}>15 dakika</option>
                      <option value={60}>Saatlik</option>
                    </select>
                  </label>
                </div>
              </div>
              <PowerChart
                key={activeRunData?.runId ?? "empty"}
                points={currentSeries}
                day={activeRunMeta.day}
                showBatteryOverlay={showBatteryOverlay}
              />
            </section>

            <div className="two-col-equal">
              <section id="battery-section" className="card" aria-labelledby="battery-title">
                <div className="section-header-bar">
                  <div>
                    <h2 id="battery-title">Batarya yönetimi</h2>
                    <p className="section-subtitle">Depolama doluluğu ve anlık çalışma modu</p>
                  </div>
                  <span className={`status-chip ${batteryModeInfo.tone}`}>
                    {batteryModeInfo.label}
                  </span>
                </div>

                <div>
                  <div className="battery-hero">
                    <div>
                      <span className="hero-stat-label">Doluluk oranı (SOC)</span>
                      <p className="hero-stat-value">
                        {socPercent !== undefined ? formatNumber(socPercent, 1) : "—"}
                        {socPercent !== undefined ? (
                          <span className="hero-stat-unit">%</span>
                        ) : null}
                      </p>
                    </div>
                  </div>
                  <progress
                    className="soc-progress"
                    value={socPercent ?? 0}
                    max={100}
                    aria-label="Batarya doluluk oranı"
                  />
                </div>

                <div className="sub-details-grid">
                  <div className="sub-detail-item">
                    <span className="sub-detail-label">Batarya gücü</span>
                    <strong className="sub-detail-value">
                      {measurement?.battery_power_w !== undefined
                        ? `${formatNumber(measurement.battery_power_w, 2)} W`
                        : "—"}
                    </strong>
                    <span className="sub-detail-note">+ deşarj, − şarj</span>
                  </div>
                  <div className="sub-detail-item">
                    <span className="sub-detail-label">Röle komutu</span>
                    <strong className="sub-detail-value">
                      {measurement?.relay_command === 1
                        ? "1 (Enerji ver)"
                        : measurement?.relay_command === 0
                          ? "0 (Kes)"
                          : "—"}
                    </strong>
                    <span className="sub-detail-note">Model kontrol sinyali</span>
                  </div>
                </div>
              </section>

              <section className="card" aria-labelledby="billing-title">
                <div className="section-header-bar">
                  <div>
                    <h2 id="billing-title">Faturalandırma</h2>
                    <p className="section-subtitle">
                      {tariff?.name ?? "Sabitlenmiş tarife snapshot’ı"}
                    </p>
                  </div>
                  {tariff?.demonstration ? (
                    <span className="status-chip warning">Demonstrasyon fiyatı</span>
                  ) : null}
                </div>

                <div>
                  <span className="hero-stat-label">Hesaplanan toplam bedel</span>
                  <p className="hero-stat-value">{formatMoney(bill?.totalMicrolira) ?? "—"}</p>
                </div>

                <div className="sub-details-grid">
                  <div className="sub-detail-item">
                    <span className="sub-detail-label">Toplam net enerji</span>
                    <strong className="sub-detail-value">
                      {energyTotal !== undefined ? `${formatNumber(energyTotal, 2)} kWh` : "—"}
                    </strong>
                    <span className="sub-detail-note">
                      T1 {formatNumber(energy?.t1_kwh, 2) ?? "—"} · T2{" "}
                      {formatNumber(energy?.t2_kwh, 2) ?? "—"} · T3{" "}
                      {formatNumber(energy?.t3_kwh, 2) ?? "—"} kWh
                    </span>
                  </div>
                  <div className="sub-detail-item">
                    <span className="sub-detail-label">Tarife (T1 / T2 / T3)</span>
                    <strong className="sub-detail-value">
                      {tariff?.pricesMicroliraPerKWh
                        ? `${formatNumber((tariff.pricesMicroliraPerKWh.t1 ?? 0) / 1_000_000, 2)} / ${formatNumber((tariff.pricesMicroliraPerKWh.t2 ?? 0) / 1_000_000, 2)} / ${formatNumber((tariff.pricesMicroliraPerKWh.t3 ?? 0) / 1_000_000, 2)} TL/kWh`
                        : "—"}
                    </strong>
                    <span className="sub-detail-note">
                      Dağıtım:{" "}
                      {tariff?.pricesMicroliraPerKWh?.distribution !== undefined
                        ? `${formatNumber(tariff.pricesMicroliraPerKWh.distribution / 1_000_000, 2)} TL/kWh`
                        : "—"}{" "}
                      · İhracat: {currentDashboard?.billing?.excluded_net_export_wh ?? 0} Wh
                    </span>
                  </div>
                </div>
              </section>
            </div>

            <section
              key={activeRunData?.runId ?? "events"}
              id="events-section"
              className="card"
              aria-labelledby="events-title"
            >
              <div className="section-header-bar">
                <div>
                  <h2 id="events-title">Şebeke olayları</h2>
                  <p className="section-subtitle">Koruma, kesinti ve yeniden bağlantı kayıtları</p>
                </div>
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

              {pagedEvents.totalItems ? (
                <>
                  <div className="events-table-wrap">
                    <table className="events-table">
                      <thead>
                        <tr>
                          <th scope="col">Zaman</th>
                          <th scope="col">Kod</th>
                          <th scope="col">Olay ve açıklama</th>
                        </tr>
                      </thead>
                      <tbody>
                        {pagedEvents.items.map((event, index) => (
                          <tr key={event.id ?? `${event.occurred_at}-${index}`}>
                            <td className="events-time-cell tabular">
                              {formatRunTimestamp(
                                event.occurred_at ?? event.exported_at,
                                activeRunMeta?.timezone ?? "+03:00",
                              ) ??
                                event.occurred_at ??
                                event.exported_at}
                            </td>
                            <td>
                              <span
                                className={`status-chip ${eventSeverityTone(event.event_code)}`}
                              >
                                {event.event_code !== undefined
                                  ? `Kod ${event.event_code}`
                                  : (event.severity ?? "Bilgi")}
                              </span>
                            </td>
                            <td>
                              {event.event_name ?? event.message ?? "Açıklama yok"}
                              {event.rejection_reason ? ` — ${event.rejection_reason}` : ""}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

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
                <div className="empty-inline">Bu senaryoda kayıtlı şebeke olayı bulunmuyor.</div>
              )}
            </section>
          </>
        )}
      </main>
    </div>
  );
}
