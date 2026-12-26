import type { Api } from "grammy";
import { afterEach, expect, it, vi } from "vitest";
import { runAwgLaunch } from "../src/awg-launch.js";
import { createCleanDatabase } from "./database-fixture.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("commits the Telegram queue before sending and keeps one delivery per recipient across reruns", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-26T11:00:00+03:00"));
  vi.stubEnv("AWG_PUBLIC", "1");
  vi.stubEnv("GAME_SUBSCRIPTIONS", "all");
  const db = await createCleanDatabase();
  const prefix = "awg-launch:telegram:20261226";
  const recipients = ["100", "200", "300"];
  try {
    for (const id of recipients) await db.upsertUser({ telegramId: id, firstName: "Test" });
    const snapshot = () => db.prisma.gameEvent.findMany({
      where: { requestId: { startsWith: prefix + ":" } },
      select: { requestId: true, action: true }, orderBy: { requestId: "asc" },
    });
    const states: string[][] = [];
    const sendMessage = vi.fn<Api["sendMessage"]>(async (id, text) => {
      states.push((await snapshot()).map(row => row.action));
      return { message_id: states.length, date: Math.floor(Date.now() / 1000), text,
        chat: { id: Number(id), type: "private" as const, first_name: "Test" } };
    });
    const run = () => runAwgLaunch(db, "100", "--run", { sendMessage });
    expect(await run()).toMatchObject({ frozen: 3, queued: 0, sent: 3, unknown: 0, includesAdmin: true });
    expect(states).toEqual([
      ["unknown", "queued", "queued"],
      ["sent", "unknown", "queued"],
      ["sent", "sent", "unknown"],
    ]);

    await db.upsertUser({ telegramId: "400", firstName: "Joined later" });
    expect(await run()).toMatchObject({ audienceNow: 4, frozen: 3, queued: 0, sent: 3, unknown: 0 });
    expect(sendMessage.mock.calls.map(([id]) => id)).toEqual(recipients);
    expect(await snapshot()).toEqual(recipients.map(id => ({ requestId: prefix + ":" + id, action: "sent" })));
  } finally {
    try {
      await db.prisma.$transaction([
        db.prisma.gameEvent.deleteMany({ where: { requestId: { startsWith: prefix } } }),
        db.prisma.user.deleteMany({ where: { telegramId: { in: [...recipients, "400"] } } }),
      ]);
    } finally { await db.close(); }
  }
});
