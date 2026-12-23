import { InlineKeyboard, InputFile, type Bot } from "grammy";
import { DateTime } from "luxon";
import type { AppConfig } from "./config.js";
import type { AppDatabase } from "./database.js";
import type { ConfigService } from "./config-service.js";
import { entryPilot, pilotSchema, campaignId, type EntryPilot } from "./entry-migration.js";
import { labeledVpnFileName } from "./file-name.js";
import { recordDelivery } from "./migration-stats.js";
import { formatValidity, isExpired } from "./time.js";

function deadlineLabel(batch: EntryPilot) {
  return DateTime.fromISO(batch.until, {zone:"Europe/Moscow"}).setLocale("ru")
    .toFormat("d MMMM 'в' HH:mm 'МСК'");
}

export function entryInvitation(batch: EntryPilot, gaming: boolean) {
  const text = [
    "🌍 <b>Переезжаем на новый сервер!</b>",
    "В последнее время у многих было обнаружено снижение скорости VPN. Видео загружались дольше обычного, возникали проблемы с отправкой фотографий и периодические перебои в работе VPN.",
    "Чтобы решить эти проблемы, я принял решение сменить сервер в Москве. Новый сервер уже прошёл тестирование и показал значительно лучшие результаты.",
    "⚠️ <b>" + deadlineLabel(batch) + " старые конфигурации OpenVPN перестанут работать!</b>",
    "У тебя есть 3 дня, чтобы обновить свои конфигурации.",
    "<b>Что необходимо сделать?</b>",
    [
      "1. Нажми кнопку под этим сообщением.",
      "2. Скачай все полученные файлы.",
      "3. Импортируй их в приложение OpenVPN.",
      "4. Проверь подключение и удали старые конфигурации со своих устройств.",
    ].join("\n"),
    gaming ? "🎮 Игровые профили WireGuard это обновление не затрагивает." : "",
    "Если возникнут трудности с подключением, напиши мне — помогу разобраться.",
    "🎁 <b>После успешного завершения переезда всем пользователям будет начислено дополнительно 14 дней на каждую конфигурацию в качестве компенсации за доставленные неудобства.</b>",
    "Спасибо за понимание и доверие! ❤️",
  ].filter(Boolean).join("\n\n");
  return { text, reply_markup: new InlineKeyboard().text("🔄 Получить новые конфигурации", "ep|" + batch.token) };
}

type EntryService = Pick<ConfigService, "stageEntry" | "download">;

export async function deliverEntryBatch(db: AppDatabase, service: EntryService, batch: EntryPilot,
  send: (file: InputFile, caption: string) => Promise<void>) {
  const kind = "entry-batch/" + batch.token;
  const day = batch.until.slice(0,10);
  let done = 0, sent = 0;
  for (const [index, original] of batch.files.entries()) {
    if (await db.notificationWasSent(original.id, kind, day)) { done++; continue; }
    try {
      const current = await db.getConfig(original.id);
      if (!current || current.userId !== batch.userId || current.status !== "active" ||
        current.revokedAt || isExpired(current.expiresAt) || Date.now() >= Date.parse(batch.until)) continue;
      const owner = await db.getUserByTelegramId(batch.telegramId);
      if (owner?.id !== batch.userId) break;
      let next;
      if (current.serverKey === batch.source && current.clientName === original.clientName) {
        next = await service.stageEntry(current);
      } else if (current.serverKey === batch.target) {
        // A previous attempt could have committed the switch before Telegram failed.
        const old = await db.prisma.pendingRevocation.findFirst({where:{
          configId: original.id, serverKey: batch.source, clientName: original.clientName,
          scheduledAt: new Date(batch.until),
        }});
        if (!old) continue;
        next = {config:current, file:await service.download(current), revokeAt:old.scheduledAt};
      } else continue;
      if (next.config.userId !== batch.userId || next.config.serverKey !== batch.target ||
          next.revokeAt.getTime() !== Date.parse(batch.until)) throw new Error("Unexpected transition");
      const caption = "🔐 " + (index + 1) + "/" + batch.files.length + " · " + next.config.displayName +
        "\nНовая Москва · " + formatValidity(next.config.expiresAt, "Europe/Moscow");
      await send(new InputFile(next.file, labeledVpnFileName(next.config.displayName, next.config.clientName)), caption);
      await db.markNotificationsSent([{configId: original.id, kind}], day);
      await recordDelivery(db, next.config);
      done++;
      sent++;
    } catch {
      console.warn("Не удалось завершить выдачу файла при переезде", original.id);
    }
  }
  return { done, sent };
}

export function registerEntryPilot(bot: Bot, config: AppConfig, db: AppDatabase, service: EntryService,
  locks: Set<string>) {
  bot.callbackQuery(/^ep\|([a-f0-9]{24})$/, async ctx => {
    const id = String(ctx.from.id);
    if (ctx.chat?.type !== "private" || ctx.chat.id !== ctx.from.id)
      return ctx.answerCallbackQuery({text:"Переход недоступен.",show_alert:true});
    const token = ctx.match[1]!;
    let batch = id === config.adminTelegramId ? entryPilot() : undefined;
    if (batch?.token !== token) {
      const invite = await db.prisma.entryInvite.findUnique({ where: { token }, include: { campaign: true } });
      if (!invite || invite.campaignId !== campaignId || !invite.campaign.startedAt || invite.campaign.canceledAt ||
          invite.telegramId !== id || !["sent","sending","unknown"].includes(invite.state) ||
          (invite.messageId && invite.messageId !== ctx.callbackQuery.message?.message_id))
        return ctx.answerCallbackQuery({text:"Переход недоступен.",show_alert:true});
      batch = pilotSchema.parse({ ...invite, source: invite.campaign.source, target: invite.campaign.target,
        until: invite.campaign.until.toISOString() });
    }
    if (!batch || id !== batch.telegramId || batch.token !== token ||
        batch.source !== config.entryServerKey || batch.target !== process.env.VPN_REISSUE_SERVER_KEY ||
        (await db.getUserByTelegramId(id))?.id !== batch.userId) {
      return ctx.answerCallbackQuery({text:"Переход недоступен.",show_alert:true});
    }
    if (Date.now() >= Date.parse(batch.until))
      return ctx.answerCallbackQuery({text:"Срок перехода закончился. Открой раздел «Мои конфиги».",show_alert:true});
    if (locks.has(id)) return ctx.answerCallbackQuery({text:"Файлы уже готовятся."});
    locks.add(id);
    await ctx.answerCallbackQuery({ text:"Готовлю файлы · " + batch.files.length }).catch(() => {});
    // Keep polling responsive while certificates and documents are issued serially.
    void (async () => {
      const result = await deliverEntryBatch(db, service, batch, async (file, caption) => {
        await ctx.replyWithDocument(file, {caption});
      });
      if (result.done === batch.files.length) {
        await ctx.editMessageReplyMarkup({reply_markup:{inline_keyboard:[]}}).catch(() =>
          console.warn("Не удалось убрать кнопку переезда", batch.userId));
        if (result.sent) await ctx.reply("✅ Все файлы отправлены · " + result.done + " из " + batch.files.length +
          ".\n\nИмпортируй их в OpenVPN и проверь подключение. Старые файлы отключатся " + deadlineLabel(batch) + ".");
      } else {
        await ctx.reply("Отправлено " + result.done + " из " + batch.files.length +
          ". Нажми кнопку ещё раз, чтобы получить оставшиеся файлы.");
      }
    })().catch(() => console.warn("Не удалось завершить переезд", batch.userId))
      .finally(() => locks.delete(id));
  });
}
