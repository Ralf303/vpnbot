import { randomBytes } from "node:crypto";
import { pilotEnabled } from "./awg-pilot.js";
import { InlineKeyboard, type Bot, type Context } from "grammy";
import { DateTime } from "luxon";
import type { AppConfig } from "./config.js";
import type { AppDatabase } from "./database.js";
import type { GameRow, GameSubscriptionService } from "./game-subscription.js";
import { massExtensionPeriod, parseExtensionDays } from "./mass-extension.js";
import { expiryFromDate, extendedExpiryDate } from "./time.js";
import { adminTermKeyboard, presetDuration } from "./admin-terms.js";
import { gameIssueId, GameNotices } from "./game-notices.js";

type NewProfile = { userId: number };
type Target = NewProfile | GameRow;
type Change = "rename" | "extend" | "date" | "permanent" | "suspend" | "resume" | "revoke";
type Operation =
  | { kind: "create"; target: NewProfile }
  | { kind: "change"; row: GameRow; action: Change; value: string }
  | { kind: "bulk"; days: number; count: number };
type Step =
  | { kind: "rename"; row: GameRow }
  | { kind: "period" | "date"; target: Target }
  | { kind: "days"; target: GameRow }
  | { kind: "bulkDays" }
  | { kind: "confirm"; operation: Operation };

// Keep names, dates and the operation itself on the server. An old Telegram
// button must never confirm a later edit or become a new operation on retry.
type Draft = { step: Step; key: string; until: number; service: GameSubscriptionService };
const drafts = new Map<string, Draft>();
const running = new Set<string>();
const pageSize = 8;
const publicAwg = () => process.env.AWG_PUBLIC === "1";
const protocol = () => publicAwg() ? "AmneziaWG" : "WireGuard";

export function clearGameAdminText(telegramId: string): void {
  drafts.delete(telegramId);
}

function isAdmin(ctx: Context, config: AppConfig): boolean {
  return ctx.chat?.type === "private" && ctx.chat.id === ctx.from?.id &&
    String(ctx.from.id) === config.adminTelegramId;
}

function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function status(row: GameRow): string {
  if (row.status === "suspended") return "⏸ Приостановлен";
  if (row.status === "expired" || (row.expiresAt && row.expiresAt.getTime() <= Date.now())) return "🔴 Срок истёк";
  return "🟢 Активен";
}

function back(target: Target): string {
  return "slot" in target ? `wgac|${target.slot}` : `wga|${target.userId}`;
}

function cancel(to: string): InlineKeyboard {
  return new InlineKeyboard().text("❌ Отмена", to);
}

async function show(ctx: Context, text: string, keyboard: InlineKeyboard): Promise<void> {
  const options = { parse_mode: "HTML" as const, reply_markup: keyboard };
  if (ctx.callbackQuery?.message) {
    try {
      await ctx.editMessageText(text, options);
      return;
    } catch (error) {
      if (String(error).includes("message is not modified")) return;
    }
  }
  await ctx.reply(text, { ...options, protect_content: true });
}

class GameAdmin {
  constructor(
    private ctx: Context,
    private service: GameSubscriptionService,
    private config: AppConfig,
    private db: AppDatabase
  ) {}

  private save(step: Step): string {
    const key = randomBytes(12).toString("base64url");
    drafts.set(this.config.adminTelegramId, { key, step, service: this.service, until: Date.now() + 15 * 60_000 });
    return key;
  }

  private draft(): Draft | undefined {
    const draft = drafts.get(this.config.adminTelegramId);
    if (draft && draft.service === this.service && draft.until > Date.now()) return draft;
    return undefined;
  }

  private date(date: Date | null): string {
    return date ? DateTime.fromJSDate(date, { zone: this.config.timezone }).toFormat("dd.MM.yyyy") : "Бессрочно";
  }

  private async owner(userId: number): Promise<string> {
    const user = await this.db.getUserById(userId);
    if (!user) throw new Error("Missing game profile owner");
    return escape(user.username ? "@" + user.username : user.firstName) + ` · ID <code>${userId}</code>`;
  }

  private async list(userId: number, requestedPage: number): Promise<void> {
    const [owner, rows] = await Promise.all([this.owner(userId), this.service.list(userId)]);
    const profiles = rows.filter(r => r.userId === userId && r.status !== "revoked" && r.slot >= 0);
    const total = Math.max(1, Math.ceil(profiles.length / pageSize));
    const page = Math.min(requestedPage, total - 1);
    const keys = new InlineKeyboard();
    for (const row of profiles.slice(page * pageSize, (page + 1) * pageSize)) {
      const icon = row.slot === 0 ? "🔒" : status(row).split(" ")[0];
      const label = row.slot === 0 && pilotEnabled() ? "AmneziaWG · Германия" : row.displayName;
      keys.text(`${icon} ${label} · ${this.date(row.expiresAt)}`, back(row)).row();
    }
    if (total > 1) {
      if (page) keys.text("←", `wga|${userId}|${page - 1}`);
      keys.text(`${page + 1} / ${total}`, `wga|${userId}|${page}`);
      if (page + 1 < total) keys.text("→", `wga|${userId}|${page + 1}`);
      keys.row();
    }
    keys.text("➕ Выдать игровой конфиг", `wgax|new|${userId}`).primary().row()
      .text("👤 К пользователю", `au|${userId}`).text("📊 " + protocol(), "wgstats");
    await show(this.ctx, [
      pilotEnabled() && profiles.some(p => p.slot === 0) ? "🎮 <b>Игровые конфиги</b>" : `🎮 <b>Игровые конфиги ${protocol()}</b>`, owner, "",
      profiles.length ? `Всего <b>${profiles.length}</b> · выберите конфиг для управления.` : "У пользователя пока нет игровых конфигов.",
    ].join("\n"), keys);
  }

  private async card(row: GameRow, notice = ""): Promise<void> {
    const awg = row.slot > 0 && publicAwg();
    const [owner, activity, legacy] = await Promise.all([
      this.owner(row.userId),
      this.service.activity().catch(() => null),
      awg && row.status === "active" && !row.syncAction && (!row.expiresAt || +row.expiresAt > Date.now()) &&
        this.service.legacyWireGuard(row.slot).catch(() => false),
    ]);
    const seen = activity?.get(row.slot);
    const last = seen === undefined ? "нет данных" : !seen ? "ещё не было" :
      DateTime.fromMillis(seen, { zone: this.config.timezone }).toFormat("dd.MM.yyyy HH:mm");
    const keys = new InlineKeyboard();
    if (row.slot > 0) {
      const expired = row.status === "expired" || (row.expiresAt && row.expiresAt.getTime() <= Date.now());
      keys.text(expired ? "💳 Продлить" : "📅 Изменить срок", `wgax|period|${row.slot}`);
      if (row.expiresAt) keys.text("+1 месяц", `wgax|month|${row.slot}`);
      keys.row().text("✏️ Переименовать", `wgax|rename|${row.slot}`);
      if (row.status === "suspended" && (!row.expiresAt || row.expiresAt.getTime() > Date.now()))
        keys.text("▶️ Возобновить", `wgax|resume|${row.slot}`);
      else if (row.status === "active") keys.text("⏸ Приостановить", `wgax|suspend|${row.slot}`);
      keys.row().text("⛔ Отозвать", `wgax|revoke|${row.slot}`).danger().row();
    }
    keys.text("🔄 Обновить", back(row)).text("🎮 Все игровые", `wga|${row.userId}`).row()
      .text("👤 К пользователю", `au|${row.userId}`).text("🛠 Админ-панель", "a");
    await show(this.ctx, [
      ...(notice ? [notice, ""] : []),
      `🎮 <b>${escape(row.displayName)}</b> · ${awg ? "AmneziaWG" : "WireGuard"}`, owner, "",
      status(row), `Срок   <b>${this.date(row.expiresAt)}</b>`,
      ...(row.issued === false ? [awg ? "📥 Файл AmneziaWG ещё не получен" : "📥 Файл ещё не получен на новой Москве"] : []),
      ...(legacy ? ["Старый WireGuard сохранён"] : []),
      ...(row.syncAction ? ["⏳ Ожидается синхронизация"] : []),
      `Создан   ${this.date(row.createdAt)}`, `Последнее соединение   ${last}`,
      row.slot === 0 ? "🔒 Служебный профиль · только просмотр" : `Номер профиля   <code>${row.slot}</code>`,
    ].join("\n"), keys);
  }

  private async stats(): Promise<void> {
    const s = await this.service.stats();
    await show(this.ctx, [
      `🎮 <b>${protocol()} · обзор</b>`, "",
      `Пользователи   <b>${s.users}</b>   ·   Конфиги   <b>${s.total}</b>`,
      `🟢 Активны   <b>${s.active}</b>   ·   Из них бессрочно   <b>${s.permanent}</b>`,
      `⏳ Истекают сегодня или в ближайшие 3 дня   <b>${s.soon}</b>`,
      `🔴 Истекли   <b>${s.expired}</b>`,
      `⏸ Приостановлены   <b>${s.suspended}</b>`, "",
      `На связи за последние 3 минуты   <b>${s.recent ?? "нет данных"}</b>`,
      `Свободные адреса   <b>${s.free ?? "нет данных"}</b>`, "",
      `<blockquote>Потенциал за месяц   <b>${s.monthly.toLocaleString("ru-RU")} ₽</b>\nПо 100 ₽ за активный конфиг с датой окончания.</blockquote>`,
    ].join("\n"), new InlineKeyboard()
      .text("📅 Продлить активные " + protocol(), "wgax|bulk").primary().row()
      .text("🔎 Найти клиента", "as").text("🔄 Обновить", "wgstats").row()
      .text("🛠 Админ-панель", "a"));
  }

  private async periods(target: Target): Promise<void> {
    if (!("slot" in target)) {
      const owner = await this.owner(target.userId);
      const today = this.date(new Date());
      const key = this.save({ kind: "period", target });
      return show(this.ctx,
        `📅 Выдать новый конфиг ${protocol()} пользователю ${owner}\n\nСрок считается с сегодняшнего дня (${today}).`,
        adminTermKeyboard(`wgax|pick|${key}|`, back(target)));
    }
    const key = this.save({ kind: "period", target });
    const title = `Изменить срок ${protocol()} для «${target.displayName}»`;
    const text = target.expiresAt
        ? `Сейчас конфиг действует до ${this.date(target.expiresAt)}. Период прибавится к дате окончания. Если срок истёк, отсчёт начнётся сегодня.`
        : "Сейчас конфиг действует бессрочно. Чтобы ограничить срок, укажите дату или выберите период с сегодняшнего дня.";
    const keys = new InlineKeyboard();
    for (const [label, code] of [["+1 месяц", "1m"], ["+3 месяца", "3m"], ["+6 месяцев", "6m"], ["+1 год", "1y"]] as const) {
      keys.text(label, `wgax|pick|${key}|${code}`);
      if (code === "3m" || code === "1y") keys.row();
    }
    keys.text("Число дней", `wgax|pick|${key}|days`).text("📅 Указать дату", `wgax|pick|${key}|date`).row();
    if (target.expiresAt) keys.text("♾ Бессрочно", `wgax|pick|${key}|permanent`).row();
    keys.text("⬅️ Назад", back(target));
    await show(this.ctx, `📅 <b>${escape(title)}</b>\n\n${text}`, keys);
  }

  private async term(target: GameRow, action: "extend" | "date", value: string): Promise<void> {
    let iso = value;
    if (action === "extend") {
      const period = massExtensionPeriod(value);
      if (!period) throw new Error("Invalid duration");
      const from = target.expiresAt ?? new Date();
      iso = extendedExpiryDate(from.toISOString(), period.duration, this.config.timezone);
    }
    const expiry = expiryFromDate(iso, this.config.timezone);
    if (!expiry || Date.parse(expiry) <= Date.now()) throw new Error("Invalid expiry");
    const expiresAt = new Date(expiry);
    await this.confirm({ kind: "change", row: target, action, value },
      `Новый срок до <b>${this.date(expiresAt)}</b> включительно.`);
  }

  private async issue(target: NewProfile, expiresAt: Date | null, key: string): Promise<void> {
    const owner = await this.owner(target.userId);
    const requestId = gameIssueId(target.userId, key);
    const row = await this.service.create(target.userId, null, expiresAt, requestId);
    // A Telegram failure must not look like a failed grant or trigger a second profile.
    await new GameNotices(this.ctx, this.db, this.config).sendReady(requestId)
      .catch(() => console.warn("Не удалось проверить уведомление о выдаче игрового конфига", row.slot));
    const validity = row.expiresAt ? "до " + this.date(row.expiresAt) : "бессрочно";
    await show(this.ctx,
      `✅ Конфиг «${escape(row.displayName)}» выдан пользователю ${owner}. Действует ${validity}.`,
      new InlineKeyboard().text("🔎 Открыть конфиг", back(row)).row()
        .text("👤 К пользователю", `au|${row.userId}`));
  }

  private async bulk(days: number): Promise<void> {
    const count = (await this.service.stats()).eligible;
    if (!count) return show(this.ctx, "Нет активных игровых конфигов с датой окончания.", cancel("wgstats"));
    await this.confirm({ kind: "bulk", days, count },
      `Добавить <b>${days} дн.</b> каждому из <b>${count}</b> активных игровых конфигов с датой окончания?\n\nСроки OpenVPN останутся прежними. Автоматически отменить продление нельзя.`);
  }

  private async confirm(operation: Operation, detail: string): Promise<void> {
    const target = operation.kind === "bulk" ? null : operation.kind === "change" ? operation.row : operation.target;
    const who = target ? [await this.owner(target.userId)] : [];
    if (operation.kind === "change") who.push(`🎮 <b>${escape(operation.row.displayName)}</b>`, "");
    if (operation.kind === "change") who.push(`Текущий срок   ${this.date(operation.row.expiresAt)}`);
    const key = this.save({ kind: "confirm", operation });
    const keys = new InlineKeyboard();
    if (operation.kind === "change" && operation.action === "revoke") keys.text("⛔ Подтвердить отзыв", `wgax|ok|${key}`).danger();
    else keys.text(operation.kind === "create" ? "✅ Подтвердить бессрочный доступ" : "✅ Подтвердить", `wgax|ok|${key}`).success();
    keys.row().text("❌ Отмена", target ? back(target) : "wgstats");
    await show(this.ctx, [`<b>Подтверждение · ${protocol()}</b>`, "", ...who, detail].join("\n"), keys);
  }

  private async apply(operation: Operation, key: string): Promise<void> {
    const requestId = "tg:wg:" + key;
    if (operation.kind === "bulk") {
      if ((await this.service.stats()).eligible !== operation.count)
        return show(this.ctx, "Количество активных конфигов изменилось. Проверьте статистику заново.", cancel("wgstats"));
      const changed = await this.service.extendAll(operation.days, requestId);
      return show(this.ctx, `✅ Продлено игровых конфигов   <b>${changed}</b>\nДобавлено по ${operation.days} дн.`,
        new InlineKeyboard().text("📊 " + protocol(), "wgstats").text("🛠 Админ-панель", "a"));
    }
    if (operation.kind === "create") return this.issue(operation.target, null, key);
    const { row, action, value } = operation;
    if (row.slot <= 0) throw new Error("Reserved slot");
    const current = await this.service.get(row.slot);
    if (!current || current.userId !== row.userId || current.status !== row.status || current.displayName !== row.displayName ||
        current.expiresAt?.getTime() !== row.expiresAt?.getTime()) {
      return show(this.ctx, "Конфиг изменился. Откройте его заново.", cancel(`wga|${row.userId}`));
    }
    const result = await this.service.change(row.slot, action, value, requestId);
    if (action === "revoke") return show(this.ctx, `✅ Игровой конфиг «${escape(row.displayName)}» отозван.`,
      new InlineKeyboard().text("🎮 К игровым конфигам", `wga|${row.userId}`));
    return this.card(result, "✅ Изменения сохранены.");
  }

  async callback(data: string): Promise<void> {
    const id = this.config.adminTelegramId;
    if (running.has(id)) {
      await this.ctx.answerCallbackQuery({ text: "Действие уже выполняется." });
      return;
    }
    const [, action, key, option] = data.split("|");
    const draft = this.draft();
    const isStep = action === "ok" || action === "pick";
    if (isStep && (!draft || key !== draft.key || draft.step.kind !== (action === "ok" ? "confirm" : "period"))) {
      await this.ctx.answerCallbackQuery({ text: "Эта кнопка устарела. Откройте меню заново." });
      return;
    }
    running.add(id);
    clearGameAdminText(id);
    try {
      await this.ctx.answerCallbackQuery();
      if (data === "wgstats") return await this.stats();
      if (data === "wgax|bulk") {
        this.save({ kind: "bulkDays" });
        return await show(this.ctx, `📅 <b>Продление ${protocol()}</b>\n\nОтправьте число дней от 1 до 3650. Продление затронет только активные игровые конфиги с датой окончания.`,
          new InlineKeyboard().text("+7 дней", "wgax|bulk|7").text("+14 дней", "wgax|bulk|14").text("+30 дней", "wgax|bulk|30").row().text("❌ Отмена", "wgstats"));
      }
      if (action === "bulk" && key && parseExtensionDays(key)) return await this.bulk(Number(key));
      if (action === "ok" && draft?.step.kind === "confirm") return await this.apply(draft.step.operation, draft.key);
      if (action === "pick" && draft?.step.kind === "period" && option) {
        const target = draft.step.target;
        if (option === "date") {
          this.save({ kind: "date", target });
          return await show(this.ctx, "📅 Отправьте дату окончания в формате ГГГГ-ММ-ДД.", cancel(back(target)));
        }
        if (!("slot" in target)) {
          if (option === "forever") return await this.confirm({ kind: "create", target },
            "Выдать игровой конфиг бессрочно? Напоминаний о продлении и отключения по сроку не будет.");
          const duration = presetDuration(option);
          if (!duration) return await this.periods(target);
          const date = extendedExpiryDate(null, duration, this.config.timezone);
          const expiry = expiryFromDate(date, this.config.timezone);
          if (!expiry) throw new Error("Invalid expiry");
          return await this.issue(target, new Date(expiry), draft.key);
        }
        if (option === "permanent") {
          if (!target.expiresAt) return await this.card(target);
          return await this.confirm({ kind: "change", row: target, action: "permanent", value: "" },
            "Сделать доступ бессрочным?" + (target.status === "suspended" ? " Ручная пауза сохранится." : ""));
        }
        if (option === "days") {
          this.save({ kind: "days", target });
          return await show(this.ctx, "Отправьте число дней от 1 до 3650.", cancel(back(target)));
        }
        if (!massExtensionPeriod(option)) return await this.periods(target);
        return await this.term(target, "extend", option);
      }
      if (data.startsWith("wga|")) return await this.list(Number(action), Number(key ?? 0));
      if (action === "new") return await this.periods({ userId: Number(key) });
      const slot = Number(data.startsWith("wgac|") ? action : key);
      if (!Number.isSafeInteger(slot) || slot < 0 || (slot === 0 && data !== "wgac|0")) throw new Error("Reserved slot");
      const row = await this.service.get(slot);
      if (!row || row.slot !== slot || row.status === "revoked") return await show(this.ctx, "Конфиг недоступен.", cancel("a"));
      if (data.startsWith("wgac|")) return await this.card(row);
      if (action === "period") return await this.periods(row);
      if (action === "month" && row.expiresAt) return await this.term(row, "extend", "1m");
      if (action === "rename") {
        this.save({ kind: "rename", row });
        return await show(this.ctx, `✏️ Отправьте новое название для «${escape(row.displayName)}». Не более 40 символов.`, cancel(back(row)));
      }
      if (action === "suspend" && row.status === "active")
        return await this.confirm({ kind: "change", row, action, value: "" },
          "Приостановить доступ? Файл сохранится." + (row.expiresAt ? " Срок продолжит идти." : ""));
      if (action === "resume" && row.status === "suspended" && (!row.expiresAt || row.expiresAt.getTime() > Date.now()))
        return await this.confirm({ kind: "change", row, action, value: "" }, "Возобновить доступ по прежнему файлу?");
      if (action === "revoke")
        return await this.confirm({ kind: "change", row, action, value: "" }, "⛔ Отозвать конфиг навсегда? Этот файл перестанет работать. Отменить отзыв нельзя.");
      await this.card(row);
    } finally {
      running.delete(id);
    }
  }

  async text(raw: string): Promise<boolean> {
    const draft = this.draft();
    if (!draft || draft.step.kind === "confirm" || draft.step.kind === "period") return false;
    const step = draft.step;
    const value = raw.trim();
    if (step.kind === "rename") {
      if (!value || value.length > 40 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(raw)) {
        await this.ctx.reply("Название должно содержать от 1 до 40 символов в одну строку.");
      } else await this.confirm({ kind: "change", row: step.row, action: "rename", value }, `Новое название   <b>${escape(value)}</b>`);
    } else if (step.kind === "date") {
      const date = value.replace(/^(\d{2})\.(\d{2})\.(\d{4})$/, "$3-$2-$1");
      const iso = expiryFromDate(date, this.config.timezone);
      if (!iso || Date.parse(iso) <= Date.now()) await this.ctx.reply("Укажите сегодняшнюю или более позднюю дату в формате ГГГГ-ММ-ДД.");
      else if ("slot" in step.target) await this.term(step.target, "date", date);
      else {
        const id = this.config.adminTelegramId;
        if (running.has(id)) return true;
        clearGameAdminText(id);
        running.add(id);
        try { await this.issue(step.target, new Date(iso), draft.key); }
        finally { running.delete(id); }
      }
    } else {
      const days = parseExtensionDays(value);
      if (!days) await this.ctx.reply("Отправьте целое число от 1 до 3650.");
      else if (step.kind === "bulkDays") await this.bulk(days);
      else if (step.kind === "days") await this.term(step.target, "extend", days + "d");
    }
    return true;
  }
}

async function failure(ctx: Context): Promise<void> {
  await ctx.reply("Не удалось подтвердить результат. Проверьте состояние игрового конфига перед повтором.", {
    reply_markup: new InlineKeyboard().text("📊 " + protocol(), "wgstats").text("🛠 Админ-панель", "a"),
  });
}

export function registerGameAdmin(bot: Bot, service: GameSubscriptionService, appConfig: AppConfig, db: AppDatabase): void {
  const routes = [
    /^wgstats$/,
    /^wga\|[1-9]\d{0,9}(?:\|\d{1,5})?$/,
    /^wgac\|(?:0|[1-9]\d{0,8})$/,
    /^wgax\|bulk(?:\|\d{1,4})?$/,
    /^wgax\|(?:new|month|period|rename|suspend|resume|revoke)\|[1-9]\d{0,9}$/,
    /^wgax\|ok\|[\w-]{16}$/,
    /^wgax\|pick\|[\w-]{16}\|(?:30|60|90|1m|3m|6m|1y|date|days|permanent|forever)$/,
  ];
  bot.callbackQuery(routes, async ctx => {
    if (!isAdmin(ctx, appConfig)) return;
    try {
      await new GameAdmin(ctx, service, appConfig, db).callback(ctx.callbackQuery.data);
    } catch {
      await failure(ctx);
    }
  });
}

export async function handleGameAdminText(ctx: Context, service: GameSubscriptionService, appConfig: AppConfig, db: AppDatabase): Promise<boolean> {
  if (!isAdmin(ctx, appConfig) || !ctx.message?.text || ctx.message.text.startsWith("/")) return false;
  try {
    return await new GameAdmin(ctx, service, appConfig, db).text(ctx.message.text);
  } catch {
    await failure(ctx);
    return true;
  }
}
