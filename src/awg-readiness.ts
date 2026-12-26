import assert from "node:assert/strict";
import { awgHome, awgInfo, awgGuide } from "./awg-view.js";
import { createBot } from "./bot.js";
import type { AppConfig } from "./config.js";
import { ConfigService } from "./config-service.js";
import type { AppDatabase } from "./database.js";
import { GameProfileService } from "./game-profile-service.js";
import { GameSubscriptionService } from "./game-subscription.js";
import { OpenVpnGateway } from "./openvpn.js";
import { ServerManager } from "./server-manager.js";
import { TrafficService } from "./traffic-service.js";

type Screen = {
  chat_id: number; text: string;
  reply_markup: { inline_keyboard: { text: string; callback_data?: string; url?: string }[][] };
};

// Execute the actual middleware in an isolated Bot. No Telegram requests, user
// updates, file callbacks or background jobs are allowed in this preflight.
export async function verifyLaunch(database: AppDatabase, config: AppConfig, ids: string[], callback: string) {
  assert.equal(callback, "wg");
  const db: AppDatabase = Object.create(database);
  db.upsertUser = async ({telegramId}) => {
    const user = await database.getUserByTelegramId(telegramId);
    assert(user);
    return user;
  };
  const safe = { ...config, botToken: "12345:local_check", telegramProxyUrl: undefined };
  const vpn = new OpenVpnGateway({}, key => key);
  const manager = new ServerManager(db, vpn, safe);
  const profiles = new GameProfileService(safe, manager, db);
  const service = new GameSubscriptionService(db, profiles, safe);
  const inventory = await service.inventory();
  const activity = await service.activity();
  service.activity = async () => activity;
  const {bot} = createBot(safe, db, new ConfigService(db, vpn, manager, safe.vpnProfile),
    new TrafficService(db, vpn, manager), manager, undefined, undefined, profiles, service);
  bot.botInfo = {id:12345, is_bot:true, first_name:"Local", username:"local_check"} as typeof bot.botInfo;
  const screens: Screen[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method !== "answerCallbackQuery") {
      assert(method === "editMessageText" || method === "sendMessage");
      screens.push(payload as Screen);
    }
    return {ok:true, result:true as never};
  });
  let sequence = 0, withProfiles = 0, checkedCards = 0;
  for (const id of ids) {
    const from = {id:Number(id), is_bot:false, first_name:"Local"};
    const chat = {id:from.id, type:"private" as const, first_name:from.first_name};
    async function open(data?: string) {
      const message = {message_id:++sequence, date:1, chat, from, text:"/start"};
      await bot.handleUpdate(data
        ? {update_id:sequence, callback_query:{from, id:String(sequence), chat_instance:"1", data, message}}
        : {update_id:sequence, message:{...message, entities:[{type:"bot_command", offset:0, length:6}]}});
      assert.equal(screens.length, 1);
      const screen = screens.pop()!;
      assert.equal(screen.chat_id, from.id);
      return {text:screen.text, keys:screen.reply_markup.inline_keyboard.flat()};
    }
    assert((await open()).keys.some(k => k.callback_data === callback));
    for (const [data, expected] of [[callback, awgHome()], ["wg|help", awgGuide(config.contactUrl)],
      ["wg|info", awgInfo()]] as const) {
      const screen = await open(data);
      assert.equal(screen.text, expected.text);
      assert.deepEqual(screen.keys, expected.keyboard.inline_keyboard.flat());
    }
    const list = await open("wg|list");
    const rows = (await service.listFor(id)).filter(r => r.status !== "revoked");
    const visible = list.keys.filter(k => k.callback_data?.startsWith("wg|card|"));
    assert(list.keys.some(k => k.url === config.contactUrl));
    assert.equal(visible.length, id === config.adminTelegramId ? rows.length : Math.min(rows.length, 8));
    for (const key of visible) {
      const row = rows.find(r => key.callback_data === "wg|card|" + r.slot);
      assert(row);
      const card = await open(key.callback_data);
      assert(card.text.includes("AmneziaWG"));
      if (row.status === "active" && !row.syncAction && (!row.expiresAt || +row.expiresAt > Date.now())) {
        const file = row.slot === 0 ? "awgp|file" : "wg|file|" + row.slot;
        assert(card.keys.some(k => k.callback_data === file));
      }
      checkedCards++;
    }
    if (rows.length) withProfiles++;
  }
  return {checkedMenus:ids.length, checkedCards, withProfiles, withoutProfiles:ids.length - withProfiles,
    capacity:inventory.capacity, publicPeers:inventory.profiles.length};
}
