import type { Bot } from "grammy";
import cron, { type ScheduledTask } from "node-cron";
import { DateTime } from "luxon";
import type { AppConfig } from "./config.js";
import { AppDatabase } from "./database.js";
import type { UserRecord, VpnConfigRecord } from "./domain.js";
import { OpenVpnGateway } from "./openvpn.js";
import type { ConfigService, ServerResolver } from "./config-service.js";
import type { GameProfileService } from "./game-profile-service.js";
import { daysUntilExpiry, formatDate, isRevocationDue } from "./time.js";
import { TrafficService } from "./traffic-service.js";

export class BackgroundJobs {
  private readonly tasks: ScheduledTask[] = [];
  private remindersRunning = false;
  private revocationsRunning = false;
  private delayedRevocationsRunning = false;
  private trafficRunning = false;
  private stopping = false;

  constructor(
    private readonly bot: Bot,
    private readonly db: AppDatabase,
    private readonly vpn: OpenVpnGateway,
    private readonly config: AppConfig,
    private readonly traffic: TrafficService,
    private readonly servers: ServerResolver,
    private readonly configs: Pick<ConfigService, "suspendExpired">,
    private readonly gameProfiles?: Pick<GameProfileService, "retireDue">,
    private readonly campaign?: {run(): Promise<void>},
    private readonly subscriptions?: {reconcile(): Promise<void>},
    private readonly notices?: {run(): Promise<void>}
  ) {}

  start(): void {
    this.stopping = false;
    if (this.campaign) {
      const tick = () => this.campaign!.run().catch(() => console.error("Сбой обработки рассылки о переезде"));
      this.tasks.push(cron.schedule("*/10 * * * * *", tick, { noOverlap: true }));
      void tick();
    }
    if (this.subscriptions) {
      let running = false;
      const reconcile = async () => {
        if (running || this.stopping) return;
        running = true;
        try {
          await this.subscriptions!.reconcile();
          await this.notices?.run();
        } catch { console.warn("Ошибка обработки игровых подписок"); }
        finally { running = false; }
      };
      this.tasks.push(cron.schedule("*/5 * * * *", reconcile, { noOverlap:true }));
      void reconcile();
    }
    if (this.gameProfiles) {
      const retire = () => this.gameProfiles!.retireDue().catch(error =>
        console.error("Не удалось обработать перенос WireGuard", error));
      this.tasks.push(cron.schedule("*/10 * * * * *", retire, { noOverlap: true }));
      void retire();
    }
    this.tasks.push(
      cron.schedule(
        `0 ${this.config.reminderHour} * * *`,
        () => void this.sendReminders(),
        { timezone: this.config.timezone }
      )
    );
    this.tasks.push(
      cron.schedule("5 * * * *", () => void this.suspendExpired(), {
        timezone: this.config.timezone,
      })
    );
    this.tasks.push(
      cron.schedule("* * * * *", () => void this.syncTraffic(), {
        timezone: this.config.timezone,
      })
    );
    this.tasks.push(
      cron.schedule("*/10 * * * * *", () => void this.revokeRecreatedClients(), {
        timezone: this.config.timezone,
      })
    );
    void this.sendReminders();
    void this.suspendExpired();
    void this.syncTraffic();
    void this.revokeRecreatedClients();
  }

  stop(): void {
    this.stopping = true;
    for (const task of this.tasks) task.stop();
  }

  async sendReminders(now = DateTime.now()): Promise<void> {
    if (this.remindersRunning) return;
    this.remindersRunning = true;
    try {
      const localDate = now.setZone(this.config.timezone).toISODate()!;
      const remindersByUser = new Map<
        string,
        {
          telegramId: string;
          items: Array<{
            config: VpnConfigRecord;
            days: number;
            kind: string;
          }>;
        }
      >();
      const adminReminders: Array<{ config: VpnConfigRecord; user: UserRecord }> = [];

      for (const { config, user } of await this.db.listReminderCandidates()) {
        const days = daysUntilExpiry(
          config.expiresAt,
          this.config.timezone,
          now
        );
        if (![1, 2, 3].includes(days)) continue;
        if (days === 3 && !await this.db.notificationWasSent(config.id, "admin_expires_3", localDate)) {
          adminReminders.push({ config, user });
        }
        if (!user.telegramId) continue;
        const kind = `expires_${days}`;
        if (await this.db.notificationWasSent(config.id, kind, localDate)) continue;

        const batch = remindersByUser.get(user.telegramId) ?? {
          telegramId: user.telegramId,
          items: [],
        };
        batch.items.push({ config, days, kind });
        remindersByUser.set(user.telegramId, batch);
      }

      for (const { config, user } of adminReminders) {
        const identity = user.username ? `@${user.username}` : user.firstName;
        const reference = user.telegramId ? `Telegram ID ${user.telegramId}` : `ID ${user.id}`;
        try {
          await this.bot.api.sendMessage(
            this.config.adminTelegramId,
            `⏳ У ${identity} (${reference}) осталось 3 дня до окончания конфига «${config.displayName}» (${formatDate(config.expiresAt, this.config.timezone)}).`,
            { reply_markup: { inline_keyboard: [[{ text: "📅 Продлить", callback_data: `ae|${config.id}` }]] } }
          );
          await this.db.markNotificationsSent([{ configId: config.id, kind: "admin_expires_3" }], localDate);
        } catch (error) {
          console.error(`Не удалось отправить администратору напоминание о конфиге ${config.id}`, error);
        }
      }

      for (const { telegramId, items } of remindersByUser.values()) {
        items.sort((left, right) =>
          left.config.expiresAt.localeCompare(right.config.expiresAt)
        );
        const heading = items.length === 1
          ? "⚠️ Скоро закончится срок действия VPN-конфига:"
          : "⚠️ Скоро закончится срок действия нескольких VPN-конфигов:";
        const lines = items.map(
          ({ config, days }) =>
            `• «${config.displayName}» — через ${days} ${dayWord(days)}, до ${formatDate(config.expiresAt, this.config.timezone)}`
        );

        try {
          await this.bot.api.sendMessage(
            telegramId,
            `${heading}\n\n${lines.join("\n")}\n\n💳 Для продления оплатите подписку и после оплаты сообщите администратору.`,
            {
              reply_markup: {
                inline_keyboard: [
                  [
                    {
                      text: "💬 Сообщить об оплате",
                      url: this.config.contactUrl,
                    },
                  ],
                ],
              },
            }
          );
          await this.db.markNotificationsSent(
            items.map(({ config, kind }) => ({ configId: config.id, kind })),
            localDate
          );
        } catch (error) {
          console.error(
            `Не удалось отправить напоминание пользователю ${telegramId}`,
            error
          );
        }
      }
    } finally {
      this.remindersRunning = false;
    }
  }

  async suspendExpired(now = DateTime.now()): Promise<void> {
    if (this.revocationsRunning) return;
    this.revocationsRunning = true;
    try {
      for (const config of await this.db.listActiveConfigs()) {
        if (!isRevocationDue(config.expiresAt, now)) continue;
        try {
          await this.configs.suspendExpired(config.id, now);
        } catch (error) {
          console.error(
            `Не удалось приостановить доступ ${config.clientName}`,
            error
          );
        }
      }
    } finally {
      this.revocationsRunning = false;
    }
  }

  async syncTraffic(): Promise<void> {
    if (this.trafficRunning) return;
    this.trafficRunning = true;
    try {
      let processed: number;
      do {
        processed = await this.traffic.syncAll();
        if (processed > 0 && !this.stopping)
          await new Promise((resolve) => setTimeout(resolve, 500));
      } while (processed > 0 && !this.stopping);
    } finally {
      this.trafficRunning = false;
    }
  }

  async revokeRecreatedClients(now = DateTime.now()): Promise<void> {
    if (this.delayedRevocationsRunning) return;
    this.delayedRevocationsRunning = true;
    try {
      for (const pending of await this.db.listDuePendingRevocations(now.toJSDate())) {
        try {
          const target = await this.servers.resolveTarget(pending.serverKey);
          if (!target)
            throw new Error(`Сервер ${pending.serverKey} не подключён`);
          await this.vpn.revokeClient(target, pending.clientName);
          await this.db.completePendingRevocation(pending.id);
        } catch (error) {
          console.error(
            `Не удалось отозвать ранее пересозданный клиент ${pending.clientName}`,
            error
          );
          await this.db.markPendingRevocationFailed(
            pending.id,
            error instanceof Error ? error.message : String(error)
          );
        }
      }
    } finally {
      this.delayedRevocationsRunning = false;
    }
  }
}

function dayWord(days: number): string {
  return days === 1 ? "день" : "дня";
}
