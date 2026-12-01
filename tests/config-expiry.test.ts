import { DateTime } from "luxon";
import { describe, expect, it, vi } from "vitest";
import { ConfigService, type VpnOperations } from "../src/config-service.js";
import type { AppDatabase } from "../src/database.js";
import type { VpnConfigRecord } from "../src/domain.js";
import type { VpnServerTarget } from "../src/openvpn.js";

const now = DateTime.now();
const expired = now.minus({ days: 2 }).toISO();
const renewed = now.plus({ days: 30 }).toISO();

function fixture() {
  let current = {
    id: "test-config", clientName: "existing", serverKey: "test",
    expiresAt: expired, revokedAt: null, status: "active",
  } as VpnConfigRecord;
  const db = {
    getConfig: vi.fn(async () => ({ ...current })),
    markExpired: vi.fn(async (_id: string, revoked: boolean) => {
      current = { ...current, status: "expired", revokedAt: revoked ? expired : null };
    }),
    markRevoked: vi.fn(async () => { current = { ...current, status: "revoked" }; }),
    reserveClientName: vi.fn(async () => true),
    updateExpiry: vi.fn(async (_id: string, expiresAt: string) => {
      current = { ...current, expiresAt, status: "active", revokedAt: null };
    }),
    replaceClient: vi.fn(async (_id: string, clientName: string, _key: string, expiresAt: string) => {
      current = { ...current, clientName, expiresAt, status: "active", revokedAt: null };
    }),
  };
  const vpn = {
    suspendClient: vi.fn<VpnOperations["suspendClient"]>().mockResolvedValue("suspended"),
    resumeClient: vi.fn<VpnOperations["resumeClient"]>().mockResolvedValue("resumed"),
    revokeClient: vi.fn<VpnOperations["revokeClient"]>().mockResolvedValue(undefined),
    createClient: vi.fn<VpnOperations["createClient"]>()
      .mockResolvedValue(Buffer.from("client\nremote vpn.test 443\n")),
  };
  const target = { key: "test" } as VpnServerTarget;
  const service = new ConfigService(db as unknown as AppDatabase, vpn as unknown as VpnOperations, {
    resolveTarget: async () => target,
    usableTargets: async () => [target],
  });
  return { service, db, vpn, target, initial: current };
}

describe("renewal after expiration", () => {
  it("suspends the certificate and renews the same file even if renewal races with the job", async () => {
    const { service, vpn, target, initial } = fixture();
    const [, config] = await Promise.all([
      service.suspendExpired(initial.id, now),
      service.changeExpiry(initial, renewed),
    ]);
    expect(vpn.suspendClient).toHaveBeenCalledWith(target, "existing");
    expect(vpn.resumeClient).toHaveBeenCalledWith(target, "existing");
    expect(config).toMatchObject({ clientName: "existing", expiresAt: renewed, status: "active" });
    expect(vpn.createClient).not.toHaveBeenCalled();
    expect(vpn.revokeClient).not.toHaveBeenCalled();
  });

  it("creates a replacement when the old certificate has already been revoked", async () => {
    const { service, db, vpn, initial } = fixture();
    await db.markExpired(initial.id, true);
    const config = await service.changeExpiry(initial, renewed);
    expect(config.clientName).not.toBe(initial.clientName);
    expect(vpn.resumeClient).not.toHaveBeenCalled();
    expect(vpn.createClient).toHaveBeenCalledOnce();
  });

  it("still permanently revokes a suspended certificate on manual revoke", async () => {
    const { service, vpn, target, initial } = fixture();
    await service.suspendExpired(initial.id, now);
    await service.revoke(initial);
    expect(vpn.revokeClient).toHaveBeenCalledWith(target, "existing");
    await expect(service.changeExpiry(initial, renewed)).rejects.toThrow("Конфиг отозван");
  });
});
