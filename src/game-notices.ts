import { GrammyError, type Bot } from "grammy";
import { DateTime } from "luxon";
import type { AppConfig } from "./config.js";
import type { AppDatabase } from "./database.js";
import type { Prisma } from "./generated/prisma/client.js";
import { daysUntilExpiry, formatDate, formatValidity, isRevocationDue } from "./time.js";

const fields = {
  slot: true, userId: true, issued: true, status: true, syncAction: true, displayName: true, expiresAt: true,
  user: { select: {
    telegramId: true, firstName: true, username: true,
    identities: { where: { provider: "telegram" }, select: { externalId: true, canMessage: true } },
  } },
} as const satisfies Prisma.GameProfileSelect;

type Profile = Prisma.GameProfileGetPayload<{ select: typeof fields }>;
type Notice = {
  profile: Profile;
  kind: string;
  localDate: string;
  category: "admin" | "reminder" | "expired" | "extend" | "date" | "ready";
  days: number;
};

function enabled() {
  return process.env.GAME_NOTICES_ENABLED === "true" && process.env.GAME_SUBSCRIPTIONS === "all";
}

const protocol = () => process.env.AWG_PUBLIC === "1" ? "AmneziaWG" : "WireGuard";
const issuePrefix = "tg:wg:issue:";
export const gameIssueId = (userId: number, key: string) => `${issuePrefix}${userId}:${key}`;

function canMessage({ user }: Profile) {
  return !!user.telegramId && (!user.identities.length ||
    user.identities.some(t => t.externalId === user.telegramId && t.canMessage));
}

function key({ profile, kind, localDate }: Notice) {
  return { slot: profile.slot, kind, localDate };
}

function customerMessage(items: Notice[], timezone: string) {
  const sections: string[] = [];
  const reminders = items.filter(i => i.category === "reminder");
  if (reminders.length) {
    const heading = reminders.length === 1
      ? `⚠️ Скоро закончится срок действия игрового VPN-конфига ${protocol()}`
      : `⚠️ Скоро закончится срок действия нескольких игровых VPN-конфигов ${protocol()}`;
    const lines = reminders.map(({ profile, days }) => {
      const date = formatDate(profile.expiresAt!.toISOString(), timezone);
      return `• «${profile.displayName}» — через ${days} ${days === 1 ? "день" : "дня"}, до ${date}`;
    });
    sections.push(`${heading}\n\n${lines.join("\n")}`);
  }
  const expired = items.filter(i => i.category === "expired");
  if (expired.length) {
    sections.push("⏸ Игровой VPN приостановлен. Срок действия подписки истёк.\n\n" +
      expired.map(({profile}) => `• «${profile.displayName}» — ${formatDate(profile.expiresAt!.toISOString(), timezone)}`).join("\n"));
  }
  const changes = items.filter(i => i.category === "date" || i.category === "extend");
  if (changes.length) {
    sections.push("✅ Срок действия игрового VPN обновлён\n\n" +
      changes.map(({profile}) => `• «${profile.displayName}» — до ${formatDate(profile.expiresAt!.toISOString(), timezone)}`).join("\n"));
  }
  if (expired.length || reminders.length) {
    sections.push("💳 Стоимость — 100 ₽ в месяц за конфиг. Для продления оплатите подписку и после оплаты сообщите администратору.");
  }
  return sections.join("\n\n");
}

export class GameNotices {
  private running = false;

  constructor(private readonly bot: Pick<Bot, "api">, private readonly db: AppDatabase, private readonly config: AppConfig) {}

  // Only new Telegram issues opt in. The admin handler and recovery job use the
  // same event key, even if the SSH operation finishes after a process restart.
  async sendReady(requestId?: string, now = DateTime.now()): Promise<boolean> {
    if (!enabled()) return true;
    const p = this.db.prisma;
    const events = await p.gameEvent.findMany({
      where: {
        requestId: { startsWith: issuePrefix, ...(requestId ? { equals: requestId } : {}) },
        action: "create", slot: { gt: 0 },
        createdAt: { gte: now.minus({hours:24}).toJSDate(), lte: now.toJSDate() },
      },
      select: {slot:true, requestId:true, createdAt:true},
    });
    if (!events.length) return true;
    const profiles = await p.gameProfile.findMany({
      where: { slot: { in: events.map(e => e.slot!) }, status: "active", issued: true, syncAction: null,
        notices: { none: { kind: "ready" } } },
      select: fields,
    });
    for (const profile of profiles) {
      const event = events.find(e => e.slot === profile.slot);
      if (!event?.requestId.startsWith(gameIssueId(profile.userId, "")) ||
          !profile.user.telegramId || !canMessage(profile) || (profile.expiresAt && +profile.expiresAt <= +now)) continue;
      const localDate = DateTime.fromJSDate(event.createdAt, {zone:this.config.timezone}).toISODate()!;
      if (!await this.deliver(profile.user.telegramId, [{profile, kind:"ready", localDate, category:"ready", days:0}])) return false;
    }
    return true;
  }

  async run(now = DateTime.now()): Promise<void> {
    if (!enabled() || this.running) return;
    this.running = true;
    try {
      if (!await this.sendReady(undefined, now)) return;
      const p = this.db.prisma;
      const local = now.setZone(this.config.timezone);
      const localDate = local.toISODate()!;
      // First authorised run establishes a durable boundary. No historical renewals or grants.
      const requestId = "notices-enabled-v1";
      await p.gameEvent.createMany({
        data: [{ requestId, action: "notices-start", createdAt: now.toJSDate() }], skipDuplicates: true,
      });
      const start = await p.gameEvent.findUniqueOrThrow({ where: { requestId }, select: { createdAt: true } });
      const since = new Date(Math.max(+start.createdAt, +now.minus({ hours: 24 })));
      const events = await p.gameEvent.findMany({
        where: { slot: { gt: 0 }, action: { in: ["expired", "extend", "date"] },
          createdAt: { gt: since, lte: now.toJSDate() } },
        orderBy: [{ createdAt: "desc" }, { requestId: "desc" }],
      });
      const profiles = await p.gameProfile.findMany({
        where: { slot: { gt: 0 }, status: { in: ["active", "expired"] }, expiresAt: { not: null }, syncAction: null },
        select: fields, orderBy: [{ expiresAt: "asc" }, { slot: "asc" }],
      });
      const batches = new Map<string, Notice[]>();
      const admins: Notice[] = [];
      for (const profile of profiles) {
        const { slot, status, expiresAt, user } = profile;
        if (!expiresAt || slot <= 0 || profile.syncAction || (status !== "active" && status !== "expired")) continue;
        const days = daysUntilExpiry(expiresAt.toISOString(), this.config.timezone, now);
        const remind = status === "active" && local.hour >= this.config.reminderHour && [1, 2, 3].includes(days);
        if (remind && days === 3) admins.push({ profile, kind: "admin_expires_3", localDate, category: "admin", days });
        if (!user.telegramId || !canMessage(profile)) continue;
        const batch = batches.get(user.telegramId) ?? [];
        if (remind) {
          batch.push({ profile, kind: `expires_${days}`, localDate, category: "reminder", days });
        }
        const event = events.find(e => e.slot === slot);
        if (event?.afterAt && +event.afterAt === +expiresAt) {
          const action = event.action;
          const ended = action === "expired" && status === "expired" && isRevocationDue(expiresAt.toISOString(), now);
          const changed = (action === "extend" || action === "date") && status === "active" && +expiresAt > +now &&
            event.beforeAt?.getTime() !== +expiresAt;
          if (ended || changed) {
            batch.push({ profile, kind: `event:${event.requestId}`, category: action, days,
              localDate: DateTime.fromJSDate(event.createdAt, { zone: this.config.timezone }).toISODate()! });
          }
        }
        if (batch.length) batches.set(user.telegramId, batch);
      }
      for (const item of admins) {
        if (!await this.deliver(this.config.adminTelegramId, [item])) return;
      }
      for (const [recipient, items] of batches) {
        // Keep even 40-character names containing non-BMP symbols below Telegram's message limit.
        for (let i = 0; i < items.length; i += 24) {
          if (!await this.deliver(recipient, items.slice(i, i + 24))) return;
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async deliver(recipient: string, batch: Notice[]): Promise<boolean> {
    if (!enabled()) return false;
    const p = this.db.prisma;
    // A unique claim protects against concurrent workers and restarts during Telegram delivery.
    let claimed = await p.gameNotice.createManyAndReturn({
      data: batch.map(key), skipDuplicates: true, select: { slot: true, kind: true, localDate: true },
    });
    if (!claimed.length) return true;
    let inFlight = false;
    try {
      const current = await p.gameProfile.findMany({
        where: { slot: { in: claimed.map(x => x.slot) } }, select: fields,
      });
      const items: Notice[] = [];
      for (const item of batch) {
        const row = current.find(x => x.slot === item.profile.slot);
        if (!row || row.status !== item.profile.status || row.syncAction || row.userId !== item.profile.userId ||
            (item.category === "ready" && (!row.issued || row.slot <= 0 || (row.expiresAt && +row.expiresAt <= Date.now()))) ||
            row.expiresAt?.getTime() !== item.profile.expiresAt?.getTime() ||
            (item.category !== "admin" && (!canMessage(row) || row.user.telegramId !== recipient))) continue;
        if (claimed.some(k => k.slot === row.slot && k.kind === item.kind && k.localDate === item.localDate)) {
          items.push({ ...item, profile: row });
        }
      }
      if (!enabled()) {
        await p.gameNotice.deleteMany({ where: { OR: claimed } });
        return false;
      }
      const stale = claimed.filter(k => !items.some(i => i.profile.slot === k.slot && i.kind === k.kind));
      if (stale.length) {
        await p.gameNotice.deleteMany({ where: { OR: stale } });
        claimed = items.map(key);
      }
      const first = items[0];
      if (!first) return true;
      if (first.category === "ready") {
        const { profile } = first;
        const validity = formatValidity(profile.expiresAt?.toISOString() ?? null, this.config.timezone);
        inFlight = true;
        await this.bot.api.sendMessage(recipient,
          `✅ Новый игровой конфиг готов.\n«${profile.displayName}» действует ${validity}.`,
          { reply_markup: { inline_keyboard: [
            [{ text: "🔎 Открыть конфиг", callback_data: `wg|card|${profile.slot}` }],
            [{ text: "🏠 Главное меню", callback_data: "m" }],
          ] } });
      } else if (first.category === "admin") {
        const { profile } = first;
        const { user } = profile;
        const identity = user.username ? `@${user.username}` : user.firstName;
        const reference = user.telegramId ? `Telegram ID ${user.telegramId}` : `ID ${profile.userId}`;
        const date = formatDate(profile.expiresAt!.toISOString(), this.config.timezone);
        inFlight = true;
        await this.bot.api.sendMessage(recipient,
          `⏳ У ${identity} (${reference}) осталось 3 дня до окончания игрового конфига «${profile.displayName}» (${date}).`,
          { reply_markup: { inline_keyboard: [[{ text: "📅 Продлить", callback_data: `wgax|period|${profile.slot}` }]] } });
      } else {
        const renew = items.some(i => i.category === "reminder" || i.category === "expired");
        const button = renew ? { text: "💬 Сообщить об оплате", url: this.config.contactUrl }
          : { text: "🎮 Игровой конфиг", callback_data: "wg" };
        inFlight = true;
        await this.bot.api.sendMessage(recipient, customerMessage(items, this.config.timezone),
          { reply_markup: { inline_keyboard: [[button]] } });
      }
    } catch (error) {
      // Do not replay an ambiguous network failure. Retry explicit temporary rejections on the next run.
      const code = error instanceof GrammyError ? error.error_code : 0;
      if (!inFlight || code === 429 || code >= 500) await p.gameNotice.deleteMany({ where: { OR: claimed } });
      if (!inFlight) throw error;
      console.error("Не удалось доставить уведомление " + protocol(), code || "статус неизвестен");
      if (code === 429) return false;
    }
    return true;
  }
}
