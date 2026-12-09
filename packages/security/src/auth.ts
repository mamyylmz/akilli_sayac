import { createHash, timingSafeEqual } from "node:crypto";

export const roles = ["viewer", "operator", "admin"] as const;
export type Role = (typeof roles)[number];
export type Permission =
  | "meter:read"
  | "ami:import"
  | "simulation:manage"
  | "billing:write"
  | "relay:control"
  | "audit:read"
  | "tariff:manage";

export interface Actor {
  actorId: string;
  role: Role;
}

export interface TokenRecord extends Actor {
  token: string;
}

const rolePermissions: Record<Role, ReadonlySet<Permission>> = {
  viewer: new Set(["meter:read"]),
  operator: new Set([
    "meter:read",
    "ami:import",
    "simulation:manage",
    "billing:write",
    "relay:control",
    "audit:read",
  ]),
  admin: new Set([
    "meter:read",
    "ami:import",
    "simulation:manage",
    "billing:write",
    "relay:control",
    "audit:read",
    "tariff:manage",
  ]),
};

export function hasPermission(actor: Actor, permission: Permission): boolean {
  return rolePermissions[actor.role].has(permission);
}

function tokenDigest(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export class LocalTokenAuth {
  readonly #records: Array<{ digest: Buffer; actor: Actor }>;

  constructor(records: TokenRecord[]) {
    const seenDigests = new Set<string>();
    this.#records = records.map((record) => {
      if (typeof record.actorId !== "string" || record.actorId.trim().length === 0) {
        throw new Error("Local token actorId must be a non-empty string");
      }
      if (!roles.includes(record.role)) {
        throw new Error("Invalid local token role");
      }
      if (typeof record.token !== "string" || record.token.length < 16) {
        throw new Error("Local bearer tokens must contain at least 16 characters");
      }
      const digest = tokenDigest(record.token);
      const digestHex = digest.toString("hex");
      if (seenDigests.has(digestHex)) {
        throw new Error("Duplicate local bearer token is not allowed");
      }
      seenDigests.add(digestHex);
      return {
        digest,
        actor: { actorId: record.actorId, role: record.role },
      };
    });
  }

  authenticate(authorization: string | undefined): Actor | undefined {
    if (!authorization?.startsWith("Bearer ")) return undefined;
    const supplied = tokenDigest(authorization.slice("Bearer ".length));
    for (const record of this.#records) {
      if (timingSafeEqual(supplied, record.digest)) return record.actor;
    }
    return undefined;
  }
}

export function localTokenAuthFromJson(value: string | undefined): LocalTokenAuth {
  if (!value) return new LocalTokenAuth([]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("AKILLI_SAYAC_LOCAL_TOKENS_JSON must be valid JSON");
  }
  if (!Array.isArray(parsed)) throw new Error("AKILLI_SAYAC_LOCAL_TOKENS_JSON must be an array");
  const records = parsed.map((item) => {
    if (
      typeof item !== "object" ||
      item === null ||
      typeof (item as TokenRecord).token !== "string" ||
      typeof (item as TokenRecord).actorId !== "string" ||
      !roles.includes((item as TokenRecord).role)
    ) {
      throw new Error("Invalid local token record");
    }
    return item as TokenRecord;
  });
  return new LocalTokenAuth(records);
}
