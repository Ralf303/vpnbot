import { Bot } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearGameAdminText, handleGameAdminText, registerGameAdmin } from "../src/game-admin.js";
import type { GameRow, GameSubscriptionService } from "../src/game-subscription.js";
import type { AppConfig } from "../src/config.js";
import type { AppDatabase } from "../src/database.js";

type Button = { text: string; callback_data: string };
type Result = { text?: string; reply_markup?: { inline_keyboard: Button[][] } };

function harness() {
  const bot = new Bot("test");
  bot.botInfo = { id: 999, is_bot: true, first_name: "Test", username: "test_bot",
    can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false,
    can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false,
    allows_users_to_create_topics: false, can_manage_bots: false, supports_join_request_queries: false };
  const config = { adminTelegramId: "100", timezone: "Europe/Moscow" } as AppConfig;
  const db = { getUserById: vi.fn(async (id: number) => ({ id, username: "owner<&>" })) } as unknown as AppDatabase;
  const row: GameRow = {
    userId: 55, slot: 73, displayName: "Сим <&>", status: "active",
    expiresAt: new Date("2099-01-31T20:59:59.999Z"), createdAt: new Date("2026-02-01"),
  };
  const stats = { users: 6, total: 10, active: 7, permanent: 2, expired: 1, suspended: 2, recent: null, monthly: 500, free: 238, soon: 1, eligible: 5 };
  const mock = {
    list: vi.fn(async () => [row]), get: vi.fn(async (slot: number) => slot === row.slot ? { ...row } : null),
    change: vi.fn(async (_slot: number, _action: string, _value: string, _key: string) => row),
    create: vi.fn(async (userId: number, name: string | null, expiresAt: Date | null, _key: string) =>
      ({ ...row, userId, displayName: name ?? "Игровой #1", expiresAt })),
    stats: vi.fn(async () => stats), activity: vi.fn(async () => new Map([[73, 100000]])),
    extendAll: vi.fn(async (_days: number, _key: string) => 5),
  };
  const service = mock as unknown as GameSubscriptionService;
  const messages: Result[] = [];
  bot.api.config.use(async (_previous, method, payload) => {
    if (method === "editMessageText" || method === "sendMessage") messages.push(payload as Result);
    return { ok: true, result: true } as any;
  });
  registerGameAdmin(bot, service, config, db);
  bot.on("message:text", async ctx => { await handleGameAdminText(ctx, service, config, db); });
  let seq = 0;
  function from(id: number) { return { id, is_bot: false as const, first_name: "Test" }; }
  const press = (data: string, actor = 100, group = false) => bot.handleUpdate({
    update_id: ++seq, callback_query: {
      id: String(seq), data, from: from(actor), chat_instance: "1",
      message: { date: 1, message_id: 1, text: "menu", chat: group
        ? { id: -10, type: "group", title: "Not private" } : { id: actor, type: "private", first_name: "Test" } },
    },
  });
  const say = (text: string, actor = 100) => bot.handleUpdate({
    update_id: ++seq,
    message: { date: 1, message_id: seq, from: from(actor), text, chat: { id: actor, type: "private", first_name: "Test" } },
  });
  const last = () => messages.at(-1)!;
  function button(label: string) {
    const b = last()?.reply_markup?.inline_keyboard.flat().find(b => b.text.includes(label));
    if (!b) throw new Error("Missing button " + label);
    expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
    return b.callback_data;
  }
  return { mock, row, messages, last, button, press, say };
}

afterEach(() => {
  clearGameAdminText("100");
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("WireGuard admin", () => {
  it("ignores non-admins, group messages and forged actions for slot zero", async () => {
    const h = harness();
    await h.press("wga|55", 101);
    await h.press("wgstats", 100, true);
    await h.press("wgax|new|55", 101);
    await h.press("wgax|revoke|0");
    await h.press("wgax|month|0");
    await h.press("wgax|ok|1234567890123456");
    await h.say("Конфиг", 101);
    expect(h.messages).toEqual([]);
    for (const fn of Object.values(h.mock)) expect(fn).not.toHaveBeenCalled();
  });

  it("shows the owner's slot zero in read-only mode", async () => {
    const h = harness();
    h.row.slot = 0;
    h.row.expiresAt = null;
    await h.press("wga|55");
    expect(h.button("🔒")).toBe("wgac|0");
    await h.press("wgac|0");
    expect(h.last().text).toContain("только просмотр");
    expect(h.last().text).toContain("Бессрочно");
    expect(h.last().reply_markup?.inline_keyboard.flat().map(b => b.callback_data)).toEqual(["wgac|0", "wga|55", "au|55", "a"]);
    expect(h.mock.change).not.toHaveBeenCalled();
  });

  it("reports profiles that have not migrated or await a sync without exposing service internals", async () => {
    const h = harness();
    Object.assign(h.row, { issued: false, syncAction: "server-action" });
    await h.press("wgac|73");
    expect(h.last().text).toContain("Файл ещё не получен на новой Москве");
    expect(h.last().text).toContain("Ожидается синхронизация");
    expect(h.last().text).not.toContain("server-action");
  });

  it("shows owner, date and activity fallback, then extends a calendar month exactly once", async () => {
    const h = harness();
    h.mock.activity.mockRejectedValueOnce(new Error("unavailable"));
    await h.press("wga|55");
    expect(h.last().text).toContain("выберите конфиг");
    expect(h.button("К пользователю")).toBe("au|55");
    expect(h.button("Сим")).toBe("wgac|73");
    await h.press("wgac|73");
    expect(h.last().text).toContain("@owner&lt;&amp;&gt;");
    expect(h.last().text).toContain("Сим &lt;&amp;&gt;");
    expect(h.last().text).toContain("нет данных");
    expect(h.last().reply_markup?.inline_keyboard.map(r => r.map(b => b.text))).toEqual([
      ["📅 Изменить срок", "+1 месяц"],
      ["✏️ Переименовать", "⏸ Приостановить"],
      ["⛔ Отозвать"],
      ["🔄 Обновить", "🎮 Все игровые"],
      ["👤 К пользователю", "🛠 Админ-панель"],
    ]);
    await h.press(h.button("+1 месяц"));
    expect(h.last().text).toContain("28.02.2099");
    expect(h.mock.change).not.toHaveBeenCalled();
    const ok = h.button("Подтвердить");
    await h.press(ok, 200);
    expect(h.mock.change).not.toHaveBeenCalled();
    await Promise.all([h.press(ok), h.press(ok)]);
    await h.press(ok);
    expect(h.mock.change).toHaveBeenCalledTimes(1);
    expect(h.mock.change).toHaveBeenCalledWith(73, "extend", "1m", expect.stringMatching(/^tg:wg:.{16}$/));
  });

  it("shows a renewal button and a permanent option for expired profiles", async () => {
    const h = harness();
    h.row.status = "expired";
    await h.press("wgac|73");
    await h.press(h.button("💳 Продлить"));
    expect(h.button("♾ Бессрочно")).toContain("|permanent");
    expect(h.button("⬅️ Назад")).toBe("wgac|73");
  });

  it("opens the OpenVPN term picker without a name and consumes a valid custom date only once", async () => {
    vi.stubEnv("AWG_PUBLIC","1");
    const h = harness();
    h.mock.list.mockResolvedValueOnce([]);
    await h.press("wga|55");
    expect(h.last().text).toContain("пока нет");
    await h.press(h.button("Выдать"));
    expect(h.last().text).toContain("Выдать новый конфиг AmneziaWG");
    expect(h.last().text).toContain("@owner&lt;&amp;&gt;");
    expect(h.last().text).not.toContain("название");
    expect(h.last().reply_markup?.inline_keyboard.map(r => r.map(b => b.text))).toEqual([
      ["+30 дней", "+60 дней", "+90 дней"], ["+6 месяцев", "+1 год"],
      ["📅 Указать дату", "♾ Бессрочно"], ["⬅️ Назад"],
    ]);
    expect(h.button("Назад")).toBe("wga|55");
    await h.press(h.button("📅 Указать дату"));
    expect(h.last().text).toContain("Отправьте дату");
    await h.say("2099-02-01", 201);
    await h.say("31.02.2099");
    expect(h.last().text).toContain("ГГГГ-ММ-ДД");
    expect(h.mock.create).not.toHaveBeenCalled();
    await Promise.all([h.say("2099-02-01"), h.say("2099-02-01")]);
    expect(h.mock.create).toHaveBeenCalledExactlyOnceWith(55, null, new Date("2099-02-01T20:59:59.999Z"), expect.any(String));
    expect(h.last().text).toContain("Игровой #1");
    expect(h.button("Открыть конфиг")).toBe("wgac|73");
    expect(h.button("К пользователю")).toBe("au|55");
  });

  it.each([
    ["+30 дней","2027-03-02"], ["+60 дней","2027-04-01"], ["+90 дней","2027-05-01"],
    ["+6 месяцев","2027-07-31"], ["+1 год","2028-01-31"],
  ])("issues immediately for %s exactly once, ignoring stale or foreign buttons", async (label,date) => {
    vi.useFakeTimers({toFake:["Date"]});
    vi.setSystemTime(new Date("2027-01-30T21:15:00Z")); // January 31 in Moscow
    const h = harness();
    await h.press("wgax|new|56");
    const old = h.button(label);
    await h.press("wgax|new|55");
    const pick = h.button(label);
    await h.press(old);
    await h.press(pick,201);
    await h.press(pick,100,true);
    expect(h.mock.create).not.toHaveBeenCalled();
    await Promise.all([h.press(pick),h.press(pick)]);
    await h.press(pick);
    expect(h.mock.create).toHaveBeenCalledExactlyOnceWith(55,null,new Date(date+"T20:59:59.999Z"),expect.any(String));
  });

  it("cancels new access without issuing a profile",async () => {
    const h = harness();
    await h.press("wgax|new|55");
    const old = h.button("+30");
    await h.press(h.button("Назад"));
    await h.press(old);
    await h.press("wgax|new|55");
    await h.press(h.button("Указать дату"));
    await h.press(h.button("Отмена"));
    await h.say("2099-02-01");
    expect(h.mock.create).not.toHaveBeenCalled();
  });

  it("requires confirmation for an indefinite grant on both new and existing profiles", async () => {
    const h = harness();
    await h.press("wgax|new|55");
    await h.press(h.button("Бессрочно"));
    expect(h.last().text).toContain("бессрочно");
    expect(h.mock.create).not.toHaveBeenCalled();
    const ok = h.button("Подтвердить");
    await h.press(ok);
    await h.press(ok);
    expect(h.mock.create).toHaveBeenCalledExactlyOnceWith(55, null, null, expect.any(String));
    expect(h.last().text).toContain("Действует бессрочно");
    await h.press("wgax|period|73");
    await h.press(h.button("Бессрочно"));
    expect(h.mock.change).not.toHaveBeenCalled();
    await h.press(h.button("Подтвердить"));
    expect(h.mock.change).toHaveBeenCalledExactlyOnceWith(73, "permanent", "", expect.any(String));
  });

  it("allows explicit conversion of permanent access back to a dated plan", async () => {
    const h = harness();
    h.row.expiresAt = null;
    await h.press("wgac|73");
    expect(h.last().text).toContain("Бессрочно");
    expect(h.last().reply_markup?.inline_keyboard.flat().some(b => b.text.includes("+1 месяц"))).toBe(false);
    await h.press(h.button("Изменить срок"));
    expect(h.last().text).toContain("сегодня");
    await h.press(h.button("1 месяц"));
    await h.press(h.button("Подтвердить"));
    expect(h.mock.change).toHaveBeenCalledExactlyOnceWith(73, "extend", "1m", expect.any(String));
    await h.press(h.button("Изменить срок"));
    await h.press(h.button("Указать дату"));
    await h.say("15.12.2099");
    await h.press(h.button("Подтвердить"));
    expect(h.mock.change).toHaveBeenLastCalledWith(73, "date", "2099-12-15", expect.any(String));
  });

  it("supports both exact dates and custom durations without mixing them up", async () => {
    const h = harness();
    await h.press("wgax|period|73");
    await h.press(h.button("Число дней"));
    await h.say("12");
    expect(h.last().text).toContain("12.02.2099");
    await h.press(h.button("Подтвердить"));
    expect(h.mock.change).toHaveBeenLastCalledWith(73, "extend", "12d", expect.any(String));
    await h.press(h.button("Изменить срок"));
    await h.press(h.button("Указать дату"));
    await h.say("15.12.2099");
    await h.press(h.button("Подтвердить"));
    expect(h.mock.change).toHaveBeenLastCalledWith(73, "date", "2099-12-15", expect.any(String));
    expect(h.mock.change.mock.calls[0]![3]).not.toBe(h.mock.change.mock.calls[1]![3]);
  });

  it("shows multiple pages and renames a slot with HTML escaped in the confirmation", async () => {
    const h = harness();
    h.mock.list.mockResolvedValue(Array.from({ length: 9 }, (_, i) => ({
      ...h.row, slot: 65 + i, displayName: "Профиль #" + (i + 1),
    })));
    await h.press("wga|55");
    await h.press(h.button("→"));
    expect(h.button("Профиль #9")).toBe("wgac|73");
    await h.press(h.button("Профиль #9"));
    await h.press(h.button("Переименовать"));
    expect(h.last().text).toContain("Отправьте новое название");
    await h.say(" <Профиль> & 9 ");
    expect(h.last().text).toContain("&lt;Профиль&gt; &amp; 9");
    await h.press(h.button("Подтвердить"));
    expect(h.mock.change).toHaveBeenCalledWith(73, "rename", "<Профиль> & 9", expect.any(String));
  });

  it.each(["suspend", "resume", "revoke"] as const)("confirms %s and invalidates canceled buttons", async action => {
    const h = harness();
    if (action === "resume") h.row.status = "suspended";
    await h.press("wgax|" + action + "|73");
    const label = action === "revoke" ? "⛔ Подтвердить отзыв" : "Подтвердить";
    const old = h.button(label);
    await h.press(h.button("Отмена"));
    await h.press("wgax|" + action + "|73");
    const current = h.button(label);
    await h.press(old);
    expect(h.mock.change).not.toHaveBeenCalled();
    await h.press(current);
    expect(h.mock.change).toHaveBeenCalledWith(73, action, "", expect.any(String));
  });

  it("rejects stale changes and cleans up old input on navigation", async () => {
    const h = harness();
    await h.press("wgax|rename|73");
    await h.say("Новое имя");
    const ok = h.button("Подтвердить");
    h.row.userId = 56;
    await h.press(ok);
    expect(h.mock.change).not.toHaveBeenCalled();
    expect(h.last().text).toContain("изменился");
    await h.press("wgax|rename|73");
    clearGameAdminText("100");
    const count = h.messages.length;
    await h.say("Игнорировать");
    expect(h.messages).toHaveLength(count);
  });

  it("does not apply an expired confirmation after a long pause", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const h = harness();
    await h.press("wgax|month|73");
    const ok = h.button("Подтвердить");
    vi.setSystemTime(new Date(Date.now() + 16 * 60_000));
    await h.press(ok);
    expect(h.mock.change).not.toHaveBeenCalled();
  });

  it("previews only paid-term WireGuard profiles and extends only via extendAll", async () => {
    const h = harness();
    await h.press("wgstats");
    expect(h.last().text).toContain("Потенциал");
    expect(h.last().text).toContain("бессрочно   <b>2</b>");
    expect(h.last().text).toContain("500 ₽");
    expect(h.last().text).toContain("нет данных");
    await h.press(h.button("Продлить активные"));
    await h.say("0");
    expect(h.last().text).toContain("3650");
    await h.say("29");
    expect(h.last().text).toContain("<b>5</b>");
    expect(h.last().text).toContain("OpenVPN");
    expect(h.mock.extendAll).not.toHaveBeenCalled();
    const ok = h.button("Подтвердить");
    await h.press(ok);
    await h.press(ok);
    expect(h.mock.extendAll).toHaveBeenCalledTimes(1);
    expect(h.mock.extendAll).toHaveBeenCalledWith(29, expect.any(String));
    expect(h.mock.change).not.toHaveBeenCalled();
  });

  it("requires another preview when the eligible count changes", async () => {
    const h = harness();
    await h.press("wgax|bulk|14");
    const ok = h.button("Подтвердить");
    (await h.mock.stats()).eligible = 4;
    await h.press(ok);
    expect(h.last().text).toContain("изменилось");
    expect(h.mock.extendAll).not.toHaveBeenCalled();
  });
});
