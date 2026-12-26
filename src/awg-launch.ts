import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Bot, GrammyError, type Api } from "grammy";
import { SocksProxyAgent } from "socks-proxy-agent";
import type { AppDatabase } from "./database.js";

// An explicit, one-off launch. No registration in the bot, jobs or other campaigns.
const due = Date.parse("2026-12-26T08:00:00Z");
const root = "awg-launch:telegram:20261226";
const prefix = root + ":";
const pending = ["queued", "retry1", "retry2", "retry3"];
export const text = [
  "🎮 <b>Игровой VPN</b>",
  "В боте появился новый вид конфигураций на базе <b>AmneziaWG</b>.",
  "Игровой VPN подойдёт тем, кому важны низкая задержка, высокая скорость и стабильное соединение в онлайн-играх и при использовании зарубежных сервисов.",
  "💳 Стоимость — <b>100 ₽ в месяц</b>.",
  "Подробнее об игровом VPN и его подключении можно узнать в соответствующем разделе бота.",
].join("\n\n");
export const button = { text: "🎮 Посмотреть игровой VPN", callback_data: "wg" };
type Db = Pick<AppDatabase, "prisma" | "listBroadcastTargets">;
type Mode = "--run" | "--check";
type Outcome = { action: string; retryAt?: Date };
const enabled = () => process.env.AWG_PUBLIC === "1" && process.env.GAME_SUBSCRIPTIONS === "all";
const validId = (id: string) => /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id));

async function audience(db: Db, admin: string) {
  const rows = await db.listBroadcastTargets("telegram", admin);
  const ids = new Set([admin]);
  for (const { id } of rows) {
    if (!validId(id)) throw Error("Invalid Telegram audience");
    ids.add(id);
  }
  return [...ids];
}

async function report(db: Db, admin: string, mode: Mode) {
  const recipients = await audience(db, admin);
  const events = await db.prisma.gameEvent.findMany({
    where: { requestId: { startsWith: prefix } }, select: { requestId: true, action: true },
  });
  const count = (action: string) => events.filter(e => e.action === action).length;
  return {
    mode, enabled: enabled(), scheduledUtc: new Date(due).toISOString(), due: Date.now() >= due,
    channel: "telegram", button, audienceNow: recipients.length, frozen: events.length,
    includesAdmin: events.length ? events.some(e => e.requestId === prefix + admin) : recipients.includes(admin),
    queued: events.filter(e => pending.includes(e.action)).length, sent: count("sent"),
    unavailable: count("unavailable"), failed: count("failed"), unknown: count("unknown"),
  };
}

// Freeze the audience once. Claim a single recipient before any network call. The
// provisional result stays unknown if the process dies, so it is never retried.
async function claim(db: Db, admin: string) {
  return db.prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(75126, 0)`;
    const now = Date.now();
    if (!enabled() || now < due) throw Error("Launch disabled or early");
    const header = await tx.gameEvent.findUnique({ where: { requestId: root } });
    if (!header) {
      const ids = await audience(db, admin);
      await tx.gameEvent.create({ data: { requestId: root, action: "awg-launch" } });
      await tx.gameEvent.createMany({
        data: ids.map(id => ({ requestId: prefix + id, action: "queued" })),
      });
    } else if (header.afterAt && +header.afterAt > now) {
      return { wait: +header.afterAt - now };
    }
    const row = await tx.gameEvent.findFirst({
      where: { requestId: { startsWith: prefix }, action: { in: pending } },
      orderBy: { requestId: "asc" }, select: { requestId: true, action: true },
    });
    if (!row) return null;
    const id = row.requestId.slice(prefix.length);
    if (!validId(id)) throw Error("Invalid stored recipient");
    // Serialize concurrent workers across a send, including an upcoming 429.
    const lease = new Date(now + 120_000);
    await tx.gameEvent.update({ where: { requestId: root }, data: { afterAt: lease } });
    await tx.gameEvent.update({
      where: { requestId: row.requestId }, data: { action: "unknown", beforeAt: new Date(now) },
    });
    return { id, lease, requestId: row.requestId, attempt: pending.indexOf(row.action) };
  }, { timeout: 15_000 });
}

async function deliver(api: Pick<Api, "sendMessage">, id: string, attempt: number): Promise<Outcome> {
  try {
    await api.sendMessage(id, text, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[button]] } });
    return { action: "sent" };
  } catch (error) {
    if (!(error instanceof GrammyError)) return { action: "unknown" };
    const code = error.error_code;
    if (code === 429) {
      const delay = error.parameters.retry_after;
      const seconds = typeof delay === "number" && Number.isSafeInteger(delay) && delay >= 0 ? delay : 60;
      return { action: pending[attempt + 1] ?? "failed", retryAt: new Date(Date.now() + seconds * 1000 + 250) };
    }
    if (code === 403) return { action: "unavailable" };
    return { action: code >= 400 && code < 500 ? "failed" : "unknown" };
  }
}

export async function runAwgLaunch(db: Db, admin: string, mode: Mode, api?: Pick<Api, "sendMessage">) {
  if (!validId(admin)) throw Error("Invalid Telegram admin");
  if (mode === "--check") return report(db, admin, mode);
  if (mode !== "--run" || !api || !enabled() || Date.now() < due) throw Error("Launch disabled or early");
  for (;;) {
    const next = await claim(db, admin);
    if (!next) return report(db, admin, mode);
    if ("wait" in next) {
      await sleep(Math.min(next.wait, 60_000));
      continue;
    }
    const result = await deliver(api, next.id, next.attempt);
    await db.prisma.$transaction(async tx => {
      await tx.gameEvent.update({
        where: { requestId: next.requestId, action: "unknown" },
        data: { action: result.action, afterAt: new Date() },
      });
      // Keep the 429 cooldown for the whole queue, including after a crash.
      await tx.gameEvent.updateMany({
        where: { requestId: root, afterAt: next.lease },
        data: { afterAt: result.retryAt ?? null },
      });
    });
    await sleep(125);
  }
}

async function main() {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || (mode !== "--run" && mode !== "--check")) throw Error("Invalid command");
  const { loadConfig } = await import("./config.js");
  const { AppDatabase } = await import("./database.js");
  const config = loadConfig();
  const db = new AppDatabase(config.databaseUrl);
  try {
    if (!enabled() || (mode === "--run" && Date.now() < due)) throw Error("Launch disabled or early");
    const { verifyLaunch } = await import("./awg-readiness.js");
    const audit = await verifyLaunch(db, config, await audience(db, config.adminTelegramId), button.callback_data);
    console.log(JSON.stringify(audit));
    const api = mode === "--run" ? new Bot(config.botToken, config.telegramProxyUrl ? {
      client: { baseFetchConfig: { agent: new SocksProxyAgent(config.telegramProxyUrl), compress: true } },
    } : undefined).api : undefined;
    console.log(JSON.stringify(await runAwgLaunch(db, config.adminTelegramId, mode, api)));
  } finally { await db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Не удалось завершить запуск объявления AmneziaWG. Проверьте режим, время и доступ к БД.");
    process.exitCode = 1;
  });
}
