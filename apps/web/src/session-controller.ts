import {
  formatApiErrorMessage,
  type BatterySocSummary,
  type PageSize,
  type SimulationEventItem,
  type SimulationRun,
} from "./simulation-utils.js";
import {
  createEmptyTariffDraft,
  validateTariffDraft,
  type TariffFieldErrors,
  type TariffFormDraft,
  type TariffItem,
  type TariffTaxDraft,
} from "./tariff-utils.js";

export interface SessionInfo {
  authenticated: boolean;
  actorId: string;
  role: "viewer" | "operator" | "admin";
  canImport: boolean;
  canControlRelay: boolean;
}

export interface SyntheticScenarioOption {
  id: "demonstration" | "overload_protection" | "grid_outage_voltage" | "normal_day";
  label: string;
  description: string;
}

export const DEFAULT_SCENARIOS: readonly SyntheticScenarioOption[] = [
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

export interface DashboardResponse {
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
    pricing_mode?: "current_demonstration" | "unusable";
    simulation_day?: string;
    active_tariff_status?: "active" | "archived" | "not_yet_active" | "expired";
    active_tariff_error?: string;
    tariff?: {
      id?: string;
      name?: string;
      demonstration?: boolean;
      pricesMicroliraPerKWh?: { t1?: number; t2?: number; t3?: number; distribution?: number };
    };
    bill?: { totalMicrolira?: number; demonstration?: boolean; tariffId?: string };
  };
  events?: SimulationEventItem[];
  batterySoc?: BatterySocSummary;
}

export interface SeriesPoint {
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

export interface HanSessionState {
  token: string;
  tokenDraft: string;
  showTokenEditor: boolean;
  connected: boolean;
  session: SessionInfo | undefined;
  runs: SimulationRun[];
  selectedRunId: string;
  dashboard: DashboardResponse | undefined;
  series: SeriesPoint[];
  bucketMinutes: 1 | 15 | 60;
  showBatteryOverlay: boolean;
  scenarios: SyntheticScenarioOption[];
  selectedScenario: SyntheticScenarioOption["id"];
  creatingTest: boolean;
  eventPage: number;
  eventPageSize: PageSize;
  loading: boolean;
  statusMessage: string | undefined;
  error: string | undefined;
  showTariffPanel: boolean;
  tariffs: TariffItem[];
  loadingTariffs: boolean;
  creatingTariff: boolean;
  editingTariffList: boolean;
  confirmDeleteTariffId: string | undefined;
  deletingTariffId: string | undefined;
  activeTariffId: string | undefined;
  activatingTariffId: string | undefined;
  tariffDraft: TariffFormDraft;
  tariffFieldErrors: TariffFieldErrors;
  tariffError: string | undefined;
  tariffStatusMessage: string | undefined;
}

export const SESSION_EXPIRED_ERROR_MESSAGE =
  "Oturum geçersiz veya erişim belirteci reddedildi (HTTP 401). Devam etmek için lütfen yeniden erişim belirteci girin.";

export class ApiClientError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function createInitialState(now: Date = new Date()): HanSessionState {
  return {
    token: "",
    tokenDraft: "",
    showTokenEditor: false,
    connected: false,
    session: undefined,
    runs: [],
    selectedRunId: "",
    dashboard: undefined,
    series: [],
    bucketMinutes: 15,
    showBatteryOverlay: true,
    scenarios: [...DEFAULT_SCENARIOS],
    selectedScenario: "demonstration",
    creatingTest: false,
    eventPage: 1,
    eventPageSize: 10,
    loading: false,
    statusMessage: undefined,
    error: undefined,
    showTariffPanel: false,
    tariffs: [],
    loadingTariffs: false,
    creatingTariff: false,
    editingTariffList: false,
    confirmDeleteTariffId: undefined,
    deletingTariffId: undefined,
    activeTariffId: undefined,
    activatingTariffId: undefined,
    tariffDraft: createEmptyTariffDraft(now),
    tariffFieldErrors: {},
    tariffError: undefined,
    tariffStatusMessage: undefined,
  };
}

interface WorkspacePayload {
  sessionInfo: SessionInfo;
  runs: SimulationRun[];
  activeTariffId: string | undefined;
  scenarios: SyntheticScenarioOption[];
  selectedRunId: string;
  dashboard: DashboardResponse;
  series: SeriesPoint[];
}

export interface HanSessionControllerOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  now?: () => Date;
}

export class HanSessionController {
  readonly #fetchImpl: typeof fetch;
  readonly #baseUrl: string;
  readonly #now: () => Date;
  readonly #listeners = new Set<() => void>();
  readonly #activeSessionControllers = new Set<AbortController>();
  readonly #activePollControllers = new Set<AbortController>();
  #connectController: AbortController | null = null;
  #sessionEpoch = 0;
  #connectAttempt = 0;
  #loadRunAttempt = 0;
  #loadTariffsAttempt = 0;
  #viewerPollInFlight = false;
  #viewerPollTimer: ReturnType<typeof setTimeout> | null = null;
  #viewerPollGeneration = 0;
  #viewerPollFailures = 0;
  #pollRequestId = 0;
  #workspaceMutationSeq = 0;
  #state: HanSessionState = createInitialState();

  constructor(options: HanSessionControllerOptions = {}) {
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.#baseUrl = options.baseUrl ?? "http://127.0.0.1:3000";
    this.#now = options.now ?? (() => new Date());
    if (options.now) {
      this.#state = createInitialState(this.#now());
    }
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): HanSessionState => this.#state;

  setTokenDraft(tokenDraft: string): void {
    this.#updateState({ tokenDraft });
  }

  toggleTokenEditor(): void {
    this.#updateState({
      showTokenEditor: !this.#state.showTokenEditor,
      tokenDraft: "",
    });
  }

  setShowBatteryOverlay(showBatteryOverlay: boolean): void {
    this.#updateState({ showBatteryOverlay });
  }

  setSelectedScenario(selectedScenario: SyntheticScenarioOption["id"]): void {
    this.#updateState({ selectedScenario });
  }

  setEventPage(updater: number | ((prev: number) => number)): void {
    const next = typeof updater === "function" ? updater(this.#state.eventPage) : updater;
    this.#updateState({ eventPage: next });
  }

  setEventPageSize(eventPageSize: PageSize): void {
    this.#updateState({ eventPageSize, eventPage: 1 });
  }

  async connect(rawToken?: string): Promise<void> {
    const candidate = (rawToken ?? this.#state.tokenDraft).trim();
    if (!candidate) return;

    const attemptId = ++this.#connectAttempt;
    this.#connectController?.abort();
    const controller = new AbortController();
    this.#connectController = controller;

    this.#updateState({
      loading: true,
      error: undefined,
      statusMessage: undefined,
    });

    try {
      const workspace = await this.#fetchWorkspace(
        candidate,
        controller.signal,
        this.#state.bucketMinutes,
      );
      if (controller.signal.aborted || attemptId !== this.#connectAttempt) return;

      this.#sessionEpoch += 1;
      this.#workspaceMutationSeq += 1;
      this.#loadRunAttempt += 1;
      this.#loadTariffsAttempt += 1;
      this.stopSessionPolling();
      this.#abortActiveSessionRequests();

      this.#updateState({
        token: candidate,
        tokenDraft: "",
        showTokenEditor: false,
        connected: true,
        session: workspace.sessionInfo,
        runs: workspace.runs,
        selectedRunId: workspace.selectedRunId,
        dashboard: workspace.dashboard,
        series: workspace.series,
        scenarios: workspace.scenarios,
        eventPage: 1,
        loading: false,
        creatingTest: false,
        error: undefined,
        statusMessage: undefined,
        showTariffPanel: false,
        tariffs: [],
        loadingTariffs: false,
        creatingTariff: false,
        editingTariffList: false,
        confirmDeleteTariffId: undefined,
        deletingTariffId: undefined,
        activeTariffId: workspace.activeTariffId,
        activatingTariffId: undefined,
        tariffDraft: createEmptyTariffDraft(this.#now()),
        tariffFieldErrors: {},
        tariffError: undefined,
        tariffStatusMessage: undefined,
      });
    } catch (caught) {
      if (controller.signal.aborted || isAbortError(caught) || attemptId !== this.#connectAttempt) {
        return;
      }

      const errorMessage = caught instanceof Error ? caught.message : "Bağlantı kurulamadı.";
      if (!this.#state.connected) {
        this.#updateState({
          token: "",
          tokenDraft:
            caught instanceof ApiClientError && caught.status === 401 ? "" : this.#state.tokenDraft,
          connected: false,
          session: undefined,
          runs: [],
          selectedRunId: "",
          dashboard: undefined,
          series: [],
          loading: false,
          error: errorMessage,
        });
      } else {
        this.#updateState({
          loading: false,
          error: errorMessage,
        });
      }
    } finally {
      if (this.#connectController === controller) {
        this.#connectController = null;
      }
    }
  }

  disconnect(): void {
    this.#sessionEpoch += 1;
    this.#workspaceMutationSeq += 1;
    this.#connectAttempt += 1;
    this.#loadRunAttempt += 1;
    this.#loadTariffsAttempt += 1;
    this.stopSessionPolling();
    this.#connectController?.abort();
    this.#connectController = null;
    this.#abortActiveSessionRequests();

    this.#updateState({
      ...createInitialState(this.#now()),
      bucketMinutes: this.#state.bucketMinutes,
      showBatteryOverlay: this.#state.showBatteryOverlay,
      selectedScenario: this.#state.selectedScenario,
      eventPageSize: this.#state.eventPageSize,
      statusMessage: "Oturum sonlandırıldı ve yerel belirteç bellekten temizlendi.",
    });
  }

  async refresh(): Promise<void> {
    const activeToken = this.#state.token;
    if (!activeToken) return;

    const epoch = this.#sessionEpoch;
    const { signal, release } = this.#createSessionSignal();
    const preferredRunId =
      this.#state.session?.role === "viewer" ? undefined : this.#state.selectedRunId || undefined;
    const resolution = this.#state.bucketMinutes;

    this.#updateState({
      loading: true,
      error: undefined,
      statusMessage: undefined,
    });

    try {
      const workspace = await this.#fetchWorkspace(activeToken, signal, resolution, preferredRunId);
      if (signal.aborted || epoch !== this.#sessionEpoch) return;

      const isAdmin = workspace.sessionInfo.role === "admin";
      this.#workspaceMutationSeq += 1;
      this.#updateState({
        connected: true,
        session: workspace.sessionInfo,
        runs: workspace.runs,
        selectedRunId: workspace.selectedRunId,
        dashboard: workspace.dashboard,
        series: workspace.series,
        scenarios: workspace.scenarios,
        activeTariffId: workspace.activeTariffId,
        eventPage: 1,
        loading: false,
        error: undefined,
        statusMessage: "Simülasyon verileri güncellendi.",
        ...(isAdmin
          ? {}
          : {
              showTariffPanel: false,
              tariffs: [],
              loadingTariffs: false,
              creatingTariff: false,
              editingTariffList: false,
              confirmDeleteTariffId: undefined,
              deletingTariffId: undefined,
              activatingTariffId: undefined,
              tariffDraft: createEmptyTariffDraft(this.#now()),
              tariffFieldErrors: {},
              tariffError: undefined,
              tariffStatusMessage: undefined,
            }),
      });
      if (isAdmin && this.#state.showTariffPanel) {
        await this.loadTariffs();
      }
    } catch (caught) {
      if (signal.aborted || isAbortError(caught) || epoch !== this.#sessionEpoch) return;
      if (caught instanceof ApiClientError && caught.status === 401) {
        this.#invalidateSessionOn401(epoch);
        return;
      }
      this.#updateState({
        loading: false,
        error: caught instanceof Error ? caught.message : "Veriler yenilenemedi.",
      });
    } finally {
      release();
    }
  }

  async changeBucketMinutes(resolution: 1 | 15 | 60): Promise<void> {
    this.#updateState({ bucketMinutes: resolution });
    const activeToken = this.#state.token;
    const runId = this.#state.selectedRunId;
    if (!activeToken || !runId) return;

    const epoch = this.#sessionEpoch;
    const requestId = ++this.#loadRunAttempt;
    const { signal, release } = this.#createSessionSignal();

    try {
      const [snapshot, timeline] = await Promise.all([
        this.#requestJson<DashboardResponse>(
          `/api/v1/dashboard?runId=${encodeURIComponent(runId)}`,
          activeToken,
          { signal },
        ),
        this.#requestJson<{ measurements: SeriesPoint[] }>(
          `/api/v1/simulation-runs/${encodeURIComponent(runId)}/measurements?bucketMinutes=${resolution}`,
          activeToken,
          { signal },
        ),
      ]);
      if (signal.aborted || epoch !== this.#sessionEpoch || requestId !== this.#loadRunAttempt) {
        return;
      }

      this.#workspaceMutationSeq += 1;
      this.#updateState({
        selectedRunId: runId,
        eventPage: 1,
        dashboard: snapshot,
        series: timeline.measurements,
        activeTariffId:
          snapshot.billing?.tariff?.id ??
          snapshot.billing?.bill?.tariffId ??
          this.#state.activeTariffId,
        error: undefined,
      });
    } catch (caught) {
      if (signal.aborted || isAbortError(caught) || epoch !== this.#sessionEpoch) return;
      if (caught instanceof ApiClientError && caught.status === 401) {
        this.#invalidateSessionOn401(epoch);
        return;
      }
      if (requestId !== this.#loadRunAttempt) return;
      this.#updateState({
        error: caught instanceof Error ? caught.message : "Ölçüm aralığı yüklenemedi.",
      });
    } finally {
      release();
    }
  }

  async runSyntheticTest(): Promise<void> {
    const activeToken = this.#state.token;
    if (!activeToken || this.#state.creatingTest) return;

    const epoch = this.#sessionEpoch;
    const { signal, release } = this.#createSessionSignal();
    const scenario = this.#state.selectedScenario;
    const resolution = this.#state.bucketMinutes;

    this.#updateState({
      creatingTest: true,
      error: undefined,
      statusMessage: undefined,
    });

    try {
      const created = await this.#requestJson<{
        runId: string;
        measurementCount: number;
        eventCount: number;
      }>("/api/v1/synthetic-runs", activeToken, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scenario }),
        signal,
      });
      if (signal.aborted || epoch !== this.#sessionEpoch) return;

      const workspace = await this.#fetchWorkspace(activeToken, signal, resolution, created.runId);
      if (signal.aborted || epoch !== this.#sessionEpoch) return;

      this.#workspaceMutationSeq += 1;
      this.#updateState({
        connected: true,
        session: workspace.sessionInfo,
        runs: workspace.runs,
        selectedRunId: workspace.selectedRunId,
        dashboard: workspace.dashboard,
        series: workspace.series,
        scenarios: workspace.scenarios,
        activeTariffId: workspace.activeTariffId,
        eventPage: 1,
        creatingTest: false,
        error: undefined,
        statusMessage: `Yeni test oluşturuldu ve yüklendi (${created.measurementCount} ölçüm, ${created.eventCount} olay).`,
      });
    } catch (caught) {
      if (signal.aborted || isAbortError(caught) || epoch !== this.#sessionEpoch) return;
      if (caught instanceof ApiClientError && caught.status === 401) {
        this.#invalidateSessionOn401(epoch);
        return;
      }
      this.#updateState({
        creatingTest: false,
        error: caught instanceof Error ? caught.message : "Sentetik test oluşturulamadı.",
      });
    } finally {
      release();
    }
  }

  async openTariffPanel(): Promise<void> {
    if (!this.#state.connected || this.#state.session?.role !== "admin") return;
    this.#updateState({
      showTariffPanel: true,
      editingTariffList: false,
      confirmDeleteTariffId: undefined,
      tariffError: undefined,
      tariffStatusMessage: undefined,
    });
    await this.loadTariffs();
  }

  closeTariffPanel(): void {
    this.#updateState({
      showTariffPanel: false,
      editingTariffList: false,
      confirmDeleteTariffId: undefined,
      tariffError: undefined,
      tariffStatusMessage: undefined,
      tariffFieldErrors: {},
    });
  }

  toggleTariffEditMode(): void {
    if (this.#state.session?.role !== "admin") return;
    if (this.#state.deletingTariffId !== undefined) return;
    this.#updateState({
      editingTariffList: !this.#state.editingTariffList,
      confirmDeleteTariffId: undefined,
      tariffError: undefined,
    });
  }

  requestDeleteTariff(tariffId: string): void {
    if (this.#state.session?.role !== "admin") return;
    if (!this.#state.editingTariffList || this.#state.deletingTariffId !== undefined) return;
    this.#updateState({
      confirmDeleteTariffId: tariffId,
      tariffError: undefined,
    });
  }

  cancelDeleteTariff(): void {
    if (this.#state.deletingTariffId !== undefined) return;
    this.#updateState({ confirmDeleteTariffId: undefined });
  }

  async deleteTariff(tariffId: string): Promise<boolean> {
    const activeToken = this.#state.token;
    if (
      !activeToken ||
      this.#state.session?.role !== "admin" ||
      this.#state.deletingTariffId !== undefined ||
      this.#state.creatingTariff ||
      this.#state.activatingTariffId !== undefined
    ) {
      return false;
    }

    const epoch = this.#sessionEpoch;
    const { signal, release } = this.#createSessionSignal();

    this.#updateState({
      deletingTariffId: tariffId,
      tariffError: undefined,
      tariffStatusMessage: undefined,
    });

    try {
      const removed = await this.#requestJson<{
        removed: boolean;
        action: "deleted" | "archived";
        tariffId: string;
        name: string;
      }>(`/api/v1/tariffs/${encodeURIComponent(tariffId)}`, activeToken, {
        method: "DELETE",
        signal,
      });
      if (signal.aborted || epoch !== this.#sessionEpoch) return false;

      let nextTariffs = this.#state.tariffs.filter((item) => item.id !== tariffId);
      try {
        const listRes = await this.#requestJson<{ tariffs: TariffItem[] }>(
          "/api/v1/tariffs",
          activeToken,
          { signal },
        );
        if (signal.aborted || epoch !== this.#sessionEpoch) return false;
        nextTariffs = listRes.tariffs;
      } catch (listError) {
        if (
          isAbortError(listError) ||
          (listError instanceof ApiClientError && listError.status === 401)
        ) {
          throw listError;
        }
      }

      if (signal.aborted || epoch !== this.#sessionEpoch) return false;

      this.#updateState({
        tariffs: nextTariffs,
        deletingTariffId: undefined,
        confirmDeleteTariffId: undefined,
        tariffError: undefined,
        tariffStatusMessage:
          removed.action === "archived"
            ? `"${removed.name}" tarifesi geçmiş faturaları koruyacak şekilde arşivlendi ve listeden kaldırıldı.`
            : `"${removed.name}" tarifesi listeden kaldırıldı.`,
      });
      return true;
    } catch (caught) {
      if (signal.aborted || isAbortError(caught) || epoch !== this.#sessionEpoch) return false;
      if (caught instanceof ApiClientError && caught.status === 401) {
        this.#invalidateSessionOn401(epoch);
        return false;
      }
      this.#updateState({
        deletingTariffId: undefined,
        confirmDeleteTariffId: undefined,
        tariffError: caught instanceof Error ? caught.message : "Tarife kaldırılamadı.",
      });
      return false;
    } finally {
      release();
    }
  }

  updateTariffDraft(patch: Partial<TariffFormDraft>): void {
    if (this.#state.session?.role !== "admin") return;
    const nextFieldErrors: TariffFieldErrors = { ...this.#state.tariffFieldErrors };
    for (const key of Object.keys(patch) as Array<keyof TariffFormDraft>) {
      if (key in nextFieldErrors) {
        delete nextFieldErrors[key as keyof TariffFieldErrors];
      }
    }
    this.#updateState({
      tariffDraft: { ...this.#state.tariffDraft, ...patch },
      tariffFieldErrors: nextFieldErrors,
      tariffError: undefined,
    });
  }

  addTariffTaxRow(): void {
    if (this.#state.session?.role !== "admin") return;
    if (this.#state.tariffDraft.taxes.length >= 10) return;
    const nextFieldErrors: TariffFieldErrors = { ...this.#state.tariffFieldErrors };
    delete nextFieldErrors.taxes;
    this.#updateState({
      tariffDraft: {
        ...this.#state.tariffDraft,
        taxes: [...this.#state.tariffDraft.taxes, { code: "", ratePercent: "" }],
      },
      tariffFieldErrors: nextFieldErrors,
      tariffError: undefined,
    });
  }

  removeTariffTaxRow(index: number): void {
    if (this.#state.session?.role !== "admin") return;
    const nextTaxes = this.#state.tariffDraft.taxes.filter((_, idx) => idx !== index);
    const nextFieldErrors: TariffFieldErrors = { ...this.#state.tariffFieldErrors };
    delete nextFieldErrors.taxRows;
    delete nextFieldErrors.taxes;
    this.#updateState({
      tariffDraft: { ...this.#state.tariffDraft, taxes: nextTaxes },
      tariffFieldErrors: nextFieldErrors,
      tariffError: undefined,
    });
  }

  updateTariffTaxRow(index: number, patch: Partial<TariffTaxDraft>): void {
    if (this.#state.session?.role !== "admin") return;
    const nextTaxes = this.#state.tariffDraft.taxes.map((row, idx) =>
      idx === index ? { ...row, ...patch } : row,
    );
    const nextFieldErrors: TariffFieldErrors = { ...this.#state.tariffFieldErrors };
    if (nextFieldErrors.taxRows?.[index]) {
      const nextRows = { ...nextFieldErrors.taxRows };
      delete nextRows[index];
      if (Object.keys(nextRows).length > 0) {
        nextFieldErrors.taxRows = nextRows;
      } else {
        delete nextFieldErrors.taxRows;
      }
    }
    this.#updateState({
      tariffDraft: { ...this.#state.tariffDraft, taxes: nextTaxes },
      tariffFieldErrors: nextFieldErrors,
      tariffError: undefined,
    });
  }

  resetTariffDraft(): void {
    if (this.#state.session?.role !== "admin") return;
    this.#updateState({
      tariffDraft: createEmptyTariffDraft(this.#now()),
      tariffFieldErrors: {},
      tariffError: undefined,
    });
  }

  async loadTariffs(): Promise<void> {
    const activeToken = this.#state.token;
    if (!activeToken || this.#state.session?.role !== "admin") return;

    const epoch = this.#sessionEpoch;
    const requestId = ++this.#loadTariffsAttempt;
    const { signal, release } = this.#createSessionSignal();

    this.#updateState({
      loadingTariffs: true,
      tariffError: undefined,
    });

    try {
      const response = await this.#requestJson<{
        tariffs: TariffItem[];
        activeTariffId?: string;
      }>("/api/v1/tariffs", activeToken, { signal });
      if (
        signal.aborted ||
        epoch !== this.#sessionEpoch ||
        requestId !== this.#loadTariffsAttempt
      ) {
        return;
      }
      this.#updateState({
        tariffs: response.tariffs,
        activeTariffId: response.activeTariffId ?? this.#state.activeTariffId,
        loadingTariffs: false,
        tariffError: undefined,
      });
    } catch (caught) {
      if (signal.aborted || isAbortError(caught) || epoch !== this.#sessionEpoch) return;
      if (caught instanceof ApiClientError && caught.status === 401) {
        this.#invalidateSessionOn401(epoch);
        return;
      }
      if (requestId !== this.#loadTariffsAttempt) return;
      this.#updateState({
        loadingTariffs: false,
        tariffError: caught instanceof Error ? caught.message : "Tarife listesi yüklenemedi.",
      });
    } finally {
      release();
    }
  }

  async createTariff(): Promise<boolean> {
    const activeToken = this.#state.token;
    if (!activeToken || this.#state.session?.role !== "admin" || this.#state.creatingTariff) {
      return false;
    }

    const validation = validateTariffDraft(this.#state.tariffDraft, this.#now());
    if (!validation.ok) {
      this.#updateState({
        tariffFieldErrors: validation.fieldErrors,
        tariffError: validation.formError,
        tariffStatusMessage: undefined,
      });
      return false;
    }

    const epoch = this.#sessionEpoch;
    const { signal, release } = this.#createSessionSignal();

    this.#updateState({
      creatingTariff: true,
      tariffFieldErrors: {},
      tariffError: undefined,
      tariffStatusMessage: undefined,
    });

    try {
      const created = await this.#requestJson<{ created: boolean; tariff: TariffItem }>(
        "/api/v1/tariffs",
        activeToken,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(validation.payload),
          signal,
        },
      );
      if (signal.aborted || epoch !== this.#sessionEpoch) return false;

      let nextTariffs = [
        created.tariff,
        ...this.#state.tariffs.filter((item) => item.id !== created.tariff.id),
      ];
      try {
        const listRes = await this.#requestJson<{ tariffs: TariffItem[] }>(
          "/api/v1/tariffs",
          activeToken,
          { signal },
        );
        if (signal.aborted || epoch !== this.#sessionEpoch) return false;
        nextTariffs = listRes.tariffs;
      } catch (listError) {
        if (
          isAbortError(listError) ||
          (listError instanceof ApiClientError && listError.status === 401)
        ) {
          throw listError;
        }
      }

      if (signal.aborted || epoch !== this.#sessionEpoch) return false;

      this.#updateState({
        tariffs: nextTariffs,
        creatingTariff: false,
        tariffDraft: createEmptyTariffDraft(this.#now()),
        tariffFieldErrors: {},
        tariffError: undefined,
        tariffStatusMessage: `Yeni tarife kaydedildi: "${created.tariff.name}". Geçmiş fatura kayıtları değiştirilmedi.`,
      });
      return true;
    } catch (caught) {
      if (signal.aborted || isAbortError(caught) || epoch !== this.#sessionEpoch) return false;
      if (caught instanceof ApiClientError && caught.status === 401) {
        this.#invalidateSessionOn401(epoch);
        return false;
      }
      this.#updateState({
        creatingTariff: false,
        tariffError: caught instanceof Error ? caught.message : "Tarife oluşturulamadı.",
      });
      return false;
    } finally {
      release();
    }
  }

  async activateTariff(tariffId: string): Promise<boolean> {
    const activeToken = this.#state.token;
    if (
      !activeToken ||
      this.#state.session?.role !== "admin" ||
      this.#state.activatingTariffId !== undefined ||
      this.#state.deletingTariffId !== undefined ||
      this.#state.creatingTariff
    ) {
      return false;
    }

    const epoch = this.#sessionEpoch;
    const { signal, release } = this.#createSessionSignal();

    this.#updateState({
      activatingTariffId: tariffId,
      tariffError: undefined,
      tariffStatusMessage: undefined,
    });

    try {
      const activated = await this.#requestJson<{
        tariffId: string;
        tariff: TariffItem;
        selectedAt: string;
        selectedBy: string;
      }>("/api/v1/tariffs/active", activeToken, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tariffId }),
        signal,
      });
      if (signal.aborted || epoch !== this.#sessionEpoch) return false;

      const runId = this.#state.selectedRunId;
      const dashboardUrl = runId
        ? `/api/v1/dashboard?runId=${encodeURIComponent(runId)}`
        : "/api/v1/dashboard";
      const snapshot = await this.#requestJson<DashboardResponse>(dashboardUrl, activeToken, {
        signal,
      });
      if (signal.aborted || epoch !== this.#sessionEpoch) return false;

      this.#workspaceMutationSeq += 1;
      this.#updateState({
        dashboard: snapshot,
        activeTariffId: activated.tariffId,
        activatingTariffId: undefined,
        tariffError: undefined,
        tariffStatusMessage: `"${activated.tariff.name}" sistem geneli aktif tarife olarak seçildi ve Faturalandırma kartına yansıtıldı.`,
      });
      return true;
    } catch (caught) {
      if (signal.aborted || isAbortError(caught) || epoch !== this.#sessionEpoch) return false;
      if (caught instanceof ApiClientError && caught.status === 401) {
        this.#invalidateSessionOn401(epoch);
        return false;
      }
      this.#updateState({
        activatingTariffId: undefined,
        tariffError: caught instanceof Error ? caught.message : "Aktif tarife güncellenemedi.",
      });
      return false;
    } finally {
      release();
    }
  }

  /**
   * Low-cost controlled background synchronization for all connected roles.
   * - Scopes each polling lifecycle to its own monotonically increasing `generation`
   *   and dedicated poll `AbortController` set so stop/unmount immediately invalidates
   *   in-flight polling without aborting unrelated user actions.
   * - Composes `sessionEpoch`, `generation`, `pollRequestId`, and `#workspaceMutationSeq`
   *   guards across every await boundary, state commit, error handler, and finally cleanup.
   */
  async pollSessionUpdates(expectedGeneration = this.#viewerPollGeneration): Promise<boolean> {
    const activeToken = this.#state.token;
    const activeRole = this.#state.session?.role;
    if (
      !this.#state.connected ||
      !activeToken ||
      !activeRole ||
      this.#viewerPollInFlight ||
      expectedGeneration !== this.#viewerPollGeneration
    ) {
      return false;
    }

    const epoch = this.#sessionEpoch;
    const generation = expectedGeneration;
    const pollRequestId = ++this.#pollRequestId;
    const capturedMutationSeq = this.#workspaceMutationSeq;
    const resolution = this.#state.bucketMinutes;
    const capturedSelectedRunId = this.#state.selectedRunId;
    const capturedActiveTariffId = this.#state.activeTariffId;
    const { signal, release } = this.#createPollSignal();
    this.#viewerPollInFlight = true;

    const isGenerationCurrent = (): boolean =>
      !signal.aborted &&
      epoch === this.#sessionEpoch &&
      generation === this.#viewerPollGeneration &&
      this.#state.connected &&
      this.#state.session?.role === activeRole;

    const isSafeToCommit = (): boolean =>
      isGenerationCurrent() &&
      this.#workspaceMutationSeq === capturedMutationSeq &&
      this.#state.activatingTariffId === undefined &&
      !this.#state.creatingTest &&
      this.#state.selectedRunId === capturedSelectedRunId &&
      this.#state.bucketMinutes === resolution;

    try {
      const runsResponse = await this.#requestJson<{
        runs: SimulationRun[];
        activeTariffId?: string;
      }>("/api/v1/simulation-runs", activeToken, { signal });
      if (!isGenerationCurrent()) {
        return false;
      }

      const nextActiveTariffId = runsResponse.activeTariffId;
      const tariffChanged =
        nextActiveTariffId !== undefined && nextActiveTariffId !== capturedActiveTariffId;

      if (activeRole === "viewer") {
        const target = runsResponse.runs.find((run) => run.active === 1) ?? runsResponse.runs[0];
        const targetRunId = target?.run_id ?? "";
        const runChanged =
          targetRunId !== capturedSelectedRunId ||
          (targetRunId !== "" && this.#state.dashboard?.run?.run_id !== targetRunId);

        if (!runChanged && !tariffChanged) {
          if (isGenerationCurrent()) {
            this.#viewerPollFailures = 0;
          }
          return true;
        }

        if (!target) {
          if (tariffChanged) {
            const snapshot = await this.#requestJson<DashboardResponse>(
              "/api/v1/dashboard",
              activeToken,
              { signal },
            );
            if (!isSafeToCommit()) {
              return false;
            }
            this.#viewerPollFailures = 0;
            this.#workspaceMutationSeq += 1;
            this.#updateState({
              runs: runsResponse.runs,
              selectedRunId: "",
              dashboard: snapshot,
              series: [],
              activeTariffId:
                snapshot.billing?.tariff?.id ??
                snapshot.billing?.bill?.tariffId ??
                nextActiveTariffId ??
                this.#state.activeTariffId,
            });
            return true;
          }
          if (!isSafeToCommit()) {
            return false;
          }
          this.#viewerPollFailures = 0;
          this.#workspaceMutationSeq += 1;
          this.#updateState({
            runs: runsResponse.runs,
            selectedRunId: "",
            series: [],
            activeTariffId: nextActiveTariffId ?? this.#state.activeTariffId,
          });
          return true;
        }

        if (!runChanged && tariffChanged) {
          const snapshot = await this.#requestJson<DashboardResponse>(
            `/api/v1/dashboard?runId=${encodeURIComponent(target.run_id)}`,
            activeToken,
            { signal },
          );
          if (!isSafeToCommit()) {
            return false;
          }
          this.#viewerPollFailures = 0;
          this.#workspaceMutationSeq += 1;
          this.#updateState({
            runs: runsResponse.runs,
            dashboard: snapshot,
            activeTariffId:
              snapshot.billing?.tariff?.id ??
              snapshot.billing?.bill?.tariffId ??
              nextActiveTariffId ??
              this.#state.activeTariffId,
            error: undefined,
          });
          return true;
        }

        const [snapshot, timeline] = await Promise.all([
          this.#requestJson<DashboardResponse>(
            `/api/v1/dashboard?runId=${encodeURIComponent(target.run_id)}`,
            activeToken,
            { signal },
          ),
          this.#requestJson<{ measurements: SeriesPoint[] }>(
            `/api/v1/simulation-runs/${encodeURIComponent(target.run_id)}/measurements?bucketMinutes=${resolution}`,
            activeToken,
            { signal },
          ),
        ]);
        if (!isSafeToCommit()) {
          return false;
        }

        this.#viewerPollFailures = 0;
        this.#workspaceMutationSeq += 1;
        this.#updateState({
          runs: runsResponse.runs,
          selectedRunId: target.run_id,
          dashboard: snapshot,
          series: timeline.measurements,
          activeTariffId:
            snapshot.billing?.tariff?.id ??
            snapshot.billing?.bill?.tariffId ??
            nextActiveTariffId ??
            this.#state.activeTariffId,
          eventPage: 1,
          error: undefined,
        });
        return true;
      }

      // Operator & Admin: synchronize global active tariff changes while preserving inspected runId
      if (!tariffChanged) {
        if (isGenerationCurrent()) {
          this.#viewerPollFailures = 0;
        }
        return true;
      }

      if (!isSafeToCommit()) {
        return false;
      }

      const dashboardUrl = capturedSelectedRunId
        ? `/api/v1/dashboard?runId=${encodeURIComponent(capturedSelectedRunId)}`
        : "/api/v1/dashboard";
      const snapshot = await this.#requestJson<DashboardResponse>(dashboardUrl, activeToken, {
        signal,
      });
      if (!isSafeToCommit()) {
        return false;
      }

      this.#viewerPollFailures = 0;
      this.#workspaceMutationSeq += 1;
      this.#updateState({
        dashboard: snapshot,
        activeTariffId:
          snapshot.billing?.tariff?.id ??
          snapshot.billing?.bill?.tariffId ??
          nextActiveTariffId ??
          this.#state.activeTariffId,
        error: undefined,
      });
      return true;
    } catch (caught) {
      if (
        signal.aborted ||
        isAbortError(caught) ||
        epoch !== this.#sessionEpoch ||
        generation !== this.#viewerPollGeneration
      ) {
        return false;
      }
      if (caught instanceof ApiClientError && caught.status === 401) {
        this.#invalidateSessionOn401(epoch);
        return false;
      }
      if (
        epoch === this.#sessionEpoch &&
        generation === this.#viewerPollGeneration &&
        this.#state.connected &&
        this.#state.session?.role === activeRole
      ) {
        this.#viewerPollFailures = Math.min(4, this.#viewerPollFailures + 1);
      }
      return false;
    } finally {
      if (
        this.#pollRequestId === pollRequestId &&
        epoch === this.#sessionEpoch &&
        generation === this.#viewerPollGeneration
      ) {
        this.#viewerPollInFlight = false;
      }
      release();
    }
  }

  async pollViewerActiveRun(): Promise<boolean> {
    return this.pollSessionUpdates();
  }

  startSessionPolling(intervalMs = 2500): () => void {
    this.stopSessionPolling();
    const expectedRole = this.#state.session?.role;
    if (!this.#state.connected || !expectedRole) {
      return () => undefined;
    }

    const generation = ++this.#viewerPollGeneration;
    const epoch = this.#sessionEpoch;
    const baseDelay = Math.max(1000, intervalMs);

    const scheduleNext = () => {
      if (
        generation !== this.#viewerPollGeneration ||
        epoch !== this.#sessionEpoch ||
        !this.#state.connected ||
        this.#state.session?.role !== expectedRole
      ) {
        return;
      }
      const delay = Math.min(30_000, baseDelay * 2 ** this.#viewerPollFailures);
      this.#viewerPollTimer = setTimeout(() => {
        if (
          generation !== this.#viewerPollGeneration ||
          epoch !== this.#sessionEpoch ||
          !this.#state.connected ||
          this.#state.session?.role !== expectedRole
        ) {
          return;
        }
        void this.pollSessionUpdates(generation).finally(() => {
          scheduleNext();
        });
      }, delay);
    };

    scheduleNext();
    return () => {
      if (generation === this.#viewerPollGeneration && epoch === this.#sessionEpoch) {
        this.stopSessionPolling();
      }
    };
  }

  startViewerPolling(intervalMs = 2500): () => void {
    return this.startSessionPolling(intervalMs);
  }

  stopSessionPolling(): void {
    this.#viewerPollGeneration += 1;
    this.#pollRequestId += 1;
    this.#viewerPollFailures = 0;
    this.#viewerPollInFlight = false;
    if (this.#viewerPollTimer !== null) {
      clearTimeout(this.#viewerPollTimer);
      this.#viewerPollTimer = null;
    }
    this.#abortActivePollRequests();
  }

  stopViewerPolling(): void {
    this.stopSessionPolling();
  }

  #createPollSignal(): { signal: AbortSignal; release: () => void } {
    const controller = new AbortController();
    this.#activePollControllers.add(controller);
    return {
      signal: controller.signal,
      release: () => {
        this.#activePollControllers.delete(controller);
      },
    };
  }

  #abortActivePollRequests(): void {
    for (const controller of this.#activePollControllers) {
      controller.abort();
    }
    this.#activePollControllers.clear();
  }

  #createSessionSignal(): { signal: AbortSignal; release: () => void } {
    const controller = new AbortController();
    this.#activeSessionControllers.add(controller);
    return {
      signal: controller.signal,
      release: () => {
        this.#activeSessionControllers.delete(controller);
      },
    };
  }

  #abortActiveSessionRequests(): void {
    for (const controller of this.#activeSessionControllers) {
      controller.abort();
    }
    this.#activeSessionControllers.clear();
  }

  #invalidateSessionOn401(epoch: number): boolean {
    if (epoch !== this.#sessionEpoch) return false;
    this.#sessionEpoch += 1;
    this.#workspaceMutationSeq += 1;
    this.#loadRunAttempt += 1;
    this.#loadTariffsAttempt += 1;
    this.stopSessionPolling();
    this.#abortActiveSessionRequests();

    this.#updateState({
      ...createInitialState(this.#now()),
      bucketMinutes: this.#state.bucketMinutes,
      showBatteryOverlay: this.#state.showBatteryOverlay,
      selectedScenario: this.#state.selectedScenario,
      eventPageSize: this.#state.eventPageSize,
      error: SESSION_EXPIRED_ERROR_MESSAGE,
    });
    return true;
  }

  #updateState(patch: Partial<HanSessionState>): void {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) {
      listener();
    }
  }

  async #fetchWorkspace(
    bearerToken: string,
    signal: AbortSignal,
    resolution: 1 | 15 | 60,
    preferredRunId?: string,
  ): Promise<WorkspacePayload> {
    const [sessionInfo, runsResponse] = await Promise.all([
      this.#requestJson<SessionInfo>("/api/v1/session", bearerToken, { signal }),
      this.#requestJson<{ runs: SimulationRun[]; activeTariffId?: string }>(
        "/api/v1/simulation-runs",
        bearerToken,
        {
          signal,
        },
      ),
    ]);

    let scenarios = [...this.#state.scenarios];
    const scenariosFetch = this.#requestJson<{ scenarios: SyntheticScenarioOption[] }>(
      "/api/v1/synthetic-scenarios",
      bearerToken,
      { signal },
    )
      .then((res) => {
        if (res.scenarios?.length) scenarios = res.scenarios;
      })
      .catch((caught: unknown) => {
        if (isAbortError(caught) || (caught instanceof ApiClientError && caught.status === 401)) {
          throw caught;
        }
        // Keep default scenario definitions when unavailable
      });

    const target =
      (preferredRunId
        ? runsResponse.runs.find((run) => run.run_id === preferredRunId)
        : undefined) ??
      runsResponse.runs.find((run) => run.active === 1) ??
      runsResponse.runs[0];

    if (target) {
      const [snapshot, timeline] = await Promise.all([
        this.#requestJson<DashboardResponse>(
          `/api/v1/dashboard?runId=${encodeURIComponent(target.run_id)}`,
          bearerToken,
          { signal },
        ),
        this.#requestJson<{ measurements: SeriesPoint[] }>(
          `/api/v1/simulation-runs/${encodeURIComponent(target.run_id)}/measurements?bucketMinutes=${resolution}`,
          bearerToken,
          { signal },
        ),
        scenariosFetch,
      ]);
      return {
        sessionInfo,
        runs: runsResponse.runs,
        activeTariffId:
          runsResponse.activeTariffId ??
          snapshot.billing?.tariff?.id ??
          snapshot.billing?.bill?.tariffId,
        scenarios,
        selectedRunId: target.run_id,
        dashboard: snapshot,
        series: timeline.measurements,
      };
    }

    const [dashboard] = await Promise.all([
      this.#requestJson<DashboardResponse>("/api/v1/dashboard", bearerToken, { signal }),
      scenariosFetch,
    ]);
    return {
      sessionInfo,
      runs: runsResponse.runs,
      activeTariffId:
        runsResponse.activeTariffId ??
        dashboard.billing?.tariff?.id ??
        dashboard.billing?.bill?.tariffId,
      scenarios,
      selectedRunId: "",
      dashboard,
      series: [],
    };
  }

  async #requestJson<T>(url: string, bearerToken: string, init?: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await this.#fetchImpl(`${this.#baseUrl}${url}`, {
        ...init,
        headers: {
          authorization: `Bearer ${bearerToken}`,
          ...(init?.headers ?? {}),
        },
      });
    } catch (caught) {
      if (init?.signal?.aborted || isAbortError(caught)) {
        throw caught;
      }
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
}

export function createHanSessionController(
  options?: HanSessionControllerOptions,
): HanSessionController {
  return new HanSessionController(options);
}
