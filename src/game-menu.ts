import { InlineKeyboard, InputFile, type Bot, type Context } from "grammy";
import { awgGuide, awgHome, awgInfo, awgTrouble, type AwgScreen } from "./awg-view.js";
import { racingGameProfile } from "./game-racing.js";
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
const back = () => new InlineKeyboard().text("⬅️ В меню", "wg");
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

function showAwg(ctx: Context, { text, keyboard }: AwgScreen) {
  return show(ctx, text, keyboard);
}

async function showHome(ctx: Context, awg: boolean): Promise<void> {
  if (awg) return showAwg(ctx, awgHome());
  const text = [
    "🎮 <b>Игровой конфиг · WireGuard</b>",
    "Здесь Вы можете получить игровые конфиги, проверить срок их действия и настроить WireGuard.",
    `💳 Стоимость одного конфига — <b>${PRICE}</b>. Подписка на OpenVPN оплачивается отдельно.`,
  ].join("\n\n");
  const menu = (icon?: string) => {
    const keys = new InlineKeyboard().text(icon ? "Мои конфиги" : "🗂 Мои конфиги", "wg|list");
    if (icon) keys.icon(icon);
    return keys.row().text("💡 Что это такое?", "wg|info")
      .row().text("📖 Как установить", "wg|help")
      .row().text("🏠 Главное меню", "m");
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
      "Установите WireGuard из App Store.",
      "Откройте файл в Telegram, нажмите «Поделиться» и выберите WireGuard. Если приложения нет в списке, сохраните конфиг в «Файлы» и откройте его через «+» в WireGuard.",
      "Разрешите добавление VPN и включите туннель.",
    ],
  },
  android: {
    label: "🤖 Android", url: "https://play.google.com/store/apps/details?id=com.wireguard.android",
    steps: [
      "Установите WireGuard из Google Play.",
      "Сохраните файл из Telegram в «Загрузки». В WireGuard нажмите «+» и выберите импорт из файла или архива.",
      "Выберите скачанный файл, включите туннель и разрешите VPN-подключение.",
    ],
  },
  windows: {
    label: "🪟 Windows", url: "https://www.wireguard.com/install/",
    steps: [
      "Скачайте WireGuard для Windows с официального сайта и запустите установщик.",
      "Сохраните файл из Telegram. В WireGuard выберите «Импорт туннелей из файла» и откройте скачанный файл.",
      "Выберите добавленный туннель и нажмите «Подключить» (Activate).",
    ],
  },
  macos: {
    label: "💻 macOS", url: "https://apps.apple.com/app/wireguard/id1451685025",
    steps: [
      "Установите WireGuard из Mac App Store.",
      "Сохраните файл из Telegram. Откройте WireGuard, нажмите «+» и выберите «Import Tunnel(s) from File». Откройте скачанный файл.",
      "Разрешите добавление VPN и нажмите Activate.",
    ],
  },
  linux: {
    label: "🐧 Linux", url: "https://www.wireguard.com/install/",
    steps: [
      "Установите WireGuard по инструкции для Вашего дистрибутива.",
      "Сохраните файл из Telegram. В настройках сети откройте VPN, нажмите «+» и выберите импорт из файла.",
      "Выберите файл, сохраните профиль и включите его. Если импорт недоступен, сообщите администратору название дистрибутива.",
    ],
  },
};

function guide(ctx: Context, contact: string, device?: string) {
  if (device && Object.hasOwn(devices, device)) {
    const { label, steps, url } = devices[device as keyof typeof devices];
    const text = [
      `<b>WireGuard · ${label}</b>`, "",
      `1. ${steps[0]}`, "2. В боте откройте «Игровой конфиг» → «Мои конфиги», выберите конфиг и нажмите «Получить файл».",
      `3. ${steps[1]}`, `4. Отключите другой VPN. ${steps[2]}`, "",
      "Не передавайте файл <code>.conf</code> другим людям. Он содержит Ваш личный ключ.",
    ].join("\n");
    return show(ctx, text, new InlineKeyboard().url("⬇️ Установить WireGuard", url)
      .row().text("🗂 Мои конфиги", "wg|list")
      .row().text("🛟 Не работает", "wg|trouble")
      .row().text("⬅️ Выбрать устройство", "wg|help"));
  }
  const keys = new InlineKeyboard();
  for (const [id, { label }] of Object.entries(devices)) keys.text(label, `wg|help|${id}`).row();
  return show(ctx, "📖 Как установить WireGuard\n\nСначала установите официальное приложение WireGuard. Затем получите файл в разделе «Мои конфиги» и импортируйте его в приложение.\n\nВыберите Ваше устройство.",
    keys.text("🛟 Не работает", "wg|trouble").row().url("💬 Написать администратору", contact).row().text("⬅️ В меню", "wg"));
}

function active(row: GameRow) {
  return !row.syncAction && row.status === "active" && (row.expiresAt === null || row.expiresAt.getTime() > Date.now());
}

function status(row: GameRow): [string, string] {
  if (row.syncAction) return ["⏳", "Обновляется"];
  if (row.status === "suspended") return ["⏸", "Приостановлен"];
  return active(row) ? ["🟢", "Активен"] : ["🔴", "Просрочен"];
}

function list(ctx: Context, rows: GameRow[], config: AppConfig, requestedPage: number, awg: boolean) {
  if (!rows.length) {
    return show(ctx, `📭 У Вас пока нет доступных игровых конфигов.\n\n${awg ? "AmneziaWG" : "WireGuard"} · ${PRICE}`,
      new InlineKeyboard().url("💬 Получить игровой конфиг", config.contactUrl).row().text("⬅️ В меню", "wg"));
  }
  const pages = Math.ceil(rows.length / PAGE_SIZE);
  const page = Math.min(requestedPage, pages - 1);
  const keys = new InlineKeyboard();
  for (const row of rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)) {
    const expiry = row.expiresAt ? formatDate(row.expiresAt.toISOString(), config.timezone) : "бессрочно";
    keys.text(`${status(row)[0]} ${row.displayName} · ${expiry}`, `wg|card|${row.slot}`).row();
  }
  if (page > 0) keys.text("⬅️", `wg|list|${page - 1}`);
  if (pages > 1) keys.text(`${page + 1}/${pages}`, `wg|list|${page}`);
  if (page < pages - 1) keys.text("➡️", `wg|list|${page + 1}`);
  if (pages > 1) keys.row();
  const heading = awg ? "🗂 <b>Ваши игровые конфиги · AmneziaWG</b>" : "🗂 Ваши игровые конфиги";
  return show(ctx, heading + "\n\n🟢 срок действует\n🔴 срок истёк\n⏸ приостановлен" +
    (rows.some(r => r.syncAction) ? "\n⏳ обновляется" : "") +
    `\n\nСтраница ${page + 1} из ${pages} · всего ${rows.length}`,
    keys.url("➕ Ещё один конфиг", config.contactUrl).row().text("⬅️ В меню", "wg"));
}

async function card(ctx: Context, row: GameRow, service: GameSubscriptionService, config: AppConfig, page: number, awg: boolean) {
  const seen = await service.activity().then(times => times.get(row.slot)).catch(() => undefined);
  const stamp = seen ? DateTime.fromMillis(seen, { zone: config.timezone }).toFormat("dd.MM.yyyy HH:mm") : null;
  const [icon, state] = status(row);
  const lines = [
    awg ? `🎮 <b>Конфиг · ${escape(row.displayName)}</b>` : `🎮 Конфиг · ${escape(row.displayName)}`,
    `${icon} Статус · ${state}`,
    ...(awg ? ["🇩🇪 Германия · AmneziaWG"] : []),
    stamp ? `🔌 Последнее подключение · ${stamp}` : seen === 0 ? "⚪ Подключений пока не было" : "❔ Нет данных о последнем подключении",
    row.expiresAt ? `📅 Действует до ${formatDate(row.expiresAt.toISOString(), config.timezone)}` : "📅 Бессрочный доступ",
    ...(row.expiresAt && active(row) ? [`Осталось дней · ${daysUntilExpiry(row.expiresAt.toISOString(), config.timezone)}`] : []),
    ...(row.syncAction ? ["Откройте конфиг через несколько минут."] : []),
  ];
  const keys = new InlineKeyboard();
  if (row.slot !== 0) keys.text("✏️ Переименовать", `wg|rename|${row.slot}`).row();
  if (active(row)) {
    const legacy = awg && await service.legacyWireGuard(row.slot);
    if (legacy) {
      lines.push("", "Старый профиль WireGuard пока работает. Для перехода нажмите «Получить AmneziaWG». Срок подписки сохранится.");
    }
    keys.text(legacy ? "📥 Получить AmneziaWG" : "📥 Получить файл", `wg|file|${row.slot}`).row();
    if (!awg && process.env.GAME_RACING_PEER_KEY)
      keys.text("🏎 Файл для гонок (тест)", `wg|race|${row.slot}`).row();
  }
  if (row.expiresAt && row.slot !== 0) {
    lines.push("", `💳 ${PRICE}`);
    keys.url(active(row) ? "💳 Оплатить или продлить" : "💳 Продлить", config.contactUrl).row();
  }
  return show(ctx, lines.join("\n"), keys.text("📖 Как установить", "wg|help").row()
    .text("⬅️ Назад", page ? `wg|list|${page}` : "wg|list").text("🏠 Главное меню", "m"));
}

export function registerGameMenu(bot: Bot, service: GameSubscriptionService, appConfig: AppConfig): void {
  bot.callbackQuery(/^(?:wg(?:\||$)|ug$|gm$)/, async (ctx, next) => {
    const awg = process.env.AWG_PUBLIC === "1";
    const data = ctx.callbackQuery.data;
    // Buttons on older invitations must not issue a file under the old route or protocol.
    const oldButton = data === "ug" || data === "gm";
    if (oldButton && !awg) return next();
    const id = privateUser(ctx, service);
    if (!id) return ctx.answerCallbackQuery({ text: "Раздел недоступен.", show_alert: true });
    clearGameRename(id);
    await ctx.answerCallbackQuery();
    try {
      if (data === "wg" || oldButton) return await showHome(ctx, awg);
      if (awg && data === "wg|info") return await showAwg(ctx, awgInfo());
      if (awg && data === "wg|trouble") return await showAwg(ctx, awgTrouble(appConfig.contactUrl));
      if (/^wg\|help(?:\|[a-z]+)?$/.test(data)) {
        const device = data.split("|")[2];
        if (awg) return await showAwg(ctx, awgGuide(appConfig.contactUrl, device));
        return await guide(ctx, appConfig.contactUrl, device);
      }
      if (data === "wg|info") return await show(ctx, [
        "🎮 <b>Зачем нужен игровой конфиг?</b>",
        "WireGuard — отдельный VPN для онлайн-игр. Он может снизить задержку. Итоговый пинг зависит от Вашего подключения и расположения игрового сервера.",
        "Для стабильного соединения во время игры нужны дополнительные ресурсы сервера. Стоимость одного игрового конфига — <b>" + PRICE + "</b>.",
        "Если Вы хотите играть с другого устройства, сначала отключите этот конфиг на первом. После игры Вы можете вернуться к OpenVPN.",
      ].join("\n\n"), new InlineKeyboard().text("🗂 Мои конфиги", "wg|list").row()
        .text("📖 Как установить", "wg|help").row().text("⬅️ В меню", "wg"));
      if (data === "wg|trouble") return await show(ctx, [
        "🛟 <b>Если WireGuard не работает</b>", "",
        "1. Отключите VPN и проверьте, открываются ли сайты.",
        "2. Проверьте срок действия конфига и отключите его на других устройствах.",
        "3. Включите только WireGuard. На телефоне попробуйте поменять Wi-Fi на мобильную сеть или наоборот.", "",
        "Если проблема сохранится, напишите администратору. Укажите устройство, название игры и время сбоя. Файл и ключи присылать не нужно.",
      ].join("\n"), new InlineKeyboard().url("💬 Написать администратору", appConfig.contactUrl).row().text("⬅️ Как установить", "wg|help"));
      const page = /^wg\|list(?:\|(\d{1,5}))?$/.exec(data);
      const action = /^wg\|(card|file|race|rename)\|(0|[1-9]\d{0,8})$/.exec(data);
      if (!page && !action) return await showHome(ctx, awg);
      // In public AmneziaWG mode only the dedicated owner middleware can access slot zero.
      const rows = (await service.listFor(id)).filter(row =>
        row.status !== "revoked" && (row.slot > 0 || (!awg && row.slot === 0 && id === appConfig.adminTelegramId)));
      if (!action) return await list(ctx, rows, appConfig, Number(page?.[1] ?? 0), awg);
      const index = rows.findIndex(row => row.slot === Number(action[2]));
      const row = rows[index];
      if (!row) return await show(ctx, "Игровой конфиг недоступен.", back());
      // A stale racing button opens the current card. Only an explicit file request starts the transition.
      if ((action[1] === "file" || (!awg && action[1] === "race")) && active(row)) {
        if (awg) {
          const file = await service.download(id, row.slot);
          const expiry = row.expiresAt ? "Действует до " + formatDate(row.expiresAt.toISOString(), appConfig.timezone) : "Бессрочный доступ";
          await ctx.replyWithDocument(new InputFile(file, `awg-${row.slot}.conf`), {
            caption: `🎮 Конфиг «${row.displayName}» · AmneziaWG\n🇩🇪 Германия · ${expiry}\n\n` +
              "Если этот профиль уже работает, импортировать файл повторно не нужно. Не передавайте файл другим людям.",
            reply_markup: new InlineKeyboard().text("📖 Как установить", "wg|help").row().text("🗂 Мои конфиги", "wg|list"),
          });
          return;
        }
        const race = action[1] === "race";
        const file = race
          ? process.env.GAME_RACING_PEER_KEY && racingGameProfile(await service.download(id, row.slot))
          : await service.download(id, row.slot);
        if (!file) {
          await ctx.reply("🏎 Тестовый файл для гонок пока недоступен. Вы можете продолжать пользоваться обычным файлом.", {
            reply_markup: new InlineKeyboard().text("📥 Получить файл", `wg|file|${row.slot}`),
          });
          return;
        }
        // Keep the tunnel name ASCII and <= 15 characters, independent of the display label.
        const filename = `${race ? "race" : "game"}-${row.slot === 0 ? "msk2" : row.slot}.conf`;
        const instructions = race
          ? "Отдельный маршрут для известных серверов iRacing и Le Mans Ultimate. Импортируйте как отдельный профиль. Включайте только один профиль. Если связь хуже, вернитесь к обычному файлу."
          : "Перед подключением отключите другой VPN.";
        await ctx.replyWithDocument(new InputFile(file, filename), {
          caption: `${race ? "🏎 Тестовый конфиг для гонок" : "🎮 Конфиг"} «${row.displayName}» · WireGuard\n📅 ${row.expiresAt ? "Действует до " + formatDate(row.expiresAt.toISOString(), appConfig.timezone) : "Бессрочный доступ"}\n\n${instructions} Не передавайте файл другим людям. Он содержит Ваш личный ключ.`,
          reply_markup: new InlineKeyboard().text("📖 Как установить", "wg|help"),
        });
        return;
      }
      if (action[1] === "rename" && row.slot !== 0) {
        const prompt = await ctx.reply(`✏️ Отправьте новое название для «${row.displayName}». Не более 40 символов. Имя в приложении ${awg ? "AmneziaWG" : "WireGuard"} останется прежним.`, {
          reply_markup: new InlineKeyboard().text("Отменить", `wg|card|${row.slot}`),
        });
        renames.set(id, { slot: row.slot, name: row.displayName, createdAt: +row.createdAt,
          messageId: prompt.message_id, deadline: Date.now() + RENAME_TTL });
        return;
      }
      await card(ctx, row, service, appConfig, Math.floor(index / PAGE_SIZE), awg);
    } catch {
      await ctx.reply("Не удалось открыть игровой конфиг. Попробуйте ещё раз или напишите администратору.", {
        reply_markup: back().row().url("💬 Написать администратору", appConfig.contactUrl),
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
    await ctx.reply("Время для переименования истекло. Откройте конфиг ещё раз.", { reply_markup: back() });
    return true;
  }
  if (!name || name.length > 40 || /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(message.text)) {
    await ctx.reply("Введите от 1 до 40 символов в одну строку.", {
      reply_markup: new InlineKeyboard().text("✏️ Попробовать снова", `wg|rename|${prompt.slot}`).row()
        .text("⬅️ Мои конфиги", "wg|list"),
    });
    return true;
  }
  try {
    const row = (await service.listFor(id)).find(r => r.slot === prompt.slot);
    if (!row || row.status === "revoked" || +row.createdAt !== prompt.createdAt || row.displayName !== prompt.name) {
      await ctx.reply("Данные изменились. Откройте конфиг ещё раз.", { reply_markup: back() });
      return true;
    }
    await service.rename(id, row.slot, name);
  } catch {
    await ctx.reply("Не удалось изменить название. Откройте конфиг ещё раз.", { reply_markup: back() });
    return true;
  }
  await ctx.reply(`✅ Теперь конфиг называется «${name}».`, { reply_markup: openCard(prompt.slot) });
  return true;
}
