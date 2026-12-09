import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { ZodError, z } from "zod";
import { tariffConfigSchema } from "@akilli-sayac/billing";
import {
  amiEnvelopeSchema,
  commandResultSchema,
  controlCommandSchema,
  isTariffStartDateInPast,
  signedAmiPacketSchema,
  type CommandResult,
  type ControlCommand,
  type SignedAmiPacket,
} from "@akilli-sayac/contracts";
import {
  evaluateControlCommand,
  hasPermission,
  type LocalTokenAuth,
  verifyAmiEnvelope,
} from "@akilli-sayac/security";
import {
  extractRunMetadataSummary,
  TariffArchivedError,
  TariffNotFoundError,
  TariffValidityError,
  type MeterDatabase,
  type SimulationScope,
} from "./database.js";
import { readLimitedImportFile } from "./file-import.js";
import { generateSimulinkPackage, SYNTHETIC_SCENARIOS } from "./full-day-generator.js";
import { installHttpSecurity, requireAdmin, requirePermission } from "./http-security.js";
import { loadSimulinkImportPackage, SimulinkImportError } from "./simulink-import.js";
import { FileRelaySimulatorAdapter, type SimulatorAdapter } from "./simulator-adapter.js";

export interface BuildAppOptions {
  database: MeterDatabase;
  auth: LocalTokenAuth;
  allowedOrigins?: string[];
  expectedMeterId: string;
  hmacKey?: Buffer | undefined;
  relayAckHmacKey?: Buffer | undefined;
  simulatorAdapter?: SimulatorAdapter;
  bodyLimit?: number;
  rateLimitMax?: number;
  importDirectory?: string;
  logger?: boolean;
  relaySyncIntervalMs?: number | undefined;
  now?: (() => Date) | undefined;
}

function resultFor(
  command: ControlCommand,
  values: Pick<CommandResult, "outcome" | "code" | "relayState" | "message">,
): CommandResult {
  return commandResultSchema.parse({
    schemaVersion: "1.0.0",
    id: randomUUID(),
    meterId: command.meterId,
    commandId: command.commandId,
    completedAt: new Date().toISOString(),
    ...values,
  });
}

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: options.bodyLimit ?? 256 * 1024,
    trustProxy: false,
  });
  const adapter =
    options.simulatorAdapter ??
    new FileRelaySimulatorAdapter(
      options.relayAckHmacKey !== undefined ? { ackHmacKey: options.relayAckHmacKey } : {},
    );
  const importDirectory = options.importDirectory ?? join(process.cwd(), "fixtures", "imports");
  options.database.ensureMeter(options.expectedMeterId);

  let relaySyncInFlight = false;
  const syncPendingRelayResponses = (): number => {
    if (relaySyncInFlight || !adapter.syncResponses) return 0;
    relaySyncInFlight = true;
    try {
      return adapter.syncResponses(options.database);
    } finally {
      relaySyncInFlight = false;
    }
  };

  if (options.relaySyncIntervalMs !== undefined && options.relaySyncIntervalMs > 0) {
    const relaySyncTimer = setInterval(() => {
      try {
        syncPendingRelayResponses();
      } catch (error) {
        app.log.error(
          { error: error instanceof Error ? error.name : "UnknownError" },
          "Background relay response synchronization failed",
        );
      }
    }, options.relaySyncIntervalMs);
    relaySyncTimer.unref();
    app.addHook("onClose", (_instance, done) => {
      clearInterval(relaySyncTimer);
      done();
    });
  }

  installHttpSecurity(app, {
    allowedOrigins: options.allowedOrigins ?? ["http://127.0.0.1:5173"],
    auth: options.auth,
    rateLimitMax: options.rateLimitMax ?? 120,
    rateLimitWindowMilliseconds: 60_000,
  });

  app.setErrorHandler(async (error, _request, reply) => {
    if (error instanceof ZodError) {
      await reply.code(400).send({
        error: "VALIDATION_ERROR",
        message: "Request validation failed",
        issues: error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      });
      return;
    }
    if (
      error instanceof SyntaxError ||
      (error as { code?: string }).code === "FST_ERR_CTP_INVALID_JSON_BODY"
    ) {
      await reply
        .code(400)
        .send({ error: "MALFORMED_JSON", message: "Request body is not valid JSON" });
      return;
    }
    if ((error as { code?: string }).code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      await reply
        .code(413)
        .send({ error: "PAYLOAD_TOO_LARGE", message: "Request body is too large" });
      return;
    }
    app.log.error(
      { error: error instanceof Error ? error.name : "UnknownError" },
      "Unhandled request failure",
    );
    await reply
      .code(500)
      .send({ error: "INTERNAL_ERROR", message: "Request could not be completed" });
  });

  app.get("/health", () => ({ status: "ok", service: "Akıllı Sayaç API" }));

  const nowProvider = options.now ?? (() => new Date());
  let operationalSyntheticRunInFlight = false;
  let viewerSyntheticRunInFlight = false;

  const syntheticRunBodySchema = z
    .object({
      scenario: z.enum([
        "demonstration",
        "overload_protection",
        "grid_outage_voltage",
        "normal_day",
      ]),
      day: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .refine((value) => {
          const parsed = new Date(`${value}T00:00:00Z`);
          return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(value);
        }, "Geçerli bir takvim günü (YYYY-AA-GG) giriniz")
        .optional(),
    })
    .strict();

  function runSyntheticPackageForScope(
    body: z.infer<typeof syntheticRunBodySchema>,
    actorId: string,
    scope: SimulationScope,
  ): { statusCode: number; body: Record<string, unknown> } {
    const tempDir = mkdtempSync(join(tmpdir(), `akilli-sayac-${scope}-`));
    try {
      const executedAt = nowProvider();
      const generated = generateSimulinkPackage({
        ...(body.day ? { date: body.day } : {}),
        meterId: options.expectedMeterId,
        mode: "test",
        scenario: body.scenario,
        executedAt,
        outputDir: tempDir,
      });
      const imported = loadSimulinkImportPackage(
        tempDir,
        generated.metaFileName,
        options.expectedMeterId,
      );
      const result = options.database.ingestSimulinkPackage(
        imported,
        actorId,
        scope,
        nowProvider(),
      );
      if (!result.inserted) {
        return {
          statusCode: 409,
          body: {
            error: "RUN_ALREADY_IMPORTED",
            message: "Bu çalıştırma kimliği zaten kayıtlı",
            runId: result.runId,
          },
        };
      }
      const summary = extractRunMetadataSummary({
        source: imported.metadata.kaynak,
        data_type: imported.metadata.veri_turu,
        is_fixture: 0,
        timezone: imported.metadata.saat_dilimi,
        metadata_filename: imported.metadataFileName,
        metadata_json: imported.metadataJson,
      });
      return {
        statusCode: 201,
        body: {
          created: true,
          scope,
          runId: result.runId,
          scenario: generated.scenario,
          scenarioLabel: summary.scenario_label,
          executedAt: summary.executed_at,
          measurementCount: result.measurements,
          eventCount: result.events,
          dataSource: imported.metadata.kaynak,
          sourceKind: summary.source_kind,
          trustedPhysicalMeterData: false,
        },
      };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  app.get("/api/v1/session", { preHandler: requirePermission("meter:read") }, (request, reply) => {
    if (!request.actor) return reply.code(401).send({ error: "UNAUTHENTICATED" });
    return reply.code(200).send({
      authenticated: true,
      actorId: request.actor.actorId,
      role: request.actor.role,
      canImport: hasPermission(request.actor, "ami:import"),
      canControlRelay: hasPermission(request.actor, "relay:control"),
    });
  });

  app.get("/api/v1/synthetic-scenarios", { preHandler: requirePermission("meter:read") }, () => ({
    scenarios: SYNTHETIC_SCENARIOS,
  }));

  app.post(
    "/api/v1/synthetic-runs",
    { preHandler: requirePermission("ami:import") },
    (request, reply) => {
      if (!request.actor) return reply.code(401).send({ error: "UNAUTHENTICATED" });
      if (operationalSyntheticRunInFlight) {
        return reply.code(409).send({
          error: "OPERATION_IN_PROGRESS",
          message: "Başka bir sentetik test oluşturma işlemi devam ediyor",
        });
      }
      const body = syntheticRunBodySchema.parse(request.body);
      operationalSyntheticRunInFlight = true;
      try {
        const result = runSyntheticPackageForScope(body, request.actor.actorId, "operational");
        return reply.code(result.statusCode).send(result.body);
      } finally {
        operationalSyntheticRunInFlight = false;
      }
    },
  );

  app.get("/api/v1/viewer/simulation-status", { preHandler: requireAdmin() }, () => ({
    meterId: options.expectedMeterId,
    scope: "viewer",
    ...options.database.getViewerSimulationStatus(options.expectedMeterId),
  }));

  app.post("/api/v1/viewer/simulation-runs", { preHandler: requireAdmin() }, (request, reply) => {
    if (!request.actor) return reply.code(401).send({ error: "UNAUTHENTICATED" });
    if (viewerSyntheticRunInFlight) {
      return reply.code(409).send({
        error: "OPERATION_IN_PROGRESS",
        message: "Başka bir Viewer simülasyonu oluşturma işlemi devam ediyor",
      });
    }
    const body = syntheticRunBodySchema.parse(request.body);
    viewerSyntheticRunInFlight = true;
    try {
      const result = runSyntheticPackageForScope(body, request.actor.actorId, "viewer");
      return reply.code(result.statusCode).send(result.body);
    } finally {
      viewerSyntheticRunInFlight = false;
    }
  });

  app.get(
    "/api/v1/dashboard",
    { preHandler: requirePermission("meter:read") },
    (request, reply) => {
      const query = z
        .object({
          runId: z
            .string()
            .regex(/^SIM-[0-9]{4}-[0-9]{8}T[0-9]{6}-[0-9A-F]{8}$/)
            .optional(),
        })
        .parse(request.query);
      const scope: SimulationScope = request.actor?.role === "viewer" ? "viewer" : "operational";
      if (
        query.runId &&
        !options.database.isRunAccessibleInScope(options.expectedMeterId, query.runId, scope)
      ) {
        if (scope === "viewer" && options.database.hasSimulationRun(query.runId)) {
          return reply.code(403).send({
            error: "SCOPE_FORBIDDEN",
            message: "Viewer cannot access operational simulation runs",
          });
        }
        return reply
          .code(404)
          .send({ error: "RUN_NOT_FOUND", message: "Simulation run was not found" });
      }
      return reply.code(200).send({
        dataStatus: "Simulated",
        trustedPhysicalMeterData: false,
        ...options.database.dashboard(options.expectedMeterId, query.runId, scope, nowProvider()),
      });
    },
  );

  app.get("/api/v1/simulation-runs", { preHandler: requirePermission("meter:read") }, (request) => {
    const scope: SimulationScope = request.actor?.role === "viewer" ? "viewer" : "operational";
    return {
      runs: options.database.listSimulationRuns(options.expectedMeterId, scope),
      activeTariffId: options.database.getGlobalActiveTariffId(),
    };
  });

  app.post(
    "/api/v1/simulation-runs/:runId/select",
    { preHandler: requirePermission("simulation:manage") },
    (request, reply) => {
      const params = z.object({ runId: z.string().min(1).max(96) }).parse(request.params);
      if (!request.actor) return reply.code(401).send({ error: "UNAUTHENTICATED" });
      if (
        !options.database.selectSimulationRun(
          options.expectedMeterId,
          params.runId,
          request.actor.actorId,
        )
      ) {
        return reply
          .code(404)
          .send({ error: "RUN_NOT_FOUND", message: "Simulation run was not found" });
      }
      return reply.code(200).send({ selected: true, runId: params.runId });
    },
  );

  app.get(
    "/api/v1/simulation-runs/:runId/measurements",
    { preHandler: requirePermission("meter:read") },
    (request, reply) => {
      const params = z.object({ runId: z.string().min(1).max(96) }).parse(request.params);
      const query = z
        .object({
          bucketMinutes: z.coerce
            .number()
            .int()
            .refine((value) => [1, 15, 60].includes(value))
            .default(15),
        })
        .parse(request.query);
      const scope: SimulationScope = request.actor?.role === "viewer" ? "viewer" : "operational";
      if (!options.database.isRunAccessibleInScope(options.expectedMeterId, params.runId, scope)) {
        if (scope === "viewer" && options.database.hasSimulationRun(params.runId)) {
          return reply.code(403).send({
            error: "SCOPE_FORBIDDEN",
            message: "Viewer cannot access operational simulation runs",
          });
        }
        return reply
          .code(404)
          .send({ error: "RUN_NOT_FOUND", message: "Simulation run was not found" });
      }
      return reply.code(200).send({
        runId: params.runId,
        bucketMinutes: query.bucketMinutes,
        measurements: options.database.simulationSeries(
          params.runId,
          query.bucketMinutes as 1 | 15 | 60,
        ),
      });
    },
  );

  function importPacket(packetValue: unknown): { statusCode: number; body: unknown } {
    const packet = signedAmiPacketSchema.parse(packetValue);
    if (packet.envelope.meterId !== options.expectedMeterId) {
      return { statusCode: 400, body: { error: "METER_MISMATCH", message: "Unexpected meter" } };
    }
    if (!options.hmacKey) {
      return {
        statusCode: 503,
        body: {
          error: "HMAC_NOT_CONFIGURED",
          message: "AMI integrity verification is unavailable",
        },
      };
    }
    if (!verifyAmiEnvelope(packet.envelope, packet.signatureBase64, options.hmacKey)) {
      return {
        statusCode: 401,
        body: { error: "INVALID_HMAC", message: "AMI signature is invalid" },
      };
    }
    const result = options.database.ingestEnvelope(packet.envelope);
    if (!result.inserted) {
      return {
        statusCode: 409,
        body: { error: "REPLAY_DETECTED", message: "Packet or sequence was already processed" },
      };
    }
    return { statusCode: 201, body: { packetId: packet.envelope.packetId, imported: true } };
  }

  app.post(
    "/api/v1/ami/import",
    { preHandler: requirePermission("ami:import") },
    (request, reply) => {
      const result = importPacket(request.body);
      return reply.code(result.statusCode).send(result.body);
    },
  );

  app.get("/api/v1/ami/import-files", { preHandler: requirePermission("ami:import") }, () => {
    if (!existsSync(importDirectory)) return { files: [] };
    const entries = readdirSync(importDirectory, { withFileTypes: true });
    const candidates = entries
      .filter(
        (entry) =>
          entry.isFile() &&
          (/^meta_\d{4}-\d{2}-\d{2}(?:_TEST)?\.json$/.test(entry.name) ||
            /^ornek_[a-zA-Z0-9_]+_meta_TEST\.json$/.test(entry.name)),
      )
      .map((entry) => entry.name)
      .sort()
      .reverse();

    const files = candidates.map((fileName) => {
      try {
        const loaded = readLimitedImportFile(importDirectory, fileName, {
          maxBytes: 512 * 1024,
        });
        const parsed = JSON.parse(loaded.contents) as Record<string, unknown>;
        const runId = typeof parsed.run_id === "string" ? parsed.run_id : null;
        const day = typeof parsed.gun === "string" ? parsed.gun : null;
        const dataType =
          parsed.veri_turu === "model" || parsed.veri_turu === "test" ? parsed.veri_turu : null;
        const source = typeof parsed.kaynak === "string" ? parsed.kaynak : "";
        const timezone = typeof parsed.saat_dilimi === "string" ? parsed.saat_dilimi : "+03:00";
        const isFixture = parsed.ornek !== undefined;
        const measurementCount =
          typeof parsed.satir_sayisi === "number" ? parsed.satir_sayisi : null;
        const eventCount = typeof parsed.olay_sayisi === "number" ? parsed.olay_sayisi : null;
        const summary = extractRunMetadataSummary({
          source,
          data_type: dataType,
          is_fixture: isFixture ? 1 : 0,
          timezone,
          metadata_filename: fileName,
          metadata_json: loaded.contents,
        });
        return {
          fileName,
          readable: true,
          runId,
          day,
          dataType,
          isFixture,
          measurementCount,
          eventCount,
          source,
          sourceKind: summary.source_kind,
          matlabVersion: summary.matlab_version,
          executedAt: summary.executed_at,
          alreadyImported: runId ? options.database.hasSimulationRun(runId) : false,
        };
      } catch {
        return {
          fileName,
          readable: false,
          runId: null,
          day: null,
          dataType: null,
          isFixture: false,
          measurementCount: null,
          eventCount: null,
          source: "",
          sourceKind: "unknown" as const,
          matlabVersion: null,
          executedAt: null,
          alreadyImported: false,
        };
      }
    });
    return { files };
  });

  app.post(
    "/api/v1/ami/import-file",
    { preHandler: requirePermission("ami:import") },
    (request, reply) => {
      const body = z
        .object({ metadataFileName: z.string().min(1).max(128) })
        .strict()
        .parse(request.body);
      if (!request.actor) return reply.code(401).send({ error: "UNAUTHENTICATED" });
      try {
        const imported = loadSimulinkImportPackage(
          importDirectory,
          body.metadataFileName,
          options.expectedMeterId,
        );
        const result = options.database.ingestSimulinkPackage(
          imported,
          request.actor.actorId,
          "operational",
          nowProvider(),
        );
        if (!result.inserted) {
          return reply.code(409).send({
            error: "RUN_ALREADY_IMPORTED",
            message: "This Simulink run was already imported",
            runId: result.runId,
          });
        }
        const summary = extractRunMetadataSummary({
          source: imported.metadata.kaynak,
          data_type: imported.metadata.veri_turu,
          is_fixture: imported.fixture ? 1 : 0,
          timezone: imported.metadata.saat_dilimi,
          metadata_filename: imported.metadataFileName,
          metadata_json: imported.metadataJson,
        });
        return reply.code(201).send({
          imported: true,
          runId: result.runId,
          measurementCount: result.measurements,
          eventCount: result.events,
          dataSource: imported.metadata.kaynak,
          sourceKind: summary.source_kind,
          trustedPhysicalMeterData: false,
        });
      } catch (error) {
        if (!(error instanceof SimulinkImportError)) throw error;
        options.database.recordImportFailure(
          options.expectedMeterId,
          request.actor.actorId,
          body.metadataFileName,
          error.code,
        );
        return reply.code(422).send({ error: error.code, message: error.message });
      }
    },
  );

  app.get("/api/v1/tariffs", { preHandler: requirePermission("meter:read") }, () => ({
    tariffs: options.database.listTariffs(),
    activeTariffId: options.database.getGlobalActiveTariffId(),
  }));

  app.get("/api/v1/tariffs/active", { preHandler: requirePermission("meter:read") }, () =>
    options.database.getGlobalActiveTariff(nowProvider()),
  );

  app.post(
    "/api/v1/tariffs/active",
    { preHandler: requirePermission("tariff:manage") },
    (request, reply) => {
      if (!request.actor) return reply.code(401).send({ error: "UNAUTHENTICATED" });
      const body = z.object({ tariffId: z.string().uuid() }).strict().parse(request.body);
      try {
        return reply
          .code(200)
          .send(
            options.database.setGlobalActiveTariff(
              body.tariffId,
              request.actor.actorId,
              nowProvider(),
            ),
          );
      } catch (error) {
        if (error instanceof TariffNotFoundError) {
          return reply.code(404).send({
            error: "TARIFF_NOT_FOUND",
            message: error.message,
          });
        }
        if (error instanceof TariffArchivedError) {
          return reply.code(409).send({
            error: "TARIFF_ARCHIVED",
            message: error.message,
          });
        }
        if (error instanceof TariffValidityError) {
          return reply.code(422).send({
            error: error.code,
            message: error.message,
          });
        }
        throw error;
      }
    },
  );

  app.post(
    "/api/v1/tariffs",
    { preHandler: requirePermission("tariff:manage") },
    (request, reply) => {
      if (!request.actor) return reply.code(401).send({ error: "UNAUTHENTICATED" });
      const tariff = tariffConfigSchema.parse(request.body);
      if (isTariffStartDateInPast(tariff.validFrom, nowProvider())) {
        return reply.code(422).send({
          error: "TARIFF_START_DATE_IN_PAST",
          message:
            "Yeni tarifeler geçmiş bir tarihten itibaren geçerli olacak şekilde oluşturulamaz.",
        });
      }
      if (!options.database.saveTariff(tariff, request.actor.actorId)) {
        return reply
          .code(409)
          .send({ error: "TARIFF_EXISTS", message: "Tariff ID already exists" });
      }
      return reply.code(201).send({ created: true, tariff });
    },
  );

  app.delete(
    "/api/v1/tariffs/:tariffId",
    { preHandler: requirePermission("tariff:manage") },
    (request, reply) => {
      if (!request.actor) return reply.code(401).send({ error: "UNAUTHENTICATED" });
      const params = z.object({ tariffId: z.string().uuid() }).parse(request.params);
      const result = options.database.deleteOrArchiveTariff(params.tariffId, request.actor.actorId);
      if (result.status === "not_found") {
        return reply.code(404).send({
          error: "TARIFF_NOT_FOUND",
          message: "Tarife bulunamadı veya zaten kaldırılmış.",
        });
      }
      if (result.status === "protected") {
        return reply.code(409).send({ error: result.code, message: result.message });
      }
      return reply.code(200).send({
        removed: true,
        action: result.status,
        tariffId: result.tariffId,
        name: result.name,
      });
    },
  );

  app.post(
    "/api/v1/simulation-runs/:runId/bills",
    { preHandler: requirePermission("billing:write") },
    (request, reply) => {
      if (!request.actor) return reply.code(401).send({ error: "UNAUTHENTICATED" });
      const params = z.object({ runId: z.string().min(1).max(96) }).parse(request.params);
      const body = z.object({ tariffId: z.string().uuid() }).strict().parse(request.body);
      try {
        return reply.code(200).send(
          options.database.calculateRunBill(params.runId, body.tariffId, {
            scope: "operational",
          }),
        );
      } catch (error) {
        if (error instanceof TariffArchivedError) {
          return reply.code(409).send({
            error: "TARIFF_ARCHIVED",
            message: error.message,
          });
        }
        if (error instanceof RangeError) {
          return reply.code(422).send({
            error: "TARIFF_NOT_VALID_FOR_PERIOD",
            message: error.message,
          });
        }
        return reply
          .code(404)
          .send({ error: "RUN_OR_TARIFF_NOT_FOUND", message: "Run or tariff was not found" });
      }
    },
  );

  app.post(
    "/api/v1/control-commands",
    { preHandler: requirePermission("relay:control") },
    async (request, reply) => {
      const command = controlCommandSchema.parse(request.body);
      if (!request.actor) return reply.code(401).send({ error: "UNAUTHENTICATED" });
      if (command.actorId !== request.actor.actorId) {
        return reply
          .code(403)
          .send({ error: "ACTOR_MISMATCH", message: "Actor identity is server verified" });
      }
      if (command.meterId !== options.expectedMeterId) {
        return reply.code(400).send({ error: "METER_MISMATCH", message: "Unexpected meter" });
      }

      syncPendingRelayResponses();

      const existing = options.database.findCommandResult(command.commandId);
      if (existing) {
        return reply.code(200).send({
          ...existing,
          outcome: "duplicate",
          code: "DUPLICATE_COMMAND",
          message: "Command was already processed; relay was not operated again",
        });
      }
      if (!options.database.beginCommand(command)) {
        return reply.code(409).send({
          error: "DUPLICATE_COMMAND",
          message: "Command is already pending or completed",
        });
      }

      const status = options.database.getMeterStatus(options.expectedMeterId);
      if (!status) throw new Error("Configured meter is missing");
      const inFlight = options.database.inFlightRelayState(command.meterId, command.commandId);
      const decision = evaluateControlCommand(command, status, inFlight);
      if (!decision.allowed) {
        const rejected = resultFor(command, {
          outcome: "rejected",
          code: decision.code,
          relayState: status.relayState,
          message: decision.message,
        });
        options.database.completeCommand(command, rejected);
        return reply.code(409).send(rejected);
      }

      const adapterResult = await adapter.applyRelayCommand(command);
      const accepted = resultFor(command, {
        outcome: adapterResult.status,
        code: adapterResult.code,
        relayState: adapterResult.relayState,
        message: adapterResult.message,
      });
      options.database.completeCommand(command, accepted);
      return reply.code(202).send(accepted);
    },
  );

  app.get(
    "/api/v1/control-commands/:commandId",
    { preHandler: requirePermission("meter:read") },
    (request, reply) => {
      const params = z.object({ commandId: z.string().uuid() }).parse(request.params);
      const status = options.database.commandStatus(params.commandId);
      return status
        ? reply.code(200).send(status)
        : reply.code(404).send({ error: "COMMAND_NOT_FOUND", message: "Command was not found" });
    },
  );

  app.get("/api/v1/audit-events", { preHandler: requirePermission("audit:read") }, (request) => {
    const query = z
      .object({ limit: z.coerce.number().int().min(1).max(500).default(100) })
      .parse(request.query);
    return { events: options.database.listAudit(query.limit) };
  });

  app.setNotFoundHandler(async (_request, reply) => {
    await reply.code(404).send({ error: "NOT_FOUND", message: "Route was not found" });
  });

  return app;
}

export function validateUnsignedEnvelopeForTestOnly(value: unknown) {
  return amiEnvelopeSchema.parse(value);
}

export type { SignedAmiPacket };
