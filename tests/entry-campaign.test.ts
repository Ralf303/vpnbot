import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { deflateSync } from "node:zlib";
import { createCleanDatabase } from "./database-fixture.js";
import { createBot } from "../src/bot.js";
import { ConfigService } from "../src/config-service.js";
import { loadConfig } from "../src/config.js";
import { EntryCampaignJob, scheduleEntry, cancelEntry } from "../src/entry-campaign.js";
import { widgetHtml } from "../src/widget-html.js";

const cfg = loadConfig({BOT_TOKEN:"test-token",ADMIN_TELEGRAM_ID:"999",VPN_ENTRY_SERVER_KEY:"old",DATABASE_URL:"postgresql://localhost/test"});
const send = new Date("2026-12-14T09:00:00Z");
const cutoff = new Date("2026-12-17T19:00:00Z");
const contacts = new Map<number,any>();
let db: Awaited<ReturnType<typeof createCleanDatabase>>;
let service:ConfigService;
let bot:ReturnType<typeof createBot>["bot"];
const calls:{method:string,payload:any}[] = [];
const job = () => new EntryCampaignJob(db,bot,cfg,service);
const actor = (id:number) => ({id, first_name:"User", is_bot:false});
const click = (id:number,data:string,message_id=88)=>bot.handleUpdate({update_id:1,callback_query:{id:"a",data,
  from:actor(id),chat_instance:"1",message:{message_id,date:1,chat:{id,type:"private"},text:"menu"}}});
const command = (id:number,group=false)=>bot.handleUpdate({update_id:1,message:{date:1,message_id:7,
  from:actor(id),text:"/adm",chat:group?{id:-1,type:"group",title:"test"}:{id,type:"private"}}});
const widget = (id:number,data:string,group=false) => bot.handleUpdate({update_id:7,widget_query:{
  id:"test",from:actor(id),message_id:7,chat:{id,type:group?"group":"private"},data}} as any);
beforeEach(async()=>{
  vi.useFakeTimers({toFake:["Date"]});
  vi.setSystemTime(+send-1000);
  db=await createCleanDatabase();
  const file=Buffer.from("client\ndev tun\nremote vpn.test 1194\n");
  service=new ConfigService(db,{listClients:async()=>[],createClient:async()=>file,
    ensureMigrationClient:async()=>file,downloadClient:async()=>file} as any,
    {usableTargets:async()=>[{key:"old"}],resolveTarget:async(key:string)=>({key})} as any);
  const traffic={activeSessionsForServer:async()=>({sessions:[],liveAvailable:true})};
  bot=createBot(cfg,db,service,traffic as never,{} as never).bot;
  bot.botInfo={id:999,is_bot:true,first_name:"bot",username:"test_bot",can_join_groups:false,can_read_all_group_messages:false,supports_inline_queries:false};
  calls.length=0;contacts.clear();
  bot.api.config.use(async (_prev,method,payload:any)=>{
    calls.push({method,payload});
    if (method==="sendMessage" && payload.text.includes("OpenVPN")) contacts.set(Number(payload.chat_id),payload);
    return {ok:true,result:{message_id:88}} as any;
  });
});
afterEach(async()=>{vi.useRealTimers();vi.unstubAllEnvs();await db.close()});

it("starts exactly once at noon, keeps each person's files private and also handles non-clickers",async()=>{
  const a=await db.upsertUser({telegramId:"123",firstName:"A"});
  const b=await db.upsertUser({telegramId:"456",firstName:"B"});
  await db.setGameEnabled(a.id,true);
  const x=await service.issue(a,"2099-01-01T00:00:00Z");
  const y=await service.issue(a,"2099-01-01T00:00:00Z");
  const z=await service.issue(b,"2099-01-01T00:00:00Z");
  vi.stubEnv("VPN_REISSUE_SERVER_KEY","new");
  await service.issue(await db.upsertUser({telegramId:"789",firstName:"C"}),"2099-01-01T00:00:00Z");
  await scheduleEntry(db,cfg,send,cutoff);
  await job().run();
  expect(calls).toHaveLength(0);
  vi.setSystemTime(send);
  await Promise.all([job().run(),job().run()]);
  await job().run();
  expect(contacts.size).toBe(2);
  expect(calls.filter(c=>c.method==="sendMessage")).toHaveLength(3);
  expect(contacts.get(123).text).toContain("WireGuard");
  expect(contacts.get(456).text).not.toContain("WireGuard");
  expect(contacts.get(123).text).toContain("17 декабря в 22:00 МСК");
  expect((await cancelEntry(db)).count).toBe(0);
  const token=contacts.get(123).reply_markup.inline_keyboard[0][0].callback_data;
  await click(456,token);
  await click(123,token,77);
  expect(await db.prisma.pendingRevocation.count()).toBe(0);
  expect((await service.stageEntry(x)).revokeAt).toEqual(cutoff);
  await click(123,token);
  await vi.waitFor(()=>expect(calls.some(c=>c.method==="editMessageReplyMarkup")).toBe(true));
  expect(calls.filter(c=>c.method==="sendDocument").map(c=>c.payload.chat_id)).toEqual([123,123]);
  expect((await db.getConfig(y.id))?.serverKey).toBe("new");
  expect((await db.getConfig(z.id))?.serverKey).toBe("old");
  expect(await db.listDuePendingRevocations(new Date(+cutoff-1))).toHaveLength(0);
  vi.setSystemTime(cutoff);
  await job().run();
  expect((await db.getConfig(z.id))?.serverKey).toBe("new");
  expect(await db.listDuePendingRevocations(cutoff)).toHaveLength(3);
  await db.prisma.pendingRevocation.deleteMany();
  await job().run();
  expect((await db.prisma.entryCampaign.findFirst())?.finishedAt).toEqual(cutoff);
});
it("can cancel before the scheduled start",async()=>{
  vi.stubEnv("VPN_REISSUE_SERVER_KEY","new");
  await scheduleEntry(db,cfg,send,cutoff);
  await click(123,"campaign_stop");
  expect((await db.prisma.entryCampaign.findFirst())?.canceledAt).toBeNull();
  await click(999,"campaign_stop");
  vi.setSystemTime(send);
  await job().run();
  expect((await db.prisma.entryCampaign.findFirst())?.startedAt).toBeNull();
});
it("retries explicit throttling after restart, but never repeats accepted or uncertain sends",async()=>{
  for(const telegramId of ["101","102","103","104"]) {
    const user = await db.upsertUser({telegramId,firstName:"Test"});
    await service.issue(user,"2099-01-01T00:00:00Z");
  }
  vi.stubEnv("VPN_REISSUE_SERVER_KEY","new");
  await scheduleEntry(db,cfg,send,cutoff);
  let throttled = true;
  const attempts:string[] = [];
  bot.api.config.use(async (prev,method,payload:any,signal)=>{
    attempts.push(payload.chat_id);
    if (payload.chat_id==="102" && throttled) {
      throttled=false;
      return {ok:false,error_code:429,parameters:{retry_after:20},description:"slow down"};
    }
    if (payload.chat_id==="103") throw new Error("ambiguous response");
    if (payload.chat_id==="104") return {ok:false,error_code:403,description:"blocked"};
    return prev(method,payload,signal);
  });
  vi.setSystemTime(send);
  await job().run();
  vi.setSystemTime(+send+19000);
  await job().run();
  expect(attempts).toEqual(["101","102"]);
  vi.setSystemTime(+send+20000);
  await job().run();await job().run();
  expect(attempts).toEqual(["101","102","102","103","104","999"]);
  const rows=await db.prisma.entryInvite.findMany({orderBy:{userId:"asc"}});
  expect(rows.map(r=>r.state)).toEqual(["sent","sent","unknown","failed"]);
});
it("ignores non-admin /adm silently and validates every widget request",async()=>{
  vi.stubEnv("VPN_REISSUE_SERVER_KEY","new");
  await command(123);await command(999,true);await widget(123,"adm:menu");await widget(999,"adm:menu",true);
  expect(calls).toHaveLength(0);
  expect(await db.prisma.user.count()).toBe(0);
  await command(999);
  expect(calls[0]?.method).toBe("sendWidget");
  const p=calls[0]!.payload;
  expect(p.chat_id).toBe("999");expect(p.protect_content).toBe(true);
  expect(Buffer.byteLength(widgetHtml)).toBeLessThan(32769);
  expect(deflateSync(widgetHtml,{level:9}).length).toBeLessThan(4097);
  expect(JSON.parse(p.chat_data).week).toHaveLength(7);
  await widget(999,"adm:refresh");
  expect(calls.at(-1)?.method).toBe("editMessageWidgetData");
  await widget(999,"adm:menu");
  expect(calls.at(-1)?.payload.text).toContain("Админ-панель");
  await widget(999,"adm:ms");
  expect(calls.at(-1)?.payload.parse_mode).toBe("HTML");
});
