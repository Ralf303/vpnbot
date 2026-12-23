import { randomBytes } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { GrammyError, type Bot } from "grammy";
import type { AppConfig } from "./config.js";
import type { ConfigService } from "./config-service.js";
import type { AppDatabase } from "./database.js";
import type { EntryCampaign, EntryInvite, Prisma } from "./generated/prisma/client.js";
import { campaignId, pilotSchema } from "./entry-migration.js";
import { entryInvitation } from "./entry-pilot.js";

export function audience(tx: Prisma.TransactionClient, source: string, now: Date) {
  const active = { serverKey: source, status: "active" as const, revokedAt: null,
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
  return tx.user.findMany({
    where: { telegramId: { not: null }, configs: { some: active } },
    orderBy: { id: "asc" },
    select: { id: true, telegramId: true, gameEnabled: true,
      configs: { where: active, orderBy: { id: "asc" }, select: { id: true, clientName: true } } },
  });
}

export async function scheduleEntry(db: AppDatabase, config: AppConfig, sendAt: Date, until: Date) {
  const source = config.entryServerKey, target = process.env.VPN_REISSUE_SERVER_KEY;
  if (!source || !target || source === target || !(+sendAt > Date.now() && until > sendAt))
    throw new Error("Проверь серверы и время рассылки");
  return db.prisma.entryCampaign.create({ data: { id: campaignId, source, target, sendAt, until } });
}

export async function cancelEntry(db: AppDatabase) {
  return db.prisma.entryCampaign.updateMany({
    where: { id: campaignId, startedAt: null, canceledAt: null, sendAt: { gt: new Date() } },
    data: { canceledAt: new Date() },
  });
}

export function inviteBatch(row: EntryInvite, campaign: EntryCampaign) {
  return pilotSchema.parse({ ...row, source: campaign.source, target: campaign.target,
    until: campaign.until.toISOString() });
}

export class EntryCampaignJob {
  private busy = false;
  constructor(private db: AppDatabase, private bot: Bot, private config: AppConfig,
    private service: Pick<ConfigService, "stageEntry">) {}

  async run() {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = new Date();
      const p = this.db.prisma;
      const campaign = await p.entryCampaign.findUnique({ where: { id: campaignId } });
      if (!campaign || campaign.canceledAt || campaign.finishedAt || now < campaign.sendAt) return;
      if (campaign.source !== this.config.entryServerKey || campaign.target !== process.env.VPN_REISSUE_SERVER_KEY)
        throw new Error("Серверы переезда изменены");
      if (!campaign.startedAt) {
        if (now >= campaign.until) return;
        // A single transaction freezes the audience and wins the race against cancellation.
        await p.$transaction(async tx => {
          const start = await tx.entryCampaign.updateMany({
            where: { id: campaignId, startedAt: null, canceledAt: null }, data: { startedAt: now },
          });
          if (!start.count) return;
          const users = await audience(tx, campaign.source, now);
          if (users.length) await tx.entryInvite.createMany({ data: users.map(u => ({
            token: randomBytes(12).toString("hex"), campaignId, userId: u.id,
            telegramId: u.telegramId!, files: u.configs, nextAt: now,
          })) });
        });
      }
      if (!campaign.reportedAt) await this.dispatch(campaign, now);
      if (now >= campaign.until) await this.finish(campaign);
    } finally { this.busy = false; }
  }

  private async dispatch(campaign: EntryCampaign, now: Date) {
    const p = this.db.prisma;
    // Never replay an ambiguous API call after a crash. Show it separately to the admin.
    await p.entryInvite.updateMany({ where: { campaignId, state: "sending", nextAt: { lte: now } },
      data: { state: "unknown" } });
    if (now >= campaign.until) await p.entryInvite.updateMany({
      where: { campaignId, state: "queued" }, data: { state: "failed" } });
    const queue = await p.entryInvite.findMany({ where: { campaignId, state: "queued", nextAt: { lte: now } },
      orderBy: { userId: "asc" } });
    for (const row of queue) {
      if (Date.now() >= +campaign.until) break;
      const owner = await this.db.getUserByTelegramId(row.telegramId);
      const batch = inviteBatch(row, campaign);
      const active = owner?.id === row.userId && await p.vpnConfig.count({ where: {
        userId: row.userId, serverKey: campaign.source, status: "active", revokedAt: null,
        AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }, { OR: batch.files }],
      } });
      const claim = await p.entryInvite.updateMany({
        where: { token: row.token, state: "queued", nextAt: { lte: now } },
        data: { state: active ? "sending" : "skipped", attempts: { increment: 1 }, nextAt: new Date(Date.now()+180000) },
      });
      if (!claim.count || !active) continue;
      const v = entryInvitation(batch, !!owner?.gameEnabled);
      let messageId: number;
      try {
        const result = await this.bot.api.sendMessage(row.telegramId, v.text, {
          parse_mode: "HTML", reply_markup: v.reply_markup,
        });
        messageId = result.message_id;
      } catch (error) {
        const code = error instanceof GrammyError ? error.error_code : 0;
        const wait = error instanceof GrammyError ? error.parameters.retry_after : undefined;
        const retry = (code === 429 || code >= 500) && row.attempts < 4;
        const nextAt = new Date(Date.now()+1000*(wait ?? 15*2**row.attempts));
        await p.entryInvite.update({ where: { token: row.token },
          data: { state: retry ? "queued" : code ? "failed" : "unknown", nextAt } });
        if (code === 429) {
          await p.entryInvite.updateMany({ where: { campaignId, state: "queued", nextAt: { lt: nextAt } }, data: { nextAt } });
          return;
        }
        continue;
      }
      await p.entryInvite.update({ where: { token: row.token }, data: { state: "sent", messageId } });
      await pause(125);
    }
    const rows = await p.entryInvite.findMany({ where: { campaignId } });
    if (rows.some(r => r.state === "queued" || r.state === "sending")) return;
    const claim = await p.entryCampaign.updateMany({ where: { id: campaignId, startedAt: { not: null }, reportedAt: null },
      data: { reportedAt: new Date() } });
    if (!claim.count) return;
    const count = (state: string) => rows.filter(r => r.state === state).length;
    const issues = rows.filter(r => ["unknown", "failed"].includes(r.state)).map(r => "ID " + r.userId);
    const report = ["📨 <b>Рассылка о переезде завершена</b>",
      "Отправлено <b>" + count("sent") + "</b> из " + rows.length,
      "Пропущено " + count("skipped") + " · Ошибок " + count("failed") + " · Без подтверждения " + count("unknown"),
      issues.length ? "Проверь пользователей в боте — " + issues.join(", ") : ""].filter(Boolean).join("\n");
    try {
      await this.bot.api.sendMessage(this.config.adminTelegramId, report, { parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[{ text: "📊 Статистика переезда", callback_data: "ms" }]] } });
    } catch (error) {
      if (error instanceof GrammyError && (error.error_code === 429 || error.error_code >= 500))
        await p.entryCampaign.update({ where: { id: campaignId }, data: { reportedAt: null } });
      console.warn("Отчёт о рассылке не подтверждён");
    }
  }

  private async finish(campaign: EntryCampaign) {
    // At cutoff, prepare a replacement for anyone who missed the button. Only after
    // the replacement is stored may the existing revocation worker retire the old key.
    const p = this.db.prisma;
    const rows = await p.entryInvite.findMany({ where: { campaignId } });
    let incomplete = false;
    for (const row of rows) {
      for (const file of inviteBatch(row, campaign).files) {
        const current = await this.db.getConfig(file.id);
        if (!current || current.serverKey !== campaign.source || current.userId !== row.userId ||
            current.clientName !== file.clientName || current.status !== "active" || current.revokedAt ||
            (current.expiresAt !== null && Date.parse(current.expiresAt) <= Date.now())) continue;
        try { await this.service.stageEntry(current); }
        catch { incomplete = true; console.warn("Ожидает перевыпуска при завершении переезда", file.id); }
      }
    }
    if (!incomplete && !await p.pendingRevocation.count({ where: { serverKey: campaign.source,
      scheduledAt: campaign.until } })) {
      await p.entryCampaign.updateMany({ where: { id: campaignId, reportedAt: { not: null } },
        data: { finishedAt: new Date() } });
    }
  }
}
