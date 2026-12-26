import { DateTime } from "luxon";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDatabase } from "../src/database.js";
import type { GameProfileService } from "../src/game-profile-service.js";
import { gameMode, GameSubscriptionService } from "../src/game-subscription.js";
import { createCleanDatabase } from "./database-fixture.js";

const config = { adminTelegramId: "100", timezone: "Europe/Moscow" };
const now = new Date("2036-12-30T21:15:00Z"); // December 31 in Moscow.
const launchUntil = new Date("2037-01-30T20:59:59.999Z");
const paidUntil = new Date("2037-01-31T20:59:59.999Z");
const nextMonth = new Date("2037-02-28T20:59:59.999Z");
const day = 86_400_000;

// Model persistent peer identity across retries, suspension and bot restarts.
function gateway() {
  const peers = new Map<number, { file: Buffer; suspended: boolean }>();
  const seen = new Map<number, number>();
  let serial = 0;
  const seed = (slot: number) => {
    const file = Buffer.from("test-profile-" + ++serial);
    peers.set(slot, { file, suspended: false });
    return file;
  };
  const activity = vi.fn<GameProfileService["activity"]>().mockResolvedValue(seen);
  const control = vi.fn<GameProfileService["control"]>(async (action, slot) => {
    if (action === "inventory") {
      return Buffer.from(JSON.stringify({
        capacity: 252,
        profiles: Array.from(peers, ([slot, p]) => ({ slot, active: !p.suspended, suspended: p.suspended })),
      }));
    }
    if (!slot && action !== "get") throw new Error("forbidden administrative slot");
    const peer = peers.get(slot);
    if (action === "disable") {
      peers.delete(slot);
      return Buffer.alloc(0);
    }
    if (action === "enable" && !peer) return seed(slot);
    if (!peer) throw new Error("missing peer");
    if (action === "suspend" || action === "resume") {
      peer.suspended = action === "suspend";
      return Buffer.alloc(0);
    }
    if (peer.suspended) throw new Error("suspended peer");
    return peer.file;
  });
  return { peers, seen, control, activity, seed };
}

let db: AppDatabase;
let host: ReturnType<typeof gateway>;
let service: GameSubscriptionService;
let adminId: number;
let userId: number;

function restart() {
  return new GameSubscriptionService(db, host, config);
}

async function migrated(slot: number) {
  await db.prisma.gameMigration.create({ data: { slot } });
  return host.seed(slot);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubEnv("GAME_SUBSCRIPTIONS", "all");
  vi.stubEnv("GAME_EXPIRY_ENABLED", "true");
  db = await createCleanDatabase();
  host = gateway();
  service = restart();
  adminId = (await db.upsertUser({ telegramId: "100", firstName: "Owner" })).id;
  userId = (await db.upsertUser({ telegramId: "200", firstName: "Player" })).id;
  await migrated(0);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await db.close();
});

describe("WireGuard subscription migration", () => {
  it("previews a 30-day grant without writes and applies it once across simultaneous starts and later restarts", async () => {
    await db.setGameEnabled(userId, true);
    const file = await migrated(userId);
    const preview = await service.importExisting(false);
    expect(preview).toMatchObject({ granted: 1, applied: false, waiting: 0, issued: 1, until: launchUntil });
    expect(await db.prisma.gameProfile.count()).toBe(0);
    expect(await db.prisma.gameEvent.count()).toBe(0);

    const attempts = await Promise.all([service.importExisting(true), restart().importExisting(true)]);
    expect(attempts.map(a => a.alreadyApplied).sort()).toEqual([false, true]);
    expect(await service.listFor("200")).toMatchObject([{ slot: userId, userId, issued: true, expiresAt: launchUntil }]);
    expect(await service.listFor("100")).toMatchObject([{ slot: 0, userId: adminId, issued: true, expiresAt: null }]);
    expect(host.control.mock.calls.every(([op, slot]) => op === "inventory" && slot === 0)).toBe(true);

    const later = DateTime.now().plus({ days: 12 });
    expect(await restart().importExisting(true, later)).toMatchObject({ alreadyApplied: true, granted: 1, until: launchUntil });
    expect(await db.prisma.gameEvent.count({ where: { action: "launch-30" } })).toBe(1);
    expect(await service.downloadDefault("200")).toEqual(file);
    expect(host.control).toHaveBeenLastCalledWith("get", userId);
    expect(await service.stats()).toMatchObject({ users: 1, total: 1, active: 1, monthly: 100, eligible: 1, free: 250 });
  });

  it("reserves four unmigrated slots without touching the gateway until each owner asks for a file", async () => {
    const users = [userId];
    for (const id of ["201", "202", "203"]) users.push((await db.upsertUser({ telegramId: id, firstName: id })).id);
    for (const id of users) await db.setGameEnabled(id, true);
    expect(await service.importExisting(true)).toMatchObject({ issued: 0, waiting: 4, granted: 4 });
    expect(host.peers.size).toBe(1);
    expect(await db.prisma.gameProfile.count({ where: { issued: false } })).toBe(4);
    host.control.mockClear();
    await service.reconcile();
    await expect(service.download("201", userId)).rejects.toThrow();
    expect(host.control).not.toHaveBeenCalled();
    for (const [index, slot] of users.entries()) {
      const owner = String(200 + index);
      const [a, b] = await Promise.all([service.downloadDefault(owner), restart().download(owner, slot)]);
      expect(a).toEqual(b);
      expect(await service.get(slot)).toMatchObject({ userId: slot, issued: true, expiresAt: launchUntil });
      expect(await db.prisma.gameMigration.findUnique({ where: { slot } })).toMatchObject({ retireAt: null });
      expect(host.control.mock.calls.filter(([op, id]) => op === "enable" && id === slot)).toHaveLength(1);
    }
    expect(host.peers.size).toBe(5);
  });

  it("rejects foreign, missing or retiring peers before making any grant", async () => {
    host.seed(777);
    await expect(service.importExisting(true)).rejects.toThrow();
    host.peers.delete(777);
    await db.setGameEnabled(userId, true);
    await db.prisma.gameMigration.create({ data: { slot: userId } });
    await expect(service.importExisting(true)).rejects.toThrow();
    host.seed(userId);
    await db.prisma.gameMigration.update({ where: { slot: userId }, data: { retireAt: paidUntil } });
    await expect(service.importExisting(true)).rejects.toThrow();
    expect(await db.prisma.gameProfile.count()).toBe(0);
    expect(await db.prisma.gameEvent.count()).toBe(0);
  });

  it("keeps slot zero read-only and available to the owner only", async () => {
    await service.importExisting(true);
    const original = host.peers.get(0)!.file;
    expect(await service.download("100", 0)).toEqual(original);
    host.control.mockClear();
    await expect(service.download("200", 0)).rejects.toThrow();
    await expect(service.rename("100", 0, "x")).rejects.toThrow();
    for (const action of ["extend", "date", "permanent", "suspend", "resume", "rename", "revoke"] as const) {
      await expect(service.change(0, action, "1m", action)).rejects.toThrow();
    }
    await expect(service.sync(0)).rejects.toThrow();
    expect(await service.extendAll(30, "empty")).toBe(0);
    await service.reconcile(new Date("2040-01-01"));
    expect(host.control).not.toHaveBeenCalled();
    expect(await service.get(0)).toMatchObject({ userId: adminId, status: "active", expiresAt: null });
  });

  it("expires and renews an unclaimed legacy grant without creating a peer, then retries a failed first download", async () => {
    await db.setGameEnabled(userId, true);
    await service.importExisting(true);
    host.control.mockClear();
    vi.setSystemTime(new Date(+launchUntil + day));
    await service.reconcile();
    expect(await service.get(userId)).toMatchObject({ status: "expired", issued: false });
    await expect(service.download("200", userId)).rejects.toThrow();
    await service.change(userId, "extend", "1m", "late-renewal");
    expect(host.control).not.toHaveBeenCalled();
    host.control.mockRejectedValueOnce(new Error("SSH offline"));
    await expect(service.download("200", userId)).rejects.toThrow("SSH offline");
    expect(await service.get(userId)).toMatchObject({ status: "active", issued: false });
    expect(await db.prisma.gameMigration.findUnique({ where: { slot: userId } })).toBeNull();
    const file = await restart().download("200", userId);
    expect(await service.downloadDefault("200")).toEqual(file);
    expect(host.control.mock.calls).toEqual([["enable", userId], ["enable", userId], ["get", userId]]);
  });
});

describe("WireGuard subscription lifecycle", () => {
  it("counts permanent profiles as active while excluding them from billing, extensions and expiry", async () => {
    await service.importExisting(true);
    const { slot } = await service.create(userId, "A", null, "permanent-create");
    const file = await service.download("200", slot);
    host.seen.set(slot, Date.now());
    expect(await service.stats()).toMatchObject({ active: 1, permanent: 1, eligible: 0, monthly: 0, soon: 0, recent: 1 });
    expect(await service.extendAll(30, "bonus")).toBe(0);
    await restart().reconcile(new Date("2100-01-01"));
    expect(await service.get(slot)).toMatchObject({ expiresAt: null, status: "active" });
    await service.change(slot, "rename", "Бессрочный", "rename");
    await service.change(slot, "suspend", "", "pause");
    await expect(service.download("200", slot)).rejects.toThrow();
    await service.change(slot, "resume", "", "resume");
    expect(await service.download("200", slot)).toEqual(file);
    await service.change(slot, "revoke", "", "revoke");
    expect(host.peers.has(slot)).toBe(false);
    await expect(service.change(slot, "permanent", "", "reopen")).rejects.toThrow();
    await expect(db.prisma.gameProfile.update({ where: { slot: 0 }, data: { expiresAt: paidUntil } })).rejects.toThrow();
  });

  it("sets and clears permanent access while preserving both files and manual pauses", async () => {
    await service.importExisting(true);
    const { slot } = await service.create(userId, "A", paidUntil, "profile");
    const file = await service.download("200", slot);
    await service.change(slot, "suspend", "", "pause");
    await service.change(slot, "permanent", "", "no-date");
    expect(await service.get(slot)).toMatchObject({ expiresAt: null, status: "suspended" });
    expect(host.peers.get(slot)?.suspended).toBe(true);
    await service.change(slot, "extend", "1m", "from-today");
    expect(await service.get(slot)).toMatchObject({ expiresAt: paidUntil, status: "suspended" });
    await service.change(slot, "resume", "", "resume");
    vi.setSystemTime(new Date(+paidUntil + day));
    await service.reconcile();
    expect((await service.get(slot))?.status).toBe("expired");
    await service.change(slot, "permanent", "", "reactivate");
    expect(await service.get(slot)).toMatchObject({ expiresAt: null, status: "active" });
    expect(await service.download("200", slot)).toEqual(file);
    await service.change(slot, "date", "2037-02-28", "exact");
    expect((await service.get(slot))?.expiresAt).toEqual(nextMonth);
    expect(await service.stats()).toMatchObject({ active: 1, permanent: 0, eligible: 1, monthly: 100 });
  });

  it("numbers new profiles per user, ignoring slot zero and reserving revoked and manually chosen names", async () => {
    await service.importExisting(true);
    const one = await service.create(userId, null, paidUntil, "auto-1");
    expect(one.displayName).toBe("Игровой #1");
    await service.change(one.slot,"revoke","","remove-1");
    const second = await service.create(userId, null, null, "auto-2");
    expect(second.displayName).toBe("Игровой #2");
    await service.rename("200",second.slot,"Игровой #3");
    const [a,b,repeat] = await Promise.all([
      service.create(userId,null,paidUntil,"auto-a"),
      restart().create(userId,null,paidUntil,"auto-b"),
      restart().create(userId,null,paidUntil,"auto-a"),
    ]);
    expect(repeat.slot).toBe(a.slot);
    expect([a.displayName,b.displayName].sort()).toEqual(["Игровой #4","Игровой #5"]);
    expect((await service.create(adminId,null,null,"owner-1")).displayName).toBe("Игровой #1");
  });

  it("issues multiple slots per owner, handles duplicated actions and rejects another user's access", async () => {
    await service.importExisting(true);
    const [a, again] = await Promise.all([service.create(userId, "A", paidUntil, "a"), restart().create(userId, "A", paidUntil, "a")]);
    const b = await service.create(userId, "B", paidUntil, "b");
    expect(a.slot).toBeGreaterThanOrEqual(100_000_000);
    expect(again.slot).toBe(a.slot);
    expect(b.slot).not.toBe(a.slot);
    expect(host.control.mock.calls.filter(([op]) => op === "enable")).toHaveLength(2);
    expect((await service.listFor("200")).map(r => r.slot)).toEqual([a.slot, b.slot]);
    await expect(service.download("100", a.slot)).rejects.toThrow();
    await expect(service.rename("100", a.slot, "Чужой")).rejects.toThrow();
    await service.rename("200", a.slot, "  Гонки  ");
    await expect(service.rename("200", a.slot, "два\nимени")).rejects.toThrow();
    expect((await service.get(a.slot))?.displayName).toBe("Гонки");
    await Promise.all([service.change(a.slot, "extend", "1m", "paid"), restart().change(a.slot, "extend", "1m", "paid")]);
    expect((await service.get(a.slot))?.expiresAt).toEqual(nextMonth);
    expect((await service.get(b.slot))?.expiresAt).toEqual(paidUntil);
    await expect(service.change(b.slot, "extend", "1m", "paid")).rejects.toThrow();

    await service.change(a.slot, "revoke", "", "revoke-a");
    await restart().change(a.slot, "revoke", "", "revoke-a");
    expect(host.control.mock.calls.filter(([op]) => op === "disable")).toEqual([["disable", a.slot]]);
    expect((await db.getUserById(userId))?.gameEnabled).toBe(true);
    await expect(service.download("200", a.slot)).rejects.toThrow();
    await expect(service.change(a.slot, "extend", "1m", "resurrect")).rejects.toThrow();
    expect(await service.downloadDefault("200")).toEqual(host.peers.get(b.slot)?.file);
    await service.change(b.slot, "revoke", "", "revoke-b");
    expect((await db.getUserById(userId))?.gameEnabled).toBe(false);
    expect(await service.listFor("200")).toEqual([]);
  });

  it("retains the original slot, owner and file through a VK account merge", async () => {
    await service.importExisting(true);
    const vk = await db.upsertVkUser({ vkId: "333", peerId: "333", firstName: "VK" });
    const { slot } = await service.create(vk.id, "VK", paidUntil, "vk");
    const file = host.peers.get(slot)?.file;
    const tokenHash = "c".repeat(64);
    await db.createAccountLinkToken({ userId, provider: "vk", tokenHash, expiresAt: paidUntil });
    await db.consumeVkAccountLink({ tokenHash, vkId: "333", peerId: "333", firstName: "VK", now });
    expect(await service.listFor("200")).toMatchObject([{ userId, slot, expiresAt: paidUntil }]);
    expect((await db.getUserById(userId))?.gameEnabled).toBe(true);
    expect(await service.download("200", slot)).toEqual(file);
    expect((await service.get(0))?.userId).toBe(adminId);
  });

  it("keeps a manual pause across extensions, resumes the same file and suspends exactly at expiry + 24 hours", async () => {
    await service.importExisting(true);
    const { slot } = await service.create(userId, "A", paidUntil, "profile");
    const file = await service.download("200", slot);
    await service.change(slot, "suspend", "", "pause");
    await service.change(slot, "date", "2037-02-28", "new-date");
    expect(await service.get(slot)).toMatchObject({ status: "suspended", expiresAt: nextMonth });
    expect(host.peers.get(slot)?.suspended).toBe(true);
    await expect(service.download("200", slot)).rejects.toThrow();
    await service.change(slot, "resume", "", "unpause");
    expect(await service.download("200", slot)).toEqual(file);
    host.control.mockClear();
    vi.setSystemTime(new Date(+nextMonth + day - 1));
    await service.reconcile();
    expect(host.peers.get(slot)?.suspended).toBe(false);
    expect(host.control).not.toHaveBeenCalled();
    vi.setSystemTime(new Date(+nextMonth + day));
    await Promise.all([service.reconcile(), restart().reconcile()]);
    expect(host.control.mock.calls).toEqual([["suspend", slot]]);
    expect(await service.get(slot)).toMatchObject({ status: "expired", syncAction: null });
    await expect(service.download("200", slot)).rejects.toThrow();
    await service.change(slot, "extend", "1m", "renew");
    expect(await service.get(slot)).toMatchObject({ status: "active", expiresAt: new Date("2037-04-01T20:59:59.999Z") });
    expect(await service.download("200", slot)).toEqual(file);
  });

  it("recovers queued provisioning, suspension, restoration and removal after SSH errors and restarts", async () => {
    await service.importExisting(true);
    const offline = () => host.control.mockRejectedValueOnce(new Error("SSH offline"));
    offline();
    await expect(service.create(userId, "Игры", paidUntil, "add")).rejects.toThrow("SSH offline");
    const [row] = await service.list(userId);
    const slot = row!.slot;
    expect(row).toMatchObject({ syncAction: "enable", issued: false });
    await expect(service.download("200", slot)).rejects.toThrow();
    await restart().reconcile();
    const file = await service.download("200", slot);
    expect((await service.create(userId, "Игры", paidUntil, "add")).slot).toBe(slot);
    for (const action of ["suspend", "resume", "revoke"] as const) {
      offline();
      await expect(service.change(slot, action, "", action)).rejects.toThrow("SSH offline");
      expect((await service.get(slot))?.syncAction).toBe(action === "revoke" ? "disable" : action);
      await expect(service.download("200", slot)).rejects.toThrow();
      await restart().reconcile();
      expect((await service.get(slot))?.syncAction).toBeNull();
      if (action === "resume") expect(await service.download("200", slot)).toEqual(file);
    }
    expect(host.peers.has(slot)).toBe(false);
    expect(await db.prisma.gameEvent.count({ where: { slot } })).toBe(4);
  });

  it("removes a peer if SSH lost its response after first provisioning and the admin then revokes it", async () => {
    await service.importExisting(true);
    host.control.mockImplementationOnce(async (_op, slot) => {
      host.seed(slot);
      throw new Error("response lost");
    });
    await expect(service.create(userId, "A", paidUntil, "create-lost")).rejects.toThrow("response lost");
    const [row] = await service.list(userId);
    expect(row?.issued).toBe(false);
    expect(host.peers.has(row!.slot)).toBe(true);
    await restart().change(row!.slot, "revoke", "", "revoke-lost");
    await service.reconcile();
    expect(host.peers.has(row!.slot)).toBe(false);
    expect(await service.get(row!.slot)).toMatchObject({ status: "revoked", syncAction: null });
  });

  it("reserves each address even while paused or waiting for removal and reports offline telemetry separately", async () => {
    await service.importExisting(true);
    await db.prisma.gameProfile.createMany({
      data: Array.from({ length: 251 }, (_, index) => ({
        slot: index + 1, userId, displayName: "Reserved " + index, expiresAt: paidUntil,
        status: index === 0 ? "revoked" as const : "suspended" as const,
        syncAction: index === 0 ? "disable" : null,
      })),
    });
    host.control.mockClear();
    await expect(service.create(userId, "Too many", paidUntil, "full")).rejects.toThrow();
    expect(host.control).not.toHaveBeenCalled();
    host.control.mockRejectedValueOnce(new Error("SSH offline"));
    host.activity.mockRejectedValueOnce(new Error("SSH offline"));
    expect(await service.stats()).toMatchObject({ active: 0, suspended: 250, free: null, recent: null });
    await service.reconcile();
    expect(await service.create(userId, "After removal", paidUntil, "full")).toMatchObject({ status: "active" });
    expect((await service.stats()).free).toBe(0);
  });

  it("extends only current paid-term WireGuard profiles exactly once and leaves OpenVPN unchanged", async () => {
    await service.importExisting(true);
    const one = await service.create(userId, "A", paidUntil, "a");
    const two = await service.create(userId, "B", paidUntil, "b");
    const paused = await service.create(userId, "C", paidUntil, "c");
    await service.change(paused.slot, "suspend", "", "pause");
    const old = await service.create(userId, "D", launchUntil, "d");
    const vpn = await db.prisma.vpnConfig.create({ data: {
      userId, displayName: "Обычный", clientName: "regular", serverKey: "test", expiresAt: paidUntil, hiddenAt: nextMonth,
    } });
    vi.setSystemTime(new Date(+launchUntil + 1));
    host.seen.set(0, Date.now());
    host.seen.set(one.slot, Date.now() - 10_000);
    host.seen.set(two.slot, Date.now() - 200_000);
    expect(await service.stats()).toMatchObject({ eligible: 2, monthly: 200, active: 2, suspended: 1, expired: 1, recent: 1, soon: 2 });
    expect(await Promise.all([service.extendAll(14, "bonus"), restart().extendAll(14, "bonus")]).then(v => v.sort())).toEqual([0, 2]);
    for (const slot of [one.slot, two.slot]) expect((await service.get(slot))?.expiresAt).toEqual(new Date(+paidUntil + 14 * day));
    expect((await service.get(old.slot))?.expiresAt).toEqual(launchUntil);
    expect((await service.get(paused.slot))?.expiresAt).toEqual(paidUntil);
    expect((await service.get(0))?.expiresAt).toBeNull();
    expect(await db.prisma.vpnConfig.findUnique({ where: { id: vpn.id } })).toEqual(vpn);
  });

  it("defaults to off, limits the pilot, requires explicit enforcement and rejects invalid modes", async () => {
    await db.setGameEnabled(userId, true);
    const file = await migrated(userId);
    await service.importExisting(true);
    vi.setSystemTime(new Date(+launchUntil + 2 * day));
    vi.stubEnv("GAME_SUBSCRIPTIONS", undefined);
    expect(gameMode()).toBe("off");
    expect(service.visibleFor("100")).toBe(false);
    await service.reconcile();
    vi.stubEnv("GAME_SUBSCRIPTIONS", "pilot");
    expect(service.visibleFor("100")).toBe(true);
    expect(service.visibleFor("200")).toBe(false);
    await service.reconcile();
    expect(await service.downloadDefault("200")).toEqual(file);
    vi.stubEnv("GAME_SUBSCRIPTIONS", "all");
    vi.stubEnv("GAME_EXPIRY_ENABLED", undefined);
    expect(service.visibleFor("200")).toBe(true);
    await service.reconcile();
    expect(host.peers.get(userId)?.suspended).toBe(false);
    vi.stubEnv("GAME_EXPIRY_ENABLED", "true");
    await service.reconcile();
    expect(host.peers.get(userId)?.suspended).toBe(true);
    vi.stubEnv("GAME_SUBSCRIPTIONS", "invalid");
    expect(() => gameMode()).toThrow();
  });
});
