import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createCleanDatabase } from "./database-fixture.js";
import { createBot } from "../src/bot.js";
import { loadConfig } from "../src/config.js";
import { adminOverview } from "../src/admin-overview.js";
import { migrationSnapshot, migrationView, recordDelivery } from "../src/migration-stats.js";
import type { AppDatabase } from "../src/database.js";
import type { TrafficService } from "../src/traffic-service.js";
import type { ServerManager } from "../src/server-manager.js";
import type { ConfigService } from "../src/config-service.js";

let db: AppDatabase;
let userId: number;
const traffic = { activeSessionsForServer: async (key: string) => ({
  sessions: (key === "old" ? ["legacy", "overlap", "legacy"] : ["fresh"]).map(clientName =>
    ({clientName, connectedAt: 1, uploadBytes: 0, downloadBytes: 0})), liveAvailable: true,
}) };
const game = {activity: async (next: boolean) => new Map(next ? [[userId, Date.now()]] : [])};
async function add(clientName: string, serverKey: string, active = true) {
  const now = new Date();
  const c = {id: randomUUID(), userId, displayName: clientName, clientName, serverKey,
    expiresAt: new Date(+now + (active ? 86400000 : -86400000)).toISOString(), status: "active" as const,
    isLegacy: false, revokedAt: null, hiddenAt: new Date(+now + 864000000).toISOString(),
    createdAt: now.toISOString(), updatedAt: now.toISOString()};
  await db.insertConfig(c);
  return c;
}
beforeEach(async () => {
  vi.stubEnv("VPN_REISSUE_SERVER_KEY","new");
  db = await createCleanDatabase();
  userId = (await db.upsertUser({telegramId:"123",firstName:"Player"})).id;
});
afterEach(async () => { vi.unstubAllEnvs(); await db.close(); });

it("distinguishes delivery, current traffic and history per generation, and old sessions during grace", async () => {
  await add("legacy","old");
  await add("expired","old",false);
  await add("elsewhere","other");
  const fresh = await add("fresh","new");
  await add("prior","new");
  const untested = await add("unknown","new");
  await recordDelivery(db, fresh);
  await recordDelivery(db, fresh);
  await recordDelivery(db, {...untested, clientName:"previous"});
  await db.prisma.pendingRevocation.create({data:{configId:fresh.id,serverKey:"old",clientName:"overlap",scheduledAt:new Date()}});
  await db.importTrafficEvents("new",[{clientName:"prior",eventId:"1",connectedAt:100,disconnectedAt:120,uploadBytes:23,downloadBytes:30}]);
  await db.setGameEnabled(userId,true);
  await db.prisma.gameMigration.createMany({data:[{slot:userId},{slot:0}]});
  const snapshot = await migrationSnapshot(db,traffic,game,"old","new");
  const summary = migrationView(snapshot,"ms").text;
  expect(summary).toContain("<b>OpenVPN</b>  ·  3 из 4");
  expect(summary).toContain("<b>75%</b>");
  expect(summary).toContain("Осталось перенести — 1 · пользователей 1");
  expect(summary).toContain("подтверждена — 1 из 3");
  expect(summary).toContain("Подключались — 2 из 3");
  expect(summary).toContain("Старая — 2   Новая — 1");
  expect(summary).toContain("<b>WireGuard</b>  ·  1 из 1");
  expect(migrationView(snapshot,"ms|check|0|" + userId).text).toContain("Старый до");
  expect(snapshot.people[0]?.files.find(f=>f.name==="unknown")?.delivered).toBe(false);
  expect(await db.prisma.notification.count()).toBe(2);
});

it("keeps migration history after retirement but only queries the current entry", async () => {
  vi.stubEnv("VPN_RETIRED_ENTRY_KEY","srv_1");
  await add("legacy","srv_1");
  const fresh = await add("fresh","new");
  await recordDelivery(db, fresh);
  await db.setGameEnabled(userId,true);
  const activeSessionsForServer = vi.fn(traffic.activeSessionsForServer);
  const activity = vi.fn(game.activity);
  const snapshot = await migrationSnapshot(db,{activeSessionsForServer},{activity},"srv_1","new");
  expect(activeSessionsForServer.mock.calls).toEqual([["new"]]);
  expect(activity.mock.calls).toEqual([[true]]);
  const view = migrationView(snapshot,"ms");
  expect(view.text).toContain("<b>OpenVPN</b>  ·  1 из 2");
  expect(view.text).toContain("Отправка подтверждена — 1 из 1");
  expect(view.text).toContain("Москва — 1");
  expect(view.text).not.toMatch(/Старая|на старой|⚠️/i);
  expect(JSON.stringify(view.keyboard)).not.toContain("ms|live|");
  expect(migrationView(snapshot,"ms|live|0").text).toBe(view.text);
  const detail = migrationView(snapshot,"ms|game|0|" + userId).text;
  expect(detail).toContain("ожидает выдачи");
  expect(detail).not.toContain("Последняя связь со старой");
  const overview = await adminOverview(db,Promise.resolve(snapshot));
  expect(overview.text).toContain("Москва   <b>1</b>");
  expect(overview.text).not.toContain("Старая");
  const offline = migrationView({...snapshot, newWG:null, newLive:null},"ms").text;
  expect(offline).toContain("Нет части данных об активных подключениях OpenVPN");
  expect(offline).toContain("Нет части данных о связи WireGuard");
});

it("keeps unavailable counters unknown and paginates without duplicating people", async () => {
  for (let n=1;n<=9;n++) {
    userId=(await db.upsertUser({telegramId:String(n),firstName:"Test"+n})).id;
    await add("client"+n,"old");
  }
  const offline = {activeSessionsForServer: async () => {throw new Error("offline")}};
  const snapshot = await migrationSnapshot(db,offline,undefined,"old","new");
  expect(migrationView(snapshot,"ms").text).toContain("Старая — нет данных");
  const keys=(page:number)=>migrationView(snapshot,"ms|old|"+page).keyboard.inline_keyboard.flat()
    .filter(b=>"callback_data" in b && /^ms\|old\|\d+\|/.test(b.callback_data));
  expect(keys(0)).toHaveLength(7);
  expect(keys(1)).toHaveLength(2);
});

it("allows only the admin's private chat and records only successful owner sends", async () => {
  const file=await add("fresh","new");
  const cfg=loadConfig({BOT_TOKEN:"test-token",ADMIN_TELEGRAM_ID:"100",DATABASE_URL:"postgresql://localhost/test",VPN_ENTRY_SERVER_KEY:"old"});
  const {bot}=createBot(cfg,db,{download:async()=>Buffer.from("fake")} as unknown as ConfigService,
    traffic as TrafficService,{} as ServerManager);
  bot.botInfo={id:999,is_bot:true,first_name:"bot",username:"test_bot",can_join_groups:false,can_read_all_group_messages:false,supports_inline_queries:false};
  const calls:string[]=[];
  let fail=true;
  bot.api.config.use(async (_prev, method, payload)=>{
    calls.push(method);
    if(method==="sendDocument" && fail) throw new Error("simulated failure");
    return {ok:true,result:true} as any;
  });
  const click=(id:number,data:string,group=false)=>bot.handleUpdate({update_id:1,callback_query:{id:"a",data,
    from:{id,first_name:"Tester",is_bot:false},chat_instance:"1",
    message:{message_id:1,date:1,chat:group?{id:-1,type:"group",title:"test"}:{id,type:"private"},text:"menu"}}});
  await click(123,"ms|game|0");
  await click(100,"refresh|ms",true);
  expect(calls).toEqual(["answerCallbackQuery","answerCallbackQuery"]);
  await click(100,"ms");
  expect(calls.at(-1)).toBe("editMessageText");
  await click(123,"dl|"+file.id);
  expect(await db.prisma.notification.count()).toBe(0);
  fail=false;
  await click(123,"dl|"+file.id);
  expect(await db.prisma.notification.count()).toBe(1);
});
