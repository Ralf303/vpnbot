import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GrammyError } from "grammy";
import { runAwgLaunch } from "../src/awg-launch.js";

const start = Date.parse("2026-12-26T11:00:00+03:00");
vi.mock("node:timers/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:timers/promises")>(),
  setTimeout: async (ms: number) => vi.setSystemTime(Date.now() + ms),
}));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  vi.stubEnv("AWG_PUBLIC", "1");
  vi.stubEnv("GAME_SUBSCRIPTIONS", "all");
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

type Event = { requestId: string; action: string; afterAt?: Date | null };
function harness() {
  const rows = new Map<string, Event>();
  const targets = ["200", "100", "300", "200"];
  const listBroadcastTargets = vi.fn(async () => targets.map(id => ({ id })));
  const create = ({ data }: { data: Event }) => {
    if (rows.has(data.requestId)) throw Error("duplicate");
    rows.set(data.requestId, data);
  };
  const update = vi.fn(({ where, data }: { where: Event; data: Partial<Event> }) => {
    const row = rows.get(where.requestId);
    if (!row || (where.action && row.action !== where.action)) throw Error("invalid transition");
    if (where.afterAt && +where.afterAt !== +row.afterAt!) return { count: 0 };
    Object.assign(row, data);
    return { count: 1 };
  });
  const tx = {
    $queryRaw: vi.fn(),
    gameEvent: {
      create, update, updateMany: update,
      createMany: ({ data }: { data: Event[] }) => data.forEach(item => create({ data: item })),
      findUnique: ({ where }: { where: Event }) => rows.get(where.requestId) ?? null,
      findMany: ({ where }: any) => [...rows.values()].filter(r => r.requestId.startsWith(where.requestId.startsWith)),
      findFirst: ({ where }: any) => {
        const row = [...rows.values()].find(r =>
          r.requestId.startsWith(where.requestId.startsWith) && where.action.in.includes(r.action));
        return row ? { ...row } : null;
      },
    },
  };
  // Serialize fake transactions and roll back failures, without using a DB or live Telegram API.
  let gate = Promise.resolve();
  const db = { listBroadcastTargets, prisma: { ...tx,
    $transaction: vi.fn((action: (transaction: typeof tx) => Promise<unknown>) => {
      const current = gate.then(async () => {
        const snapshot = structuredClone(rows);
        try { return await action(tx); }
        catch (error) {
          rows.clear();
          for (const [k, v] of snapshot) rows.set(k, v);
          throw error;
        }
      });
      gate = current.then(() => undefined, () => undefined);
      return current;
    }),
  } };
  const sendMessage = vi.fn(async (_id: string, _text: string, _options: unknown) => ({ message_id: 1 }));
  const run = (mode: "--run" | "--check" = "--run") =>
    runAwgLaunch(db as any, "100", mode, { sendMessage } as any);
  return { db, targets, rows, sendMessage, run, update };
}
const rejection = (code: number, retry_after = 0) => new GrammyError("rejected", {
  ok: false, error_code: code, description: "rejected", parameters: { retry_after },
}, "sendMessage", {});

it("checks ordinary Telegram targets plus admin without freezing, sending or requiring activation", async () => {
  const h = harness();
  vi.stubEnv("AWG_PUBLIC", "0");
  vi.setSystemTime(start - 1);
  const report = await h.run("--check");
  expect(report).toMatchObject({ due: false, enabled: false, frozen: 0, includesAdmin: true,
    button: { text: "🎮 Посмотреть игровой VPN", callback_data: "wg" }, audienceNow: 3 });
  expect(h.db.listBroadcastTargets).toHaveBeenCalledWith("telegram", "100");
  expect(h.db.prisma.$transaction).not.toHaveBeenCalled();
  expect(h.rows.size).toBe(0);
  expect(h.sendMessage).not.toHaveBeenCalled();
});

it("refuses an early run, a pilot-only launch or an incorrect command", async () => {
  const h = harness();
  vi.setSystemTime(start - 1);
  await expect(h.run()).rejects.toThrow();
  vi.setSystemTime(start);
  vi.stubEnv("AWG_PUBLIC", "0");
  await expect(h.run()).rejects.toThrow();
  vi.stubEnv("AWG_PUBLIC", "1");
  vi.stubEnv("GAME_SUBSCRIPTIONS", "pilot");
  await expect(h.run()).rejects.toThrow();
  vi.stubEnv("GAME_SUBSCRIPTIONS", "all");
  await expect(h.run("run" as any)).rejects.toThrow();
  expect(h.rows.size).toBe(0);
  expect(h.sendMessage).not.toHaveBeenCalled();
});

it("uses the exact HTML and a single wg button once, even with concurrent attempts or later arrivals", async () => {
  const h = harness();
  await Promise.all([h.run(), h.run()]);
  h.targets.push("400");
  expect(await h.run()).toMatchObject({ frozen: 3, audienceNow: 4, sent: 3, queued: 0 });
  expect(h.sendMessage.mock.calls.map(c => c[0]).sort()).toEqual(["100", "200", "300"]);
  for (const [, text, options] of h.sendMessage.mock.calls) {
    expect(text).toBe("🎮 <b>Игровой VPN</b>\n\nВ боте появился новый вид конфигураций на базе <b>AmneziaWG</b>.\n\nИгровой VPN подойдёт тем, кому важны низкая задержка, высокая скорость и стабильное соединение в онлайн-играх и при использовании зарубежных сервисов.\n\n💳 Стоимость — <b>100 ₽ в месяц</b>.\n\nПодробнее об игровом VPN и его подключении можно узнать в соответствующем разделе бота.");
    expect(options).toEqual({ parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "🎮 Посмотреть игровой VPN", callback_data: "wg" }]] } });
  }
});

it("applies Telegram retry_after to the entire queue and bounds explicit retries", async () => {
  const h = harness();
  const times: number[] = [];
  h.sendMessage.mockImplementation(async id => {
    times.push(Date.now());
    if (id === "100") throw rejection(429, 7);
    return { message_id: 1 };
  });
  expect(await h.run()).toMatchObject({ frozen: 3, failed: 1, sent: 2, queued: 0 });
  expect(h.sendMessage.mock.calls.map(c => c[0])).toEqual(["100", "100", "100", "100", "200", "300"]);
  for (let i = 1; i <= 4; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(7000);
});

it("never resends to blocked users or for ambiguous delivery failures", async () => {
  const h = harness();
  h.sendMessage.mockRejectedValueOnce(rejection(403)).mockRejectedValueOnce(Error("timeout"))
    .mockRejectedValueOnce(rejection(503));
  expect(await h.run()).toMatchObject({ unavailable: 1, unknown: 2, sent: 0, queued: 0 });
  await h.run();
  expect(h.sendMessage).toHaveBeenCalledTimes(3);
});

it("resumes only untouched recipients after a crash between send and confirmation", async () => {
  const h = harness();
  h.sendMessage.mockImplementationOnce(async () => {
    h.update.mockImplementationOnce(() => { throw Error("disconnected"); });
    return { message_id: 1 };
  });
  await expect(h.run()).rejects.toThrow("disconnected");
  expect(await h.run("--check")).toMatchObject({ frozen: 3, unknown: 1, queued: 2 });
  h.targets.push("400");
  expect(await h.run()).toMatchObject({ unknown: 1, sent: 2, queued: 0 });
  expect(h.sendMessage.mock.calls.map(c => c[0])).toEqual(["100", "200", "300"]);
});
