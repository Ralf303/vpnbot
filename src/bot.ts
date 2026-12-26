import { Bot, Context, InlineKeyboard, InputFile } from "grammy";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { MessageEntity } from "grammy/types";
import { DateTime } from "luxon";
import { SocksProxyAgent } from "socks-proxy-agent";
import { createVkAccountLinkCode } from "./account-link.js";
import type { AppConfig } from "./config.js";
import { broadcastText, broadcastChannels, formatBroadcastReport, vkBroadcastText, sendWithRateLimitRetry, type BroadcastAudience } from "./broadcast-service.js";
import { massExtensionPeriod, parseExtensionDays } from "./mass-extension.js";
import type { VkApiClient } from "./vk-api.js";
import type { EgressService } from "./egress-service.js";
import type { GameSubscriptionService } from "./game-subscription.js";
import { registerGameMenu, clearGameRename, handleGameRename } from "./game-menu.js";
import { registerAwgPilot } from "./awg-menu.js";
import { pilotEnabled } from "./awg-pilot.js";
import { publicAwg } from "./awg-gateway.js";
import { registerGameAdmin, clearGameAdminText, handleGameAdminText } from "./game-admin.js";
import type { GameProfileService } from "./game-profile-service.js";
import { EgressAdmin, type EmergencyReply } from "./egress-admin.js";
import { keyboard as vkKeyboard } from "./vk-bot.js";
import { ConfigService } from "./config-service.js";
import { hasEntryTrial, readEntryTrial, trialCaption, trialPrompt } from "./entry-trial.js";
import { entryInstructions } from "./entry-migration.js";
import { registerEntryPilot } from "./entry-pilot.js";
import { cancelEntry } from "./entry-campaign.js";
import { adminOverview } from "./admin-overview.js";
import { migrationSnapshot, migrationView, recordDelivery } from "./migration-stats.js";
import { AppDatabase } from "./database.js";
import type {
  LegacyClientRecord,
  ServerKey,
  UserRecord,
  VpnConfigRecord,
} from "./domain.js";
import type { VpnServerTarget } from "./openvpn.js";
import { ServerManager, type ServerWithTarget } from "./server-manager.js";
import { labeledVpnFileName } from "./file-name.js";
import {
  TrafficService,
  type ConfigConnectionState,
  type ServerTrafficUsage,
} from "./traffic-service.js";
import {
  expiryFromDate,
  extendedExpiryDate,
  formatDate,
  formatValidity,
  isExpired,
} from "./time.js";

type DateTarget =
  | { kind: "issue"; userId: number }
  | { kind: "bind"; userId: number; legacyId: number }
  | { kind: "change"; configId: string; updatedAt: string; expiresAt: string | null };

type PendingInput =
  | { kind: "search" }
  | { kind: "rename"; configId: string }
  | { kind: "date-menu"; target: DateTarget; key: string; until: number; confirm: boolean; title: string; back: string }
  | { kind: "date"; target: DateTarget; until: number }
  | { kind: "broadcast"; audience: BroadcastAudience }
  | { kind: "mass-extension" }
  | { kind: "server-add" }
  | { kind: "server-rename"; serverKey: ServerKey };

const pendingInputs = new Map<string, PendingInput>();
const operationLocks = new Set<string>();
const CONFIG_PAGE_SIZE = 10;

export interface BotApplication {
  bot: Bot;
}

export function createBot(
  appConfig: AppConfig,
  db: AppDatabase,
  configService: ConfigService,
  trafficService: TrafficService,
  serverManager: ServerManager,
  vkApi?: VkApiClient,
  egress?: EgressService,
  gameProfiles?: GameProfileService,
  subscriptions?: GameSubscriptionService
): BotApplication {
  const bot = new Bot(
    appConfig.botToken,
    appConfig.telegramProxyUrl
      ? {
          client: {
            baseFetchConfig: {
              agent: new SocksProxyAgent(appConfig.telegramProxyUrl),
              compress: true,
            },
          },
        }
      : undefined
  );
  const broadcastDrafts = new Map<
    string,
    { text: string; audience: BroadcastAudience; entities?: MessageEntity[] }
  >();
  let broadcastRunning = false;
  const allFilesLocks = new Set<string>();
  const adminId = appConfig.adminTelegramId;
  // Only the most recently opened expiry menu can change a subscription.
  bot.use(async (ctx, next) => {
    if (isPrivateAdmin(ctx, appConfig)) {
      const step = pendingInputs.get(adminId);
      const action = ctx.callbackQuery?.data;
      if ((step?.kind === "date-menu" || step?.kind === "date") &&
          (ctx.message?.text?.startsWith("/") || (action && !/^d[tc]\|/.test(action)))) {
        pendingInputs.delete(adminId);
      }
    }
    return next();
  });
  if (subscriptions) {
    bot.use(async (ctx,next) => {
      const id = String(ctx.from?.id ?? "");
      const data = ctx.callbackQuery?.data;
      if (data || ctx.message?.text?.startsWith("/")) {
        clearGameRename(id);
        if (!data?.startsWith("wgax|")) clearGameAdminText(id);
        if (data?.startsWith("wg") || data?.startsWith("awgp|")) pendingInputs.delete(id);
      }
      return next();
    });
  }
  // Consume the private command before the account upsert and pending text handlers.
  bot.use(async (ctx, next) => {
    const refresh = ctx.callbackQuery?.data === "adm";
    if (!refresh && !/^\/adm(?:@\w+)?(?:\s|$)/i.test(ctx.message?.text ?? "")) return next();
    if (ctx.chat?.type !== "private" || String(ctx.from?.id) !== adminId || ctx.chat.id !== ctx.from?.id) return;
    pendingInputs.delete(adminId);
    if (refresh) await ctx.answerCallbackQuery();
    const source = appConfig.retiredEntryKey ?? appConfig.entryServerKey, target = process.env.VPN_REISSUE_SERVER_KEY;
    const overview = source && target ? await adminOverview(db,
      migrationSnapshot(db, trafficService, gameProfiles, source, target)).catch(() => null) : null;
    const view = overview ?? await adminMenu(db, Boolean(appConfig.gameAdminProfilePath), gameProfiles?.pilot, Boolean(subscriptions));
    if (subscriptions && overview) view.keyboard.row().text(publicAwg() ? "🎮 AmneziaWG · обзор" : "🎮 WireGuard · обзор", "wgstats").primary();
    if (subscriptions && pilotEnabled()) view.keyboard.row().text(publicAwg() ? "🇩🇪 Мой AmneziaWG" : "🇩🇪 AmneziaWG · тест переезда", "awgp|stats");
    if (refresh) await edit(ctx, view.text, view.keyboard, undefined, true);
    else await ctx.reply(view.text, { reply_markup:view.keyboard, parse_mode:"HTML", protect_content:true });
  });
  const emergency = egress ? new EgressAdmin(egress) : undefined;
  const emergencyReply = (ctx: Context): EmergencyReply => async (text, rows) => {
    const keys = new InlineKeyboard();
    for (const row of rows) { for (const item of row) keys.text(item.label, [item.action.a, item.action.id ?? "", item.action.server ?? "", item.action.page ?? ""].join("|")); keys.row(); }
    keys.text("Админ-панель", "a");
    await ctx.reply(text, { reply_markup: keys });
  };
  bot.use(async (ctx, next) => {
    const actor = `tg:${ctx.from?.id}`;
    if (emergency?.waiting(actor) && ctx.message?.text && isAdmin(ctx, appConfig) && ctx.chat?.type === "private") {
      await emergency.text(actor, ctx.message.text, emergencyReply(ctx)); return;
    }
    await next();
  });
  bot.callbackQuery(/^eg_/, async ctx => {
    if (!emergency || !isAdmin(ctx, appConfig) || ctx.chat?.type !== "private") return showAlert(ctx, "Аварийное управление недоступно.");
    await ctx.answerCallbackQuery();
    const [a = "eg_list", id, server, page] = ctx.callbackQuery.data.split("|");
    await emergency.action(`tg:${ctx.from.id}`, { a, ...(id ? { id } : {}), ...(server ? { server } : {}), ...(page ? { page: Number(page) } : {}) }, emergencyReply(ctx));
  });
  async function showExitChoices(ctx: Context, config: VpnConfigRecord, requestedPage = 0): Promise<void> {
    if (!egress) return;
    try {
      const state = await egress.snapshot();
      const current = await egress.configExit(config, state);
      const choices = state.nodes.filter(n => n.status === "ready" && n.id !== current);
      const page = Math.max(0, Math.min(requestedPage, Math.ceil(choices.length / 5) - 1));
      const keys = new InlineKeyboard();
      for (const n of choices.slice(page * 5, page * 5 + 5)) keys.text(n.name, `xec|${config.id}|${n.id}|${state.revision}`).row();
      if (choices.length > 5) keys.text("←", `xep|${config.id}|${Math.max(0, page - 1)}`).text("→", `xep|${config.id}|${page + 1}`).row();
      keys.text("Назад", `uc|${config.id}`);
      await ctx.reply(choices.length ? "Выберите зарубежный выход. Файл, сертификат и срок сохранятся; открытые соединения могут прерваться." : "Нет другого готового зарубежного выхода.", { reply_markup: keys });
    } catch { await ctx.reply("Не удалось получить список выходов. Текущий конфиг сохранён."); }
  }
  bot.callbackQuery(/^xep\|([^|]+)\|(\d+)$/, async ctx => {
    const config = await db.getConfig(ctx.match[1]!);
    const user = await db.getUserByTelegramId(String(ctx.from.id));
    if (!egress || !config || (!isAdmin(ctx, appConfig) && config.userId !== user?.id)) return showAlert(ctx, "Конфиг не найден.");
    await ctx.answerCallbackQuery();
    return showExitChoices(ctx, config, Number(ctx.match[2]));
  });
  bot.callbackQuery(/^xec\|([^|]+)\|([^|]+)\|(\d+)$/, async ctx => {
    const config = await db.getConfig(ctx.match[1]!);
    const user = await db.getUserByTelegramId(String(ctx.from.id));
    if (!egress || !config || (!isAdmin(ctx, appConfig) && config.userId !== user?.id)) return showAlert(ctx, "Конфиг не найден.");
    await ctx.answerCallbackQuery();
    try {
      await egress.assign(config, ctx.match[2]!, Number(ctx.match[3]));
      await ctx.reply("✅ Выход переключён. Файл и срок действия сохранены. При необходимости переподключите VPN.");
    } catch (error) { await ctx.reply(error instanceof Error ? error.message : "Выход не переключён."); }
  });

  serverManager.onBootstrapFinished = (text) => notifyAdmin(bot, appConfig, text);

  bot.catch((error) => {
    console.error("Необработанная ошибка Telegram-бота", error.error);
  });

  if (subscriptions) registerAwgPilot(bot, appConfig, db, subscriptions);

  bot.use(async (ctx, next) => {
    if (ctx.from) {
      await db.upsertUser({
        telegramId: String(ctx.from.id),
        ...(ctx.from.username ? { username: ctx.from.username } : {}),
        firstName: ctx.from.first_name || "Пользователь",
      });
    }
    await next();
  });

  registerEntryPilot(bot, appConfig, db, configService, allFilesLocks);
  if (subscriptions) {
    registerGameMenu(bot, subscriptions, appConfig);
    registerGameAdmin(bot, subscriptions, appConfig, db);
  }

  bot.command("start", async (ctx) => {
    pendingInputs.delete(String(ctx.from?.id ?? ""));
    const user = ctx.from ? await db.getUserByTelegramId(String(ctx.from.id)) : null;
    await ctx.reply(
      "👋 Добро пожаловать! Здесь Вы можете получить свои VPN-конфиги и проверить срок их действия.",
      {
        reply_markup: mainKeyboard(
          isAdmin(ctx, appConfig),
          appConfig.contactUrl,
          Boolean(appConfig.vk),
          Boolean(gameProfiles?.ready && user?.gameEnabled),
          subscriptions?.visibleFor(String(ctx.from?.id))
        ),
      }
    );
  });

  bot.on("message:text", async (ctx) => {
    if (ctx.message.text.startsWith("/")) return;
    const telegramId = String(ctx.from.id);
    if (subscriptions && (await handleGameAdminText(ctx,subscriptions,appConfig,db) ||
        await handleGameRename(ctx,subscriptions))) return;
    const pending = pendingInputs.get(telegramId);
    if (!pending) {
      const user = await db.getUserByTelegramId(telegramId);
      await ctx.reply("Выберите действие с помощью кнопок ниже.", {
        reply_markup: mainKeyboard(
          isAdmin(ctx, appConfig),
          appConfig.contactUrl,
          Boolean(appConfig.vk),
          Boolean(gameProfiles?.ready && user?.gameEnabled),
          subscriptions?.visibleFor(String(ctx.from?.id))
        ),
      });
      return;
    }
    if (pending.kind === "date-menu") return;
    if (pending.kind === "date" && !isPrivateAdmin(ctx, appConfig)) return;
    pendingInputs.delete(telegramId);

    if (pending.kind === "search") {
      if (!isAdmin(ctx, appConfig)) return;
      const users = await db.searchUsers(ctx.message.text);
      if (users.length === 0) {
        await ctx.reply(
          "Пользователь не найден. Он должен хотя бы один раз запустить бота.",
          {
            reply_markup: new InlineKeyboard()
              .text("🔎 Повторить поиск", "as")
              .row()
              .text("⬅️ Назад", "a"),
          }
        );
      } else {
        await ctx.reply("Найден пользователь:", {
          reply_markup: usersKeyboard(users),
        });
      }
      return;
    }

    if (pending.kind === "mass-extension") {
      if (!isAdmin(ctx, appConfig)) return;
      const days = parseExtensionDays(ctx.message.text);
      if (days === null) {
        pendingInputs.set(telegramId, pending);
        await ctx.reply("Введите целое количество дней от 1 до 3650, например 15.", {
          reply_markup: new InlineKeyboard().text("❌ Отмена", "a"),
        });
        return;
      }
      const count = await db.countExtendableConfigs();
      await ctx.reply(
        `Подтвердите массовое продление.\n\nКонфигов: ${count}\nДобавить каждому: ${days} дн.\n\nОтменить это действие автоматически будет нельзя.`,
        { reply_markup: new InlineKeyboard().text(`✅ Добавить ${days} дн.`, `axc|${days}d`).row().text("❌ Отмена", "ax") }
      );
      return;
    }

    if (pending.kind === "broadcast") {
      if (!isAdmin(ctx, appConfig)) return;
      const message = ctx.message.text;
      if (!message.trim()) {
        pendingInputs.set(telegramId, pending);
        await ctx.reply("Сообщение для рассылки не должно быть пустым.", {
          reply_markup: new InlineKeyboard().text("❌ Отмена", "bca"),
        });
        return;
      }
      const vkText = vkBroadcastText(message, ctx.message.entities);
      if (pending.audience !== "telegram" && vkText.length > 4096) {
        pendingInputs.set(telegramId, pending);
        await ctx.reply("Для VK текст вместе с адресами ссылок должен быть не длиннее 4096 символов. Сократите сообщение.", {
          reply_markup: new InlineKeyboard().text("❌ Отмена", "bca"),
        });
        return;
      }
      broadcastDrafts.set(telegramId, {
        text: message,
        audience: pending.audience,
        ...(ctx.message.entities ? { entities: ctx.message.entities } : {}),
      });
      const counts = await Promise.all(broadcastChannels(pending.audience).map(async channel =>
        `${channel === "telegram" ? "Telegram" : "VK"}: ${(await db.listBroadcastTargets(channel, telegramId)).length}`
      ));
      await ctx.reply(
        `📣 Предпросмотр рассылки\n\nПолучателей по каналам:\n${counts.join("\n")}\n${pending.audience === "both" ? "Связанные аккаунты получат сообщение в обоих каналах.\n" : ""}${pending.audience !== "telegram" ? "В VK текст отправится без Telegram-форматирования.\n" : ""}\nТекст сообщения:`,
        {
          reply_markup: new InlineKeyboard().text("❌ Отменить", "bca"),
        }
      );
      await ctx.reply(message, {
        ...(ctx.message.entities ? { entities: ctx.message.entities } : {}),
        reply_markup: new InlineKeyboard()
          .text("✅ Отправить сообщение", "bcc")
          .row()
          .text("📦 Отправить с кнопкой файлов", "bccf")
          .row()
          .text("❌ Отменить", "bca"),
      });
      if (pending.audience !== "telegram" && vkText !== message) {
        await ctx.reply("Предпросмотр VK: ссылки будут добавлены в текст.");
        await ctx.reply(vkText);
      }
      return;
    }

    if (pending.kind === "rename") {
      const config = await db.getConfig(pending.configId);
      const user = await db.getUserByTelegramId(telegramId);
      if (
        !config ||
        !user ||
        config.userId !== user.id ||
        config.status === "revoked"
      ) {
        await ctx.reply("Конфиг не найден.", {
          reply_markup: backToMainKeyboard(),
        });
        return;
      }
      const name = normalizeDisplayName(ctx.message.text);
      if (!name) {
        await ctx.reply("Название должно содержать от 1 до 40 символов.", {
          reply_markup: new InlineKeyboard()
            .text("Попробовать снова", `rn|${config.id}`)
            .row()
            .text("Назад", `uc|${config.id}`),
        });
        return;
      }
      await db.updateDisplayName(config.id, name);
      await ctx.reply(`✅ Название изменено на «${name}».`, {
        reply_markup: new InlineKeyboard()
          .text("🔎 Открыть конфиг", `uc|${config.id}`)
          .row()
          .text("🏠 Главное меню", "m"),
      });
      return;
    }

    if (pending.kind === "server-add") {
      if (!isAdmin(ctx, appConfig)) return;
      try {
        const parts = ctx.message.text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
        if (parts.length !== 4) throw new Error("Нужны ровно четыре строки: IP, порт, пароль root, название. Логин root отдельно указывать не нужно.");
        const [host = "", portText = "", password = "", name = ""] = parts;
        const server = await serverManager.addServer({
          host: host.trim(),
          port: Number(portText.trim()),
          rootPassword: password,
          name: name.trim(),
        });
        await ctx.reply(
          `⏳ Началась настройка сервера «${server.name}» (${server.host}). Это займёт несколько минут — по окончании пришлю уведомление.`,
          {
            reply_markup: new InlineKeyboard()
              .text("🖥 К серверам", "sv")
              .row()
              .text("🛠 Админ-панель", "a"),
          }
        );
      } catch (error) {
        pendingInputs.set(telegramId, pending);
        const message = error instanceof Error ? error.message : String(error);
        await ctx.reply(
          `Не удалось запустить настройку: ${message}\n\nПопробуйте ещё раз. Формат:\nIP\nSSH-порт (по умолчанию 22)\nпароль root\nназвание сервера`,
          {
            reply_markup: new InlineKeyboard().text("❌ Отмена", "sv"),
          }
        );
      }
      return;
    }

    if (pending.kind === "server-rename") {
      if (!isAdmin(ctx, appConfig)) return;
      const server = await serverManager.getServer(pending.serverKey);
      const name = normalizeDisplayName(ctx.message.text);
      if (!server) {
        await ctx.reply("Сервер не найден.", {
          reply_markup: new InlineKeyboard().text("🖥 К серверам", "sv"),
        });
        return;
      }
      if (!name) {
        await ctx.reply("Название должно содержать от 1 до 40 символов.", {
          reply_markup: new InlineKeyboard()
            .text("Попробовать снова", `svrn|${server.record.key}`)
            .row()
            .text("Назад", `svo|${server.record.key}`),
        });
        return;
      }
      if (server.record.isBuiltin) {
        await db.updateServer(server.record.key, { name });
      } else {
        await db.updateServer(server.record.key, { name });
      }
      serverManager.invalidateCache();
      await ctx.reply(`✅ Сервер переименован в «${name}».`, {
        reply_markup: new InlineKeyboard()
          .text("🖥 К серверу", `svo|${server.record.key}`)
          .row()
          .text("🛠 Админ-панель", "a"),
      });
      return;
    }

    if (!isAdmin(ctx, appConfig)) return;
    if (pending.kind !== "date") return;
    if (pending.until <= Date.now()) {
      await ctx.reply("Время ввода истекло. Откройте выбор срока заново.");
      return;
    }
    const expiresAt = parseFutureDate(ctx.message.text, appConfig.timezone);
    if (!expiresAt) {
      pendingInputs.set(telegramId, pending);
      await ctx.reply(
        "Укажите дату в формате ГГГГ-ММ-ДД. Дата не должна быть раньше сегодняшнего дня.",
        {
          reply_markup: new InlineKeyboard().text("Отмена", "a"),
        }
      );
      return;
    }
    await applyDateTarget(
      ctx,
      pending.target,
      expiresAt,
      appConfig,
      db,
      configService,
      serverManager,
      vkApi
    );
  });

  bot.callbackQuery("m", async (ctx) => {
    pendingInputs.delete(String(ctx.from.id));
    await ctx.answerCallbackQuery();
    const user = await db.getUserByTelegramId(String(ctx.from.id));
    await edit(
      ctx,
      "🏠 Личный кабинет",
      mainKeyboard(
        isAdmin(ctx, appConfig),
        appConfig.contactUrl,
        Boolean(appConfig.vk),
        Boolean(gameProfiles?.ready && user?.gameEnabled),
        subscriptions?.visibleFor(String(ctx.from?.id))
      )
    );
  });

  bot.callbackQuery("lvk", async (ctx) => {
    if (!appConfig.vk) return showAlert(ctx, "Интеграция VK пока не настроена.");
    const user = await db.getUserByTelegramId(String(ctx.from.id));
    if (!user) return showAlert(ctx, "Пользователь не найден.");
    const code = await createVkAccountLinkCode(db, user.id);
    const text = [
      "🔗 Связать VK",
      "",
      "Откройте диалог с нашим сообществом VK и отправьте этот одноразовый код отдельным сообщением:",
      "",
      code,
      "",
      "Код действует 10 минут и сработает только один раз.",
    ].join("\n");
    await ctx.answerCallbackQuery();
    await edit(
      ctx,
      text,
      new InlineKeyboard()
        .url("Открыть VK", `https://vk.com/write-${appConfig.vk.groupId}`)
        .row()
        .text("⬅️ Главное меню", "m"),
      [{ type: "code", offset: text.indexOf(code), length: code.length }]
    );
  });

  bot.callbackQuery("help", async (ctx) => {
    await ctx.answerCallbackQuery();
    await edit(
      ctx,
      "📖 Как установить VPN\n\nСначала установите официальное приложение OpenVPN Connect. Затем получите файл в разделе «Мои конфиги» и импортируйте его в приложение.\n\nВыберите Ваше устройство:",
      new InlineKeyboard()
        .text("🍎 iPhone / iPad", "help_ios")
        .row()
        .text("🤖 Android", "help_android")
        .row()
        .text("💻 Компьютер", "help_pc")
        .row()
        .url("💬 Нужна помощь", appConfig.contactUrl)
        .row()
        .text("⬅️ Главное меню", "m")
    );
  });

  bot.callbackQuery("help_ios", async (ctx) => {
    await ctx.answerCallbackQuery();
    await edit(
      ctx,
      "🍎 Установка на iPhone / iPad\n\n1️⃣ Установите OpenVPN Connect из App Store.\n\n2️⃣ В боте откройте «Мои конфиги», выберите нужный конфиг и нажмите «Получить файл».\n\n3️⃣ Нажмите на присланный файл .ovpn. Когда он откроется, нажмите «Поделиться» и выберите OpenVPN.\n\n4️⃣ Подтвердите добавление профиля и нажмите Connect. Если iPhone запросит разрешение на добавление VPN-конфигурации — разрешите.",
      new InlineKeyboard()
        .url(
          "📲 Установить OpenVPN Connect",
          "https://apps.apple.com/app/openvpn-connect/id590379981"
        )
        .row()
        .url("💬 Возникли трудности", appConfig.contactUrl)
        .row()
        .text("⬅️ Выбрать устройство", "help")
    );
  });

  bot.callbackQuery("help_android", async (ctx) => {
    await ctx.answerCallbackQuery();
    await edit(
      ctx,
      "🤖 Установка на Android\n\n1️⃣ Установите OpenVPN Connect из Google Play.\n\n2️⃣ В боте откройте «Мои конфиги», выберите нужный конфиг, нажмите «Получить файл» и скачайте файл .ovpn.\n\n3️⃣ Откройте OpenVPN Connect, нажмите Upload File и выберите скачанный файл. Обычно он находится в папке «Загрузки» или Downloads.\n\n4️⃣ Подтвердите импорт профиля и нажмите Connect.",
      new InlineKeyboard()
        .url(
          "📲 Установить OpenVPN Connect",
          "https://play.google.com/store/apps/details?id=net.openvpn.openvpn"
        )
        .row()
        .url("💬 Возникли трудности", appConfig.contactUrl)
        .row()
        .text("⬅️ Выбрать устройство", "help")
    );
  });

  bot.callbackQuery("help_pc", async (ctx) => {
    await ctx.answerCallbackQuery();
    await edit(
      ctx,
      "💻 Установка на компьютер\n\n1️⃣ Скачайте и установите OpenVPN Connect для Вашей операционной системы.\n\n2️⃣ В боте откройте «Мои конфиги», выберите нужный конфиг, нажмите «Получить файл» и сохраните файл .ovpn.\n\n3️⃣ Перетащите файл .ovpn в окно OpenVPN Connect. Также можно выбрать Upload File или Import Profile → File.\n\n4️⃣ Добавьте профиль и нажмите Connect.",
      new InlineKeyboard()
        .url(
          "🪟 Скачать для Windows",
          "https://openvpn.net/client-connect-vpn-for-windows/"
        )
        .row()
        .url(
          "🍎 Скачать для macOS",
          "https://openvpn.net/connect-docs/connect-for-macos.html"
        )
        .row()
        .url("💬 Возникли трудности", appConfig.contactUrl)
        .row()
        .text("⬅️ Выбрать устройство", "help")
    );
  });

  bot.callbackQuery("ul", async (ctx) => {
    await ctx.answerCallbackQuery();
    const user = (await db.getUserByTelegramId(String(ctx.from.id)))!;
    const configs = await db.listVisibleConfigs(user.id);
    await showUserConfigs(ctx, configs, 0, trafficService, serverManager);
  });

  bot.callbackQuery("ug", async (ctx) => {
    if (ctx.chat?.type !== "private") return showAlert(ctx, "Игровой профиль доступен только в личном чате.");
    const user = await db.getUserByTelegramId(String(ctx.from.id));
    if (!user?.gameEnabled || !gameProfiles?.ready) return showAlert(ctx, "Игровой профиль недоступен.");
    await ctx.answerCallbackQuery({ text: "Подготавливаю игровой профиль…" });
    try {
      const profile = subscriptions ? await subscriptions.downloadDefault(String(ctx.from.id))
        : await gameProfiles.download(user.id);
      await ctx.replyWithDocument(new InputFile(profile, "gaming-via-moscow.conf"), {
        caption: "🎮 Ваш личный игровой профиль WireGuard. Перед включением отключите обычный VPN. Файл содержит закрытый ключ — не пересылайте его.",
      });
    } catch (error) {
      logError(error);
      await ctx.reply("Не удалось получить игровой профиль. Обратитесь к администратору.");
    }
  });

  bot.callbackQuery(/^ulp\|(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const user = (await db.getUserByTelegramId(String(ctx.from.id)))!;
    const configs = await db.listVisibleConfigs(user.id);
    await showUserConfigs(ctx, configs, Number(ctx.match[1]), trafficService, serverManager);
  });

  bot.callbackQuery(/^uc\|(.+)$/, async (ctx) => {
    const config = await ownedConfig(ctx, db, ctx.match[1]!);
    if (!config) return showAlert(ctx, "Конфиг не найден.");
    await ctx.answerCallbackQuery();
    await showUserConfig(ctx, config, appConfig, trafficService, serverManager, egress);
  });

  bot.callbackQuery(/^rn\|(.+)$/, async (ctx) => {
    const config = await ownedConfig(ctx, db, ctx.match[1]!);
    if (!config) return showAlert(ctx, "Конфиг не найден.");
    pendingInputs.set(String(ctx.from.id), {
      kind: "rename",
      configId: config.id,
    });
    await ctx.answerCallbackQuery();
    await edit(
      ctx,
      `✏️ Отправьте новое название для «${config.displayName}». Не более 40 символов.`,
      new InlineKeyboard().text("❌ Отмена", `uc|${config.id}`)
    );
  });

  bot.callbackQuery("dla", async (ctx) => {
    const telegramId = String(ctx.from.id);
    if (allFilesLocks.has(telegramId)) {
      return showAlert(ctx, "Файлы уже подготавливаются.");
    }
    const user = await db.getUserByTelegramId(telegramId);
    if (!user) return showAlert(ctx, "Пользователь не найден.");
    const configs = (await db.listVisibleConfigs(user.id)).filter(
      (config) => config.status === "active" && !isExpired(config.expiresAt)
    );
    if (configs.length === 0) {
      return showAlert(ctx, "У Вас нет действующих конфигов.");
    }

    allFilesLocks.add(telegramId);
    await ctx.answerCallbackQuery({ text: "Подготавливаю файлы…" });
    await ctx.reply(
      `⏳ Подготавливаю Ваши действующие конфиги: ${configs.length}. Файлы придут отдельными сообщениями.`
    );
    let delivered = 0;
    let failed = 0;
    try {
      for (const config of configs) {
        try {
          const file = await configService.download(config);
          await ctx.replyWithDocument(
            new InputFile(
              file,
              labeledVpnFileName(config.displayName, config.clientName)
            ),
            {
              caption: `🔐 ${config.displayName}\n📅 Действует ${formatValidity(config.expiresAt, appConfig.timezone)}`,
            }
          );
          if (ctx.chat?.type === "private") await recordDelivery(db, config);
          delivered += 1;
        } catch (error) {
          failed += 1;
          logError(error);
        }
      }
      await ctx.reply(
        failed === 0
          ? `✅ Все файлы отправлены: ${delivered}. Удалите старые профили из OpenVPN Connect и импортируйте полученные заново.`
          : `⚠️ Отправлено файлов: ${delivered}. Не удалось подготовить: ${failed}. Если нужного файла нет, обратитесь к администратору.`,
        {
          reply_markup: mainKeyboard(
            isAdmin(ctx, appConfig),
            appConfig.contactUrl,
            Boolean(appConfig.vk),
            Boolean(gameProfiles?.ready && user.gameEnabled),
            subscriptions?.visibleFor(String(ctx.from?.id))
          ),
        }
      );
    } finally {
      allFilesLocks.delete(telegramId);
    }
  });

  bot.callbackQuery(/^dl\|(.+)$/, async (ctx) => {
    const config = await ownedConfig(ctx, db, ctx.match[1]!);
    if (!config) return showAlert(ctx, "Конфиг не найден.");
    if (config.serverKey === process.env.VPN_REISSUE_SERVER_KEY && ctx.chat?.type !== "private")
      return showAlert(ctx, "Откройте личный чат с ботом.");
    if (isExpired(config.expiresAt) || config.status !== "active")
      return showAlert(ctx, "Срок действия конфига истёк.");

    await ctx.answerCallbackQuery({ text: "Подготавливаю файл…" });
    try {
      const file = await configService.download(config);
      await ctx.replyWithDocument(
        new InputFile(file, labeledVpnFileName(config.displayName, config.clientName)),
        {
          caption: `🔐 Конфиг «${config.displayName}». Действует ${formatValidity(config.expiresAt, appConfig.timezone)}.`,
        }
      );
      await recordDelivery(db, config);
    } catch (error) {
      logError(error);
      await ctx.reply(
        "Не удалось получить файл. Попробуйте позднее или свяжитесь с администратором.",
        {
          reply_markup: new InlineKeyboard()
            .url("Связаться с администратором", appConfig.contactUrl)
            .row()
            .text("Назад", `uc|${config.id}`),
        }
      );
    }
  });

  async function sendNewEntry(ctx: Context, config: VpnConfigRecord) {
    if (ctx.chat?.type !== "private") return showAlert(ctx, "Откройте личный чат с ботом.");
    await ctx.answerCallbackQuery({ text: "Готовлю файл новой Москвы…" });
    try {
      const next = await configService.stageEntry(config);
      await ctx.replyWithDocument(new InputFile(next.file, labeledVpnFileName(next.config.displayName, next.config.clientName)), {
        caption: entryInstructions(next.revokeAt),
      });
      await recordDelivery(db, next.config);
    } catch (error) {
      logError(error);
      await ctx.reply("Не удалось отправить файл. Нажмите «Получить файл» в карточке, чтобы скачать действующий профиль.");
    }
  }

  bot.callbackQuery(/^ef\|([^|]+)\|(mv[0-9a-f]{16})$/, async ctx => {
    if (ctx.chat?.type !== "private") return showAlert(ctx, "Откройте личный чат с ботом.");
    const config = await ownedConfig(ctx, db, ctx.match[1]!);
    if (!config) return showAlert(ctx, "Конфиг не найден.");
    await ctx.answerCallbackQuery({ text: "Действующий файл доступен в карточке конфига." });
  });

  bot.callbackQuery(/^rt\|(.+)$/, async (ctx) => {
    const config = await ownedConfig(ctx, db, ctx.match[1]!);
    if (!config) return showAlert(ctx, "Конфиг не найден.");
    if (isExpired(config.expiresAt) || config.status !== "active")
      return showAlert(ctx, "Просроченный конфиг нельзя перевыпустить.");
    if (process.env.VPN_REISSUE_SERVER_KEY) return sendNewEntry(ctx, config);
    await ctx.answerCallbackQuery();
    if (hasEntryTrial(config)) {
      await edit(ctx, trialPrompt, new InlineKeyboard()
        .text("✅ Получить тестовый файл", `trial|${config.id}`).row()
        .text("Отмена", `uc|${config.id}`));
      return;
    }
    await edit(
      ctx,
      `🔄 Перевыпустить файл «${config.displayName}»?\n\nБудет создан новый файл. Старый сертификат будет отозван: прежний файл больше не сможет подключаться. Активное соединение может сохраняться до переподключения. Удалите старый профиль из приложения и импортируйте новый. Название и срок действия сохранятся.`,
      new InlineKeyboard()
        .text("✅ Перевыпустить", `rtc|${config.id}|${config.clientName}`)
        .row()
        .text("❌ Отмена", `uc|${config.id}`)
    );
  });

  bot.callbackQuery(/^trial\|([^|]+)$/, async (ctx) => {
    if (ctx.chat?.type !== "private") return showAlert(ctx, "Откройте личный чат с ботом для получения файла.");
    const config = await ownedConfig(ctx, db, ctx.match[1]!);
    if (!config || !hasEntryTrial(config)) return showAlert(ctx, "Тестовый профиль недоступен.");
    await ctx.answerCallbackQuery();
    try {
      const { file, expiresAt } = await readEntryTrial(config);
      await ctx.replyWithDocument(new InputFile(file, labeledVpnFileName(config.displayName, config.clientName)), { caption: trialCaption(expiresAt, appConfig.timezone) });
    } catch (error) {
      logError(error);
      await ctx.reply("Тестовый файл получить не удалось. Старый профиль остаётся доступен.");
    }
  });

  bot.callbackQuery(/^rtc\|([^|]+)\|([^|]+)$/, async (ctx) => {
    const config = await ownedConfig(ctx, db, ctx.match[1]!);
    if (!config) return showAlert(ctx, "Конфиг не найден.");
    if (config.clientName !== ctx.match[2])
      return showAlert(ctx, "Файл уже перевыпущен. Откройте конфиг заново.");
    if (isExpired(config.expiresAt) || config.status !== "active")
      return showAlert(ctx, "Просроченный конфиг нельзя перевыпустить.");
    if (process.env.VPN_REISSUE_SERVER_KEY) return sendNewEntry(ctx, config);
    if (operationLocks.has(config.id)) return showAlert(ctx, "Перевыпуск уже выполняется.");
    operationLocks.add(config.id);
    await ctx.answerCallbackQuery({ text: "Перевыпускаю файл…" });
    try {
      let previousExit: string | undefined;
      if (egress?.manages(config)) {
        const state = await egress.snapshot();
        previousExit = await egress.configExit(config, state);
      }
      const rotated = await configService.rotate(config, ctx.match[2]!);
      let exitWarning = "";
      if (previousExit && egress) {
        try {
          const state = await egress.snapshot();
          if (previousExit !== state.default)
            await egress.assign(rotated.config, previousExit, state.revision);
        } catch (error) {
          logError(error);
          exitWarning = " Проверьте выбранный зарубежный выход в карточке конфига.";
        }
      }
      try {
        await edit(ctx,
          `✅ Файл «${rotated.config.displayName}» перевыпущен. Старый файл больше не подключится.${exitWarning}`,
          new InlineKeyboard().text("🔎 Открыть конфиг", `uc|${rotated.config.id}`).row().text("🏠 Главное меню", "m"));
        await ctx.replyWithDocument(
          new InputFile(rotated.file, labeledVpnFileName(rotated.config.displayName, rotated.config.clientName)),
          { caption: `🔐 Новый файл для «${rotated.config.displayName}». Удалите старый профиль и импортируйте этот файл. Действует ${formatValidity(rotated.config.expiresAt, appConfig.timezone)}.${exitWarning}` }
        );
        await recordDelivery(db, rotated.config);
      } catch (deliveryError) {
        logError(deliveryError);
        await ctx.reply("Файл перевыпущен, но отправить его не удалось. Откройте конфиг и нажмите «Получить файл».",
          { reply_markup: new InlineKeyboard().text("🔎 Открыть конфиг", `uc|${rotated.config.id}`) }).catch(logError);
      }
    } catch (error) {
      logError(error);
      await ctx.reply("Перевыпуск не выполнен. Если новый файл не появился в карточке конфига, текущий оставлен без изменений. Попробуйте позднее или свяжитесь с администратором.",
        { reply_markup: new InlineKeyboard().text("🔎 Открыть конфиг", `uc|${config.id}`) });
    } finally {
      operationLocks.delete(config.id);
    }
  });

  bot.callbackQuery(/^rr\|(.+)$/, async (ctx) => {
    const config = await ownedConfig(ctx, db, ctx.match[1]!);
    if (!config) return showAlert(ctx, "Конфиг не найден.");
    if (egress?.manages(config)) { await ctx.answerCallbackQuery(); return showExitChoices(ctx, config); }
    if (isExpired(config.expiresAt) || config.status !== "active")
      return showAlert(ctx, "Просроченный конфиг нельзя перевыпустить.");
    const servers = (await serverManager.listServers()).filter(
      (server) => server.record.status === "ready"
    );
    if (servers.filter((server) => server.record.key !== config.serverKey).length === 0)
      return showAlert(ctx, "Нет других серверов для перевыпуска.");
    await ctx.answerCallbackQuery();
    const currentName = await serverManager.serverName(config.serverKey);
    const keyboard = new InlineKeyboard();
    for (const server of servers) {
      const here = server.record.key === config.serverKey;
      keyboard
        .text(
          `${here ? "· " : ""}${server.record.name}${here ? " (сейчас)" : ""}`,
          `rrs|${config.id}|${server.record.key}`
        )
        .row();
    }
    keyboard.text("❌ Отмена", `uc|${config.id}`);
    await edit(
      ctx,
      `🔄 Перевыпуск «${config.displayName}»\n\nСейчас конфиг на сервере «${currentName}». Выберите сервер для нового файла — старый файл останется доступен ещё примерно 5 минут, чтобы Вы успели переключиться. Название и срок действия сохранятся.`,
      keyboard
    );
  });

  bot.callbackQuery(/^rrs\|([^|]+)\|(.+)$/, async (ctx) => {
    const config = await ownedConfig(ctx, db, ctx.match[1]!);
    if (!config) return showAlert(ctx, "Конфиг не найден.");
    if (egress?.manages(config)) { await ctx.answerCallbackQuery(); return showExitChoices(ctx, config); }
    if (isExpired(config.expiresAt) || config.status !== "active")
      return showAlert(ctx, "Просроченный конфиг нельзя перевыпустить.");
    const server = await serverManager.getServer(ctx.match[2]!);
    if (!server || server.record.status !== "ready")
      return showAlert(ctx, "Сервер недоступен.");
    if (server.record.key === config.serverKey)
      return showAlert(ctx, "Конфиг уже находится на этом сервере.");
    await ctx.answerCallbackQuery();
    await edit(
      ctx,
      `🔄 Перевыпустить файл «${config.displayName}» на сервере «${server.record.name}»?\n\nСтарый файл останется доступен ещё примерно 5 минут, чтобы Вы успели переключиться, а затем перестанет подключаться. Название и срок действия сохранятся.`,
      new InlineKeyboard()
        .text("✅ Перевыпустить", `rrc|${config.id}|${server.record.key}`)
        .row()
        .text("❌ Отмена", `rr|${config.id}`)
    );
  });

  bot.callbackQuery(/^rrc\|([^|]+)\|(.+)$/, async (ctx) => {
    const config = await ownedConfig(ctx, db, ctx.match[1]!);
    if (!config) return showAlert(ctx, "Конфиг не найден.");
    if (egress?.manages(config)) { await ctx.answerCallbackQuery(); return showExitChoices(ctx, config); }
    if (isExpired(config.expiresAt) || config.status !== "active")
      return showAlert(ctx, "Просроченный конфиг нельзя перевыпустить.");
    const server = await serverManager.getServer(ctx.match[2]!);
    if (!server || server.record.status !== "ready")
      return showAlert(ctx, "Сервер недоступен.");
    if (operationLocks.has(config.id))
      return showAlert(ctx, "Перевыпуск уже выполняется.");

    operationLocks.add(config.id);
    await ctx.answerCallbackQuery({ text: "Перевыпускаю файл…" });
    try {
      const recreated = await configService.recreate(config, server.record.key);
      try {
        await edit(
          ctx,
          `✅ Файл «${recreated.config.displayName}» перевыпущен на сервере «${server.record.name}». Старый конфиг отключится примерно через 5 минут.`,
          new InlineKeyboard()
            .text("🔎 Открыть конфиг", `uc|${recreated.config.id}`)
            .row()
            .text("🏠 Главное меню", "m")
        );
        await ctx.replyWithDocument(
          new InputFile(
            recreated.file,
            labeledVpnFileName(recreated.config.displayName, recreated.config.clientName)
          ),
          {
            caption: `🔐 Новый файл для «${recreated.config.displayName}» (сервер «${server.record.name}»). Действует ${formatValidity(recreated.config.expiresAt, appConfig.timezone)}. Переключитесь на него: старый конфиг отключится примерно через 5 минут.`,
          }
        );
        await recordDelivery(db, recreated.config);
      } catch (deliveryError) {
        logError(deliveryError);
        await ctx
          .reply(
            "Файл перевыпущен, но отправить его не удалось. Откройте конфиг и нажмите «Получить файл».",
            {
              reply_markup: new InlineKeyboard().text(
                "🔎 Открыть конфиг",
                `uc|${recreated.config.id}`
              ),
            }
          )
          .catch(logError);
      }
    } catch (error) {
      logError(error);
      await ctx.reply(
        "Перевыпуск не выполнен. Текущий конфиг оставлен без изменений. Попробуйте позднее или свяжитесь с администратором.",
        {
          reply_markup: new InlineKeyboard()
            .url("Связаться с администратором", appConfig.contactUrl)
            .row()
            .text("Назад", `uc|${config.id}`),
        }
      );
    } finally {
      operationLocks.delete(config.id);
    }
  });

  bot.callbackQuery("a", async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    pendingInputs.delete(String(ctx.from.id));
    await ctx.answerCallbackQuery();
    await showAdminMain(ctx, db, Boolean(appConfig.gameAdminProfilePath), gameProfiles?.pilot, Boolean(subscriptions));
  });

  bot.callbackQuery(["gpm", "gm"], async ctx => {
    const admin = ctx.callbackQuery.data === "gpm";
    if (subscriptions) {
      if (ctx.chat?.type !== "private" || ctx.chat.id !== ctx.from.id || (admin && !isAdmin(ctx, appConfig))) return;
      const id = String(ctx.from.id);
      if (admin) {
        await ctx.answerCallbackQuery();
        return ctx.reply("🎮 Ваш игровой профиль", {reply_markup:new InlineKeyboard().text("Открыть", "wg|card|0")});
      }
      const lock = "wg-move:" + id;
      if (operationLocks.has(lock)) return showAlert(ctx, "Файл уже готовится.");
      operationLocks.add(lock);
      try {
        const row = (await subscriptions.listFor(id)).find(r=>r.slot>0 && r.slot<100000000 && !r.issued);
        if (!row) return showAlert(ctx,"Откройте Ваш игровой профиль в главном меню.");
        await ctx.answerCallbackQuery();
        const file = await subscriptions.download(id,row.slot);
        await ctx.replyWithDocument(new InputFile(file,"game-msk2.conf"), {
          caption:"🎮 Ваш игровой профиль WireGuard. Импортируйте файл в приложение и подключитесь. Не пересылайте файл другим людям.",
        });
        await ctx.editMessageReplyMarkup({reply_markup:{inline_keyboard:[]}}).catch(()=>{});
      } catch {
        await ctx.reply("Файл можно запросить из главного меню. Если возникнут трудности, напишите мне.");
      } finally { operationLocks.delete(lock); }
      return;
    }
    if (ctx.chat?.type !== "private" || ctx.chat.id !== ctx.from.id || !gameProfiles?.pilot ||
        (admin ? !isAdmin(ctx, appConfig) : !gameProfiles.rollout)) {
      return showAlert(ctx, "Переход пока недоступен.");
    }
    const user = await db.getUserByTelegramId(String(ctx.from.id));
    if (!user || (!admin && !user.gameEnabled)) return showAlert(ctx, "Игровой профиль недоступен.");
    const lock = admin ? "game:admin" : `game:${user.id}`;
    if (operationLocks.has(lock)) return showAlert(ctx, "Профиль уже готовится.");
    operationLocks.add(lock);
    try {
      await ctx.answerCallbackQuery({ text: "Готовлю игровой профиль…" });
      await gameProfiles.deliverMigration(String(ctx.from.id), admin, async (file, deadline) => {
        const timing = deadline === undefined
          ? "Старый профиль будет работать ещё час после получения файла, затем отключится и будет удалён с сервера."
          : deadline && deadline.getTime() > Date.now()
            ? `Старый профиль отключится ${DateTime.fromJSDate(deadline, { zone: "Europe/Moscow" }).toFormat("dd.MM 'в' HH:mm")} МСК.`
            : "";
        await ctx.replyWithDocument(new InputFile(file, "game-msk2.conf"), {
          caption: [
            "🎮 Игровой профиль WireGuard на новой Москве",
            "Импортируйте файл как отдельный туннель. Выключите старый VPN, включите game-msk2 и проверьте соединение в игре.",
            timing,
            "Никому не пересылайте этот файл.",
          ].filter(Boolean).join("\n\n"),
        });
      });
      if (!admin) {
        // Only remove the invitation after both delivery and the timer commit.
        await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } })
          .catch(() => console.warn("Не удалось убрать кнопку переноса WireGuard", user.id));
      }
    } catch {
      await ctx.reply("Не удалось выдать игровой профиль. Попробуйте ещё раз чуть позже.");
    } finally {
      operationLocks.delete(lock);
    }
  });

  bot.callbackQuery("gp", async (ctx) => {
    if (subscriptions) return showAlert(ctx,"Откройте игровой конфиг в главном меню.");
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    if (ctx.chat?.type !== "private")
      return showAlert(ctx, "Игровой профиль можно получить только в личном чате с ботом.");
    if (gameProfiles?.pilot) {
      await ctx.answerCallbackQuery();
      await ctx.reply("После получения нового файла старый игровой профиль будет доступен ещё час.", {
        reply_markup: new InlineKeyboard().text("🎮 Получить новый игровой профиль", "gpm"),
      });
      return;
    }
    const path = appConfig.gameAdminProfilePath;
    if (!path) return showAlert(ctx, "Игровой профиль ещё не настроен.");
    await ctx.answerCallbackQuery({ text: "Подготавливаю игровой профиль…" });
    try {
      const profile = await readFile(path);
      const text = profile.toString("utf8");
      if (profile.length > 8192 || !text.includes("[Interface]") ||
          !text.includes("PrivateKey = ") || !text.includes("[Peer]") ||
          !text.includes("Endpoint = ")) throw new Error("Invalid gaming profile");
      await ctx.replyWithDocument(new InputFile(profile, "gaming-via-moscow.conf"), {
        caption: "🎮 Личный игровой профиль WireGuard для теста: подключение через Москву, выход в Германии. Перед его включением отключите обычный VPN; после гонки можно снова включить обычный профиль. Этот файл содержит закрытый ключ — не пересылайте его.",
        reply_markup: new InlineKeyboard().text("🛠 Админ-панель", "a"),
      });
    } catch {
      await ctx.reply("Не удалось получить игровой профиль. Сообщите администратору сервера.");
    }
  });

  let snapshot: ReturnType<typeof migrationSnapshot> | undefined;
  let captured = 0;
  bot.callbackQuery(["campaign_cancel","campaign_stop"], async ctx => {
    if (!isAdmin(ctx,appConfig) || ctx.chat?.type!=="private" || ctx.chat.id!==ctx.from.id) return;
    await ctx.answerCallbackQuery();
    if (ctx.callbackQuery.data==="campaign_cancel") {
      await edit(ctx,"Отменить запланированную рассылку OpenVPN? Это также отменит автоматический перенос по этой рассылке.",
        new InlineKeyboard().text("Оставить расписание","ms").row().text("Да, отменить","campaign_stop"));
    } else {
      const result = await cancelEntry(db);
      snapshot = undefined;
      await edit(ctx,result.count ? "Рассылка отменена." : "Отменить уже нельзя. Проверь статус рассылки.",
        new InlineKeyboard().text("📊 Сводка","ms"));
    }
  });
  bot.callbackQuery(/^(refresh\|)?(ms(?:\|(?:old|new|live|sent|used|check|game)\|\d{1,5}(?:\|\d{1,10})?)?)$/, async ctx => {
    if (!isAdmin(ctx, appConfig) || ctx.chat?.type !== "private" || ctx.chat.id !== ctx.from.id)
      return showAlert(ctx, "Статистика доступна администратору в личном чате.");
    const oldKey = appConfig.retiredEntryKey ?? appConfig.entryServerKey, newKey = process.env.VPN_REISSUE_SERVER_KEY;
    if (!oldKey || !newKey || oldKey === newKey) return showAlert(ctx, "Серверы переезда не настроены.");
    await ctx.answerCallbackQuery();
    try {
      if (!snapshot || ctx.match[1] || ctx.match[2] === "ms" || Date.now() - captured > 45_000) {
        captured = Date.now();
        snapshot = migrationSnapshot(db, trafficService, gameProfiles, oldKey, newKey);
      }
      const view = migrationView(await snapshot, ctx.match[2]!);
      await edit(ctx, view.text, view.keyboard, undefined, true);
    } catch (error) {
      snapshot = undefined;
      logError(error);
      await edit(ctx, "Не удалось загрузить статистику переезда.",
        new InlineKeyboard().text("🔄 Обновить", "ms").text("🛠 Админ-панель", "a"));
    }
  });

  bot.callbackQuery("at", async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    await ctx.answerCallbackQuery({ text: "Обновляю статистику…" });
    await showTrafficStats(ctx, trafficService, serverManager);
  });

  bot.callbackQuery("ax", async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    pendingInputs.set(String(ctx.from.id), { kind: "mass-extension" });
    const count = await db.countExtendableConfigs();
    await ctx.answerCallbackQuery();
    await edit(
      ctx,
      `⏳ Массовое продление\n\nБудут продлены ${count} активных конфигов OpenVPN с датой окончания. Бессрочные, приостановленные и отозванные конфиги останутся без изменений.\n\nСрок прибавляется к текущей дате окончания каждого конфига.\n\nВыберите срок кнопкой или отправьте своё количество дней числом (от 1 до 3650).`,
      new InlineKeyboard()
        .text("+7 дней", "axp|7d")
        .text("+1 месяц", "axp|1m")
        .row()
        .text("+3 месяца", "axp|3m")
        .text("+6 месяцев", "axp|6m")
        .row()
        .text("+1 год", "axp|1y")
        .row()
        .text("❌ Отмена", "a")
    );
  });

  bot.callbackQuery(/^axp\|(7d|1m|3m|6m|1y)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    pendingInputs.delete(String(ctx.from.id));
    const code = ctx.match[1]!;
    const period = massExtensionPeriod(code)!;
    const count = await db.countExtendableConfigs();
    await ctx.answerCallbackQuery();
    await edit(
      ctx,
      `Подтвердите массовое продление.\n\nКонфигов: ${count}\nДобавить каждому: ${period.label}\n\nОтменить это действие автоматически будет нельзя.`,
      new InlineKeyboard()
        .text(`✅ Добавить ${period.label}`, `axc|${code}`)
        .row()
        .text("❌ Отмена", "ax")
    );
  });

  bot.callbackQuery(/^axc\|(\d+d|1m|3m|6m|1y)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const lockKey = "mass-extension";
    if (operationLocks.has(lockKey))
      return showAlert(ctx, "Массовое продление уже выполняется.");
    const period = massExtensionPeriod(ctx.match[1]!);
    if (!period) return showAlert(ctx, "Недопустимый срок продления.");
    pendingInputs.delete(String(ctx.from.id));
    operationLocks.add(lockKey);
    await ctx.answerCallbackQuery({ text: "Продлеваю конфиги…" });
    try {
      const count = await configService.extendAllActiveConfigs(period.duration);
      await edit(
        ctx,
        `✅ Массовое продление завершено.\n\nПродлено конфигов: ${count}\nДобавлено каждому: ${period.label}.`,
        new InlineKeyboard().text("🛠 Админ-панель", "a")
      );
    } catch (error) {
      logError(error);
      await ctx.reply("Не удалось выполнить массовое продление.", {
        reply_markup: new InlineKeyboard()
          .text("Попробовать снова", "ax")
          .row()
          .text("🛠 Админ-панель", "a"),
      });
    } finally {
      operationLocks.delete(lockKey);
    }
  });

  bot.callbackQuery("sv", async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    pendingInputs.delete(String(ctx.from.id));
    await ctx.answerCallbackQuery();
    emergency?.cancel(`tg:${ctx.from.id}`);
    await showServersList(ctx, serverManager);
  });

  bot.callbackQuery(/^svo\|(.+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    await ctx.answerCallbackQuery();
    await showServerCard(ctx, serverManager, db, trafficService, ctx.match[1]!);
  });

  bot.callbackQuery(/^svt\|(.+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const server = await serverManager.getServer(ctx.match[1]!);
    if (!server) return showAlert(ctx, "Сервер не найден.");
    const enabled = !server.record.enabled;
    await db.updateServer(server.record.key, { enabled });
    await ctx.answerCallbackQuery({
      text: enabled
        ? "Сервер снова доступен для новых конфигов."
        : "Новые конфиги на этом сервере создаваться не будут.",
    });
    await showServerCard(ctx, serverManager, db, trafficService, server.record.key);
  });

  bot.callbackQuery(/^svrn\|(.+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const server = await serverManager.getServer(ctx.match[1]!);
    if (!server) return showAlert(ctx, "Сервер не найден.");
    pendingInputs.set(String(ctx.from.id), {
      kind: "server-rename",
      serverKey: server.record.key,
    });
    await ctx.answerCallbackQuery();
    await edit(
      ctx,
      `✏️ Отправьте новое название для сервера «${server.record.name}». Не более 40 символов. Его увидят пользователи в своих конфигах.`,
      new InlineKeyboard().text("❌ Отмена", `svo|${server.record.key}`)
    );
  });

  bot.callbackQuery(/^svd\|(.+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    if (ctx.match[1] === egress?.entryKey) return showAlert(ctx, "Московскую точку входа нельзя удалить из аварийного управления.");
    const server = await serverManager.getServer(ctx.match[1]!);
    if (!server) return showAlert(ctx, "Сервер не найден.");
    const impact = await db.serverDeletionImpact(server.record.key);
    await ctx.answerCallbackQuery();
    await edit(
      ctx,
      [
        `🗑 Как удалить сервер «${server.record.name}»?`,
        "",
        `Связанных конфигов в базе: ${impact.configs}`,
        `Импортированных клиентов: ${impact.legacyClients}`,
        `Ожидающих отзывов: ${impact.pendingRevocations}`,
        "",
        "Только из бота — без SSH, даже если VPS недоступен. Файлы и службы на VPS останутся.",
        "С очисткой — подключиться к VPS, остановить OpenVPN и relay, удалить VPN-ключи и конфиги. Потребуется отдельное подтверждение.",
        "Пользовательские записи и история трафика сохранятся. Перед удалением рабочего сервера перенесите пользователей.",
      ].join("\n"),
      new InlineKeyboard()
        .text("🗑 Только из бота", `svdc|${server.record.key}`)
        .row()
        .text("🧹 Из бота и очистить VPS", `svdp|${server.record.key}`)
        .row()
        .text("❌ Отмена", `svo|${server.record.key}`)
    );
  });

  bot.callbackQuery(/^svdp\|(.+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    if (ctx.match[1] === egress?.entryKey || ctx.match[1] === appConfig.entryServerKey)
      return showAlert(ctx, "Московскую точку входа нельзя удалить.");
    const server = await serverManager.getServer(ctx.match[1]!);
    if (!server) return showAlert(ctx, "Сервер не найден.");
    await ctx.answerCallbackQuery();
    await edit(ctx,
      `⚠️ Очистить VPS «${server.record.name}» (${server.record.host}) и удалить из бота?\n\nБудут остановлены OpenVPN и обратный SSH-туннель, удалены их конфиги, сертификаты и ключи. Старые VPN-файлы этого сервера перестанут работать. Другие приложения и ОС не удаляются.\n\nЕсли очистка не завершится, запись останется в боте. VPS может оказаться частично очищенным; повторите операцию или выберите удаление только из бота.`,
      new InlineKeyboard().text("🧹 Подтверждаю очистку", `svdcc|${server.record.key}`).row()
        .text("⬅️ Назад", `svd|${server.record.key}`));
  });

  bot.callbackQuery(/^(svdc|svdcc)\|(.+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    if (ctx.match[2] === egress?.entryKey || ctx.match[2] === appConfig.entryServerKey) return showAlert(ctx, "Московскую точку входа нельзя удалить из аварийного управления.");
    const cleanRemote = ctx.match[1] === "svdcc";
    const server = await serverManager.getServer(ctx.match[2]!);
    if (!server) return showAlert(ctx, "Сервер уже удалён.");
    const lockKey = `server-delete:${server.record.key}`;
    if (operationLocks.has(lockKey))
      return showAlert(ctx, "Удаление уже выполняется.");
    operationLocks.add(lockKey);
    await ctx.answerCallbackQuery({ text: "Удаляю сервер…" });
    try {
      const impact = await serverManager.deleteServer(server.record.key, cleanRemote);
      await edit(
        ctx,
        `✅ Сервер «${server.record.name}» удалён из бота.${cleanRemote ? " VPN-инфраструктура на VPS очищена." : " На VPS ничего не менялось."}\n\nСохранено пользовательских записей конфигов: ${impact.configs}.`,
        new InlineKeyboard()
          .text("🖥 К серверам", "sv")
          .row()
          .text("🛠 Админ-панель", "a")
      );
    } catch (error) {
      logError(error);
      const message = error instanceof Error ? error.message : String(error);
      await ctx.reply(`Не удалось удалить сервер: ${message}`, {
        reply_markup: new InlineKeyboard().text(
          "Назад",
          `svo|${server.record.key}`
        ),
      });
    } finally {
      operationLocks.delete(lockKey);
    }
  });

  bot.callbackQuery("svadd", async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    emergency?.cancel(`tg:${ctx.from.id}`);
    pendingInputs.set(String(ctx.from.id), { kind: "server-add" });
    await ctx.answerCallbackQuery();
    await edit(
      ctx,
      "➕ Добавление сервера\n\nОтправьте одним сообщением четыре строки:\n1️⃣ IP или домен\n2️⃣ SSH-порт (обычно 22)\n3️⃣ Пароль root\n4️⃣ Название для пользователей\n\nБот подключится по SSH, установит OpenVPN и настроит сервер автоматически. Пароль используется один раз и нигде не сохраняется.",
      new InlineKeyboard().text("❌ Отмена", "sv")
    );
  });

  bot.callbackQuery("as", async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    pendingInputs.set(String(ctx.from.id), { kind: "search" });
    await ctx.answerCallbackQuery();
    await edit(
      ctx,
      "🔎 Отправьте username пользователя или его числовой Telegram ID.",
      new InlineKeyboard().text("❌ Отмена", "a")
    );
  });

  bot.callbackQuery("bc", async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    if (broadcastRunning)
      return showAlert(ctx, "Предыдущая рассылка ещё выполняется.");
    const telegramId = String(ctx.from.id);
    broadcastDrafts.delete(telegramId);
    pendingInputs.delete(telegramId);
    await ctx.answerCallbackQuery();
    const channelsKeyboard = new InlineKeyboard().text("Telegram", "bct|telegram").row();
    if (vkApi) channelsKeyboard.text("VK", "bct|vk").text("VK и Telegram", "bct|both").row();
    channelsKeyboard.text("❌ Отмена", "bca");
    await edit(
      ctx,
      `📣 Выберите каналы рассылки.${vkApi ? "" : "\n\nVK не подключён, доступен только Telegram."}`,
      channelsKeyboard
    );
  });

  bot.callbackQuery(/^bct\|(telegram|vk|both)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    if (broadcastRunning) return showAlert(ctx, "Предыдущая рассылка ещё выполняется.");
    const audience = ctx.match[1] as BroadcastAudience;
    if (audience !== "telegram" && !vkApi) return showAlert(ctx, "VK не подключён.");
    const telegramId = String(ctx.from.id);
    broadcastDrafts.delete(telegramId);
    pendingInputs.set(telegramId, { kind: "broadcast", audience });
    await ctx.answerCallbackQuery();
    await edit(ctx,
      `📣 Каналы: ${broadcastChannels(audience).map(channel => channel === "vk" ? "VK" : "Telegram").join(" и ")}.\n\nОтправьте текст сообщения. Затем Вы увидите предпросмотр и сможете выбрать отправку с кнопкой файлов или без неё.`,
      new InlineKeyboard().text("⬅️ Выбор каналов", "bc").row().text("❌ Отмена", "bca")
    );
  });

  bot.callbackQuery("bca", async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const telegramId = String(ctx.from.id);
    pendingInputs.delete(telegramId);
    broadcastDrafts.delete(telegramId);
    await ctx.answerCallbackQuery({ text: "Рассылка отменена." });
    await showAdminMain(ctx, db, Boolean(appConfig.gameAdminProfilePath), gameProfiles?.pilot, Boolean(subscriptions));
  });

  bot.callbackQuery(/^bcc(f)?$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    if (broadcastRunning)
      return showAlert(ctx, "Предыдущая рассылка ещё выполняется.");
    const telegramId = String(ctx.from.id);
    const draft = broadcastDrafts.get(telegramId);
    if (!draft) return showAlert(ctx, "Черновик рассылки не найден.");
    const includeFilesButton = ctx.match[1] === "f";

    broadcastRunning = true;
    broadcastDrafts.delete(telegramId);
    pendingInputs.delete(telegramId);
    try {
      await ctx.answerCallbackQuery({ text: "Рассылка запущена." });
      await edit(
        ctx,
        "⏳ Рассылка выполняется. Ошибки отдельных пользователей не остановят отправку. По завершении Вы получите отчёт.",
        new InlineKeyboard().text("🛠 Админ-панель", "a")
      );
    } catch (error) {
      broadcastRunning = false;
      throw error;
    }

    void (async () => {
      try {
        // A failure of one channel must not prevent delivery on the other.
        const reports: string[] = [];
        for (const channel of broadcastChannels(draft.audience)) {
          try {
            const recipients = await db.listBroadcastTargets(channel, telegramId);
            const report = await broadcastText(recipients, channel === "vk" ? vkBroadcastText(draft.text, draft.entities) : draft.text, async (recipientId, text) => {
              if (channel === "vk") {
                if (!vkApi) throw new Error("VK не подключён");
                await vkApi.sendMessage({
                  peerId: Number(recipientId), message: text,
                  ...(includeFilesButton ? { keyboard: vkKeyboard([[{
                    label: "📦 Получить все новые файлы", action: { a: "all" }, color: "primary",
                  }]]) } : {}),
                });
              } else {
                await bot.api.sendMessage(recipientId, text, {
                  ...(draft.entities ? { entities: draft.entities } : {}),
                  ...(includeFilesButton ? { reply_markup: new InlineKeyboard().text("📦 Получить все новые файлы", "dla") } : {}),
                });
              }
            }, { channel });
            reports.push(...formatBroadcastReport(channel, report));
          } catch (error) {
            logError(error);
            reports.push(`❌ ${channel === "vk" ? "VK" : "Telegram"}: не удалось выполнить рассылку из-за общей ошибки.`);
          }
        }
        for (const report of reports) {
          await sendWithRateLimitRetry(telegramId, report, async (id, text) => {
            await bot.api.sendMessage(id, text, {
              reply_markup: new InlineKeyboard().text("🛠 Админ-панель", "a"),
            });
          });
        }
      } catch (error) {
        logError(error);
        await bot.api
          .sendMessage(
            telegramId,
            "❌ Не удалось выполнить рассылку из-за общей ошибки. Попробуйте ещё раз.",
            { reply_markup: new InlineKeyboard().text("🛠 Админ-панель", "a") }
          )
          .catch(logError);
      } finally {
        broadcastRunning = false;
      }
    })();
  });

  bot.callbackQuery(/^au\|(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const user = await db.getUserById(Number(ctx.match[1]));
    if (!user) return showAlert(ctx, "Пользователь не найден.");
    await ctx.answerCallbackQuery();
    await showAdminUser(ctx, user, db, trafficService, 0, gameProfiles?.ready, subscriptions);
  });

  bot.callbackQuery(/^aug\|(\d+)$/, async (ctx) => {
    if (subscriptions) return showAlert(ctx,publicAwg() ? "Откройте управление AmneziaWG в карточке пользователя." : "Откройте управление WireGuard в карточке пользователя.");
    if (!isAdmin(ctx, appConfig) || ctx.chat?.type !== "private") return showAlert(ctx, "Недостаточно прав.");
    const user = await db.getUserById(Number(ctx.match[1]));
    if (!user) return showAlert(ctx, "Пользователь не найден.");
    if (!gameProfiles?.ready) return showAlert(ctx, "Игровой сервер не настроен.");
    const lock = `game:${user.id}`;
    if (operationLocks.has(lock)) return showAlert(ctx, "Операция уже выполняется.");
    operationLocks.add(lock);
    await ctx.answerCallbackQuery({ text: "Меняю доступ…" });
    try {
      if (user.gameEnabled) {
        await gameProfiles.disable(user.id);
        await db.setGameEnabled(user.id, false);
      } else {
        await gameProfiles.enable(user.id);
        try {
          await db.setGameEnabled(user.id, true);
        } catch (error) {
          await gameProfiles.disable(user.id).catch(logError);
          throw error;
        }
      }
      const updated = await db.getUserById(user.id);
      if (updated) await showAdminUser(ctx, updated, db, trafficService, 0, gameProfiles.ready);
    } catch (error) {
      logError(error);
      await ctx.reply("Не удалось изменить доступ к игровому профилю. Попробуйте ещё раз.", {
        reply_markup: new InlineKeyboard().text("К пользователю", `au|${user.id}`),
      });
    } finally {
      operationLocks.delete(lock);
    }
  });

  bot.callbackQuery(/^aup\|(\d+)\|(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const user = await db.getUserById(Number(ctx.match[1]));
    if (!user) return showAlert(ctx, "Пользователь не найден.");
    await ctx.answerCallbackQuery();
    await showAdminUser(
      ctx,
      user,
      db,
      trafficService,
      Number(ctx.match[2]),
      gameProfiles?.ready,
      subscriptions
    );
  });

  bot.callbackQuery(/^ac\|(.+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const config = await db.getConfig(ctx.match[1]!);
    if (!config || config.status === "revoked")
      return showAlert(ctx, "Конфиг не найден.");
    await ctx.answerCallbackQuery();
    await showAdminConfig(ctx, config, db, appConfig, trafficService, serverManager);
  });

  bot.callbackQuery(/^adl\|(.+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const config = await db.getConfig(ctx.match[1]!);
    if (!config || config.status === "revoked")
      return showAlert(ctx, "Конфиг не найден.");
    await ctx.answerCallbackQuery({ text: "Подготавливаю файл…" });
    try {
      const file = await configService.downloadExisting(config);
      await ctx.replyWithDocument(
        new InputFile(file, labeledVpnFileName(config.displayName, config.clientName)),
        {
          caption: `🔐 Текущий файл конфига «${config.displayName}». Файл не перевыпускался.`,
          reply_markup: new InlineKeyboard().text(
            "🔎 Вернуться к конфигу",
            `ac|${config.id}`
          ),
        }
      );
    } catch (error) {
      logError(error);
      await ctx.reply(
        "Не удалось получить текущий файл. Возможно, клиент уже отозван на VPN-сервере.",
        {
          reply_markup: new InlineKeyboard().text("Назад", `ac|${config.id}`),
        }
      );
    }
  });

  bot.callbackQuery(/^am\|(.+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const config = await db.getConfig(ctx.match[1]!);
    if (config && egress?.manages(config)) { await ctx.answerCallbackQuery(); return showExitChoices(ctx, config); }
    if (!config || config.status === "revoked")
      return showAlert(ctx, "Конфиг не найден.");
    if (isExpired(config.expiresAt) || config.status !== "active")
      return showAlert(ctx, "Сначала продлите срок действия конфига.");
    const targets = (await serverManager.listServers()).filter(
      (server) =>
        server.record.status === "ready" &&
        server.record.key !== config.serverKey
    );
    if (targets.length === 0)
      return showAlert(ctx, "Нет других готовых серверов для переноса.");
    await ctx.answerCallbackQuery();
    const keyboard = new InlineKeyboard();
    for (const server of targets) {
      keyboard
        .text(server.record.name, `amc|${config.id}|${server.record.key}`)
        .row();
    }
    keyboard.text("❌ Отмена", `ac|${config.id}`);
    await edit(
      ctx,
      `🔄 Перенести «${config.displayName}» на другой сервер?\n\nБудет создан новый OpenVPN-клиент. Текущий файл сразу перестанет подключаться, а пользователю будет отправлен новый файл. Название и срок действия сохранятся.\n\nВыберите сервер:`,
      keyboard
    );
  });

  bot.callbackQuery(/^amc\|([^|]+)\|(.+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const config = await db.getConfig(ctx.match[1]!);
    if (config && egress?.manages(config)) { await ctx.answerCallbackQuery(); return showExitChoices(ctx, config); }
    const targetServer = await serverManager.getServer(ctx.match[2]!);
    if (!config || config.status === "revoked")
      return showAlert(ctx, "Конфиг не найден.");
    if (isExpired(config.expiresAt) || config.status !== "active")
      return showAlert(ctx, "Сначала продлите срок действия конфига.");
    if (!targetServer || targetServer.record.status !== "ready")
      return showAlert(ctx, "Сервер недоступен.");
    if (config.serverKey === targetServer.record.key)
      return showAlert(ctx, "Конфиг уже находится на выбранном сервере.");
    if (operationLocks.has(config.id))
      return showAlert(ctx, "Операция уже выполняется.");

    operationLocks.add(config.id);
    await ctx.answerCallbackQuery({ text: "Переношу конфиг…" });
    try {
      const moved = await configService.moveToServer(config, targetServer.record.key);
      const targetName = targetServer.record.name;
      const user = await db.getUserById(config.userId);

      if (user?.telegramId) {
        await bot.api
          .sendDocument(
            user.telegramId,
            new InputFile(moved.file, labeledVpnFileName(moved.config.displayName, moved.config.clientName)),
            {
              caption: `🔄 Конфиг «${moved.config.displayName}» перенесён администратором на сервер «${targetName}». Старый файл больше не подключится. Используйте этот новый файл. Действует ${formatValidity(moved.config.expiresAt, appConfig.timezone)}.`,
              reply_markup: new InlineKeyboard().text(
                "🔎 Открыть конфиг",
                `uc|${moved.config.id}`
              ),
            }
          )
          .then(() => recordDelivery(db, moved.config))
          .catch(logError);
      }

      await edit(
        ctx,
        `✅ Конфиг «${moved.config.displayName}» перенесён на сервер «${targetName}». Старый файл больше не используется.`,
        new InlineKeyboard()
          .text("📥 Получить новый файл", `adl|${moved.config.id}`)
          .row()
          .text("🔎 Открыть конфиг", `ac|${moved.config.id}`)
      );
    } catch (error) {
      logError(error);
      await ctx.reply("Не удалось перенести конфиг. Исходный конфиг сохранён.", {
        reply_markup: new InlineKeyboard()
          .text("Повторить", `am|${config.id}`)
          .row()
          .text("Назад", `ac|${config.id}`),
      });
    } finally {
      operationLocks.delete(config.id);
    }
  });

  bot.callbackQuery(/^ai\|(\d+)$/, async (ctx) => {
    if (!isPrivateAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const user = await db.getUserById(Number(ctx.match[1]));
    if (!user) return showAlert(ctx, "Пользователь не найден.");
    await ctx.answerCallbackQuery();
    await showDateMenu(
      ctx,
      { kind: "issue", userId: user.id },
      user.id,
      `Выдать новый конфиг OpenVPN пользователю ${userLabel(user)}`,
      appConfig.timezone
    );
  });

  bot.callbackQuery(/^ae\|(.+)$/, async (ctx) => {
    if (!isPrivateAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const config = await db.getConfig(ctx.match[1]!);
    if (!config || config.status === "revoked")
      return showAlert(ctx, "Конфиг не найден.");
    await ctx.answerCallbackQuery();
    await showDateMenu(
      ctx,
      { kind: "change", configId: config.id, updatedAt: config.updatedAt, expiresAt: config.expiresAt },
      config.userId,
      `Изменить срок OpenVPN для «${config.displayName}»`,
      appConfig.timezone
    );
  });

  bot.callbackQuery(/^d[tc]\|/, async (ctx) => {
    if (!isPrivateAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const selection = /^dt\|([\w-]{16})\|(30|60|90|6m|1y|date|forever|confirm)$/.exec(ctx.callbackQuery.data);
    const draft = pendingInputs.get(adminId);
    if (!selection || draft?.kind !== "date-menu" || draft.key !== selection[1] ||
        draft.until <= Date.now() || draft.confirm !== (selection[2] === "confirm"))
      return showAlert(ctx, "Кнопка устарела. Откройте выбор срока заново.");
    const { target } = draft;
    const period = selection[2]!;
    if (period === "forever" && target.kind === "change" && target.expiresAt === null)
      return showAlert(ctx, "Конфиг уже действует бессрочно.");
    pendingInputs.delete(adminId);
    if (period === "forever") {
      const key = randomBytes(12).toString("base64url");
      pendingInputs.set(adminId, { ...draft, key, confirm: true });
      await ctx.answerCallbackQuery();
      return edit(ctx, `♾ ${draft.title}?\n\nПодписка будет бессрочной. Напоминаний о продлении и отключения по сроку не будет.`,
        new InlineKeyboard().text("✅ Подтвердить бессрочный доступ", `dt|${key}|confirm`).row()
          .text("❌ Отмена", draft.back));
    }
    if (period === "date") {
      pendingInputs.set(adminId, { kind: "date", target, until: draft.until });
      await ctx.answerCallbackQuery();
      return edit(ctx, "📅 Отправьте дату окончания в формате ГГГГ-ММ-ДД.",
        new InlineKeyboard().text("❌ Отмена", draft.back));
    }
    let expiresAt: string | null = null;
    if (period !== "confirm") {
      const duration = period === "6m" ? { months: 6 } : period === "1y" ? { years: 1 } : { days: Number(period) };
      const date = extendedExpiryDate(target.kind === "change" ? target.expiresAt : null, duration, appConfig.timezone);
      expiresAt = expiryFromDate(date, appConfig.timezone);
      if (!expiresAt) return showAlert(ctx, "Не удалось определить срок действия.");
    }
    await ctx.answerCallbackQuery({ text: "Выполняю…" });
    await applyDateTarget(ctx, target, expiresAt, appConfig, db, configService, serverManager, vkApi);
  });

  bot.callbackQuery(/^ab\|(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const user = await db.getUserById(Number(ctx.match[1]));
    if (!user) return showAlert(ctx, "Пользователь не найден.");
    const servers = (await serverManager.listServers()).filter(
      (server) => server.record.status === "ready"
    );
    if (servers.length === 0)
      return showAlert(ctx, "Нет подключённых серверов.");
    await ctx.answerCallbackQuery();
    const keyboard = new InlineKeyboard();
    for (const server of servers) {
      keyboard
        .text(server.record.name, `abs|${user.id}|${server.record.key}`)
        .row();
    }
    keyboard.text("⬅️ Назад", `au|${user.id}`);
    await edit(
      ctx,
      "🔗 Привязка существующего OpenVPN-клиента. Выберите сервер:",
      keyboard
    );
  });

  bot.callbackQuery(/^abs\|(\d+)\|(.+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const user = await db.getUserById(Number(ctx.match[1]));
    if (!user) return showAlert(ctx, "Пользователь не найден.");
    const server = await serverManager.getServer(ctx.match[2]!);
    if (!server || server.record.status !== "ready")
      return showAlert(ctx, "Сервер недоступен.");
    await ctx.answerCallbackQuery({ text: "Обновляю список…" });
    try {
      const names = await serverListClients(serverManager, server.target);
      await db.syncLegacyClients(server.record.key, names);
      const clients = await db.listUnassignedLegacyClients(server.record.key);
      await showLegacyClients(ctx, user.id, clients, 0, server.record.key);
    } catch (error) {
      logError(error);
      await ctx.reply(
        `Не удалось прочитать список клиентов сервера «${server.record.name}».`,
        {
          reply_markup: new InlineKeyboard().text("Назад", `au|${user.id}`),
        }
      );
    }
  });

  bot.callbackQuery(/^abp\|(\d+)\|(\d+)\|(.+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const userId = Number(ctx.match[1]);
    const page = Number(ctx.match[2]);
    const serverKey = ctx.match[3]!;
    const user = await db.getUserById(userId);
    if (!user) return showAlert(ctx, "Пользователь не найден.");
    await ctx.answerCallbackQuery();
    const clients = await db.listUnassignedLegacyClients(serverKey);
    await showLegacyClients(ctx, userId, clients, page, serverKey);
  });

  bot.callbackQuery(/^abl\|(\d+)\|(\d+)$/, async (ctx) => {
    if (!isPrivateAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const userId = Number(ctx.match[1]);
    const legacyId = Number(ctx.match[2]);
    const [user, legacy] = await Promise.all([db.getUserById(userId), db.getLegacyClient(legacyId)]);
    if (!user || !legacy || legacy.assignedConfigId)
      return showAlert(ctx, "Запись не найдена.");
    await ctx.answerCallbackQuery();
    await showDateMenu(
      ctx,
      { kind: "bind", userId, legacyId },
      userId,
      `Привязать «${legacy.clientName}» к пользователю ${userLabel(user)}`,
      appConfig.timezone
    );
  });

  bot.callbackQuery(/^ar\|(.+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const config = await db.getConfig(ctx.match[1]!);
    if (!config || config.status === "revoked")
      return showAlert(ctx, "Конфиг не найден.");
    await ctx.answerCallbackQuery();
    await edit(
      ctx,
      `Отозвать «${config.displayName}»? Файл сразу перестанет подключаться и исчезнет у пользователя.`,
      new InlineKeyboard()
        .text("⛔ Подтвердить отзыв", `arc|${config.id}`)
        .row()
        .text("❌ Отмена", `ac|${config.id}`)
    );
  });

  bot.callbackQuery(/^arc\|(.+)$/, async (ctx) => {
    if (!isAdmin(ctx, appConfig)) return showAlert(ctx, "Недостаточно прав.");
    const config = await db.getConfig(ctx.match[1]!);
    if (!config || config.status === "revoked")
      return showAlert(ctx, "Конфиг уже отозван.");
    if (operationLocks.has(config.id))
      return showAlert(ctx, "Операция уже выполняется.");
    operationLocks.add(config.id);
    await ctx.answerCallbackQuery({ text: "Отзываю…" });
    try {
      await configService.revoke(config);
      const user = await db.getUserById(config.userId);
      if (user?.telegramId) {
        await bot.api
          .sendMessage(
            user.telegramId,
            `Конфиг «${config.displayName}» отозван администратором.`
          )
          .catch(logError);
      }
      await edit(
        ctx,
        "✅ Конфиг отозван.",
        new InlineKeyboard()
          .text("👤 К пользователю", `au|${config.userId}`)
          .row()
          .text("🛠 Админ-панель", "a")
      );
    } catch (error) {
      logError(error);
      await ctx.reply("Не удалось отозвать конфиг. Запись не изменена.", {
        reply_markup: new InlineKeyboard()
          .text("Повторить", `ar|${config.id}`)
          .row()
          .text("Назад", `ac|${config.id}`),
      });
    } finally {
      operationLocks.delete(config.id);
    }
  });

  return { bot };
}

function mainKeyboard(
  admin: boolean,
  contactUrl: string,
  vkEnabled = false,
  gameEnabled = false,
  gameMenu = false
): InlineKeyboard {
  const keyboard = new InlineKeyboard()
    .text("🗂 Мои конфиги", "ul")
    .row()
    .url("💳 Оплатить или продлить", contactUrl)
    .row()
    .text("📖 Как установить", "help");
  if (vkEnabled) keyboard.row().text("🔗 Связать VK", "lvk");
  if (gameMenu) keyboard.inline_keyboard.splice(1,0,[{text:"🎮 Игровой конфиг",callback_data:"wg",style:"primary"}]);
  else if (gameEnabled) keyboard.row().text("🎮 Игровой профиль", "ug");
  if (admin) keyboard.row().text("🛠 Админ-панель", "a");
  return keyboard;
}

function backToMainKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text("🏠 Главное меню", "m");
}

function usersKeyboard(users: UserRecord[]): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  for (const user of users)
    keyboard.text(userLabel(user), `au|${user.id}`).row();
  return keyboard.text("🔎 Новый поиск", "as").row().text("🛠 Админ-панель", "a");
}

async function showUserConfigs(
  ctx: Context,
  configs: VpnConfigRecord[],
  requestedPage: number,
  trafficService: TrafficService,
  serverManager: ServerManager
): Promise<void> {
  const { page, totalPages, items } = paginateConfigs(configs, requestedPage);
  const connectionStates = await trafficService.connectionStates(items);
  const keyboard = new InlineKeyboard();
  for (const config of items) {
    keyboard
      .text(
        configListLabel(config, connectionStates.get(config.id)),
        `uc|${config.id}`
      )
      .row();
  }
  addPaginationRow(keyboard, page, totalPages, (targetPage) =>
    `ulp|${targetPage}`
  );
  keyboard.text("⬅️ Назад", "m");
  await edit(
    ctx,
    configs.length
      ? `🗂 Ваши конфиги\n\n🟢 срок действует\n🔴 срок истёк\n🔌 подключён\n⚪ не подключён\n❔ нет данных\n\nСтраница ${page + 1} из ${totalPages} · всего: ${configs.length}`
      : "📭 У Вас пока нет доступных конфигов.",
    keyboard
  );
}

async function showUserConfig(
  ctx: Context,
  config: VpnConfigRecord,
  appConfig: AppConfig,
  trafficService: TrafficService,
  serverManager: ServerManager,
  egress?: EgressService
): Promise<void> {
  const expired = isExpired(config.expiresAt) || config.status === "expired";
  const status = expired ? "Просрочен" : "Активен";
  const traffic = await trafficService.forConfig(config);
  let serverName = await serverManager.serverName(config.serverKey);
  if (egress?.manages(config)) {
    const state = await egress.snapshot().catch(() => null);
    serverName = state ? state.nodes.find(n => n.id === (state.assignments[config.clientName] ?? state.default))?.name ?? "Неизвестный выход" : "Статус выхода недоступен";
  }
  const keyboard = new InlineKeyboard()
    .text("✏️ Переименовать", `rn|${config.id}`)
    .row();
  if (expired) {
    keyboard.url("💳 Продлить", appConfig.contactUrl).row();
  } else {
    keyboard
      .text("📥 Получить файл", `dl|${config.id}`)
      .row()
      .text("🌍 Сменить сервер", `rr|${config.id}`)
      .row()
      .text("🔄 Перевыпустить файл", `rt|${config.id}`)
      .row();
  }
  keyboard.text("⬅️ Назад", "ul").text("🏠 Главное меню", "m");
  await edit(
    ctx,
    `🔐 Конфиг: ${config.displayName}\n${expired ? "🔴" : "🟢"} Статус: ${status}\n${connectionStatusLine(traffic)}\n🖥 Сервер: ${serverName}\n📅 Действует ${formatValidity(config.expiresAt, appConfig.timezone)}\n📊 Трафик: ${formatBytes(traffic.totalBytes)} (↑ ${formatBytes(traffic.uploadBytes)}, ↓ ${formatBytes(traffic.downloadBytes)})`,
    keyboard
  );
}

async function showAdminMain(
  ctx: Context,
  db: AppDatabase,
  gameProfileReady = false,
  gamePilot = false,
  subscribed = false
): Promise<void> {
  const {text,keyboard} = await adminMenu(db,gameProfileReady,gamePilot,subscribed);
  await edit(ctx, text, keyboard);
}

async function adminMenu(db:AppDatabase, gameProfileReady=false, gamePilot=false, subscribed=false) {
  const stats = await db.stats();

  const text = [
    "🛠 Админ-панель",
    "",
    `👥 Пользователей Telegram: ${stats.telegramUsers}`,
    `🔵 Подключили VK: ${stats.linkedVkUsers}`,
    `🟢 Активных конфигов: ${stats.active}`,
    `🔴 Просроченных в меню: ${stats.expired}`,
  ].join("\n");
  const keyboard = new InlineKeyboard()
    .text("🔎 Найти пользователя", "as")
    .row()
    .text("🖥 Серверы", "sv")
    .row()
    .text("🌍 Аварийное управление", "eg_list")
    .row();
  if (subscribed) keyboard.text(publicAwg() ? "🎮 Управление AmneziaWG" : "🎮 Управление WireGuard", "wgstats").primary().row();
  else if (gamePilot) keyboard.text("🎮 Новый игровой профиль", "gpm").row();
  else if (gameProfileReady) keyboard.text("🎮 Игровой профиль", "gp").row();
  keyboard
    .text("📣 Рассылка", "bc")
    .row()
    .text(subscribed ? "⏳ Продлить все OpenVPN" : "⏳ Продлить все конфиги", "ax")
    .row()
    .text("📊 Статистика", "at")
    .row()
    .text("🚚 Статистика переезда", "ms")
    .row()
    .text("📈 Обзор", "adm")
    .row()
    .text("🏠 Главное меню", "m");
  return {text,keyboard};
}

async function showTrafficStats(
  ctx: Context,
  trafficService: TrafficService,
  serverManager: ServerManager
): Promise<void> {
  const stats = await trafficService.all();
  const names = await serverManager.serverNames();
  const lines: string[] = [
    "📊 Статистика трафика",
    "",
    "🌐 Всего за всё время",
    `Всего: ${formatBytes(stats.total.totalBytes)}`,
    `↑ От пользователей: ${formatBytes(stats.total.uploadBytes)}`,
    `↓ Пользователям: ${formatBytes(stats.total.downloadBytes)}`,
  ];
  for (const [serverKey, traffic] of Object.entries(stats.servers)) {
    lines.push(
      "",
      ...trafficServerLines(names.get(serverKey) ?? serverKey, traffic)
    );
  }
  await edit(
    ctx,
    lines.join("\n"),
    new InlineKeyboard()
      .text("🔄 Обновить", "at")
      .row()
      .text("⬅️ Админ-панель", "a")
  );
}

async function showServersList(
  ctx: Context,
  serverManager: ServerManager
): Promise<void> {
  const servers = await serverManager.listServers();
  const keyboard = new InlineKeyboard();
  for (const server of servers) {
    keyboard
      .text(
        `${serverStatusIcon(server)} ${server.record.name}`,
        `svo|${server.record.key}`
      )
      .row();
  }
  keyboard.text("➕ Добавить сервер", "svadd").row();
  keyboard.text("⬅️ Админ-панель", "a");
  await edit(
    ctx,
    servers.length
      ? `🖥 Серверы\n\n🟢 работает\n⏳ настраивается\n🔴 ошибка настройки\n⏸ не выдаёт конфиги\n\nВсего: ${servers.length}`
      : "🖥 Серверы пока не подключены.",
    keyboard
  );
}

async function showServerCard(
  ctx: Context,
  serverManager: ServerManager,
  db: AppDatabase,
  trafficService: TrafficService,
  serverKey: ServerKey
): Promise<void> {
  const server = await serverManager.getServer(serverKey);
  if (!server) {
    await edit(
      ctx,
      "Сервер не найден.",
      new InlineKeyboard().text("🖥 К серверам", "sv")
    );
    return;
  }
  const { record } = server;
  const lines: string[] = [
    `🖥 Сервер: ${record.name}`,
    `🌐 Адрес: ${record.host}:${record.port}`,
    ...(record.relayPort ? [`🔀 VPN relay: ${record.relayPort}/TCP`] : []),
    record.status === "ready"
      ? "🟢 Статус: работает"
      : record.status === "pending"
        ? "⏳ Статус: настраивается"
        : `🔴 Статус: ошибка настройки${record.lastError ? ` — ${record.lastError}` : ""}`,
    record.enabled
      ? "✅ Выдача новых конфигов: включена"
      : "⏸ Выдача новых конфигов: выключена",
  ];

  if (record.status === "ready") {
    const stats = await db.stats();
    const configs = stats.perServer[record.key] ?? 0;
    const { sessions, liveAvailable } =
      await trafficService.activeSessionsForServer(record.key);
    lines.push(`🔐 Конфигов на сервере: ${configs}`);
    lines.push(
      liveAvailable
        ? `🔌 Подключений сейчас: ${sessions.length}`
        : "❔ Сервер не отвечает по SSH"
    );
    const completed = (await db.completedTrafficByServer())[record.key] ?? {
      uploadBytes: 0,
      downloadBytes: 0,
    };
    const upload = completed.uploadBytes + sumActiveUpload(sessions);
    const download = completed.downloadBytes + sumActiveDownload(sessions);
    lines.push(
      `📊 Трафик: ${formatBytes(upload + download)} (↑ ${formatBytes(upload)}, ↓ ${formatBytes(download)})`
    );
  }

  const keyboard = new InlineKeyboard();
  if (record.status === "ready") {
    keyboard
      .text(
        record.enabled ? "⏸ Остановить выдачу" : "▶️ Возобновить выдачу",
        `svt|${record.key}`
      )
      .row()
      .text("✏️ Переименовать", `svrn|${record.key}`)
      .row();
  }
  keyboard
    .text("🗑 Удалить сервер", `svd|${record.key}`)
    .row()
    .text("🔄 Обновить", `svo|${record.key}`)
    .row()
    .text("⬅️ К серверам", "sv")
    .row()
    .text("🛠 Админ-панель", "a");
  await edit(ctx, lines.join("\n"), keyboard);
}

function sumActiveUpload(sessions: { uploadBytes: number }[]): number {
  return sessions.reduce((total, session) => total + session.uploadBytes, 0);
}

function sumActiveDownload(sessions: { downloadBytes: number }[]): number {
  return sessions.reduce((total, session) => total + session.downloadBytes, 0);
}

function serverStatusIcon(server: ServerWithTarget): string {
  if (server.record.status === "pending") return "⏳";
  if (server.record.status === "error") return "🔴";
  return server.record.enabled ? "🟢" : "⏸";
}

async function showAdminUser(
  ctx: Context,
  user: UserRecord,
  db: AppDatabase,
  trafficService: TrafficService,
  requestedPage: number,
  gameReady = false,
  subscriptions?: GameSubscriptionService
): Promise<void> {
  const configs = await db.listConfigsForUserAdmin(user.id);
  const { page, totalPages, items } = paginateConfigs(configs, requestedPage);
  const connectionStates = await trafficService.connectionStates(items);
  const keyboard = new InlineKeyboard();
  for (const config of items)
    keyboard
      .text(
        configListLabel(config, connectionStates.get(config.id)),
        `ac|${config.id}`
      )
      .row();
  addPaginationRow(keyboard, page, totalPages, (targetPage) =>
    `aup|${user.id}|${targetPage}`
  );
  keyboard.text("➕ Выдать новый конфиг", `ai|${user.id}`).row();
  keyboard.text("🔗 Привязать старый конфиг", `ab|${user.id}`).row();
  const gameRows = subscriptions ? await subscriptions.list(user.id) : [];
  const gameCount = gameRows.length;
  const gameLabel = publicAwg() ? "AmneziaWG" : pilotEnabled() && gameRows.some(r => r.slot === 0) ? "Игровые VPN" : "WireGuard";
  if (subscriptions) keyboard.text(`🎮 ${gameLabel} · ${gameCount}`, `wga|${user.id}`).primary().row();
  else if (gameReady) keyboard.text(user.gameEnabled ? "🎮 Отключить игровой профиль" : "🎮 Открыть игровой профиль", `aug|${user.id}`).row();
  keyboard.text("🔎 Новый поиск", "as").text("🛠 Админ-панель", "a");
  await edit(
    ctx,
    `Пользователь: ${userLabel(user)}\n${subscriptions ? "OpenVPN" : "Конфигов"}: ${configs.length}\n${subscriptions ? gameLabel + " · " + gameCount : "Игровой профиль: " + (user.gameEnabled ? "доступен" : "не выдан")}\n\n🟢 срок действует\n🔴 срок истёк\n🔌 подключён\n⚪ не подключён\n❔ нет данных\n\nСтраница ${page + 1} из ${totalPages}`,
    keyboard
  );
}

async function showAdminConfig(
  ctx: Context,
  config: VpnConfigRecord,
  db: AppDatabase,
  appConfig: AppConfig,
  trafficService: TrafficService,
  serverManager: ServerManager
): Promise<void> {
  const user = (await db.getUserById(config.userId))!;
  const expired = isExpired(config.expiresAt) || config.status === "expired";
  const traffic = await trafficService.forConfig(config);
  const serverName = await serverManager.serverName(config.serverKey);
  const text = [
    `Конфиг: ${config.displayName}`,
    `Пользователь: ${userLabel(user)}`,
    `Статус: ${expired ? "Просрочен" : "Активен"}`,
    connectionStatusLine(traffic),
    `Действует ${formatValidity(config.expiresAt, appConfig.timezone)}`,
    `Сервер: ${serverName}`,
    `OpenVPN-клиент: ${config.clientName}`,
    `Трафик: ${formatBytes(traffic.totalBytes)} (↑ ${formatBytes(traffic.uploadBytes)}, ↓ ${formatBytes(traffic.downloadBytes)})`,
  ].join("\n");
  await edit(
    ctx,
    text,
    new InlineKeyboard()
      .text(expired ? "💳 Продлить" : "📅 Изменить срок", `ae|${config.id}`)
      .row()
      .text("📥 Получить файл", `adl|${config.id}`)
      .text("🔄 Поменять сервер", `am|${config.id}`)
      .row()
      .text("⛔ Отозвать", `ar|${config.id}`)
      .row()
      .text("👤 К пользователю", `au|${config.userId}`)
      .text("🛠 Админ-панель", "a")
  );
}

async function showDateMenu(
  ctx: Context,
  target: DateTarget,
  backUserId: number,
  title: string,
  timezone: string
): Promise<void> {
  const key = randomBytes(12).toString("base64url");
  const back = target.kind === "change" ? `ac|${target.configId}` : `au|${backUserId}`;
  pendingInputs.set(String(ctx.from!.id), {
    kind: "date-menu", key, target, title, back, confirm: false, until: Date.now() + 15 * 60_000,
  });
  const today = DateTime.now().setZone(timezone).toFormat("dd.MM.yyyy");
  const instructions = target.kind !== "change"
    ? `Срок считается с сегодняшнего дня (${today}).`
    : target.expiresAt === null
      ? "Сейчас конфиг действует бессрочно. Чтобы ограничить срок, укажите дату или выберите период с сегодняшнего дня."
      : `Сейчас конфиг действует ${formatValidity(target.expiresAt, timezone)}. Период прибавится к дате окончания. Если срок истёк, отсчёт начнётся сегодня.`;
  const keyboard = new InlineKeyboard()
    .text("+30 дней", `dt|${key}|30`)
    .text("+60 дней", `dt|${key}|60`)
    .text("+90 дней", `dt|${key}|90`)
    .row()
    .text("+6 месяцев", `dt|${key}|6m`)
    .text("+1 год", `dt|${key}|1y`)
    .row()
    .text("📅 Указать дату", `dt|${key}|date`);
  if (target.kind !== "change" || target.expiresAt !== null)
    keyboard.text("♾ Бессрочно", `dt|${key}|forever`);
  await edit(ctx, `📅 ${title}\n\n${instructions}`, keyboard.row().text("⬅️ Назад", back));
}

async function showLegacyClients(
  ctx: Context,
  userId: number,
  clients: LegacyClientRecord[],
  requestedPage: number,
  serverKey: ServerKey
): Promise<void> {
  const pageSize = 10;
  const totalPages = Math.max(1, Math.ceil(clients.length / pageSize));
  const page = Math.min(Math.max(0, requestedPage), totalPages - 1);
  const pageClients = clients.slice(page * pageSize, (page + 1) * pageSize);
  const keyboard = new InlineKeyboard();
  for (const client of pageClients)
    keyboard.text(client.clientName, `abl|${userId}|${client.id}`).row();
  if (totalPages > 1) {
    if (page > 0) keyboard.text("⬅️", `abp|${userId}|${page - 1}|${serverKey}`);
    keyboard.text(`${page + 1}/${totalPages}`, `abp|${userId}|${page}|${serverKey}`);
    if (page < totalPages - 1)
      keyboard.text("➡️", `abp|${userId}|${page + 1}|${serverKey}`);
    keyboard.row();
  }
  keyboard.text("Назад", `au|${userId}`);
  await edit(
    ctx,
    clients.length
      ? `Выберите существующий OpenVPN-клиент:\n\nСтраница ${page + 1} из ${totalPages} · доступно: ${clients.length}`
      : "Непривязанных клиентов на этом сервере нет.",
    keyboard
  );
}

async function applyDateTarget(
  ctx: Context,
  target: DateTarget,
  expiresAt: string | null,
  appConfig: AppConfig,
  db: AppDatabase,
  service: ConfigService,
  serverManager: ServerManager,
  vkApi?: VkApiClient
): Promise<void> {
  const lockKey =
    target.kind === "issue"
      ? `issue:${target.userId}`
      : target.kind === "bind"
        ? `bind:${target.legacyId}`
        : target.configId;
  if (operationLocks.has(lockKey)) {
    await ctx.reply("Эта операция уже выполняется.");
    return;
  }
  operationLocks.add(lockKey);
  try {
    if (target.kind === "issue") {
      const user = await db.getUserById(target.userId);
      if (!user) throw new Error("Пользователь не найден");
      const config = await service.issue(user, expiresAt);
      await notifyConfigReady(
        ctx,
        user,
        config,
        appConfig,
        "✅ Новый конфиг готов."
      );
      const serverName = await serverManager.serverName(config.serverKey);
      await respond(
        ctx,
        `Конфиг «${config.displayName}» выдан пользователю ${userLabel(user)}. Сервер: ${serverName}. Действует ${formatValidity(config.expiresAt, appConfig.timezone)}.`,
        new InlineKeyboard()
          .text("🔎 Открыть конфиг", `ac|${config.id}`)
          .row()
          .text("👤 К пользователю", `au|${user.id}`)
      );
      return;
    }

    if (target.kind === "bind") {
      const [user, legacy] = await Promise.all([
        db.getUserById(target.userId),
        db.getLegacyClient(target.legacyId),
      ]);
      if (!user || !legacy || legacy.assignedConfigId)
        throw new Error("Пользователь или клиент не найден");
      const config = await service.bindLegacy(user, legacy, expiresAt);
      await notifyConfigReady(
        ctx,
        user,
        config,
        appConfig,
        "Существующий конфиг добавлен в Ваш кабинет."
      );
      await respond(
        ctx,
        `Клиент «${legacy.clientName}» привязан к ${userLabel(user)}. Действует ${formatValidity(config.expiresAt, appConfig.timezone)}.`,
        new InlineKeyboard()
          .text("🔎 Открыть конфиг", `ac|${config.id}`)
          .row()
          .text("👤 К пользователю", `au|${user.id}`)
      );
      return;
    }

    const config = await db.getConfig(target.configId);
    if (!config || config.status === "revoked")
      throw new Error("Конфиг не найден");
    if (config.updatedAt !== target.updatedAt || config.expiresAt !== target.expiresAt) {
      return respond(ctx, "Данные конфига изменились. Проверьте срок и повторите выбор.",
        new InlineKeyboard().text("🔎 Открыть конфиг", `ac|${config.id}`));
    }
    const updated = await service.changeExpiry(config, expiresAt);
    const fileChanged = config.clientName !== updated.clientName;
    const user = await db.getUserById(updated.userId);
    const message = fileChanged
      ? "✅ Доступ восстановлен. Скачайте новый файл и замените профиль в OpenVPN."
      : "✅ Срок действия изменён. Можно пользоваться текущим файлом.";
    if (!isExpired(updated.expiresAt)) {
      if (user) await notifyConfigReady(ctx, user, updated, appConfig, message, fileChanged);
      if (vkApi) {
        const peerId = await db.getVkNotificationPeer(updated.userId).catch(error => {
          logError(error);
          return null;
        });
        if (peerId !== null) {
          await vkApi.sendMessage({
            peerId,
            message: `${message}\n«${updated.displayName}» действует ${formatValidity(updated.expiresAt, appConfig.timezone)}.`,
            ...(fileChanged ? { keyboard: vkKeyboard([[{
              label: "📥 Скачать новый файл",
              action: { a: "download", id: updated.id },
              color: "positive",
            }]]) } : {}),
          }).catch(logError);
        }
      }
    }
    await respond(
      ctx,
      `Новый срок для «${updated.displayName}»: ${formatDate(expiresAt, appConfig.timezone)}.${fileChanged ? "\nФайл заменён. Для подключения клиенту нужен новый профиль." : ""}`,
      new InlineKeyboard()
        .text("🔎 Открыть конфиг", `ac|${updated.id}`)
        .row()
        .text("👤 К пользователю", `au|${updated.userId}`)
    );
  } catch (error) {
    logError(error);
    await respond(
      ctx,
      "Операцию выполнить не удалось. Данные не были изменены.",
      new InlineKeyboard().text("🛠 Админ-панель", "a")
    );
  } finally {
    operationLocks.delete(lockKey);
  }
}

async function serverListClients(
  serverManager: ServerManager,
  target: VpnServerTarget
): Promise<string[]> {
  return serverManager.listClients(target);
}

async function notifyConfigReady(
  ctx: Context,
  user: UserRecord,
  config: VpnConfigRecord,
  appConfig: AppConfig,
  prefix: string,
  fileChanged = false
): Promise<void> {
  if (!user.telegramId) return;
  const keyboard = new InlineKeyboard();
  if (fileChanged) keyboard.text("📥 Скачать новый файл", `dl|${config.id}`).row();
  await ctx.api
    .sendMessage(
      user.telegramId,
      `${prefix}\n«${config.displayName}» действует ${formatValidity(config.expiresAt, appConfig.timezone)}.`,
      {
        reply_markup: keyboard
          .text("🔎 Открыть конфиг", `uc|${config.id}`)
          .row()
          .text("🏠 Главное меню", "m"),
      }
    )
    .catch(logError);
}

async function ownedConfig(
  ctx: Context,
  db: AppDatabase,
  configId: string
): Promise<VpnConfigRecord | null> {
  if (!ctx.from) return null;
  const [user, config] = await Promise.all([
    db.getUserByTelegramId(String(ctx.from.id)),
    db.getConfig(configId),
  ]);
  return user &&
    config &&
    user.id === config.userId &&
    config.status !== "revoked"
    ? config
    : null;
}

function notifyAdmin(bot: Bot, appConfig: AppConfig, text: string): void {
  bot.api
    .sendMessage(appConfig.adminTelegramId, text, {
      reply_markup: new InlineKeyboard().text("🖥 К серверам", "sv"),
    })
    .catch(logError);
}

function statusIcon(config: VpnConfigRecord): string {
  return isExpired(config.expiresAt) || config.status === "expired"
    ? "🔴"
    : "🟢";
}

function connectionIcon(state: ConfigConnectionState | undefined): string {
  if (!state?.liveAvailable) return "❔";
  return state.activeConnections > 0 ? "🔌" : "⚪";
}

function configListLabel(
  config: VpnConfigRecord,
  state: ConfigConnectionState | undefined
): string {
  return `${statusIcon(config)}${connectionIcon(state)} ${config.displayName}${config.expiresAt === null ? " ♾" : ""}`;
}

function connectionStatusLine(state: ConfigConnectionState): string {
  if (!state.liveAvailable)
    return "❔ Подключён сейчас: данные сервера недоступны";
  if (state.activeConnections === 0) return "⚪ Подключён сейчас: нет";
  return state.activeConnections === 1
    ? "🔌 Подключён сейчас: да"
    : `🔌 Подключён сейчас: да (активных подключений: ${state.activeConnections})`;
}

function paginateConfigs(
  configs: VpnConfigRecord[],
  requestedPage: number
): {
  page: number;
  totalPages: number;
  items: VpnConfigRecord[];
} {
  const totalPages = Math.max(1, Math.ceil(configs.length / CONFIG_PAGE_SIZE));
  const page = Math.min(Math.max(0, requestedPage), totalPages - 1);
  return {
    page,
    totalPages,
    items: configs.slice(
      page * CONFIG_PAGE_SIZE,
      (page + 1) * CONFIG_PAGE_SIZE
    ),
  };
}

function addPaginationRow(
  keyboard: InlineKeyboard,
  page: number,
  totalPages: number,
  callback: (page: number) => string
): void {
  if (totalPages <= 1) return;
  if (page > 0) keyboard.text("⬅️", callback(page - 1));
  keyboard.text(`${page + 1}/${totalPages}`, callback(page));
  if (page < totalPages - 1) keyboard.text("➡️", callback(page + 1));
  keyboard.row();
}

function userLabel(user: UserRecord): string {
  const identity = user.telegramId ?? "без Telegram";
  return user.username
    ? `@${user.username} (${identity})`
    : `${user.firstName} (${identity})`;
}

function isAdmin(ctx: Context, config: AppConfig): boolean {
  return String(ctx.from?.id ?? "") === config.adminTelegramId;
}

function isPrivateAdmin(ctx: Context, config: AppConfig): boolean {
  return isAdmin(ctx, config) && ctx.chat?.type === "private" && ctx.chat.id === ctx.from?.id;
}

function normalizeDisplayName(value: string): string | null {
  const name = value.replace(/\s+/g, " ").trim();
  return name.length >= 1 && name.length <= 40 ? name : null;
}

function parseFutureDate(value: string, timezone: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return null;
  const date = DateTime.fromFormat(value.trim(), "yyyy-MM-dd", {
    zone: timezone,
  });
  if (
    !date.isValid ||
    date.startOf("day") < DateTime.now().setZone(timezone).startOf("day")
  )
    return null;
  return expiryFromDate(value.trim(), timezone);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  const units = ["КБ", "МБ", "ГБ", "ТБ"];
  let value = bytes;
  let unit = "Б";
  for (const candidate of units) {
    value /= 1024;
    unit = candidate;
    if (value < 1024) break;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${unit}`;
}

function trafficServerLines(
  name: string,
  traffic: ServerTrafficUsage
): string[] {
  return [
    `🖥 ${name}`,
    `Всего: ${formatBytes(traffic.totalBytes)}`,
    `↑ ${formatBytes(traffic.uploadBytes)} · ↓ ${formatBytes(traffic.downloadBytes)}`,
    traffic.liveAvailable
      ? `Подключений сейчас: ${traffic.activeConnections}`
      : "Текущие подключения: сервер не подключён",
  ];
}

async function edit(
  ctx: Context,
  text: string,
  keyboard: InlineKeyboard,
  entities?: MessageEntity[],
  html = false
): Promise<void> {
  try {
    await ctx.editMessageText(text, {
      reply_markup: keyboard,
      ...(html ? { parse_mode: "HTML" as const } : {}),
      ...(entities ? { entities } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("message is not modified"))
      await ctx.reply(text, {
        reply_markup: keyboard,
        ...(html ? { parse_mode: "HTML" as const } : {}),
        ...(entities ? { entities } : {}),
      });
  }
}

async function respond(
  ctx: Context,
  text: string,
  keyboard: InlineKeyboard
): Promise<void> {
  if (ctx.callbackQuery?.message) {
    await edit(ctx, text, keyboard);
  } else {
    await ctx.reply(text, { reply_markup: keyboard });
  }
}

async function showAlert(ctx: Context, text: string): Promise<void> {
  await ctx.answerCallbackQuery({ text, show_alert: true });
}

function logError(error: unknown): void {
  console.error(error);
}
