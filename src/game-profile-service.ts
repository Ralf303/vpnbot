import type { AppConfig } from "./config.js";
import type { AppDatabase } from "./database.js";
import type { Prisma } from "./generated/prisma/client.js";
import type { ServerManager } from "./server-manager.js";
import { runSshCommand } from "./ssh-run.js";

/** Legacy migration and scoped WireGuard server operations. */
export class GameProfileService {
  constructor(
    private readonly config: AppConfig,
    private readonly servers: ServerManager,
    private readonly db: AppDatabase
  ) {}

  get ready(): boolean {
    if (this.config.retiredEntryKey) return Boolean(process.env.GAME_NEW_SERVER_KEY);
    return Boolean(this.config.entryServerKey && this.config.gameSshHost);
  }

  get pilot(): boolean {
    return !this.config.retiredEntryKey && Boolean(process.env.GAME_NEW_SERVER_KEY) &&
      ["pilot", "all"].includes(process.env.GAME_MIGRATION_MODE ?? "");
  }

  get rollout(): boolean {
    return this.pilot && process.env.GAME_MIGRATION_MODE === "all";
  }

  private async locked<T>(slot: number, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.db.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(75123, ${slot}::integer)`;
      return fn(tx);
    }, { timeout: 100_000 });
  }

  async deliverMigration(telegramId: string, admin: boolean,
    send: (profile: Buffer, existing: Date | null | undefined) => Promise<void>): Promise<void> {
    if (!this.pilot || (admin ? telegramId !== this.config.adminTelegramId : !this.rollout)) {
      throw new Error("Переход пока недоступен");
    }
    const user = await this.db.getUserByTelegramId(telegramId);
    if (!user || (!admin && !user.gameEnabled)) throw new Error("Нет игрового доступа");
    const slot = admin ? 0 : user.id;
    await this.locked(slot, async tx => {
      if (!admin) {
        const current = await tx.user.findUniqueOrThrow({ where: { id: slot } });
        if (!current.gameEnabled || current.telegramId !== telegramId) throw new Error("Доступ изменился");
      }
      const migration = await tx.gameMigration.findUnique({ where: { slot } });
      // A delayed callback from the announcement must not resend a delivered file.
      // The regular download menu and the admin panel remain reusable.
      if (migration && !admin) return;
      const file = await this.execute(migration ? "get" : "enable", slot, true);
      await send(file, migration?.retireAt);
      if (!migration) {
        await tx.gameMigration.create({ data: { slot, retireAt: new Date(Date.now() + 3_600_000) } });
      }
    });
  }

  async retireDue(now = new Date()): Promise<void> {
    if (this.config.retiredEntryKey) return;
    const due = await this.db.prisma.gameMigration.findMany({ where: { retireAt: { lte: now } } });
    for (const { slot } of due) {
      try {
        await this.locked(slot, async tx => {
          const row = await tx.gameMigration.findUnique({ where: { slot } });
          if (!row?.retireAt || row.retireAt > now) return;
          await this.execute("disable", slot);
          if (slot === 0) await this.execute("forget-admin", slot, true);
          await tx.gameMigration.update({ where: { slot }, data: { retireAt: null } });
        });
      } catch {
        console.warn("Повторим удаление старого игрового профиля", slot);
      }
    }
  }

  async enable(userId: number): Promise<Buffer> {
    if (!this.rollout && !this.config.retiredEntryKey) return this.execute("enable", userId);
    return this.locked(userId, async tx => {
      const file = await this.execute("enable", userId, true);
      await tx.gameMigration.upsert({ where: { slot: userId }, create: { slot: userId }, update: {} });
      return file;
    });
  }

  async download(userId: number): Promise<Buffer> {
    if (this.config.retiredEntryKey) return this.execute("get", userId, true);
    const migrated = await this.db.prisma.gameMigration.findUnique({ where: { slot: userId } });
    return this.execute("get", userId, Boolean(migrated));
  }

  async disable(userId: number): Promise<void> {
    await this.locked(userId, async tx => {
      const row = await tx.gameMigration.findUnique({ where: { slot: userId } });
      if (row || this.rollout || this.config.retiredEntryKey) await this.execute("disable", userId, true);
      if (!this.config.retiredEntryKey && (!row || row.retireAt)) await this.execute("disable", userId);
      if (row) await tx.gameMigration.delete({ where: { slot: userId } });
    });
  }

  async activity(next: boolean): Promise<Map<number, number>> {
    const raw = JSON.parse((await this.execute("activity", 0, next)).toString("utf8"));
    const times = new Map<number, number>();
    for (const [slot, seconds] of Object.entries(raw)) {
      if (!/^[1-9]\d*$/.test(slot) || typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds < 0)
        throw new Error("Некорректная статистика WireGuard");
      times.set(Number(slot), seconds * 1000);
    }
    return times;
  }

  async control(action: "enable" | "get" | "disable" | "resume" | "suspend" | "inventory", slot: number): Promise<Buffer> {
    if (!process.env.GAME_NEW_SERVER_KEY || slot > 999_999_999 ||
        (slot === 0 && action !== "get" && action !== "inventory") || (action === "inventory" && slot !== 0)) {
      throw new Error("Недопустимая операция WireGuard");
    }
    return this.execute(action, slot, true);
  }

  private async execute(action: "enable" | "get" | "disable" | "forget-admin" | "activity" | "resume" | "suspend" | "inventory", userId: number, next = false): Promise<Buffer> {
    if (!Number.isSafeInteger(userId) || userId < 0) throw new Error("Некорректный пользователь");
    if (!next && this.config.retiredEntryKey) throw new Error("Старый игровой вход отключён");
    const key = next ? process.env.GAME_NEW_SERVER_KEY : this.config.entryServerKey;
    if (!key) throw new Error("Игровой профиль не настроен");
    const target = await this.servers.resolveTarget(key);
    if (!target) throw new Error("Московский сервер недоступен");
    return runSshCommand({
      host: next ? target.host : this.config.gameSshHost ?? target.host,
      port: target.port,
      username: target.username,
      privateKey: target.privateKey,
      hostFingerprint: target.hostFingerprint,
      command: `sudo /usr/local/sbin/vpnbot-game-helper ${action} ${userId}`,
      timeoutMs: action === "activity" ? 8_000 : 30_000,
      proxyUrl: undefined,
    });
  }
}
