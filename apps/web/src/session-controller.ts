import {
  formatApiErrorMessage,
  type BatterySocSummary,
  type PageSize,
  type SimulationEventItem,
  type SimulationRun,
} from "./simulation-utils.js";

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
    tariff?: {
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

function createInitialState(): HanSessionState {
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
  };
}

interface WorkspacePayload {
  sessionInfo: SessionInfo;
  runs: SimulationRun[];
  scenarios: SyntheticScenarioOption[];
  selectedRunId: string;
  dashboard: DashboardResponse;
  series: SeriesPoint[];
}

export interface HanSessionControllerOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

export class HanSessionController {
  readonly #fetchImpl: typeof fetch;
  readonly #baseUrl: string;
  readonly #listeners = new Set<() => void>();
  readonly #activeSessionControllers = new Set<AbortController>();
  #connectController: AbortController | null = null;
  #sessionEpoch = 0;
  #connectAttempt = 0;
  #loadRunAttempt = 0;
  #state: HanSessionState = createInitialState();

  constructor(options: HanSessionControllerOptions = {}) {
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.#baseUrl = options.baseUrl ?? "http://127.0.0.1:3000";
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
      this.#loadRunAttempt += 1;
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
    this.#connectAttempt += 1;
    this.#loadRunAttempt += 1;
    this.#connectController?.abort();
    this.#connectController = null;
    this.#abortActiveSessionRequests();

    this.#updateState({
      ...createInitialState(),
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
    const preferredRunId = this.#state.selectedRunId || undefined;
    const resolution = this.#state.bucketMinutes;

    this.#updateState({
      loading: true,
      error: undefined,
      statusMessage: undefined,
    });

    try {
      const workspace = await this.#fetchWorkspace(activeToken, signal, resolution, preferredRunId);
      if (signal.aborted || epoch !== this.#sessionEpoch) return;

      this.#updateState({
        connected: true,
        session: workspace.sessionInfo,
        runs: workspace.runs,
        selectedRunId: workspace.selectedRunId,
        dashboard: workspace.dashboard,
        series: workspace.series,
        scenarios: workspace.scenarios,
        eventPage: 1,
        loading: false,
        error: undefined,
        statusMessage: "Simülasyon verileri güncellendi.",
      });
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

      this.#updateState({
        selectedRunId: runId,
        eventPage: 1,
        dashboard: snapshot,
        series: timeline.measurements,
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

      this.#updateState({
        connected: true,
        session: workspace.sessionInfo,
        runs: workspace.runs,
        selectedRunId: workspace.selectedRunId,
        dashboard: workspace.dashboard,
        series: workspace.series,
        scenarios: workspace.scenarios,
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
    this.#loadRunAttempt += 1;
    this.#abortActiveSessionRequests();

    this.#updateState({
      ...createInitialState(),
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
      this.#requestJson<{ runs: SimulationRun[] }>("/api/v1/simulation-runs", bearerToken, {
        signal,
      }),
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
