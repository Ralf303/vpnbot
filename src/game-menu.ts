import { InlineKeyboard, InputFile, type Bot, type Context } from "grammy";
import { DateTime } from "luxon";
import type { AppConfig } from "./config.js";
import type { GameRow, GameSubscriptionService } from "./game-subscription.js";
import { daysUntilExpiry, formatDate } from "./time.js";

const PRICE = "100 ₽ за календарный месяц";
const PAGE_SIZE = 8;
const RENAME_TTL = 5 * 60_000;
type RenamePrompt = {
  slot: number;
  name: string;
  createdAt: number;
  messageId: number;
  deadline: number;
};
const renames = new Map<string, RenamePrompt>();

export function clearGameRename(telegramId: string): void {
  renames.delete(telegramId);
}

function privateUser(ctx: Context, service: GameSubscriptionService): string | undefined {
  if (!ctx.from || ctx.chat?.type !== "private" || ctx.chat.id !== ctx.from.id) return;
  const id = String(ctx.from.id);
  if (service.visibleFor(id)) return id;
  clearGameRename(id);
}

const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const back = () => new InlineKeyboard().text("⬅️ Игровой конфиг", "wg");
const openCard = (slot: number) => new InlineKeyboard().text("🎮 Открыть конфиг", `wg|card|${slot}`);

async function show(ctx: Context, text: string, keyboard: InlineKeyboard): Promise<void> {
  const options = { parse_mode: "HTML" as const, reply_markup: keyboard };
  try {
    await ctx.editMessageText(text, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/message is not modified/i.test(message)) return;
    if (/message (?:to edit not found|can't be edited)|no text in the message/i.test(message)) {
      await ctx.reply(text, options);
      return;
    }
    throw error;
  }
}

async function showHome(ctx: Context): Promise<void> {
  const text = [
    "🎮 <b>Игровой конфиг · WireGuard</b>",
    "Здесь можно скачать свой файл, проверить срок подписки и настроить подключение к игре.",
    `Один игровой конфиг стоит <b>${PRICE}</b>. Срок OpenVPN считается отдельно.`,
  ].join("\n\n");
  const menu = (icon?: string) => {
    const keys = new InlineKeyboard().text(icon ? "Мои конфиги" : "🎮 Мои конфиги", "wg|list").primary();
    if (icon) keys.icon(icon);
    return keys.row().text("💡 Что это такое?", "wg|info")
      .row().text("📖 Как установить", "wg|help")
      .row().text("⬅️ Главное меню", "m");
  };
  const icon = process.env.WIREGUARD_EMOJI_ID?.trim();
  if (icon && /^[1-9]\d{0,19}$/.test(icon)) {
    try {
      return await show(ctx, text, menu(icon));
    } catch (error) {
      if ((error as { error_code?: number })?.error_code !== 400) throw error;
    }
  }
  return show(ctx, text, menu());
}

const devices = {
  ios: {
    label: "🍎 iPhone / iPad", url: "https://apps.apple.com/app/wireguard/id1441195209",
    steps: [
      "Установи WireGuard из App Store.",
      "Открой файл в Telegram и нажми «Поделиться». Выбери WireGuard. Если приложения нет в списке, сохрани файл в «Файлы» и открой его через «+» в WireGuard.",
      "Разреши добавление VPN и включи туннель.",
    ],
  },
  android: {
    label: "🤖 Android", url: "https://play.google.com/store/apps/details?id=com.wireguard.android",
    steps: [
      "Установи WireGuard из Google Play.",
      "Сохрани файл из Telegram в «Загрузки». В WireGuard нажми «+» и выбери импорт из файла или архива.",
      "Выбери скачанный файл, включи туннель и разреши VPN-подключение.",
    ],
  },
  windows: {
    label: "🪟 Windows", url: "https://www.wireguard.com/install/",
    steps: [
      "Скачай WireGuard для Windows с официального сайта и запусти установщик.",
      "Сохрани файл из Telegram. В WireGuard выбери «Импорт туннелей из файла» и открой скачанный файл.",
      "Выбери добавленный туннель и нажми «Подключить» (Activate).",
    ],
  },
  macos: {
    label: "💻 macOS", url: "https://apps.apple.com/app/wireguard/id1451685025",
    steps: [
      "Установи WireGuard из Mac App Store.",
      "Сохрани файл из Telegram. Открой WireGuard, нажми «+» и выбери «Import Tunnel(s) from File». Открой скачанный файл.",
      "Разреши добавление VPN и нажми Activate.",
    ],
  },
  linux: {
    label: "🐧 Linux", url: "https://www.wireguard.com/install/",
    steps: [
      "Установи WireGuard по инструкции для своего дистрибутива.",
      "Сохрани файл из Telegram. В настройках сети открой VPN, нажми «+» и выбери импорт из файла.",
      "Выбери файл, сохрани профиль и включи его. Если в системе нет импорта VPN, напиши мне и укажи дистрибутив.",
    ],
  },
};

function guide(ctx: Context, contact: string, device?: string) {
  if (device && Object.hasOwn(devices, device)) {
    const { label, steps, url } = devices[device as keyof typeof devices];
    const text = [
      `<b>WireGuard · ${label}</b>`, "",
      `1. ${steps[0]}`, "2. В боте открой «Игровой конфиг» → «Мои конфиги», выбери профиль и нажми «Получить файл».",
      `3. ${steps[1]}`, `4. Отключи другой VPN. ${steps[2]}`, "",
      "Не пересылай файл <code>.conf</code> другим людям. Он содержит твой личный ключ.",
    ].join("\n");
    return show(ctx, text, new InlineKeyboard().url("⬇️ Установить WireGuard", url)
      .row().text("🎮 Мои конфиги", "wg|list")
      .row().text("🛟 Не работает", "wg|trouble")
      .row().text("⬅️ Выбрать устройство", "wg|help"));
  }
  const keys = new InlineKeyboard();
  for (const [id, { label }] of Object.entries(devices)) keys.text(label, `wg|help|${id}`).row();
  return show(ctx, "<b>📖 Как установить WireGuard</b>\n\nВыбери устройство, на котором будешь играть.",
    keys.text("🛟 Не работает", "wg|trouble").row().url("💬 Написать мне", contact).row().text("⬅️ Игровой конфиг", "wg"));
}

function active(row: GameRow) {
  return !row.syncAction && row.status === "active" && (row.expiresAt === null || row.expiresAt.getTime() > Date.now());
}

function status(row: GameRow): string {
  if (row.syncAction) return "⏳ Обновляется";
  if (row.status === "suspended") return "⏸ Приостановлен";
  return active(row) ? "🟢 Активен" : "🔴 Срок истёк";
}

function list(ctx: Context, rows: GameRow[], config: AppConfig, requestedPage: number) {
  if (!rows.length) {
    return show(ctx, `<b>🎮 Мои конфиги</b>\n\nУ тебя пока нет игровых конфигов.\n\nWireGuard · <b>${PRICE}</b>`,
      new InlineKeyboard().url("💬 Получить игровой конфиг", config.contactUrl).primary().row().text("⬅️ Игровой конфиг", "wg"));
  }
  const pages = Math.ceil(rows.length / PAGE_SIZE);
  const page = Math.min(requestedPage, pages - 1);
  const keys = new InlineKeyboard();
  for (const row of rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)) {
    const expiry = row.expiresAt ? formatDate(row.expiresAt.toISOString(), config.timezone) : "бессрочно";
    keys.text(`${status(row).split(" ")[0]} ${row.displayName} · ${expiry}`, `wg|card|${row.slot}`).row();
  }
  if (page > 0) keys.text("← Назад", `wg|list|${page - 1}`);
  if (page < pages - 1) keys.text("Дальше →", `wg|list|${page + 1}`);
  if (pages > 1) keys.row();
  return show(ctx, "<b>🎮 Мои конфиги</b>\n\nВыбери профиль WireGuard.\n🟢 Активен   🔴 Срок истёк   ⏸ Приостановлен" +
    (pages > 1 ? `\n\nСтраница ${page + 1} из ${pages}` : ""),
    keys.url("➕ Ещё один конфиг", config.contactUrl).row().text("⬅️ Игровой конфиг", "wg"));
}

async function card(ctx: Context, row: GameRow, service: GameSubscriptionService, config: AppConfig, page: number) {
  const seen = await service.activity().then(times => times.get(row.slot)).catch(() => undefined);
  const stamp = seen ? DateTime.fromMillis(seen, { zone: config.timezone }).toFormat("dd.MM.yyyy HH:mm") : null;
  const lines = [
    `🎮 <b>${escape(row.displayName)}</b> · WireGuard`, "",
    status(row),
    row.expiresAt ? `📅 Срок до <b>${formatDate(row.expiresAt.toISOString(), config.timezone)}</b>` : "📅 Бессрочный доступ",
    ...(row.expiresAt && active(row) ? [`Осталось дней · ${daysUntilExpiry(row.expiresAt.toISOString(), config.timezone)}`] : []),
    ...(row.syncAction ? ["⏳ Настройки обновляются. Открой карточку через несколько минут."] : []),
    stamp ? `Последняя связь с сервером · ${stamp}` : seen === 0 ? "Подключений пока не было" : "Нет данных о последнем подключении",
  ];
  const keys = new InlineKeyboard();
  if (active(row)) keys.text("📥 Получить файл", `wg|file|${row.slot}`).primary().row();
  if (row.slot !== 0) {
    if (row.expiresAt) {
      lines.push("", `💳 <b>${PRICE}</b>`, "Для стабильной игры я выделяю дополнительные ресурсы на серверах.");
      keys.url("💳 Оплатить или продлить", config.contactUrl).row();
    }
    keys.text("✏️ Переименовать", `wg|rename|${row.slot}`).row();
  }
  return show(ctx, lines.join("\n"), keys.text("📖 Как установить", "wg|help").row()
    .text("⬅️ Мои конфиги", page ? `wg|list|${page}` : "wg|list"));
}

export function registerGameMenu(bot: Bot, service: GameSubscriptionService, appConfig: AppConfig): void {
  bot.callbackQuery(/^wg(?:\||$)/, async ctx => {
    const id = privateUser(ctx, service);
    if (!id) return ctx.answerCallbackQuery({ text: "Раздел недоступен.", show_alert: true });
    clearGameRename(id);
    await ctx.answerCallbackQuery();
    const data = ctx.callbackQuery.data;
    try {
      if (data === "wg") return await showHome(ctx);
      if (data === "wg|info") return await show(ctx, [
        "🎮 <b>Зачем нужен игровой конфиг?</b>",
        "Это отдельный VPN для онлайн-игр. WireGuard передаёт данные по UDP. В игре это может снизить задержку. Итоговый пинг зависит от твоей сети и расположения игрового сервера.",
        "Для стабильной игры я выделяю дополнительные ресурсы на серверах. Поэтому подписка на один игровой конфиг стоит <b>" + PRICE + "</b>.",
        "Если хочешь играть с другого устройства, сначала отключи этот конфиг на первом. После игры можешь вернуться к OpenVPN.",
      ].join("\n\n"), new InlineKeyboard().text("🎮 Мои конфиги", "wg|list").row()
        .text("📖 Как установить", "wg|help").row().text("⬅️ Игровой конфиг", "wg"));
      if (data === "wg|trouble") return await show(ctx, [
        "🛟 <b>Если WireGuard не работает</b>", "",
        "1. Отключи VPN и проверь, открываются ли сайты.",
        "2. Проверь срок конфига и отключи этот же профиль на других устройствах.",
        "3. Оставь включённым только WireGuard. На телефоне попробуй сменить Wi-Fi на мобильную сеть или наоборот.", "",
        "Если не помогло, напиши мне. Укажи устройство, название игры и время сбоя. Файл и ключи присылать не нужно.",
      ].join("\n"), new InlineKeyboard().url("💬 Написать мне", appConfig.contactUrl).row().text("⬅️ Как установить", "wg|help"));
      if (/^wg\|help(?:\|[a-z]+)?$/.test(data)) return await guide(ctx, appConfig.contactUrl, data.split("|")[2]);
      const page = /^wg\|list(?:\|(\d{1,5}))?$/.exec(data);
      const action = /^wg\|(card|file|rename)\|(0|[1-9]\d{0,8})$/.exec(data);
      if (!page && !action) return await showHome(ctx);
      const rows = (await service.listFor(id)).filter(row =>
        row.status !== "revoked" && (row.slot > 0 || (row.slot === 0 && id === appConfig.adminTelegramId)));
      if (!action) return await list(ctx, rows, appConfig, Number(page?.[1] ?? 0));
      const index = rows.findIndex(row => row.slot === Number(action[2]));
      const row = rows[index];
      if (!row) return await show(ctx, "Игровой конфиг недоступен.", back());
      if (action[1] === "file" && active(row)) {
        const file = await service.download(id, row.slot);
        // Keep the tunnel name ASCII and <= 15 characters, independent of the display label.
        const filename = row.slot === 0 ? "game-msk2.conf" : `game-${row.slot}.conf`;
        await ctx.replyWithDocument(new InputFile(file, filename), {
          caption: `🎮 WireGuard · ${row.displayName}\n\nПеред подключением отключи другой VPN. Не пересылай файл другим людям. Он содержит твой личный ключ.`,
          reply_markup: new InlineKeyboard().text("📖 Как установить", "wg|help"),
        });
        return;
      }
      if (action[1] === "rename" && row.slot !== 0) {
        const prompt = await ctx.reply(`✏️ Отправь новое название для «${row.displayName}» одним сообщением до 40 символов. Имя в приложении WireGuard останется прежним.`, {
          reply_markup: new InlineKeyboard().text("Отменить", `wg|card|${row.slot}`),
        });
        renames.set(id, { slot: row.slot, name: row.displayName, createdAt: +row.createdAt,
          messageId: prompt.message_id, deadline: Date.now() + RENAME_TTL });
        return;
      }
      await card(ctx, row, service, appConfig, Math.floor(index / PAGE_SIZE));
    } catch {
      await ctx.reply("Не удалось открыть игровой конфиг. Попробуй ещё раз или напиши мне.", {
        reply_markup: back().row().url("💬 Написать мне", appConfig.contactUrl),
      });
    }
  });
}

export async function handleGameRename(ctx: Context, service: GameSubscriptionService): Promise<boolean> {
  const message = ctx.message;
  if (!message?.text || !ctx.from) return false;
  const id = String(ctx.from.id);
  const prompt = renames.get(id);
  if (!prompt || !privateUser(ctx, service)) return false;
  if (message.text.startsWith("/")) {
    clearGameRename(id);
    return false;
  }
  if (message.message_id <= prompt.messageId ||
      (message.reply_to_message && message.reply_to_message.message_id !== prompt.messageId)) return true;
  clearGameRename(id);
  const name = message.text.trim();
  if (Date.now() >= prompt.deadline) {
    await ctx.reply("Время для переименования истекло. Открой конфиг ещё раз.", { reply_markup: back() });
    return true;
  }
  if (!name || name.length > 40 || /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(message.text)) {
    await ctx.reply("Введи от 1 до 40 символов в одну строку.", {
      reply_markup: new InlineKeyboard().text("✏️ Попробовать снова", `wg|rename|${prompt.slot}`).row()
        .text("⬅️ Мои конфиги", "wg|list"),
    });
    return true;
  }
  try {
    const row = (await service.listFor(id)).find(r => r.slot === prompt.slot);
    if (!row || row.status === "revoked" || +row.createdAt !== prompt.createdAt || row.displayName !== prompt.name) {
      await ctx.reply("Данные изменились. Открой конфиг ещё раз.", { reply_markup: back() });
      return true;
    }
    await service.rename(id, row.slot, name);
  } catch {
    await ctx.reply("Не удалось изменить название. Открой конфиг ещё раз.", { reply_markup: back() });
    return true;
  }
  await ctx.reply(`✅ Теперь конфиг называется «${name}».`, { reply_markup: openCard(prompt.slot) });
  return true;
}
