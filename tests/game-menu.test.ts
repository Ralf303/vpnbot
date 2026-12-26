import { Bot } from "grammy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awgGuide, awgHome, awgInfo, awgTrouble } from "../src/awg-view.js";
import { loadConfig } from "../src/config.js";
import { racingGameProfile } from "../src/game-racing.js";
import { clearGameRename, handleGameRename, registerGameMenu } from "../src/game-menu.js";
import type { GameRow, GameSubscriptionService } from "../src/game-subscription.js";

vi.mock("../src/game-racing.js", () => ({ racingGameProfile: vi.fn() }));

const config = loadConfig({
  BOT_TOKEN: "test-token", ADMIN_TELEGRAM_ID: "100", DATABASE_URL: "postgresql://localhost/test",
  CONTACT_URL: "https://t.me/example_admin", TIMEZONE: "Europe/Moscow",
});
const row = (changes: Partial<GameRow> = {}): GameRow => ({
  slot: 44, userId: 7, displayName: "Руль & <ПК>", status: "active",
  expiresAt: new Date("2099-12-01T22:00:00Z"), createdAt: new Date("2026-02-01Z"), ...changes,
});

function harness(rows: GameRow[] = [row()], actor = 200) {
  const bot = new Bot(config.botToken);
  bot.botInfo = { id: 999, is_bot: true, first_name: "Test", username: "test_bot",
    can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false,
    can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false,
    allows_users_to_create_topics: false, can_manage_bots: false, supports_join_request_queries: false };
  const service = {
    visibleFor: vi.fn((id: string) => id === String(actor)),
    listFor: vi.fn(async () => rows),
    activity: vi.fn(async () => new Map([[44, Date.parse("2026-11-30T21:15:00Z")]])),
    legacyWireGuard: vi.fn(async (_slot: number) => false),
    download: vi.fn(async () => Buffer.from("test-file")),
    rename: vi.fn(async () => {}),
  };
  const game = service as unknown as GameSubscriptionService;
  registerGameMenu(bot, game, config);
  bot.on("message:text", async ctx => {
    if (!await handleGameRename(ctx, game)) await ctx.reply("ordinary text");
  });
  let serial = 10;
  const calls: { method: string; payload: any }[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    if ((payload as any).reply_markup?.inline_keyboard?.[0]?.[0]?.icon_custom_emoji_id === "777") {
      return { ok: false, error_code: 400, description: "Bad Request: CUSTOM_EMOJI_INVALID" };
    }
    return { ok: true, result: { message_id: ++serial, date: 1, chat: { id: actor, type: "private" } } } as any;
  });
  const user = { id: actor, is_bot: false, first_name: "Racer" };
  const callback = (data: string, chatId = actor) => bot.handleUpdate({
    update_id: ++serial,
    callback_query: {
      id: String(serial), from: user, chat_instance: "1", data, message: {
        message_id: serial, date: 1, text: "menu",
        chat: chatId < 0 ? { id: chatId, type: "group", title: "Test" } : { id: chatId, type: "private", first_name: "Racer" },
      },
    },
  });
  const text = (value: string) => bot.handleUpdate({
    update_id: ++serial,
    message: { date: 1, chat: { id: actor, type: "private", first_name: "Racer" }, message_id: serial, from: user, text: value },
  });
  return {
    callback, text, service, calls,
    last: () => calls.at(-1)!.payload,
    keys: () => calls.at(-1)!.payload.reply_markup.inline_keyboard.flat(),
  };
}

afterEach(() => {
  vi.mocked(racingGameProfile).mockReset();
  clearGameRename("100");
  clearGameRename("200");
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("Игровой конфиг · личный кабинет", () => {
  beforeEach(() => { vi.stubEnv("AWG_PUBLIC", undefined); });

  it("оставляет старые кнопки прежним обработчикам при выключенном AmneziaWG", async () => {
    const h = harness();
    await h.callback("ug");
    await h.callback("gm");
    expect(h.calls).toEqual([]);
    expect(h.service.download).not.toHaveBeenCalled();
  });

  it.each([[44, 200, "44"], [0, 100, "msk2"]] as const)("выдаёт тестовый файл только по отдельной кнопке · %s", async (slot, user, label) => {
    vi.stubEnv("GAME_RACING_PEER_KEY", "enabled");
    const h = harness([row({ slot, expiresAt: null })], user);
    await h.callback(`wg|card|${slot}`);
    const buttons = h.keys().map((b: any) => b.callback_data);
    expect(buttons[buttons.indexOf(`wg|file|${slot}`) + 1]).toBe(`wg|race|${slot}`);
    await h.callback(`wg|file|${slot}`);
    expect(h.last().document.filename).toBe(`game-${label}.conf`);
    expect(await h.last().document.toRaw()).toEqual(Buffer.from("test-file"));
    expect(racingGameProfile).not.toHaveBeenCalled();
    vi.mocked(racingGameProfile).mockReturnValueOnce(Buffer.from("shared-race"));
    await h.callback(`wg|race|${slot}`);
    expect(racingGameProfile).toHaveBeenCalledWith(Buffer.from("test-file"));
    expect(h.last().document.filename).toBe(`race-${label}.conf`);
    expect(await h.last().document.toRaw()).toEqual(Buffer.from("shared-race"));
    expect(h.last().caption).toContain("Включайте только один профиль");
  });

  it("скрывает отключённый тест, проверяет владельца и предлагает обычный файл при недоступности", async () => {
    const h = harness([row(), row({ slot: 45, status: "suspended" })]);
    vi.stubEnv("GAME_RACING_PEER_KEY", undefined);
    await h.callback("wg|card|44");
    expect(h.keys().some((k: any) => k.callback_data === "wg|race|44")).toBe(false);
    await h.callback("wg|race|44");
    vi.stubEnv("GAME_RACING_PEER_KEY", "enabled");
    await h.callback("wg|race|45");
    await h.callback("wg|race|123");
    await h.callback("wg|race|44", -101);
    expect(h.service.download).not.toHaveBeenCalled();
    await h.callback("wg|race|44");
    expect(h.last().text).toContain("недоступен");
    expect(h.keys()[0].callback_data).toBe("wg|file|44");
    expect(h.calls.some(c => c.method === "sendDocument")).toBe(false);
  });

  it("использует обращение на Вы и порядок кнопок OpenVPN", async () => {
    const h = harness();
    for (const page of ["wg", "wg|info", "wg|trouble", "wg|help", "wg|list", "wg|card|44",
      ...["ios","android","windows","macos","linux"].map(device => "wg|help|" + device)]) {
      await h.callback(page);
      expect(h.last().text).not.toMatch(/(?<!\p{L})(ты|твой|твоей|тебя|выбери|открой|нажми|включи|пришли|установи)(?!\p{L})/iu);
    }
    await h.callback("wg|card|44");
    expect(h.keys().map((b:any) => b.text)).toEqual(["✏️ Переименовать","📥 Получить файл",
      "💳 Оплатить или продлить","📖 Как установить","⬅️ Назад","🏠 Главное меню"]);
  });

  it("открывает меню без подписки и предлагает написать владельцу без выдачи файла", async () => {
    const h = harness([]);
    await h.callback("wg");
    expect(h.keys().map((b: any) => b.callback_data)).toEqual(["wg|list", "wg|info", "wg|help", "m"]);
    await h.callback("wg|info");
    expect(h.last().text).toContain("100 ₽ за календарный месяц");
    expect(h.last().text).toContain("ресурсы");
    await h.callback("wg|list");
    expect(h.last().text).toContain("пока нет");
    expect(h.keys()[0].url).toBe(config.contactUrl);
    expect(h.service.download).not.toHaveBeenCalled();
  });

  it("показывает бессрочный доступ без оплаты и сохраняет выдачу файла и переименование", async () => {
    const h = harness([row({ expiresAt: null })]);
    for (const route of ["wg|help", "wg|info", "wg|list"]) {
      await h.callback(route);
      expect(h.keys()).toContainEqual(expect.objectContaining({ text: "⬅️ В меню", callback_data: "wg" }));
    }
    expect(h.keys()[0].text).toContain("бессрочно");
    await h.callback("wg|card|44");
    expect(h.last().text).toContain("Бессрочный доступ");
    expect(h.last().text).not.toMatch(/Осталось дней|100 ₽/);
    expect(JSON.stringify(h.keys())).not.toMatch(/Оплатить|продлить/);
    expect(h.keys().map((b: any) => b.callback_data)).toEqual(expect.arrayContaining(["wg|rename|44", "wg|file|44"]));
  });

  it("показывает все пять инструкций и помощь с подключением", async () => {
    const h = harness();
    await h.callback("wg|help");
    const routes = h.keys().map((b: any) => b.callback_data);
    for (const id of ["ios", "android", "windows", "macos", "linux"]) {
      expect(routes).toContain("wg|help|" + id);
      await h.callback("wg|help|" + id);
      expect(h.last().text).toContain("Получить файл");
      expect(h.last().text).toContain(".conf");
      expect(h.keys()[0].url).toMatch(/^https:\/\//);
    }
    await h.callback("wg|trouble");
    expect(h.keys()[0].url).toBe(config.contactUrl);
    expect(h.service.listFor).not.toHaveBeenCalled();
  });

  it("отображает свои профили и сроки по Москве, экранирует имена и показывает последнюю связь", async () => {
    const h = harness([row(), row({ slot: 45, displayName: "Телефон" })]);
    await h.callback("wg|list");
    expect(h.keys()[0].text).toContain("02.12.2099");
    expect(h.keys()[1].callback_data).toBe("wg|card|45");
    await h.callback("wg|card|44");
    expect(h.last().text).toContain("Руль &amp; &lt;ПК&gt;");
    expect(h.last().text).toContain("01.12.2026 00:15");
    expect(h.keys()).toEqual(expect.arrayContaining([expect.objectContaining({ url: config.contactUrl })]));
    await h.callback("wg|file|44");
    expect(h.service.download).toHaveBeenCalledWith("200", 44);
    expect(h.last().document.filename).toBe("game-44.conf");
    expect(h.last().chat_id).toBe(200);
  });

  it("оставляет доступ к карточке при сбое статистики и помнит страницу списка", async () => {
    const h = harness(Array.from({ length: 9 }, (_, i) => row({ slot: i + 1 })));
    h.service.activity.mockRejectedValueOnce(new Error("server unavailable"));
    await h.callback("wg|list|1");
    expect(h.keys()[0].callback_data).toBe("wg|card|9");
    await h.callback("wg|card|9");
    expect(h.last().text).toContain("Нет данных");
    expect(h.keys().slice(-2).map((b: any) => b.callback_data)).toEqual(["wg|list|1", "m"]);
  });

  it("не раскрывает файл при чужом слоте, в чужом чате или при отключённом доступе", async () => {
    const h = harness([row(), row({ slot: 0, expiresAt: null })]);
    await h.callback("wg|file|44", 201);
    await h.callback("wg|file|44", -101);
    expect(h.service.listFor).not.toHaveBeenCalled();
    await h.callback("wg|file|123");
    await h.callback("wg|file|0");
    await h.callback("wg|file|44|extra");
    h.service.visibleFor.mockReturnValue(false);
    await h.callback("wg|file|44");
    expect(h.service.download).not.toHaveBeenCalled();
    expect(h.last().show_alert).toBe(true);
    expect(h.calls.some(c => c.method === "sendDocument")).toBe(false);
  });

  it.each([
    row({ status: "expired" }), row({ status: "suspended" }),
    row({ status: "revoked" }), row({ expiresAt: new Date(0) }),
  ])("перепроверяет доступ при нажатии старой кнопки файла · $status", async profile => {
    const h = harness([profile]);
    await h.callback("wg|file|44");
    expect(h.service.download).not.toHaveBeenCalled();
    expect(h.keys().some((k: any) => k.callback_data === "wg|file|44")).toBe(false);
  });

  it("сохраняет файл личного админского профиля без переименования и продления", async () => {
    const h = harness([row({ slot: 0, expiresAt: null })], 100);
    await h.callback("wg|rename|0");
    expect(h.last().text).toContain("Бессрочный");
    expect(JSON.stringify(h.keys())).not.toMatch(/rename|Продлить|Оплатить/);
    await h.text("новое");
    expect(h.service.rename).not.toHaveBeenCalled();
    await h.callback("wg|file|0");
    expect(h.last().document.filename).toBe("game-msk2.conf");
  });

  it("переименовывает только выбранный профиль и только один раз", async () => {
    const h = harness();
    await h.callback("wg|rename|44");
    await h.text("  Мой симулятор  ");
    expect(h.service.rename).toHaveBeenCalledWith("200", 44, "Мой симулятор");
    await h.text("Повтор");
    expect(h.service.rename).toHaveBeenCalledTimes(1);
    expect(h.last().text).toBe("ordinary text");
  });

  it("защищает от переноса строки, длинных имён, отмены и устаревшего ввода", async () => {
    vi.useFakeTimers();
    const old = row();
    const h = harness([old]);
    for (const name of ["x".repeat(41), "   ", "a\nb", "a\u0000b"]) {
      await h.callback("wg|rename|44");
      await h.text(name);
      expect(h.last().text).toContain("от 1 до 40");
    }
    await h.callback("wg|rename|44");
    vi.advanceTimersByTime(310_000);
    await h.text("Поздно");
    await h.callback("wg|rename|44");
    await h.callback("wg");
    await h.text("Отмена");
    await h.callback("wg|rename|44");
    old.displayName = "Переименован админом";
    await h.text("Не перезаписывать");
    await h.callback("wg|rename|44");
    h.service.visibleFor.mockReturnValue(false);
    await h.text("Доступ закрыт");
    expect(h.service.rename).not.toHaveBeenCalled();
  });

  it("использует кнопку с эмодзи и повторяет запрос без неё, если Telegram отказал", async () => {
    const h = harness();
    vi.stubEnv("WIREGUARD_EMOJI_ID", "555");
    await h.callback("wg");
    expect(h.keys()[0].icon_custom_emoji_id).toBe("555");
    vi.stubEnv("WIREGUARD_EMOJI_ID", "777");
    await h.callback("wg");
    expect(h.keys()[0].icon_custom_emoji_id).toBeUndefined();
    expect(h.keys()[0].text).toBe("🗂 Мои конфиги");
  });
});

describe("Игровой конфиг · AmneziaWG для пользователей", () => {
  beforeEach(() => {
    vi.stubEnv("AWG_PUBLIC", "1");
    vi.stubEnv("GAME_RACING_PEER_KEY", "old-racing-key");
  });

  it("показывает общие экраны AmneziaWG по новым и старым кнопкам без создания профилей", async () => {
    const h = harness([]);
    for (const [data, screen] of [
      ["wg", awgHome()], ["ug", awgHome()], ["gm", awgHome()], ["wg|unknown", awgHome()],
      ["wg|info", awgInfo()], ["wg|trouble", awgTrouble(config.contactUrl)], ["wg|help", awgGuide(config.contactUrl)],
      ...["ios", "android", "windows", "linux", "macos"].map(d => ["wg|help|" + d, awgGuide(config.contactUrl, d)] as const),
    ] as const) {
      await h.callback(data);
      expect(h.last()).toMatchObject({ text: screen.text, parse_mode: "HTML", reply_markup: screen.keyboard });
    }
    expect(h.service.listFor).not.toHaveBeenCalled();
    await h.callback("wg|list");
    expect(h.last().text).toContain("пока нет");
    expect(h.last().text).toContain("AmneziaWG · 100 ₽");
    expect(h.keys()[0].url).toBe(config.contactUrl);
    expect(h.service.download).not.toHaveBeenCalled();
  });

  it("предлагает переход с WireGuard по запросу и сохраняет подписку, статус, цену и способ продления", async () => {
    const h = harness();
    h.service.legacyWireGuard.mockResolvedValue(true);
    await h.callback("wg|card|44");
    expect(h.service.legacyWireGuard).toHaveBeenCalledWith(44);
    expect(h.last().text).toContain("Старый профиль WireGuard пока работает");
    expect(h.last().text).toContain("Руль &amp; &lt;ПК&gt;");
    expect(h.last().text).toContain("02.12.2099");
    expect(h.last().text).toContain("Осталось дней");
    expect(h.last().text).toContain("Статус · Активен");
    expect(h.last().text).toContain("100 ₽ за календарный месяц");
    expect(h.keys()[1]).toMatchObject({ text: "📥 Получить AmneziaWG", callback_data: "wg|file|44" });
    expect(h.keys()[2]).toMatchObject({ url: config.contactUrl });
    expect(JSON.stringify(h.keys())).not.toMatch(/awgp\||wg\|race/);
    await h.callback("wg|race|44");
    expect(h.last().text).toContain("Получить AmneziaWG");
    expect(h.service.download).not.toHaveBeenCalled();
    await h.callback("wg|file|44");
    expect(h.service.download).toHaveBeenCalledWith("200", 44);
    expect(h.last().document.filename).toBe("awg-44.conf");
    expect(await h.last().document.toRaw()).toEqual(Buffer.from("test-file"));
    expect(h.last().caption).toContain("AmneziaWG");
    expect(h.last().caption).toContain("02.12.2099");
    expect(h.last().chat_id).toBe(200);
    expect(racingGameProfile).not.toHaveBeenCalled();
  });

  it("сохраняет страницы, переименование и получение бессрочного профиля без предложения оплатить", async () => {
    const h = harness(Array.from({ length: 9 }, (_, i) => row({ slot: i + 1, expiresAt: null })));
    await h.callback("wg|list|1");
    expect(h.last().text).toContain("AmneziaWG");
    expect(h.keys()[0].text).toContain("бессрочно");
    expect(h.keys()[0].callback_data).toBe("wg|card|9");
    await h.callback("wg|card|9");
    expect(h.last().text).toContain("Бессрочный доступ");
    expect(h.last().text).not.toMatch(/WireGuard|100 ₽/);
    expect(h.keys()[1]).toMatchObject({ text: "📥 Получить файл", callback_data: "wg|file|9" });
    expect(h.keys().slice(-2).map((b: any) => b.callback_data)).toEqual(["wg|list|1", "m"]);
    expect(JSON.stringify(h.keys())).not.toMatch(/Оплатить|продлить|awgp\||wg\|race/);
    await h.callback("wg|rename|9");
    expect(h.last().text).toContain("AmneziaWG");
    await h.text("Симулятор");
    expect(h.service.rename).toHaveBeenCalledWith("200", 9, "Симулятор");
    await h.callback("wg|file|9");
    expect(h.last().caption).toContain("Бессрочный доступ");
    expect(h.service.download).toHaveBeenCalledWith("200", 9);
  });

  it("запрещает доступ к служебному слоту, чужим профилям и чужим чатам", async () => {
    const h = harness([row({ slot: 0 }), row()]);
    for (const chat of [-100, 201]) {
      for (const route of ["wg", "ug", "gm", "wg|file|44", "wg|race|44"]) {
        await h.callback(route, chat);
        expect(h.last().show_alert).toBe(true);
      }
    }
    expect(h.service.listFor).not.toHaveBeenCalled();
    await h.callback("wg|list");
    expect(JSON.stringify(h.keys())).not.toContain("wg|card|0");
    for (const data of ["wg|file|0", "wg|card|0", "wg|rename|0", "wg|race|0", "wg|file|55", "awgp|claim"]) {
      await h.callback(data);
    }
    expect(h.service.download).not.toHaveBeenCalled();
    expect(h.service.legacyWireGuard).not.toHaveBeenCalled();
    expect(h.calls.some(c => c.method === "sendDocument")).toBe(false);
  });

  it("обрабатывает положительный слот владельца отдельно от его служебного профиля", async () => {
    const h = harness([row({slot: 0}), row()], 100);
    await h.callback("wg|file|0");
    expect(h.service.download).not.toHaveBeenCalled();
    await h.callback("wg|file|44");
    expect(h.service.download).toHaveBeenCalledWith("100", 44);
    expect(h.last().document.filename).toBe("awg-44.conf");
  });

  it.each([
    [row({status: "expired"}), "Просрочен"],
    [row({status: "suspended"}), "Приостановлен"],
    [row({syncAction: "suspend"}), "Обновляется"],
    [row({status: "revoked"}), "недоступен"],
  ] as const)("перепроверяет доступ для старой кнопки · %s", async (profile, status) => {
    const h = harness([profile]);
    await h.callback("wg|file|44");
    expect(h.last().text).toContain(status);
    expect(h.service.download).not.toHaveBeenCalled();
    expect(h.service.legacyWireGuard).not.toHaveBeenCalled();
    expect(JSON.stringify(h.keys())).not.toMatch(/wg\|file|awgp\||wg\|race/);
  });

  it("не выводит ключи из ошибки файла и предлагает обратиться к администратору", async () => {
    const h = harness();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      h.service.download.mockRejectedValueOnce(new Error("PrivateKey = test-secret"));
      await h.callback("wg|file|44");
      expect(h.last().text).toContain("Не удалось");
      expect(h.keys().at(-1).url).toBe(config.contactUrl);
      expect(JSON.stringify(h.calls)).not.toContain("test-secret");
      expect(log).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });
});
