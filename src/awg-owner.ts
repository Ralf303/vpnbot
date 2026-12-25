import "dotenv/config";
import { Bot } from "grammy";
import { SocksProxyAgent } from "socks-proxy-agent";
import { loadConfig } from "./config.js";
import { AppDatabase } from "./database.js";
import { AwgPilot, pilotEnabled } from "./awg-pilot.js";
import { awgAnnouncement } from "./awg-view.js";

async function main() {
  const cmd = process.argv[2];
  if (!pilotEnabled() || process.argv.length !== 3 || !["pilot", "all"].includes(process.env.GAME_SUBSCRIPTIONS ?? "") ||
      !cmd || !["--bind", "--check", "--invite-owner"].includes(cmd)) throw Error("Invalid operation");
  const config = loadConfig();
  const db = new AppDatabase(config.databaseUrl);
  try {
    const pilot = await AwgPilot.open(db, config.adminTelegramId);
    if (cmd === "--bind") await pilot.bind();
    const s = await pilot.state();
    if (cmd === "--invite-owner") {
      if (s.invited || s.claimed) throw Error("Already invited");
      const bot = new Bot(config.botToken, config.telegramProxyUrl ? {
        client: {baseFetchConfig: {agent: new SocksProxyAgent(config.telegramProxyUrl), compress: true}},
      } : undefined);
      const view = awgAnnouncement();
      await bot.api.sendMessage(config.adminTelegramId, view.text, {parse_mode: "HTML", reply_markup: view.keyboard});
      await pilot.remember("invited");
    }
    const now = await pilot.state();
    console.log(JSON.stringify({profileVerified:true, lastHandshake:now.last, invited:!!now.invited,
      delivered:!!now.delivered, claimed:!!now.claimed, confirmed:!!now.confirmed}));
  } finally { await db.close(); }
}

main().catch(() => {
  console.error("Не удалось выполнить операцию пилота. Проверьте режим, привязку и состояние выдачи.");
  process.exitCode = 1;
});
