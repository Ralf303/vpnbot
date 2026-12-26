import { InlineKeyboard, InputFile, type Bot, type Context } from "grammy";
import { DateTime } from "luxon";
import type { AppConfig } from "./config.js";
import type { AppDatabase } from "./database.js";
import type { GameSubscriptionService } from "./game-subscription.js";
import { AwgPilot, pilotEnabled } from "./awg-pilot.js";
import { publicAwg } from "./awg-gateway.js";
import { awgAnnouncement, awgCard, awgGuide, awgHome, awgInfo, awgTrouble, type AwgScreen } from "./awg-view.js";

type State = Awaited<ReturnType<AwgPilot["state"]>>;
const mine = () => new InlineKeyboard().text("🗂 Мои конфиги", "wg|list");
const received = () => mine().row().text("📖 Как установить", "awgp|guide");
const greeting = (claimed: boolean) => {
  const view = awgAnnouncement();
  if (claimed) view.keyboard = received();
  return view;
};

function dashboard(s: State, zone: string): AwgScreen {
  const stamp = (value: number | Date) => DateTime.fromMillis(+value, {zone}).toFormat("dd.MM.yyyy HH:mm:ss");
  if (publicAwg()) return {
    text: ["🎮 <b>Мой AmneziaWG</b>", "🇩🇪 " + s.name + " · бессрочно",
      s.last === null ? "❔ Нет свежих данных с сервера" : s.last ? "🔌 Последний обмен ключами · " + stamp(s.last) : "⚪ Подключений пока нет",
      "Старый профиль WireGuard сохранён."].join("\n\n"),
    keyboard: new InlineKeyboard().text("🎮 Мой конфиг", "wg|card|0").text("🔄 Обновить", "awgp|stats").row()
      .text("⬅️ Админ-панель", "adm"),
  };
  const after = s.last && s.delivered && s.last > +s.delivered;
  return {
    text: [
      "🎮 <b>Переезд на AmneziaWG</b>",
      "🔒 Тест только для Вашего аккаунта · 1 конфиг", "",
      "🇩🇪 <b>" + s.name + "</b> · бессрочно",
      "✅ Привязан исходный файл",
      s.invited ? "📨 Сообщение показано · " + stamp(s.invited) : "⚪ Сообщение ещё не отправлено",
      s.delivered ? "📥 Файл отправлен · " + stamp(s.delivered) : "⚪ Файл ещё не выдан ботом",
      s.last === null ? "❔ Нет свежих данных с сервера" : s.last ? "🔌 Последний обмен ключами · " + stamp(s.last) : "⚪ Подключений пока нет",
      ...(s.delivered && s.last !== null ? [after ? "🟢 После выдачи файла была активность" : "⚪ После выдачи активность пока не отмечена"] : []),
      s.confirmed ? "✅ Вы подтвердили работу · " + stamp(s.confirmed) : "⚪ Ожидается Ваша проверка", "",
      "<blockquote>Активность уже установленного профиля учитывается отдельно. Повторный импорт она не подтверждает.</blockquote>",
      "Старый WireGuard остаётся доступен. Отключение не запланировано.",
    ].join("\n"),
    keyboard: new InlineKeyboard().text(s.claimed ? "📨 Посмотреть сообщение после выдачи" : "📨 Показать сообщение только мне", "awgp|preview").row()
      .text("🎮 Мой конфиг", "wg|card|0").text("🔄 Обновить", "awgp|stats").row()
      .text("⬅️ Админ-панель", "adm"),
  };
}
async function render(ctx: Context, view: AwgScreen, separate = false) {
  const options = {parse_mode: "HTML" as const, reply_markup: view.keyboard};
  if (separate || !ctx.callbackQuery?.message || !("text" in ctx.callbackQuery.message))
    return ctx.reply(view.text, options);
  try { return await ctx.editMessageText(view.text, options); }
  catch (error) {
    if (/message is not modified/i.test(String(error))) return;
    if (/message (?:to edit not found|can't be edited)/i.test(String(error))) return ctx.reply(view.text, options);
    throw error;
  }
}

// Route only the reserved slot. Positive slots and all other accounts keep their existing handlers.
export function registerAwgPilot(bot: Bot, config: AppConfig, db: AppDatabase, service: GameSubscriptionService,
  open = () => AwgPilot.open(db, config.adminTelegramId)) {
  if (!pilotEnabled()) return;
  bot.on("callback_query:data", async (ctx, next) => {
    const data = ctx.callbackQuery.data;
    const specific = data.startsWith("awgp|");
    const id = String(ctx.from.id);
    const owner = id === config.adminTelegramId && ctx.chat?.type === "private" && ctx.chat.id === ctx.from.id &&
      !ctx.from.is_bot && service.visibleFor(id);
    if (!owner) {
      if (specific) return;
      return next();
    }
    const list = /^wg\|list(?:\|\d{1,5})?$/.test(data);
    const card = /^wg\|(card|file|race|rename)\|0$/.test(data);
    const help = /^wg\|help(?:\|[a-z]+)?$/.test(data);
    if (publicAwg() && (help || ["wg","wg|info","wg|trouble"].includes(data))) return next();
    if (!specific && !list && !card && !help && !["wg","wg|info","wg|trouble","wgac|0"].includes(data)) return next();
    await ctx.answerCallbackQuery().catch(() => {});
    try {
      const pilot = await open();
      const state = await pilot.state();
      const profile = state.name;
      const show = (v: AwgScreen, separate = false) => render(ctx, v, separate);
      if (data === "awgp|stats" || data === "wgac|0") return await show(dashboard(state, config.timezone));
      if (data === "awgp|preview") {
        if (publicAwg()) return await show(awgHome());
        await show(greeting(!!state.claimed), true);
        await pilot.remember("invited");
        return;
      }
      if (data === "wg") return await show(awgHome());
      if (data === "wg|info") return await show(awgInfo());
      if (data === "wg|trouble") return await show(awgTrouble(config.contactUrl));
      if (help || data === "awgp|guide")
        return await show(awgGuide(config.contactUrl, data.split("|")[2]), data === "awgp|guide");
      if (list) {
        const keys = new InlineKeyboard().text("🟢 " + profile + " · бессрочно", "wg|card|0").row();
        if (!state.claimed && !publicAwg()) keys.text("🚀 Получить обновление", "awgp|claim").row();
        for (const other of await service.listFor(id)) {
          if (other.slot > 0) keys.text((publicAwg() ? "AmneziaWG · " : "WireGuard · ") + other.displayName, "wg|card|" + other.slot).row();
        }
        keys.url("➕ Ещё один конфиг", config.contactUrl).row().text("⬅️ В меню", "wg");
        return await show({text: "🗂 <b>Ваши игровые конфиги</b>\n\n🇩🇪 AmneziaWG · Германия\nСтарый профиль WireGuard пока работает.", keyboard: keys});
      }
      if (card) return await show(awgCard(profile, "Бессрочный доступ", true, state.last === null ? null : state.last > 0, 0));
      if (data === "awgp|confirm") {
        await pilot.remember("confirmed");
        await ctx.editMessageReplyMarkup({reply_markup: received()}).catch(() => {});
        return await ctx.reply("✅ Проверка отмечена. Старый профиль WireGuard сохранён.", {reply_markup: mine()});
      }
      if (data !== "awgp|claim" && data !== "awgp|file") return;
      const once = data === "awgp|claim";
      const outcome = await pilot.deliver(once, async file => {
        const keys = new InlineKeyboard();
        if (!state.confirmed) keys.text("✅ Всё работает", "awgp|confirm").row();
        keys.text("📖 Как установить", "awgp|guide").row().text("🗂 Мои конфиги", "wg|list");
        await ctx.replyWithDocument(new InputFile(file, profile + ".conf"), {
          caption: "🎮 " + profile + " · AmneziaWG\n🇩🇪 Германия · Бессрочный доступ\n\n" +
            "Если профиль уже работает, импортировать файл повторно не нужно. " +
            (state.confirmed ? "" : "После проверки нажмите «Всё работает». ") + "Не передавайте файл другим людям.",
          reply_markup: keys,
        });
      });
      if (outcome === "busy") return;
      if (once) await ctx.editMessageReplyMarkup({reply_markup: received()}).catch(() => {});
      if (outcome === "duplicate") await ctx.reply("Файл уже выдан. Скачать его повторно можно в карточке конфига.", {reply_markup: mine()});
    } catch {
      // Telegram errors can contain the file payload. Never pass them to the application logger.
      await ctx.reply("Не удалось выполнить действие. Проверьте раздел «Мои конфиги» и попробуйте ещё раз. Действующий профиль сохранён.",
        {reply_markup: mine()}).catch(() => {});
    }
  });
}
