import { GrammyError, type Bot } from "grammy";
import { DateTime } from "luxon";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/config.js";
import type { AppDatabase } from "../src/database.js";
import { GameNotices, gameIssueId } from "../src/game-notices.js";
import { createCleanDatabase } from "./database-fixture.js";

const config = {
  adminTelegramId: "1", contactUrl: "https://t.me/ralfy", timezone: "Europe/Moscow", reminderHour: 10,
} as AppConfig;
const now = DateTime.fromISO("2026-12-29T10:05:00", { zone: config.timezone });
const expiry = (days: number) => now.plus({ days }).endOf("day").toJSDate();
const sendMessage = vi.fn<(recipient: string, text: string, options: unknown) => Promise<void>>();
const bot = { api: { sendMessage } } as unknown as Bot;
let db: AppDatabase;
let userId: number;
let job: GameNotices;

beforeEach(async () => {
  vi.stubEnv("GAME_NOTICES_ENABLED", "true");
  vi.stubEnv("GAME_SUBSCRIPTIONS", "all");
  sendMessage.mockReset().mockResolvedValue(undefined);
  db = await createCleanDatabase();
  userId = (await db.upsertUser({ telegramId: "200", username: "test", firstName: "Иван" })).id;
  job = new GameNotices(bot, db, config);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await db.close();
});

describe("Уведомления WireGuard", () => {
  it("молчит без отдельного включения и при любом режиме, кроме all", async () => {
    await db.prisma.gameProfile.create({ data: { userId, displayName: "ПК", expiresAt: expiry(1) } });
    for (const [mode, enabled] of [["all", undefined], ["all", "false"], ["all", "1"],
      ["pilot", "true"], ["off", "true"], [undefined, "true"]]) {
      vi.stubEnv("GAME_SUBSCRIPTIONS", mode);
      vi.stubEnv("GAME_NOTICES_ENABLED", enabled);
      await job.run(now);
    }
    expect(sendMessage).not.toHaveBeenCalled();
    expect(await db.prisma.gameEvent.count()).toBe(0);
    expect(await db.prisma.gameNotice.count()).toBe(0);
  });

  it("группирует сроки за 3, 2 и 1 день как OpenVPN, только после часа напоминаний и без повторов", async () => {
    await db.prisma.gameProfile.createMany({ data: [
      { slot: 0, userId, displayName: "Без срока", expiresAt: null, issued: true },
      { slot: 1, userId, displayName: "Телефон", expiresAt: expiry(1), issued: true },
      { slot: 2, userId, displayName: "Уже сегодня", expiresAt: expiry(0) },
      { slot: 3, userId, displayName: "Ноутбук", expiresAt: expiry(2) },
      { slot: 4, userId, displayName: "Не переехал", expiresAt: expiry(3) },
      { slot: 5, userId, displayName: "Ещё рано", expiresAt: expiry(4) },
      { slot: 6, userId, displayName: "Вручную", expiresAt: expiry(1), status: "suspended" },
      { slot: 7, userId, displayName: "Удалён", expiresAt: expiry(3), status: "revoked" },
      { slot: 8, userId, displayName: "В обработке", expiresAt: expiry(1), syncAction: "enable" },
      { slot: 9, userId, displayName: "Бессрочный", expiresAt: null, issued: true },
    ] });
    await Promise.all([job.run(now.minus({ hours: 1 })),
      new GameNotices(bot, db, config).run(now.minus({ hours: 1 }))]);
    expect(await db.prisma.gameEvent.count({ where: { action: "notices-start" } })).toBe(1);
    expect(sendMessage).not.toHaveBeenCalled();
    await Promise.all([job.run(now), new GameNotices(bot, db, config).run(now)]);
    await job.run(now.plus({ hours: 1 }));
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenCalledWith("1", expect.stringContaining("@test (Telegram ID 200) осталось 3 дня"),
      { reply_markup: { inline_keyboard: [[{ text: "📅 Продлить", callback_data: "wgax|period|4" }]] } });
    const text = sendMessage.mock.calls.find(([id]) => id === "200")![1];
    expect(text).not.toContain("Уже сегодня");
    expect(text).toContain("Телефон» — через 1 день, до 30.12.2026");
    expect(text).toContain("Ноутбук» — через 2 дня");
    expect(text).toContain("Не переехал» — через 3 дня");
    expect(text).toContain("100 ₽ в месяц за конфиг");
    expect(text).not.toMatch(/Без срока|Бессрочный|Ещё рано|Вручную|Удалён|В обработке/);
    expect(sendMessage).toHaveBeenCalledWith("200", text, { reply_markup: {
      inline_keyboard: [[{ text: "💬 Сообщить об оплате", url: config.contactUrl }]],
    } });
    expect(await db.prisma.gameNotice.count()).toBe(4);
    expect(await db.prisma.notification.count()).toBe(0);
  });

  it("напоминает три утра подряд без отправки в день окончания и без дублей при рестарте", async () => {
    vi.stubEnv("AWG_PUBLIC", "1");
    const start = now.set({minute:0});
    const target = start.plus({months:1}).endOf("day");
    await db.prisma.gameProfile.create({ data: {
      userId, slot: 77, displayName: "Ралли", expiresAt: target.toJSDate(), issued: true,
    } });
    await job.run(start);
    await db.prisma.gameEvent.create({data:{
      slot:77, action:"launch-month", requestId:"launch-month:77", afterAt:target.toJSDate(),
      createdAt:start.plus({minutes:1}).toJSDate(),
    }});
    await job.run(start.plus({minutes:5}));
    expect(sendMessage).not.toHaveBeenCalled();
    for (const days of [4,3,2,1,0]) {
      const morning = target.minus({days}).startOf("day").plus({hours:config.reminderHour});
      const before = sendMessage.mock.calls.length;
      await job.run(morning.minus({minutes:1}));
      expect(sendMessage).toHaveBeenCalledTimes(before);
      await job.run(morning);
      await new GameNotices(bot, db, config).run(morning.plus({minutes:5}));
      expect(sendMessage).toHaveBeenCalledTimes(before + (days === 3 ? 2 : [1,2].includes(days) ? 1 : 0));
    }
    expect(sendMessage.mock.calls.map(([id]) => id)).toEqual(["1","200","200","200"]);
    for (const [i, days] of [3,2,1].entries()) {
      const message = sendMessage.mock.calls[i+1]![1];
      expect(message).toContain("AmneziaWG");
      expect(message).toContain("через " + days + " ");
    }
  });

  it("отменяет устаревшие напоминания после отзыва, продления или запрета сообщений", async () => {
    await db.prisma.gameProfile.createMany({ data: [
      { slot: 1, userId, displayName: "ПК", expiresAt: expiry(3) },
      { slot: 2, userId, displayName: "Телефон", expiresAt: expiry(1) },
    ] });
    sendMessage.mockImplementationOnce(async () => {
      await db.prisma.gameProfile.update({ where: { slot: 1 }, data: { status: "revoked" } });
      await db.prisma.gameProfile.update({ where: { slot: 2 }, data: { expiresAt: expiry(30) } });
    });
    await job.run(now);
    await db.prisma.messengerIdentity.updateMany({ data: { canMessage: false } });
    await db.prisma.gameProfile.create({ data: { userId, displayName: "ПК2", expiresAt: expiry(1) } });
    await job.run(now.plus({ hours: 1 }));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]![0]).toBe("1");
    expect(await db.prisma.gameNotice.count()).toBe(1);
  });

  it("не отправляет старые продления и бонусы, сообщает об изменении актуального срока один раз", async () => {
    await db.prisma.gameProfile.createMany({ data: [1, 2, 3, 4].map(slot => ({
      userId, slot, displayName: "ПК" + slot, expiresAt: expiry(31),
    })) });
    const event = { beforeAt: expiry(1), afterAt: expiry(31), createdAt: now.plus({ minutes: 3 }).toJSDate() };
    await db.prisma.gameEvent.createMany({ data: [
      { ...event, slot: 1, action: "extend", requestId: "old", createdAt: now.minus({ minutes: 1 }).toJSDate() },
      { ...event, slot: 1, action: "bonus", requestId: "bonus" },
      { ...event, slot: 2, action: "extend", requestId: "stale", afterAt: expiry(40) },
      { ...event, slot: 3, action: "extend", requestId: "new" },
      { ...event, slot: 4, action: "date", requestId: "manual" },
    ] });
    await job.run(now);
    expect(sendMessage).not.toHaveBeenCalled();
    await job.run(now.plus({ hours: 1 }));
    await new GameNotices(bot, db, config).run(now.plus({ hours: 16 }));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]![1]).toContain("ПК3» — до 29.01.2027");
    expect(sendMessage.mock.calls[0]![1]).toContain("ПК4» — до 29.01.2027");
    expect(sendMessage.mock.calls[0]![1]).not.toMatch(/ПК1|ПК2|оплат/);
  });

  it("не отправляет старые выдачи, чужие, отозванные, недоступные и ещё не готовые профили", async () => {
    for (const slot of [1,2,3,4,5,6,7,8]) {
      await db.prisma.gameProfile.create({data:{
        slot, userId, displayName:"Test", issued:slot!==4, status:slot===5?"revoked":"active",
        expiresAt:slot===6 ? expiry(-1) : null,
      }});
      await db.prisma.gameEvent.create({data:{
        requestId:slot===1?"tg:wg:old":gameIssueId(slot===2?userId+1:userId,String(slot)),
        action:slot===3?"extend":"create",slot,createdAt:slot===7?now.minus({days:2}).toJSDate():now.toJSDate(),
      }});
    }
    await db.prisma.messengerIdentity.updateMany({data:{canMessage:false}});
    await job.run(now);
    expect(sendMessage).not.toHaveBeenCalled();
    await db.prisma.messengerIdentity.updateMany({data:{canMessage:true}});
    await job.run(now);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]![2]).toMatchObject({reply_markup:{inline_keyboard:[
      [{callback_data:"wg|card|8"}],[{callback_data:"m"}],
    ]}});
  });

  it("повторяет уведомление о выдаче после 429 без дубля после полуночи", async () => {
    vi.spyOn(console,"error").mockImplementation(()=>undefined);
    const requestId = gameIssueId(userId,"limited");
    await db.prisma.gameProfile.create({data:{userId,slot:11,displayName:"Руль",issued:true}});
    await db.prisma.gameEvent.create({data:{slot:11,action:"create",requestId,createdAt:now.toJSDate()}});
    sendMessage.mockRejectedValueOnce(new GrammyError("busy",
      {ok:false,error_code:429,description:"retry later"},"sendMessage",{}));
    await job.sendReady(requestId,now);
    await job.run(now.plus({minutes:5}));
    await job.run(now.plus({hours:16}));
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(await db.prisma.gameNotice.count({where:{kind:"ready"}})).toBe(1);
  });

  it("уведомляет об окончании только после фактической приостановки", async () => {
    await job.run(now);
    await db.prisma.gameProfile.create({ data: {
      userId, slot: 8, displayName: "Гонки", status: "expired", expiresAt: expiry(-2), syncAction: "suspend",
    } });
    await db.prisma.gameEvent.create({ data: {
      requestId: "expired-8", slot: 8, action: "expired", afterAt: expiry(-2), createdAt: now.plus({ minutes: 1 }).toJSDate(),
    } });
    await job.run(now.plus({ hours: 1 }));
    expect(sendMessage).not.toHaveBeenCalled();
    await db.prisma.gameProfile.update({ where: { slot: 8 }, data: { syncAction: null } });
    await job.run(now.plus({ hours: 2 }));
    await job.run(now.plus({ hours: 3 }));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]![1]).toContain("приостановлен");
  });

  it("повторяет при ограничении Telegram, не дублирует неоднозначную отправку", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await db.prisma.gameProfile.create({ data: { userId, displayName: "ПК", expiresAt: expiry(1) } });
    sendMessage.mockRejectedValueOnce(new GrammyError("busy",
      { ok: false, error_code: 429, description: "retry later" }, "sendMessage", {}))
      .mockRejectedValueOnce(new Error("network timeout"));
    await job.run(now);
    await job.run(now.plus({ hours: 1 }));
    await job.run(now.plus({ hours: 2 }));
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });
});
