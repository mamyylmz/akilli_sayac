import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  AmiEnvelope,
  ControlCommand,
  MeterStatus,
  RelayAcknowledgementEnvelope,
} from "@akilli-sayac/contracts";
import {
  canonicalJson,
  evaluateControlCommand,
  hasPermission,
  LocalTokenAuth,
  localTokenAuthFromJson,
  relayAckHmacKeyFromHex,
  ReplayGuard,
  signAmiEnvelope,
  signRelayAcknowledgement,
  verifyAmiEnvelope,
  verifyRelayAcknowledgement,
} from "./index.js";

const key = Buffer.alloc(32, 7);
const metadata = {
  schemaVersion: "1.0.0" as const,
  meterId: "meter-demo-001",
};
const provenance = { kind: "synthetic" as const, trusted: false };
const exportedAt = "2026-11-19T15:00:00.000Z";

function envelope(): AmiEnvelope {
  const simulation = { simulationTimeHours: 3.5, exportedAt, provenance };
  const packetId = randomUUID();
  return {
    ...metadata,
    id: packetId,
    packetId,
    sequence: 1,
    simulationTimeHours: 3.5,
    generatedAt: exportedAt,
    transferredAt: exportedAt,
    measurement: {
      ...metadata,
      ...simulation,
      id: randomUUID(),
      voltageRmsV: 230,
      currentRmsA: 0.81,
      activePowerW: 149,
      reactivePowerVar: 111,
      apparentPowerVa: 185.8,
      displacementPowerFactor: 0.804,
      truePowerFactor: 0.804,
    },
    energy: {
      ...metadata,
      ...simulation,
      id: randomUUID(),
      totalActiveEnergyKWh: 0.52,
      inductiveReactiveEnergyKvarh: 0.1,
      capacitiveReactiveEnergyKvarh: 0,
    },
    tariff: {
      ...metadata,
      ...simulation,
      id: randomUUID(),
      t1KWh: 0,
      t2KWh: 0,
      t3KWh: 0.52,
    },
    status: {
      ...metadata,
      ...simulation,
      id: randomUUID(),
      relayState: "energized",
      gridState: "available",
      overloadActive: false,
    },
    events: [],
  };
}

describe("AMI integrity", () => {
  it("canonicalizes object keys deterministically", () => {
    expect(canonicalJson({ z: 1, a: { y: 2, b: 3 } })).toBe('{"a":{"b":3,"y":2},"z":1}');
  });

  it("rejects a changed envelope and malformed HMAC", () => {
    const original = envelope();
    const signature = signAmiEnvelope(original, key);
    expect(verifyAmiEnvelope(original, signature, key)).toBe(true);
    expect(
      verifyAmiEnvelope(
        { ...original, measurement: { ...original.measurement, activePowerW: 9999 } },
        signature,
        key,
      ),
    ).toBe(false);
    expect(verifyAmiEnvelope(original, "not-a-valid-signature", key)).toBe(false);
  });

  it("rejects a replayed packet key", () => {
    const guard = new ReplayGuard();
    expect(guard.accept("meter-demo-001:1")).toBe(true);
    expect(guard.accept("meter-demo-001:1")).toBe(false);
  });
});

describe("local authorization and relay safety", () => {
  it("does not authorize viewer credentials for relay control", () => {
    const auth = new LocalTokenAuth([
      { actorId: "viewer-1", role: "viewer", token: "viewer-token-for-tests" },
    ]);
    expect(auth.authenticate("Bearer wrong-token-value")).toBeUndefined();
    expect(auth.authenticate("Bearer viewer-token-for-tests")?.role).toBe("viewer");
  });

  it.each([
    ["unavailable", false, "GRID_UNAVAILABLE"],
    ["available", true, "OVERLOAD_ACTIVE"],
  ] as const)("blocks energizing when grid=%s overload=%s", (gridState, overloadActive, code) => {
    const now = new Date("2026-11-19T15:00:00.000Z");
    const commandId = randomUUID();
    const command: ControlCommand = {
      ...metadata,
      id: commandId,
      commandId,
      createdAt: now.toISOString(),
      expiresAt: "2026-11-19T15:01:00.000Z",
      actorId: "operator-1",
      requestedRelayState: "energized",
      reason: "Local safety test",
    };
    const status: MeterStatus = {
      ...metadata,
      id: randomUUID(),
      simulationTimeHours: 3.5,
      exportedAt,
      provenance,
      relayState: "deenergized",
      gridState,
      overloadActive,
    };
    expect(evaluateControlCommand(command, status, undefined, now).code).toBe(code);
  });

  it("enforces RBAC role permission matrix", () => {
    const viewer = { actorId: "v1", role: "viewer" as const };
    const operator = { actorId: "o1", role: "operator" as const };
    const admin = { actorId: "a1", role: "admin" as const };

    expect(hasPermission(viewer, "meter:read")).toBe(true);
    expect(hasPermission(viewer, "ami:import")).toBe(false);
    expect(hasPermission(viewer, "simulation:manage")).toBe(false);
    expect(hasPermission(viewer, "billing:write")).toBe(false);
    expect(hasPermission(viewer, "relay:control")).toBe(false);
    expect(hasPermission(viewer, "audit:read")).toBe(false);
    expect(hasPermission(viewer, "tariff:manage")).toBe(false);

    expect(hasPermission(operator, "meter:read")).toBe(true);
    expect(hasPermission(operator, "ami:import")).toBe(true);
    expect(hasPermission(operator, "simulation:manage")).toBe(true);
    expect(hasPermission(operator, "billing:write")).toBe(true);
    expect(hasPermission(operator, "relay:control")).toBe(true);
    expect(hasPermission(operator, "audit:read")).toBe(true);
    expect(hasPermission(operator, "tariff:manage")).toBe(false);

    expect(hasPermission(admin, "meter:read")).toBe(true);
    expect(hasPermission(admin, "ami:import")).toBe(true);
    expect(hasPermission(admin, "simulation:manage")).toBe(true);
    expect(hasPermission(admin, "billing:write")).toBe(true);
    expect(hasPermission(admin, "relay:control")).toBe(true);
    expect(hasPermission(admin, "audit:read")).toBe(true);
    expect(hasPermission(admin, "tariff:manage")).toBe(true);
  });

  it("validates local token configuration and never leaks secrets in errors", () => {
    const viewerTok = "viewer-secret-token-001";
    const operatorTok = "operator-secret-tok-001";
    const adminTok = "admin-secret-token-0001";

    // Valid three-role configuration
    const threeRoles = localTokenAuthFromJson(
      JSON.stringify([
        { actorId: "local-viewer", role: "viewer", token: viewerTok },
        { actorId: "local-operator", role: "operator", token: operatorTok },
        { actorId: "local-admin", role: "admin", token: adminTok },
      ]),
    );
    expect(threeRoles.authenticate(`Bearer ${viewerTok}`)?.role).toBe("viewer");
    expect(threeRoles.authenticate(`Bearer ${operatorTok}`)?.role).toBe("operator");
    expect(threeRoles.authenticate(`Bearer ${adminTok}`)?.role).toBe("admin");

    // Valid single-role configuration
    const singleRole = localTokenAuthFromJson(
      JSON.stringify([{ actorId: "local-operator", role: "operator", token: operatorTok }]),
    );
    expect(singleRole.authenticate(`Bearer ${operatorTok}`)?.actorId).toBe("local-operator");

    // Multiple distinct tokens for the same role and/or same actorId
    const secondViewerTok = "viewer-secret-token-002";
    const multiTokens = localTokenAuthFromJson(
      JSON.stringify([
        { actorId: "shared-viewer", role: "viewer", token: viewerTok },
        { actorId: "shared-viewer", role: "viewer", token: secondViewerTok },
      ]),
    );
    expect(multiTokens.authenticate(`Bearer ${viewerTok}`)?.actorId).toBe("shared-viewer");
    expect(multiTokens.authenticate(`Bearer ${secondViewerTok}`)?.actorId).toBe("shared-viewer");

    // Empty and whitespace actorId rejected without leaking token
    for (const badActorId of ["", "   ", "\t\n"]) {
      let caught: Error | undefined;
      try {
        localTokenAuthFromJson(
          JSON.stringify([{ actorId: badActorId, role: "viewer", token: viewerTok }]),
        );
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught?.message).not.toContain(viewerTok);

      expect(
        () => new LocalTokenAuth([{ actorId: badActorId, role: "viewer", token: viewerTok }]),
      ).toThrow();
    }

    // Duplicate token rejected without leaking token
    let dupError: Error | undefined;
    try {
      localTokenAuthFromJson(
        JSON.stringify([
          { actorId: "local-viewer", role: "viewer", token: viewerTok },
          { actorId: "local-admin", role: "admin", token: viewerTok },
        ]),
      );
    } catch (err) {
      dupError = err as Error;
    }
    expect(dupError).toBeInstanceOf(Error);
    expect(dupError?.message).not.toContain(viewerTok);

    // Invalid role rejected without leaking token
    let roleError: Error | undefined;
    try {
      localTokenAuthFromJson(
        JSON.stringify([{ actorId: "local-super", role: "superadmin", token: viewerTok }]),
      );
    } catch (err) {
      roleError = err as Error;
    }
    expect(roleError).toBeInstanceOf(Error);
    expect(roleError?.message).not.toContain(viewerTok);

    // Short token rejected without leaking token
    const shortSecret = "too-short-tok";
    let shortError: Error | undefined;
    try {
      localTokenAuthFromJson(
        JSON.stringify([{ actorId: "local-viewer", role: "viewer", token: shortSecret }]),
      );
    } catch (err) {
      shortError = err as Error;
    }
    expect(shortError).toBeInstanceOf(Error);
    expect(shortError?.message).not.toContain(shortSecret);

    // Malformed JSON rejected without leaking raw secret snippet
    let jsonError: Error | undefined;
    try {
      localTokenAuthFromJson(`[{"actorId":"a","role":"viewer","token":"${viewerTok}"}] trailing`);
    } catch (err) {
      jsonError = err as Error;
    }
    expect(jsonError).toBeInstanceOf(Error);
    expect(jsonError?.message).not.toContain(viewerTok);
  });
});

describe("relay acknowledgement authentication", () => {
  const ackKey = Buffer.alloc(32, 9);

  it("signs and verifies relay acknowledgement envelope", () => {
    const env: RelayAcknowledgementEnvelope = {
      schemaVersion: "1.0.0",
      commandId: randomUUID(),
      meterId: "SIM-0001",
      actorId: "operator-1",
      requestedRelayState: "deenergized",
      resultingRelayState: "deenergized",
      status: "applied",
      code: "APPLIED",
      acknowledgedAt: "2026-11-24T12:00:04+03:00",
      expiresAt: "2026-11-24T12:01:00+03:00",
      message: "Simulink model applied relay command",
    };
    const sig = signRelayAcknowledgement(env, ackKey);
    expect(verifyRelayAcknowledgement(env, sig, ackKey)).toBe(true);

    // Tampered payload
    expect(
      verifyRelayAcknowledgement({ ...env, resultingRelayState: "energized" }, sig, ackKey),
    ).toBe(false);

    // Wrong key
    expect(verifyRelayAcknowledgement(env, sig, Buffer.alloc(32, 1))).toBe(false);

    // Invalid signature string
    expect(verifyRelayAcknowledgement(env, "invalid-base64", ackKey)).toBe(false);
  });

  it("parses 64-character hex key correctly", () => {
    const hex = "ab".repeat(32);
    const parsed = relayAckHmacKeyFromHex(hex);
    expect(parsed.length).toBe(32);
    expect(() => relayAckHmacKeyFromHex("too-short")).toThrow();
  });
});
