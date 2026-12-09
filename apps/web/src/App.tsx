import {
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type MouseEvent,
} from "react";
import {
  createHanSessionController,
  DEFAULT_SCENARIOS,
  type HanSessionController,
  type SeriesPoint,
  type SyntheticScenarioOption,
} from "./session-controller";
import {
  buildContinuousTariffSegments,
  buildTariffChartSeries,
  computeBatterySocSummary,
  formatCalendarDay,
  formatRunPrimaryTime,
  formatRunTimestamp,
  paginateEvents,
  TARIFF_AXIS_TICKS,
  TARIFF_BANDS,
  TARIFF_BOUNDARIES,
  tariffPeriodLabel,
  type BatterySocSummary,
  type PageSize,
  type SocPeriodStats,
} from "./simulation-utils";
import { TariffManagementPanel } from "./TariffManagementPanel";
import { formatMicroliraAsTlPerKwh } from "./tariff-utils";

export { DEFAULT_SCENARIOS, type SyntheticScenarioOption };

function formatNumber(value: number | undefined | null, digits = 2): string | undefined {
  if (value === undefined || value === null || !Number.isFinite(value)) return undefined;
  return new Intl.NumberFormat("tr-TR", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
}

export function formatTurkishPercent(value: number | undefined | null, digits = 1): string {
  const formatted = formatNumber(value, digits);
  return formatted !== undefined ? `%${formatted}` : "—";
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

export function PowerChart({
  points,
  day,
  showBatteryOverlay,
  bucketMinutes,
}: {
  points: SeriesPoint[];
  day?: string;
  showBatteryOverlay: boolean;
  bucketMinutes?: 1 | 15 | 60 | undefined;
}) {
  const [hoveredMinute, setHoveredMinute] = useState<number | null>(null);

  const tariffSeries = useMemo(() => buildTariffChartSeries(points), [points]);
  const usable = useMemo(
    () =>
      tariffSeries.filter(
        (point) => point.active_power_w !== null && Number.isFinite(point.active_power_w),
      ),
    [tariffSeries],
  );
  const continuousSegments = useMemo(
    () => buildContinuousTariffSegments(tariffSeries, { bucketMinutes }),
    [tariffSeries, bucketMinutes],
  );

  if (usable.length < 2) {
    return (
      <div className="empty-inline">
        Grafik çizimi için yeterli geçerli ölçüm aralığı bulunmuyor.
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
  const padRight = 20;
  const padTop = 24;
  const padBottom = 34;
  const width = 1000;
  const height = 278;
  const plotWidth = width - padLeft - padRight;
  const plotHeight = height - padTop - padBottom;

  const toX = (minute: number) =>
    padLeft + (Math.max(0, Math.min(1440, minute)) / 1440) * plotWidth;
  const toY = (val: number) => padTop + plotHeight - ((val - minVal) / range) * plotHeight;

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

  const hoveredPoint =
    hoveredMinute !== null ? usable.find((point) => point.minute === hoveredMinute) : undefined;

  function updateHoveredFromPointer(event: MouseEvent<SVGRectElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (bounds.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
    const approxMinute = ratio * 1440;
    let nearest = usable[0];
    let bestDistance = Infinity;
    for (const candidate of usable) {
      const distance = Math.abs(candidate.minute - approxMinute);
      if (distance < bestDistance) {
        bestDistance = distance;
        nearest = candidate;
      }
    }
    if (nearest) setHoveredMinute(nearest.minute);
  }

  const tooltipWidth = 216;
  const tooltipHeight = showBatteryOverlay && hoveredPoint?.battery_power_w !== null ? 64 : 48;
  const hoveredX = hoveredPoint ? toX(hoveredPoint.minute) : 0;
  const hoveredY = hoveredPoint ? toY(hoveredPoint.active_power_w ?? 0) : 0;
  const tipX =
    hoveredX + tooltipWidth + 14 > width - padRight
      ? Math.max(padLeft + 4, hoveredX - tooltipWidth - 12)
      : hoveredX + 12;
  const tipY = Math.max(
    padTop + 6,
    Math.min(padTop + plotHeight - tooltipHeight - 6, hoveredY - 24),
  );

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
        aria-label="Seçilen günün Gece, Gündüz ve Puant tarife dilimlerine göre şebekeden net aktif güç grafiği"
      >
        {/* Layer 1: Background Time-of-Use Tariff Bands (Gece 00-06, Gündüz 06-17, Puant 17-22, Gece 22-24) */}
        {TARIFF_BANDS.map((band) => {
          const x = toX(band.startMinute);
          const bandWidth = toX(band.endMinute) - x;
          const centerX = x + bandWidth / 2;
          return (
            <g key={band.id}>
              <rect
                x={x}
                y={padTop}
                width={bandWidth}
                height={plotHeight}
                className={`tariff-band band-${band.period}`}
              />
              <text x={centerX} y={padTop + 14} textAnchor="middle" className="band-label">
                {band.label}
              </text>
            </g>
          );
        })}

        {/* Layer 2: Horizontal Reference Grid & Axes */}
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

        {/* Y-Axis Labels */}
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

        {/* X-Axis Tariff Boundary Labels (00:00 — 06:00 — 17:00 — 22:00 — 24:00) */}
        {TARIFF_AXIS_TICKS.map((tick) => (
          <g key={tick.minute}>
            <line
              x1={toX(tick.minute)}
              y1={padTop + plotHeight}
              x2={toX(tick.minute)}
              y2={padTop + plotHeight + 4}
              className="axis"
            />
            <text
              x={toX(tick.minute)}
              y={padTop + plotHeight + 19}
              textAnchor={tick.minute === 0 ? "start" : tick.minute === 1440 ? "end" : "middle"}
              className="axis-text"
            >
              {tick.label}
            </text>
          </g>
        ))}

        {/* Layer 3: Thin Vertical Tariff Boundary Dividers at 06:00, 17:00, 22:00 */}
        {TARIFF_BOUNDARIES.map((boundaryMinute) => (
          <line
            key={boundaryMinute}
            x1={toX(boundaryMinute)}
            y1={padTop}
            x2={toX(boundaryMinute)}
            y2={padTop + plotHeight}
            className="tariff-boundary"
          />
        ))}

        {/* Layer 4: Continuous Tariff-Colored Power Segments (Gece / Gündüz / Puant) */}
        {continuousSegments.map((segment, segIdx) => {
          if (segment.points.length >= 2) {
            const coords = segment.points
              .map((pt) => `${toX(pt.minute).toFixed(2)},${toY(pt.value).toFixed(2)}`)
              .join(" ");
            return (
              <polyline
                key={`${segment.period}-${segIdx}`}
                points={coords}
                className={`power-line-${segment.period}`}
              />
            );
          }
          const single = segment.points[0];
          return single ? (
            <circle
              key={`${segment.period}-${segIdx}`}
              cx={toX(single.minute)}
              cy={toY(single.value)}
              r="3.5"
              className={`power-dot-${segment.period}`}
            />
          ) : null;
        })}

        {batteryCoords ? <polyline points={batteryCoords} className="battery-line" /> : null}

        {/* Layer 5: Measurement Markers & Pointer Interaction Layer */}
        {invalid.map((point) => (
          <circle
            key={point.minute}
            cx={toX(point.minute)}
            cy={padTop + plotHeight + 10}
            r="4"
            className="invalid-point"
          />
        ))}

        <rect
          x={padLeft}
          y={padTop}
          width={plotWidth}
          height={plotHeight}
          className="chart-hit-area"
          onMouseMove={updateHoveredFromPointer}
          onClick={updateHoveredFromPointer}
          onMouseLeave={() => setHoveredMinute(null)}
        />

        {/* Layer 6: Interactive Crosshair & Floating Tooltip */}
        {hoveredPoint ? (
          <g className="chart-tooltip-layer">
            <line
              x1={hoveredX}
              y1={padTop}
              x2={hoveredX}
              y2={padTop + plotHeight}
              className="tooltip-crosshair"
            />
            <circle
              cx={hoveredX}
              cy={hoveredY}
              r="5"
              className={`tooltip-point-${hoveredPoint.period}`}
            />
            <g transform={`translate(${tipX.toFixed(1)}, ${tipY.toFixed(1)})`}>
              <rect
                x="0"
                y="0"
                width={tooltipWidth}
                height={tooltipHeight}
                rx="6"
                className="tooltip-box"
              />
              <text x="10" y="18" className="tooltip-title">
                Saat {formatMinuteOfDay(hoveredPoint.minute)} ·{" "}
                {tariffPeriodLabel(hoveredPoint.period)}
              </text>
              <text x="10" y="36" className="tooltip-value">
                Şebeke gücü: {formatNumber(hoveredPoint.active_power_w, 2)} W
              </text>
              {showBatteryOverlay && hoveredPoint.battery_power_w !== null ? (
                <text x="10" y="53" className="tooltip-sub">
                  Batarya: {formatNumber(hoveredPoint.battery_power_w, 2)} W
                </text>
              ) : null}
            </g>
          </g>
        ) : null}
      </svg>

      <div className="chart-footer">
        <div className="chart-legend" aria-label="Tarife dilimleri ve grafik açıklaması">
          <span className="legend-item">
            <span className="legend-swatch gece" aria-hidden="true" /> Gece (00:00–06:00,
            22:00–24:00)
          </span>
          <span className="legend-item">
            <span className="legend-swatch gunduz" aria-hidden="true" /> Gündüz (06:00–17:00)
          </span>
          <span className="legend-item">
            <span className="legend-swatch puant" aria-hidden="true" /> Puant (17:00–22:00)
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
        {hoveredPoint ? (
          <p className="chart-hover-readout tabular" role="status">
            <strong>Seçili nokta:</strong> {formatMinuteOfDay(hoveredPoint.minute)} ·{" "}
            {formatNumber(hoveredPoint.active_power_w, 2)} W · Tarife:{" "}
            <strong>{tariffPeriodLabel(hoveredPoint.period)}</strong>
          </p>
        ) : null}
      </div>
    </div>
  );
}

const BATTERY_TARIFF_DISPLAY: ReadonlyArray<{
  key: "gece" | "gunduz" | "puant";
  label: string;
  windowLabel: string;
}> = [
  { key: "gece", label: "Gece", windowLabel: "22:00–06:00" },
  { key: "gunduz", label: "Gündüz", windowLabel: "06:00–17:00" },
  { key: "puant", label: "Puant", windowLabel: "17:00–22:00" },
] as const;

export function BatteryManagementCard({
  socSummary,
  instantSocPercent,
  batteryPowerW,
  batteryMode,
  relayCommand,
}: {
  socSummary: BatterySocSummary | undefined;
  instantSocPercent: number | undefined;
  batteryPowerW: number | undefined;
  batteryMode: number | undefined;
  relayCommand: 0 | 1 | undefined;
}) {
  const batteryModeInfo = formatBatteryMode(batteryMode);
  const dailyAvg = socSummary?.daily.averagePercent;
  const dailyProgress =
    dailyAvg !== null && dailyAvg !== undefined && Number.isFinite(dailyAvg)
      ? Math.max(0, Math.min(100, dailyAvg))
      : 0;

  return (
    <section id="battery-section" className="card" aria-labelledby="battery-title">
      <div className="section-header-bar">
        <div>
          <h2 id="battery-title">Batarya yönetimi</h2>
          <p className="section-subtitle">
            Günlük ve tarife bazlı ortalama doluluk ile çalışma modu
          </p>
        </div>
        <span className={`status-chip ${batteryModeInfo.tone}`}>{batteryModeInfo.label}</span>
      </div>

      <div>
        <div className="battery-hero">
          <div>
            <span className="hero-stat-label">Günlük ortalama doluluk (00:00–24:00)</span>
            <p className="hero-stat-value tabular">{formatTurkishPercent(dailyAvg, 1)}</p>
            <span className="sub-detail-note">
              {socSummary?.isPartialDay
                ? `Kısmi veri (${socSummary.totalValidMinutes}/${socSummary.totalExpectedMinutes} dk)`
                : dailyAvg === null || dailyAvg === undefined
                  ? "Geçerli ölçüm bulunmuyor"
                  : "24 saat zaman ağırlıklı ortalama"}
            </span>
          </div>
          <div className="instant-soc-block">
            <span className="hero-stat-label">Anlık doluluk (son ölçüm)</span>
            <p className="instant-soc-value tabular">
              {formatTurkishPercent(instantSocPercent, 1)}
            </p>
          </div>
        </div>
        <progress
          className="soc-progress"
          value={dailyProgress}
          max={100}
          aria-label="Günlük ortalama batarya doluluk oranı"
        />
      </div>

      <div
        className="soc-tariff-grid"
        aria-label="Tarife dilimlerine göre ortalama batarya dolulukları"
      >
        {BATTERY_TARIFF_DISPLAY.map((item) => {
          const stats: SocPeriodStats | undefined = socSummary?.[item.key];
          const avg = stats?.averagePercent ?? null;
          const progressValue =
            avg !== null && Number.isFinite(avg) ? Math.max(0, Math.min(100, avg)) : 0;
          const isPartialPeriod =
            stats !== undefined &&
            stats.validMinutes > 0 &&
            stats.validMinutes < stats.expectedMinutes;

          return (
            <div key={item.key} className={`soc-tariff-item ${item.key}`}>
              <div className="soc-tariff-head">
                <span className="soc-tariff-title">
                  <span className={`soc-tariff-dot ${item.key}`} aria-hidden="true" />
                  {item.label}
                </span>
                <span className="soc-tariff-window tabular">{item.windowLabel}</span>
              </div>
              <p className="soc-tariff-value tabular">{formatTurkishPercent(avg, 1)}</p>
              <progress
                className={`soc-progress soc-tariff-progress ${item.key}`}
                value={progressValue}
                max={100}
                aria-label={`${item.label} ortalama doluluk oranı`}
              />
              {avg === null ? (
                <span className="soc-tariff-note">Veri yok</span>
              ) : isPartialPeriod && stats ? (
                <span className="soc-tariff-note tabular">
                  Kısmi ({stats.validMinutes}/{stats.expectedMinutes} dk)
                </span>
              ) : null}
            </div>
          );
        })}
      </div>

      <div className="sub-details-grid">
        <div className="sub-detail-item">
          <span className="sub-detail-label">Batarya gücü</span>
          <strong className="sub-detail-value">
            {batteryPowerW !== undefined ? `${formatNumber(batteryPowerW, 2)} W` : "—"}
          </strong>
          <span className="sub-detail-note">+ deşarj, − şarj</span>
        </div>
        <div className="sub-detail-item">
          <span className="sub-detail-label">Röle komutu</span>
          <strong className="sub-detail-value">
            {relayCommand === 1 ? "1 (Enerji ver)" : relayCommand === 0 ? "0 (Kes)" : "—"}
          </strong>
          <span className="sub-detail-note">Model kontrol sinyali</span>
        </div>
      </div>
    </section>
  );
}

export function App({ controller: providedController }: { controller?: HanSessionController }) {
  const [defaultController] = useState(() => providedController ?? createHanSessionController());
  const controller = providedController ?? defaultController;
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const {
    tokenDraft,
    showTokenEditor,
    connected,
    session,
    runs,
    selectedRunId,
    dashboard,
    series,
    bucketMinutes,
    showBatteryOverlay,
    scenarios,
    selectedScenario,
    creatingTest,
    eventPage,
    eventPageSize,
    loading,
    statusMessage,
    error,
    showTariffPanel,
  } = state;
  const isAdmin = session?.role === "admin";
  const isViewer = session?.role === "viewer";
  const sessionRole = session?.role;

  useEffect(() => {
    if (!connected || !sessionRole) return;
    return controller.startSessionPolling(2500);
  }, [connected, sessionRole, controller]);

  async function handleConnect(event: FormEvent) {
    event.preventDefault();
    await controller.connect();
  }

  function handleDisconnect() {
    controller.disconnect();
  }

  async function handleRefresh() {
    await controller.refresh();
  }

  async function handleRunSyntheticTest(event: FormEvent) {
    event.preventDefault();
    await controller.runSyntheticTest();
  }

  const currentRun = dashboard?.run;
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
    () => paginateEvents(dashboard?.events ?? [], eventPage, eventPageSize),
    [dashboard?.events, eventPage, eventPageSize],
  );

  const measurement = dashboard?.measurement;
  const energy = dashboard?.energy;
  const meter = dashboard?.meter;
  const tariff = dashboard?.billing?.tariff;
  const bill = dashboard?.billing?.bill;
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

  const instantSocPercent =
    measurement?.state_of_charge !== undefined &&
    Number.isFinite(measurement.state_of_charge) &&
    measurement.state_of_charge >= 0 &&
    measurement.state_of_charge <= 1
      ? measurement.state_of_charge * 100
      : undefined;

  const fallbackBatterySoc = useMemo(() => {
    if (dashboard?.batterySoc || series.length === 0) return undefined;
    return computeBatterySocSummary(
      series.map((point) => ({
        minute: point.minute,
        valid: point.valid_count > 0 && point.state_of_charge !== null,
        stateOfCharge: point.state_of_charge,
        durationMinutes: bucketMinutes,
      })),
      { unit: "fraction", defaultIntervalMinutes: bucketMinutes },
    );
  }, [dashboard?.batterySoc, series, bucketMinutes]);

  const effectiveBatterySoc = dashboard?.batterySoc ?? fallbackBatterySoc;

  const viewState: "disconnected" | "loading" | "error" | "empty" | "loaded" = !connected
    ? loading
      ? "loading"
      : error
        ? "error"
        : "disconnected"
    : loading && !currentRun && runs.length === 0
      ? "loading"
      : runs.length === 0 || !activeRunMeta
        ? "empty"
        : "loaded";

  const activeScenarioInfo = scenarios.find((item) => item.id === selectedScenario);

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

          {connected && isViewer ? <span className="status-chip">Salt okunur izleme</span> : null}

          {connected ? (
            <div className="connection-actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleRefresh()}
                disabled={loading || creatingTest}
              >
                Yenile
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => controller.toggleTokenEditor()}
              >
                {showTokenEditor ? "İptal" : "Belirteci değiştir"}
              </button>
              <button
                type="button"
                className="btn-danger-outline"
                onClick={handleDisconnect}
                disabled={loading || creatingTest}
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
                  : "Kayıtlı simülasyon verilerini ve sayaç ölçümlerini görüntülemek için .env dosyasındaki yerel erişim belirtecini girin."}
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
                  onChange={(event) => controller.setTokenDraft(event.target.value)}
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
              Sayaç ölçümleri ve simülasyon çalıştırmaları yalnızca kimlik doğrulaması yapılmış
              yerel oturumda yüklenir. Yukarıdaki alana yerel erişim belirtecinizi girerek
              bağlanabilirsiniz.
            </p>
          </section>
        )}

        {viewState === "loading" && (
          <section className="card state-card" aria-live="polite">
            <p>Simülasyon kayıtları ve sayaç ölçümleri API üzerinden yükleniyor…</p>
          </section>
        )}

        {connected && viewState === "empty" && (
          <section className="card state-card" aria-label="Simülasyon verisi bulunamadı">
            <span className="status-chip warning">Veri yok (0 çalıştırma)</span>
            <h2>Sistemde henüz yüklü simülasyon verisi bulunmuyor</h2>
            <p>
              Yerel SQLite veritabanında görüntülenecek bir simülasyon çalıştırması kayıtlı değil.
              {session?.canImport
                ? " Aşağıdaki alandan senaryo seçerek yeni bir test oluşturabilirsiniz."
                : " Salt okunur Viewer oturumunda yeni test başlatılamaz; Viewer simülasyonu yetkili yerel CLI üzerinden çalıştırılabilir."}
            </p>
          </section>
        )}

        {connected && session?.canImport && (
          <section className="card" aria-labelledby="new-test-title">
            <div className="section-header-bar">
              <div>
                <span className="eyebrow-label">Simülasyon Yönetimi</span>
                <h2 id="new-test-title">Yeni test oluştur</h2>
              </div>
            </div>

            <form onSubmit={(event) => void handleRunSyntheticTest(event)}>
              <div className="test-form-grid">
                <label>
                  Test senaryosu
                  <select
                    value={selectedScenario}
                    onChange={(event) =>
                      controller.setSelectedScenario(
                        event.target.value as SyntheticScenarioOption["id"],
                      )
                    }
                    disabled={creatingTest}
                  >
                    {scenarios.map((scenario) => (
                      <option key={scenario.id} value={scenario.id}>
                        {scenario.label}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="form-submit-cell">
                  <button type="submit" disabled={creatingTest || loading}>
                    {creatingTest ? "Test çalıştırılıyor…" : "Testi başlat"}
                  </button>
                </div>
              </div>
              {activeScenarioInfo ? (
                <p className="scenario-note">
                  <strong>Senaryo kapsamı:</strong> {activeScenarioInfo.description}
                </p>
              ) : null}
            </form>
          </section>
        )}

        {connected && viewState === "loaded" && activeRunMeta && primaryTime && (
          <>
            <section className="card run-overview" aria-labelledby="active-run-heading">
              <div className="run-overview-title">
                <span className="eyebrow-label">Aktif Simülasyon</span>
                <h2 id="active-run-heading">
                  {activeRunMeta.scenario_label ?? "Aktif Simülasyon Çalıştırması"}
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
                    Son dakika metrologi okumaları ve enerji toplamları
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
                  <h2 id="consumption-title">Şebekeden net aktif güç ve tarife dilimleri</h2>
                  <p className="section-subtitle">
                    Gece, Gündüz ve Puant dilimlerine ayrılmış gün içi net şebeke gücü
                  </p>
                </div>
                <div className="chart-controls">
                  <label className="checkbox-inline">
                    <input
                      type="checkbox"
                      checked={showBatteryOverlay}
                      onChange={(event) => controller.setShowBatteryOverlay(event.target.checked)}
                    />
                    Batarya gücünü göster
                  </label>
                  <label className="inline-select">
                    Aralık
                    <select
                      value={bucketMinutes}
                      onChange={(event) => {
                        const value = Number(event.target.value) as 1 | 15 | 60;
                        void controller.changeBucketMinutes(value);
                      }}
                    >
                      <option value={1}>1 dakika</option>
                      <option value={15}>15 dakika</option>
                      <option value={60}>Saatlik</option>
                    </select>
                  </label>
                </div>
              </div>
              <PowerChart
                key={`${selectedRunId || "active"}-${bucketMinutes}`}
                points={series}
                day={activeRunMeta.day}
                showBatteryOverlay={showBatteryOverlay}
                bucketMinutes={bucketMinutes}
              />
            </section>

            <div className="two-col-equal">
              <BatteryManagementCard
                socSummary={effectiveBatterySoc}
                instantSocPercent={instantSocPercent}
                batteryPowerW={measurement?.battery_power_w}
                batteryMode={measurement?.battery_mode}
                relayCommand={measurement?.relay_command}
              />

              <section className="card" aria-labelledby="billing-title">
                <div className="section-header-bar">
                  <div>
                    <h2 id="billing-title">Faturalandırma</h2>
                    <p className="section-subtitle">
                      {tariff?.name ?? "Aktif tarife bilgisi"}
                      {dashboard?.billing?.pricing_mode === "current_demonstration"
                        ? " · Güncel demonstrasyon fiyatlaması"
                        : ""}
                    </p>
                  </div>
                  <div className="billing-header-actions">
                    {tariff?.demonstration ? (
                      <span className="status-chip warning">Demonstrasyon fiyatı</span>
                    ) : null}
                    {isAdmin ? (
                      <button
                        type="button"
                        className="btn-secondary btn-compact"
                        aria-expanded={showTariffPanel}
                        aria-controls="tariff-management-panel"
                        onClick={() => {
                          if (showTariffPanel) {
                            controller.closeTariffPanel();
                          } else {
                            void controller.openTariffPanel();
                          }
                        }}
                      >
                        Tarife Yönetimi
                      </button>
                    ) : null}
                  </div>
                </div>

                <div>
                  <span className="hero-stat-label">Hesaplanan toplam bedel</span>
                  <p className="hero-stat-value">{formatMoney(bill?.totalMicrolira) ?? "—"}</p>
                </div>

                {dashboard?.billing?.active_tariff_error ? (
                  <div role="alert" className="banner banner-error">
                    <strong>Aktif tarife kullanılamıyor:</strong>{" "}
                    {dashboard.billing.active_tariff_error}
                  </div>
                ) : null}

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
                        ? `${formatMicroliraAsTlPerKwh(tariff.pricesMicroliraPerKWh.t1) ?? "—"} / ${formatMicroliraAsTlPerKwh(tariff.pricesMicroliraPerKWh.t2) ?? "—"} / ${formatMicroliraAsTlPerKwh(tariff.pricesMicroliraPerKWh.t3) ?? "—"} TL/kWh`
                        : "—"}
                    </strong>
                    <span className="sub-detail-note">
                      Dağıtım:{" "}
                      {tariff?.pricesMicroliraPerKWh?.distribution !== undefined
                        ? `${formatMicroliraAsTlPerKwh(tariff.pricesMicroliraPerKWh.distribution) ?? "—"} TL/kWh`
                        : "—"}{" "}
                      · İhracat: {dashboard?.billing?.excluded_net_export_wh ?? 0} Wh
                    </span>
                  </div>
                </div>
              </section>
            </div>

            {isAdmin ? (
              <TariffManagementPanel
                controller={controller}
                state={state}
                activeBillingTariffId={state.activeTariffId ?? bill?.tariffId}
              />
            ) : null}

            <section id="events-section" className="card" aria-labelledby="events-title">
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
                      controller.setEventPageSize(Number(event.target.value) as PageSize);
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
                        onClick={() => controller.setEventPage((prev) => Math.max(1, prev - 1))}
                      >
                        Önceki
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={pagedEvents.page >= pagedEvents.totalPages}
                        onClick={() =>
                          controller.setEventPage((prev) =>
                            Math.min(pagedEvents.totalPages, prev + 1),
                          )
                        }
                      >
                        Sonraki
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <div className="empty-inline">Kayıtlı şebeke olayı bulunmuyor.</div>
              )}
            </section>
          </>
        )}
      </main>
    </div>
  );
}
