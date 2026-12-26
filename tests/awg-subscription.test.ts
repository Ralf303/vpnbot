import { Bot } from "grammy";
import { DateTime } from "luxon";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AwgGateway } from "../src/awg-gateway.js";
import type { AppConfig } from "../src/config.js";
import type { AppDatabase } from "../src/database.js";
import { registerGameMenu } from "../src/game-menu.js";
import { registerGameAdmin } from "../src/game-admin.js";
import { gameIssueId, GameNotices } from "../src/game-notices.js";
import { GameSubscriptionService } from "../src/game-subscription.js";
import { createCleanDatabase } from "./database-fixture.js";

const config = {
  adminTelegramId: "100", timezone: "Europe/Moscow", reminderHour: 10, contactUrl: "https://t.me/example_admin",
} as AppConfig;
const now = DateTime.fromISO("2036-12-29T10:05:00", { zone: config.timezone });
const expires = now.plus({ days: 1 }).endOf("day");

// Keep the two hosts independent across service restarts. A lost reply after
// provisioning must not change the file on the next idempotent enable.
function gateway(name: string) {
  const peers = new Map<number, { file: Buffer; suspended: boolean }>();
  const seen = new Map<number, number>();
  let serial = 0;
  const seed = (slot: number) => {
    const file = Buffer.from(`${name}-fixture-${++serial}`);
    peers.set(slot, { file, suspended: false });
    return file;
  };
  const control = vi.fn<AwgGateway["control"]>(async (action, slot) => {
    if (action === "inventory") return Buffer.from(JSON.stringify({
      capacity: 252,
      profiles: Array.from(peers, ([slot, p]) => ({ slot, active: !p.suspended, suspended: p.suspended })),
    }));
    if (slot <= 0) throw Error("reserved owner slot");
    const peer = peers.get(slot);
    if (action === "disable") peers.delete(slot);
    else if (action === "suspend" || action === "resume") {
      // The public helper does not create an unclaimed AWG peer to pause or resume it.
      if (peer) peer.suspended = action === "suspend";
    } else if (action === "enable" && !peer) return seed(slot);
    else if ((action === "enable" || action === "get") && peer && !peer.suspended) return peer.file;
    else throw Error("missing or unavailable peer");
    return Buffer.alloc(0);
  });
  const activity = vi.fn(async () => seen);
  return { control, activity, peers, seen, seed };
}

let db: AppDatabase;
let wg: ReturnType<typeof gateway>;
let awg: ReturnType<typeof gateway>;
let service: GameSubscriptionService;
let userId: number;

const restart = () => new GameSubscriptionService(db, wg, config, awg);

async function seedLegacy() {
  await db.setGameEnabled(userId, true);
  const row = await db.prisma.gameProfile.create({ data: {
    userId, displayName: "Симулятор", expiresAt: expires.toJSDate(), issued: true,
  } });
  await db.prisma.gameMigration.create({ data: { slot: row.slot } });
  return { row, oldFile: wg.seed(row.slot) };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now.toJSDate());
  vi.stubEnv("AWG_PUBLIC", "1");
  vi.stubEnv("GAME_SUBSCRIPTIONS", "all");
  vi.stubEnv("GAME_EXPIRY_ENABLED", "true");
  vi.stubEnv("GAME_NOTICES_ENABLED", "false");
  db = await createCleanDatabase();
  wg = gateway("wg");
  awg = gateway("awg");
  service = restart();
  const owner = await db.upsertUser({ telegramId: "100", firstName: "Owner" });
  userId = (await db.upsertUser({ telegramId: "200", firstName: "Player" })).id;
  await db.upsertUser({ telegramId: "300", firstName: "Other" });
  await db.prisma.gameProfile.create({ data: {
    slot: 0, userId: owner.id, displayName: "Owner", expiresAt: null, issued: true,
  } });
  await db.prisma.gameMigration.create({ data: { slot: 0 } });
  wg.seed(0);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await db.close();
});

describe("Игровые подписки AmneziaWG", () => {
  it.each([false,true])("сразу после выдачи уведомляет владельца и открывает конкретный конфиг, бессрочно %s", async permanent => {
    vi.useRealTimers();
    vi.stubEnv("GAME_NOTICES_ENABLED", "true");
    const previous = await service.create(userId, null, null, "tg:wg:old");
    const bot = new Bot("test");
    bot.botInfo = { id: 999, is_bot: true, first_name: "Test", username: "test_bot" } as typeof bot.botInfo;
    type Message = {chat_id:string|number; text:string; reply_markup:{inline_keyboard:{text:string;callback_data:string}[][]}};
    const messages: Message[] = [];
    const edits: Message[] = [];
    bot.api.config.use(async (_prev, method, payload) => {
      if (method === "sendMessage") messages.push(payload as Message);
      else if (method === "editMessageText") edits.push(payload as Message);
      else expect(method).toBe("answerCallbackQuery");
      return {ok:true,result:true} as any;
    });
    registerGameMenu(bot, service, config);
    registerGameAdmin(bot, service, config, db);
    let seq=0;
    const press = (actor:number, data:string) => bot.handleUpdate({update_id:++seq, callback_query:{
      id:String(seq), chat_instance:"1", data, from:{id:actor,first_name:"Local",is_bot:false},
      message:{date:1,message_id:seq,text:"menu",chat:{id:actor,type:"private",first_name:"Local"}},
    }});
    const button = (text:string) => edits.at(-1)!.reply_markup.inline_keyboard.flat().find(b=>b.text.includes(text))!.callback_data;
    await press(100,"wgax|new|"+userId);
    await press(100,button(permanent ? "Бессрочно" : "+30 дней"));
    if (permanent) {
      expect(messages).toHaveLength(0);
      await press(100,button("Подтвердить"));
    }
    const row=(await service.list(userId)).find(r=>r.slot!==previous.slot)!;
    expect(messages).toHaveLength(1);
    const sent=messages[0]!;
    expect(sent.chat_id).toBe("200");
    expect(sent.text).toContain("✅ Новый игровой конфиг готов.");
    expect(sent.text).toContain("«Игровой #2» действует " + (permanent ? "бессрочно." : "до "));
    expect(sent.reply_markup.inline_keyboard).toEqual([
      [{text:"🔎 Открыть конфиг",callback_data:"wg|card|"+row.slot}],
      [{text:"🏠 Главное меню",callback_data:"m"}],
    ]);
    const open=sent.reply_markup.inline_keyboard[0]![0]!.callback_data;
    await press(300,open);
    expect(edits.at(-1)?.text).toContain("недоступен");
    await press(200,open);
    expect(edits.at(-1)?.text).toContain("Игровой #2");
    expect(button("Получить файл")).toBe("wg|file|"+row.slot);
    await new GameNotices(bot,db,config).run();
    expect(messages).toHaveLength(1);
  });

  it("дожидается восстановления выдачи после сбоя, не дублирует при одновременных проверках", async () => {
    vi.useRealTimers();
    vi.stubEnv("GAME_NOTICES_ENABLED","true");
    const sendMessage=vi.fn().mockResolvedValue(undefined);
    const bot={api:{sendMessage}} as unknown as Bot;
    const notices=new GameNotices(bot,db,config);
    const id=gameIssueId(userId,"retry");
    awg.control.mockRejectedValueOnce(new Error("offline"));
    await expect(service.create(userId,null,null,id)).rejects.toThrow("offline");
    await notices.run();
    expect(sendMessage).not.toHaveBeenCalled();
    await restart().reconcile();
    await Promise.all([notices.sendReady(id),new GameNotices(bot,db,config).run()]);
    await new GameNotices(bot,db,config).run();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]![0]).toBe("200");
  });

  it("выдаёт один AWG при одновременных запросах, сохраняя исходный WG и срок", async () => {
    const { row, oldFile } = await seedLegacy();
    const { slot } = row;
    expect(await service.legacyWireGuard(slot)).toBe(true);
    await service.reconcile();
    expect(awg.control).not.toHaveBeenCalled();
    const [first, concurrent] = await Promise.all([
      service.download("200", slot), restart().downloadDefault("200"),
    ]);
    expect(first).not.toEqual(oldFile);
    expect(concurrent).toEqual(first);
    expect(await restart().download("200", slot)).toEqual(first);
    expect(awg.control.mock.calls).toEqual([["enable", slot], ["get", slot], ["get", slot]]);
    expect(awg.peers.size).toBe(1);
    expect(wg.control).not.toHaveBeenCalled();
    expect(wg.peers.get(slot)).toEqual({ file: oldFile, suspended: false });
    expect(await service.get(slot)).toEqual(row);
    expect(await db.prisma.gameMigration.findUnique({ where: { slot } })).toMatchObject({ retireAt: null });
    expect(await db.prisma.gameEvent.count({ where: { slot, action: "awg-profile" } })).toBe(1);
  });

  it("не выдаёт чужой файл по callback и исключает слот 0 даже при прямом вызове сервиса", async () => {
    const { row } = await seedLegacy();
    const bot = new Bot("test");
    bot.botInfo = { id: 999, is_bot: true, first_name: "Test", username: "test_bot" } as typeof bot.botInfo;
    const calls: string[] = [];
    bot.api.config.use(async (_prev, method) => {
      calls.push(method);
      return { ok: true, result: true } as any;
    });
    registerGameMenu(bot, service, config);
    for (const [actor, slot] of [[300, row.slot], [200, 0], [100, 0]] as const) {
      await bot.handleUpdate({ update_id: actor, callback_query: {
        id: String(actor), chat_instance: "1", data: `wg|file|${slot}`,
        from: { id: actor, first_name: "Tester", is_bot: false },
        message: { date: 1, message_id: 1, text: "menu", chat: { id: actor, type: "private", first_name: "Tester" } },
      } });
      await expect(service.download(String(actor), slot)).rejects.toThrow();
    }
    expect(calls.filter(method => method === "answerCallbackQuery")).toHaveLength(3);
    expect(calls).not.toContain("sendDocument");
    await expect(service.downloadDefault("100")).rejects.toThrow();
    await expect(service.change(0, "revoke", "", "invalid")).rejects.toThrow();
    await expect(service.importExisting(true)).rejects.toThrow();
    expect(await service.legacyWireGuard(0)).toBe(false);
    expect(await db.prisma.gameEvent.count()).toBe(0);
    expect(awg.control).not.toHaveBeenCalled();
    expect(wg.control).not.toHaveBeenCalled();
  });

  it("повторяет незавершённую выдачу после потери ответа без замены ключей", async () => {
    const { row: { slot } } = await seedLegacy();
    awg.control.mockImplementationOnce(async (_action, id) => {
      awg.seed(id);
      throw Error("lost reply");
    });
    await expect(service.download("200", slot)).rejects.toThrow("lost reply");
    const saved = awg.peers.get(slot)!.file;
    expect(await db.prisma.gameEvent.count({ where: { slot, action: "awg-profile" } })).toBe(0);
    expect(await restart().download("200", slot)).toEqual(saved);
    expect(await restart().download("200", slot)).toEqual(saved);
    expect(awg.control.mock.calls).toEqual([["enable", slot], ["enable", slot], ["get", slot]]);
    expect(wg.control).not.toHaveBeenCalled();
  });

  it("не создаёт новый ключ при приостановке и восстановлении до первого запроса", async () => {
    const { row: { slot }, oldFile } = await seedLegacy();
    await service.change(slot, "suspend", "", "pause");
    expect(wg.peers.get(slot)?.suspended).toBe(true);
    await expect(service.download("200", slot)).rejects.toThrow();
    await service.change(slot, "resume", "", "resume");
    expect(wg.peers.get(slot)).toEqual({ file: oldFile, suspended: false });
    expect(awg.peers.has(slot)).toBe(false);
    expect(await db.prisma.gameEvent.count({ where: { slot, action: "awg-profile" } })).toBe(0);
    await service.download("200", slot);
    expect(awg.control).toHaveBeenLastCalledWith("enable", slot);
  });

  it.each(["wg", "awg"])("синхронизирует обе ноды после сбоя %s и удаляет связь с WG только после отзыва", async failed => {
    const { row: { slot }, oldFile } = await seedLegacy();
    const file = await service.download("200", slot);
    const offline = failed === "wg" ? wg : awg;
    const online = failed === "wg" ? awg : wg;
    for (const action of ["suspend", "resume", "revoke"] as const) {
      const op = action === "revoke" ? "disable" : action;
      wg.control.mockClear();
      awg.control.mockClear();
      offline.control.mockRejectedValueOnce(Error("offline"));
      await expect(service.change(slot, action, "", action)).rejects.toThrow();
      expect(await service.get(slot)).toMatchObject({ syncAction: op });
      expect(await service.legacyWireGuard(slot)).toBe(true);
      expect(online.control.mock.calls).toEqual([[op, slot]]);
      if (action === "revoke") expect(online.peers.has(slot)).toBe(false);
      else expect(online.peers.get(slot)?.suspended).toBe(action === "suspend");
      await expect(service.download("200", slot)).rejects.toThrow();
      await restart().reconcile();
      expect((await service.get(slot))?.syncAction).toBeNull();
      for (const host of [wg, awg]) {
        expect(host.control.mock.calls).toEqual([[op, slot], [op, slot]]);
        if (action === "revoke") expect(host.peers.has(slot)).toBe(false);
        else expect(host.peers.get(slot)?.suspended).toBe(action === "suspend");
      }
      expect(await db.prisma.gameEvent.count({ where: { slot, action } })).toBe(1);
      if (action === "resume") {
        expect(await restart().download("200", slot)).toEqual(file);
        expect(wg.peers.get(slot)?.file).toEqual(oldFile);
      }
    }
    expect(await service.legacyWireGuard(slot)).toBe(false);
    expect(await service.get(slot)).toMatchObject({ status: "revoked", issued: false });
    await expect(service.download("200", slot)).rejects.toThrow();
    expect(wg.peers.has(0)).toBe(true);
  });

  it("создаёт из админки только AWG и не обращается к WG при повторе заявки и управлении", async () => {
    const row = await service.create(userId, "Игра", null, "admin-create");
    const { slot } = row;
    expect(row).toMatchObject({ status: "active", issued: true, expiresAt: null, syncAction: null });
    expect(await restart().create(userId, "Игра", null, "admin-create")).toEqual(row);
    expect(await service.legacyWireGuard(slot)).toBe(false);
    expect((await db.getUserById(userId))?.gameEnabled).toBe(true);
    expect(await service.downloadDefault("200")).toEqual(awg.peers.get(slot)?.file);
    expect(awg.control.mock.calls).toEqual([["enable", slot], ["get", slot]]);
    awg.seen.set(slot, Date.now());
    expect(await service.stats()).toMatchObject({ active: 1, permanent: 1, monthly: 0, recent: 1, free: 251 });
    for (const action of ["suspend", "resume", "revoke"] as const) {
      await service.change(slot, action, "", action);
      expect(awg.control).toHaveBeenLastCalledWith(action === "revoke" ? "disable" : action, slot);
    }
    expect(wg.control).not.toHaveBeenCalled();
    expect(wg.activity).not.toHaveBeenCalled();
    expect(awg.peers.size).toBe(0);
    expect((await db.getUserById(userId))?.gameEnabled).toBe(false);
  });

  it("напоминает о сроке AWG, приостанавливает через 24 часа и восстанавливает тот же файл после продления", async () => {
    const { slot } = await service.create(userId, "Ралли", expires.toJSDate(), "paid-profile");
    const file = await service.download("200", slot);
    const sendMessage = vi.fn<(id: string, text: string, options: unknown) => Promise<void>>().mockResolvedValue(undefined);
    const notices = new GameNotices({ api: { sendMessage } } as unknown as Bot, db, config);
    await notices.run(now);
    expect(sendMessage).not.toHaveBeenCalled();
    vi.stubEnv("GAME_NOTICES_ENABLED", "true");
    await notices.run(now);
    await notices.run(now);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]![0]).toBe("200");
    expect(sendMessage.mock.calls[0]![1]).toContain("AmneziaWG");
    expect(sendMessage.mock.calls[0]![1]).toContain("«Ралли» — через 1 день");
    const due = expires.plus({ hours: 24 });
    vi.setSystemTime(due.minus({ milliseconds: 1 }).toJSDate());
    await service.reconcile();
    expect(awg.peers.get(slot)?.suspended).toBe(false);
    vi.setSystemTime(due.toJSDate());
    await restart().reconcile();
    expect(await service.get(slot)).toMatchObject({ status: "expired", syncAction: null });
    expect(awg.peers.get(slot)?.suspended).toBe(true);
    await expect(service.download("200", slot)).rejects.toThrow();
    // PostgreSQL DEFAULT now() does not follow Vitest's simulated JS clock.
    await db.prisma.gameEvent.update({
      where: { requestId: `expiry:${slot}:${expires.toJSDate().toISOString()}` },
      data: { createdAt: due.toJSDate() },
    });
    await notices.run(due.plus({ minutes: 1 }));
    await notices.run(due.plus({ minutes: 2 }));
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[1]![0]).toBe("200");
    expect(sendMessage.mock.calls[1]![1]).toContain("приостановлен");
    await service.change(slot, "extend", "1m", "renew");
    expect(await service.download("200", slot)).toEqual(file);
    expect(awg.control.mock.calls).toEqual([
      ["enable", slot], ["get", slot], ["suspend", slot], ["resume", slot], ["get", slot],
    ]);
    expect(wg.control).not.toHaveBeenCalled();
    expect(wg.activity).not.toHaveBeenCalled();
  });
});
