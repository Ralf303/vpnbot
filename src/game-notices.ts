import { GrammyError, type Bot } from "grammy";
import { DateTime } from "luxon";
import type { AppConfig } from "./config.js";
import type { AppDatabase } from "./database.js";
import type { Prisma } from "./generated/prisma/client.js";
import { daysUntilExpiry, formatDate, isRevocationDue } from "./time.js";

const fields = {
  slot: true, userId: true, status: true, syncAction: true, displayName: true, expiresAt: true,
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
  category: "admin" | "reminder" | "expired" | "extend" | "date";
  days: number;
};

function enabled() {
  return process.env.GAME_NOTICES_ENABLED === "true" && process.env.GAME_SUBSCRIPTIONS === "all";
}

const protocol = () => process.env.AWG_PUBLIC === "1" ? "AmneziaWG" : "WireGuard";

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
      const when = days === 0 ? `сегодня, ${date}` : `через ${days} ${days === 1 ? "день" : "дня"}, до ${date}`;
      return `• «${profile.displayName}» — ${when}`;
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

  constructor(private readonly bot: Bot, private readonly db: AppDatabase, private readonly config: AppConfig) {}

  async run(now = DateTime.now()): Promise<void> {
    if (!enabled() || this.running) return;
    this.running = true;
    try {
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
        const remind = status === "active" && local.hour >= this.config.reminderHour && days >= 0 && days <= 3;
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
      if (first.category === "admin") {
        const { profile } = first;
        const { user } = profile;
        const identity = user.username ? `@${user.username}` : user.firstName;
        const reference = user.telegramId ? `Telegram ID ${user.telegramId}` : `ID ${profile.userId}`;
        const date = formatDate(profile.expiresAt!.toISOString(), this.config.timezone);
        inFlight = true;
        await this.bot.api.sendMessage(recipient,
          `⏳ У ${identity} (${reference}) осталось 3 дня до окончания игрового конфига «${profile.displayName}» (${date}).`,
          { reply_markup: { inline_keyboard: [[{ text: "📅 Продлить", callback_data: `wgac|${profile.slot}` }]] } });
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
