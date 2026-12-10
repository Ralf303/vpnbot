import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCleanDatabase } from "./database-fixture.js";
import { loadConfig } from "../src/config.js";
import type { AppDatabase } from "../src/database.js";
import { GameProfileService } from "../src/game-profile-service.js";
import type { ServerManager } from "../src/server-manager.js";
import { runSshCommand } from "../src/ssh-run.js";
import { announceGameMigration, gameAudience } from "../src/game-announcement.js";

vi.mock("../src/ssh-run.js", () => ({ runSshCommand: vi.fn() }));
const ssh = vi.mocked(runSshCommand);
const config = loadConfig({
  BOT_TOKEN: "test-token", ADMIN_TELEGRAM_ID: "100", DATABASE_URL: "postgresql://localhost/test",
  VPN_ENTRY_SERVER_KEY: "old", GAME_SSH_HOST: "old.test",
});
const servers = {
  resolveTarget: async (key: string) => ({ host: key + ".test" }),
} as ServerManager;
let db: AppDatabase;
let game: GameProfileService;

beforeEach(async () => {
  vi.stubEnv("GAME_MIGRATION_MODE", "pilot");
  vi.stubEnv("GAME_NEW_SERVER_KEY", "new");
  ssh.mockReset().mockResolvedValue(Buffer.from("profile"));
  db = await createCleanDatabase();
  await db.upsertUser({ telegramId: "100", firstName: "Admin" });
  game = new GameProfileService(config, servers, db);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await db.close();
});

it("only invites eligible legacy players after rollout and audience validation", async () => {
  const user = await db.upsertUser({ telegramId: "123", firstName: "Player" });
  await db.setGameEnabled(user.id, true);
  const api = { sendMessage: vi.fn() };
  expect(await gameAudience(db)).toEqual({ recipients: ["123"], unreachable: 0 });
  await expect(announceGameMigration(db, game, api, "test", ["123"])).rejects.toThrow();
  vi.stubEnv("GAME_MIGRATION_MODE", "all");
  await expect(announceGameMigration(db, game, api, "test", ["100"])).rejects.toThrow();
  expect(api.sendMessage).not.toHaveBeenCalled();
  await announceGameMigration(db, game, api, "test", ["123"]);
  expect(api.sendMessage.mock.calls[0]?.[2].reply_markup.inline_keyboard[0][0].callback_data).toBe("gm");
  expect(await db.prisma.gameMigration.count()).toBe(0);
  await game.deliverMigration("123", false, async () => {});
  expect((await gameAudience(db)).recipients).toEqual([]);
});

it("starts one hour only after admin delivery and retries cleanup across restarts", async () => {
  const send = vi.fn().mockRejectedValueOnce(new Error("delivery failed")).mockResolvedValue(undefined);
  await expect(game.deliverMigration("100", true, send)).rejects.toThrow("delivery failed");
  expect(await db.prisma.gameMigration.count()).toBe(0);
  const start = Date.now();
  await game.deliverMigration("100", true, send);
  const row = await db.prisma.gameMigration.findUniqueOrThrow({ where: { slot: 0 } });
  const deadline = row.retireAt!;
  expect(deadline.getTime()).toBeGreaterThanOrEqual(start + 3_600_000);
  expect(deadline.getTime()).toBeLessThanOrEqual(Date.now() + 3_600_000);
  const restarted = new GameProfileService(config, servers, db);
  await restarted.deliverMigration("100", true, send);
  expect(send).toHaveBeenLastCalledWith(Buffer.from("profile"), deadline);
  expect(ssh.mock.calls.at(-1)?.[0].command).toMatch(/ get 0$/);
  await restarted.retireDue(new Date(deadline.getTime() - 1));
  expect(ssh).toHaveBeenCalledTimes(3);
  ssh.mockRejectedValueOnce(new Error("offline"));
  await restarted.retireDue(deadline);
  expect(await db.prisma.gameMigration.findFirst()).toEqual(row);
  await restarted.retireDue(deadline);
  expect(ssh.mock.calls.at(-2)?.[0]).toMatchObject({ host: "old.test", command: expect.stringMatching(/ disable 0$/) });
  expect(ssh.mock.calls.at(-1)?.[0].command).toMatch(/ forget-admin 0$/);
  expect(await db.prisma.gameMigration.findFirst()).toEqual({ slot: 0, retireAt: null });
});

it("keeps the pilot private and binds the public button to the entitled user's own slot", async () => {
  const user = await db.upsertUser({ telegramId: "123", firstName: "Player" });
  await db.setGameEnabled(user.id, true);
  const send = vi.fn();
  await expect(game.deliverMigration("123", true, send)).rejects.toThrow();
  await expect(game.deliverMigration("123", false, send)).rejects.toThrow();
  expect(ssh).not.toHaveBeenCalled();
  await game.download(user.id);
  expect(ssh.mock.calls[0]?.[0].host).toBe("old.test");
  vi.stubEnv("GAME_MIGRATION_MODE", "all");
  await expect(game.deliverMigration("100", false, send)).rejects.toThrow();
  await Promise.all([game.deliverMigration("123", false, send), game.deliverMigration("123", false, send)]);
  expect(ssh.mock.calls.filter(([opts]) => opts.command.endsWith(" enable " + user.id))).toHaveLength(1);
  await game.download(user.id);
  expect(ssh.mock.calls.at(-1)?.[0].host).toBe("new.test");
  await game.disable(user.id);
  expect(await db.prisma.gameMigration.count()).toBe(0);
});
