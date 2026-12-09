#!/usr/bin/env node
/* global fetch */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = resolve(__dirname, "..");
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function stripWrappingQuotes(value) {
  if (
    value.length >= 2 &&
    ((value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"')))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

export function parseEnvContent(raw) {
  const result = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = stripWrappingQuotes(line.slice(eqIdx + 1).trim());
    if (key) result[key] = val;
  }
  return result;
}

function loadMergedEnv(envOverride, workspaceRoot = WORKSPACE_ROOT) {
  const fileEnv = {};
  const envPath = resolve(workspaceRoot, ".env");
  if (existsSync(envPath)) {
    Object.assign(fileEnv, parseEnvContent(readFileSync(envPath, "utf8")));
  }
  return { ...fileEnv, ...(envOverride ?? process.env) };
}

export function resolveLoopbackBaseUrl(env) {
  const host = (env.AKILLI_SAYAC_HOST || "127.0.0.1").trim();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Güvenlik sınırı ihlali: API adresi yalnızca loopback olabilir (127.0.0.1 / localhost / ::1). Alınan: ${host}`,
    );
  }
  const rawPort = env.AKILLI_SAYAC_PORT || "3000";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
    throw new Error(`Geçersiz AKILLI_SAYAC_PORT değeri: ${rawPort}`);
  }
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return `http://${formattedHost}:${port}`;
}

export function selectAdminTokenRecord(tokensJson, requestedActorId) {
  if (!tokensJson || !tokensJson.trim()) {
    throw new Error(
      "AKILLI_SAYAC_LOCAL_TOKENS_JSON yapılandırılmamış. .env dosyasındaki yerel token yapılandırmasını kontrol edin.",
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(tokensJson);
  } catch {
    throw new Error("AKILLI_SAYAC_LOCAL_TOKENS_JSON geçerli JSON biçiminde değil.");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("AKILLI_SAYAC_LOCAL_TOKENS_JSON bir JSON dizisi olmalıdır.");
  }

  const validAdmins = parsed.filter(
    (item) =>
      item &&
      typeof item === "object" &&
      item.role === "admin" &&
      typeof item.actorId === "string" &&
      item.actorId.trim().length > 0 &&
      typeof item.token === "string" &&
      item.token.length >= 16,
  );

  if (validAdmins.length === 0) {
    throw new Error(
      "Geçerli admin rolü token kaydı bulunamadı. Viewer CLI yalnızca .env içindeki admin kimliğiyle çalışır.",
    );
  }

  if (requestedActorId && requestedActorId.trim().length > 0) {
    const actor = requestedActorId.trim();
    const matched = validAdmins.find((item) => item.actorId === actor);
    if (!matched) {
      const available = validAdmins.map((item) => item.actorId).join(", ");
      throw new Error(
        `Belirtilen actorId ('${actor}') geçerli bir admin kaydıyla eşleşmiyor. Kullanılabilir admin actorId değerleri: ${available}`,
      );
    }
    return { actorId: matched.actorId, token: matched.token };
  }

  if (validAdmins.length > 1) {
    const available = validAdmins.map((item) => item.actorId).join(", ");
    throw new Error(
      `Birden fazla admin kaydı bulundu (${available}). Belirsizliği önlemek için AKILLI_SAYAC_VIEWER_CLI_ACTOR_ID veya --actor <actorId> ile açık seçim yapın.`,
    );
  }

  return { actorId: validAdmins[0].actorId, token: validAdmins[0].token };
}

function parseCliArgs(rawArgs) {
  const args = [];
  let actorFlag;
  for (let i = 0; i < rawArgs.length; i += 1) {
    const item = rawArgs[i];
    if (i === 0 && item === "--") continue;
    if (item === "--token" || item.startsWith("--token=")) {
      throw new Error(
        "Güvenlik kuralı: Token komut satırı argümanı olarak geçilemez. .env içindeki AKILLI_SAYAC_LOCAL_TOKENS_JSON kullanılır.",
      );
    }
    if (item === "--actor") {
      const next = rawArgs[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--actor bayrağı için bir actorId değeri girilmelidir.");
      }
      actorFlag = next;
      i += 1;
      continue;
    }
    if (item.startsWith("--actor=")) {
      actorFlag = item.slice("--actor=".length);
      continue;
    }
    args.push(item);
  }
  return { command: args[0], positional: args.slice(1), actorFlag };
}

async function apiJson(fetchImpl, baseUrl, path, token, init = {}) {
  let response;
  try {
    response = await fetchImpl(`${baseUrl}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.headers ?? {}),
      },
    });
  } catch (caught) {
    const reason = caught instanceof Error ? caught.message : "Bağlantı hatası";
    throw new Error(
      `Çalışan API sunucusuna (${baseUrl}) ulaşılamadı (${reason}). Önce API sunucusunun çalıştığından emin olun.`,
      { cause: caught },
    );
  }

  let body;
  try {
    body = await response.json();
  } catch {
    body = {};
  }

  if (!response.ok) {
    const code = typeof body.error === "string" ? body.error : `HTTP_${response.status}`;
    if (response.status === 401) {
      throw new Error(
        "Admin kimlik doğrulaması reddedildi (HTTP 401). .env tokenını kontrol edin.",
      );
    }
    if (response.status === 403) {
      throw new Error("Yetki reddedildi (HTTP 403). Bu işlem için admin rolü zorunludur.");
    }
    const msg = typeof body.message === "string" ? body.message : `İstek başarısız (${code})`;
    throw new Error(`${msg} [${code}]`);
  }

  return body;
}

export async function runViewerCli(rawArgs, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const env = loadMergedEnv(options.env, options.workspaceRoot ?? WORKSPACE_ROOT);
  const outLines = [];
  const errLines = [];

  try {
    const { command, positional, actorFlag } = parseCliArgs(rawArgs);
    if (!command || !["scenarios", "run", "status"].includes(command)) {
      errLines.push("Kullanım:");
      errLines.push("  pnpm viewer:scenarios");
      errLines.push("  pnpm viewer:run <scenario-id>");
      errLines.push("  pnpm viewer:status");
      return { exitCode: 1, stdout: outLines.join("\n"), stderr: errLines.join("\n") };
    }

    const baseUrl = options.baseUrl ?? resolveLoopbackBaseUrl(env);
    const admin = selectAdminTokenRecord(
      env.AKILLI_SAYAC_LOCAL_TOKENS_JSON,
      actorFlag ?? env.AKILLI_SAYAC_VIEWER_CLI_ACTOR_ID,
    );

    if (command === "scenarios") {
      const data = await apiJson(fetchImpl, baseUrl, "/api/v1/synthetic-scenarios", admin.token);
      const scenarios = Array.isArray(data.scenarios) ? data.scenarios : [];
      outLines.push("Kullanılabilir Viewer Simülasyon Senaryoları:");
      for (const item of scenarios) {
        outLines.push(`- ${item.id} : ${item.label}`);
        if (item.description) {
          outLines.push(`    ${item.description}`);
        }
      }
      return { exitCode: 0, stdout: outLines.join("\n"), stderr: "" };
    }

    if (command === "status") {
      const status = await apiJson(
        fetchImpl,
        baseUrl,
        "/api/v1/viewer/simulation-status",
        admin.token,
      );
      outLines.push(`Sayaç: ${status.meterId ?? "SIM-0001"} | Kapsam: VIEWER`);
      if (!status.hasActiveRun || !status.run) {
        outLines.push("Durum: Viewer kapsamında henüz aktif simülasyon bulunmuyor.");
      } else {
        const run = status.run;
        outLines.push(`Durum: Aktif`);
        outLines.push(`Run ID: ${run.run_id}`);
        outLines.push(
          `Senaryo: ${run.scenario_label ?? "Bilinmiyor"} (${run.scenario_id ?? run.data_type ?? "—"})`,
        );
        outLines.push(`Gün: ${run.day ?? "—"} | Çalıştırma zamanı: ${run.executed_at ?? "—"}`);
        outLines.push(
          `Ölçüm / Olay: ${run.measurement_count ?? 0} ölçüm · ${run.event_count ?? 0} olay`,
        );
      }
      return { exitCode: 0, stdout: outLines.join("\n"), stderr: "" };
    }

    // command === "run"
    const scenarioId = positional[0]?.trim();
    const scenariosData = await apiJson(
      fetchImpl,
      baseUrl,
      "/api/v1/synthetic-scenarios",
      admin.token,
    );
    const validScenarios = Array.isArray(scenariosData.scenarios) ? scenariosData.scenarios : [];
    const validIds = validScenarios.map((item) => item.id);

    if (!scenarioId || !validIds.includes(scenarioId)) {
      errLines.push(
        scenarioId ? `Geçersiz senaryo ID: '${scenarioId}'.` : "Senaryo ID belirtilmedi.",
      );
      errLines.push(`Geçerli senaryo ID değerleri: ${validIds.join(", ")}`);
      return { exitCode: 1, stdout: "", stderr: errLines.join("\n") };
    }

    const created = await apiJson(
      fetchImpl,
      baseUrl,
      "/api/v1/viewer/simulation-runs",
      admin.token,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scenario: scenarioId }),
      },
    );

    const matched = validScenarios.find((item) => item.id === created.scenario);
    outLines.push("Viewer simülasyonu başarıyla güncellendi (Operasyonel kapsam değişmedi).");
    outLines.push(
      `Senaryo: ${matched?.label ?? created.scenarioLabel ?? scenarioId} (${scenarioId})`,
    );
    outLines.push(`Run ID: ${created.runId}`);
    outLines.push(
      `Sonuç: ${created.measurementCount} ölçüm · ${created.eventCount} olay · Kapsam: VIEWER`,
    );
    return { exitCode: 0, stdout: outLines.join("\n"), stderr: "" };
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : "Bilinmeyen CLI hatası";
    errLines.push(`Hata: ${message}`);
    return { exitCode: 1, stdout: "", stderr: errLines.join("\n") };
  }
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  const result = await runViewerCli(process.argv.slice(2));
  if (result.stdout) console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  process.exitCode = result.exitCode;
}
