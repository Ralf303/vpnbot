import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot } from "grammy";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import type { AppDatabase } from "../src/database.js";
import { AwgPilot } from "../src/awg-pilot.js";
import { registerAwgPilot } from "../src/awg-menu.js";
import { registerGameMenu } from "../src/game-menu.js";
import { GameSubscriptionService } from "../src/game-subscription.js";
import { createCleanDatabase } from "./database-fixture.js";

const cfg = loadConfig({BOT_TOKEN:"test-token", ADMIN_TELEGRAM_ID:"100", DATABASE_URL:"postgresql://localhost/test"});
const file = Buffer.from("original-test-file".repeat(12));
const peer = "aa".repeat(32);
let dir: string, db: AppDatabase, owner: number, guest: number;
const open = () => AwgPilot.open(db, "100", dir, join(dir, "pulse"));
const control = vi.fn();
const mock = () => new GameSubscriptionService(db, {control,activity:vi.fn(async () => new Map())},cfg);
beforeEach(async () => {
  vi.stubEnv("AWG_OWNER_PILOT","1");
  vi.stubEnv("GAME_SUBSCRIPTIONS","pilot");
  control.mockClear();
  dir = await mkdtemp(join(tmpdir(),"pilot-"));
  db = await createCleanDatabase();
  owner = (await db.upsertUser({telegramId:"100",firstName:"Test"})).id;
  guest = (await db.upsertUser({telegramId:"200",firstName:"Other"})).id;
  const row = await db.prisma.gameProfile.create({data:{slot:0, userId:owner, displayName:"game-msk2",issued:true}});
  await db.prisma.gameProfile.create({data:{slot:3,userId:guest,displayName:"Other",issued:true}});
  await writeFile(join(dir,"binding.json"),JSON.stringify({
    telegramId: "100", userId:owner, slot:0, createdAt:row.createdAt, label:"Test-DE",
    file: createHash("sha256").update(file).digest("hex"),peer,
  }));
  await writeFile(join(dir,"profile.conf"),file);
});
afterEach(async () => {
  await db.close();
  await rm(dir,{recursive:true});
  vi.unstubAllEnvs();
});

function telegram() {
  const b = new Bot("test");
  b.botInfo = {id:1234,is_bot:true,first_name:"Test",username:"test"} as any;
  const svc = mock();
  registerAwgPilot(b,cfg,db,svc,open);
  registerGameMenu(b,svc,cfg);
  const calls: {method:string;payload:any}[] = [];
  let bad = false;
  b.api.config.use(async (_prev, method, payload) => {
    calls.push({method,payload});
    if (method === "sendDocument" && bad) return {ok:false,error_code:400,description:"failed"};
    return {ok:true,result:{message_id:89,chat:{id:100,type:"private"}}} as any;
  });
  const click = (data:string, id=100, chat=id) => b.handleUpdate({update_id:77,callback_query:{
    id:"q",chat_instance:"1",data,from:{id,is_bot:false,first_name:"Test"},
    message:{message_id:77,date:1,text:"test",chat:chat<0?{id:chat,type:"group",title:"Group"}:{id:chat,type:"private",first_name:"Test"}},
  }});
  return {click,calls,fail:(v:boolean)=>bad=v,
    docs:()=>calls.filter(c=>c.method==="sendDocument"),last:()=>calls.at(-1)?.payload};
}
describe("AWG owner-only transition",()=>{
  it("binds only on command, persists separately from the original profile and never provisions",async()=>{
    const rows = await db.prisma.gameProfile.findMany();
    const p = await open();
    await expect(p.deliver(false,vi.fn())).rejects.toThrow();
    await Promise.all([p.bind(),p.bind()]);
    expect(await db.prisma.gameEvent.count()).toBe(1);
    expect(await (await open()).state()).toMatchObject({name:"Test-DE",last:null,delivered:undefined});
    expect(await db.prisma.gameProfile.findMany()).toEqual(rows);
    expect(control).not.toHaveBeenCalled();
    await expect(AwgPilot.open(db,"200",dir)).rejects.toThrow();
    await db.prisma.gameProfile.update({where:{slot:0},data:{userId:guest}});
    await expect(p.deliver(false,vi.fn())).rejects.toThrow();
  });
  it("fails closed on file replacement even after binding",async()=>{
    const p = await open(); await p.bind();
    await writeFile(join(dir,"profile.conf"),Buffer.alloc(500));
    const send = vi.fn();
    await expect(p.deliver(true,send)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    expect(await db.prisma.gameEvent.count()).toBe(1);
  });
  it("distinguishes existing activity from confirmation and ignores stale or wrong peers",async()=>{
    const p = await open(); await p.bind();
    const now = Math.floor(Date.now()/1000);
    for(const [key,observedAt,expected] of [[peer,now-300,null],["bb".repeat(32),now,null],[peer,now,(now-30)*1000]] as const) {
      await writeFile(join(dir,"pulse"),JSON.stringify({peer:key,observedAt,handshakeAt:observedAt-30}));
      const state=await p.state();
      expect(state.last).toBe(expected);expect(state.confirmed).toBeUndefined();
    }
    await expect(p.remember("confirmed")).rejects.toThrow();
  });
  it("refuses overlapping deliveries, returns the exact bytes and keeps card downloads repeatable",async()=>{
    const p=await open(); await p.bind();
    const send=vi.fn(async (v:Buffer)=>{
      expect(v.equals(file)).toBe(true);
      expect(await (await open()).deliver(true,vi.fn())).toBe("busy");
    });
    expect(await p.deliver(true,send)).toBe("sent");
    expect(await (await open()).deliver(true,send)).toBe("duplicate");
    expect(await p.deliver(false,send)).toBe("sent");
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("delivers only after a click, preserves the invitation when opening help, retries failures and confirms",async()=>{
    const p=await open();await p.bind();
    const {calls,click,docs,last,fail}=telegram();
    expect(calls).toHaveLength(0);
    await click("awgp|stats");expect(last().text).toContain("ещё не отправлено");
    await click("awgp|preview");expect(last().text).toContain("переезжает");
    await click("awgp|guide");expect(calls.at(-1)?.method).toBe("sendMessage");
    expect(docs()).toHaveLength(0);
    fail(true);await click("awgp|claim");
    expect((await p.state()).claimed).toBeUndefined();
    expect(calls.filter(c=>c.method==="editMessageReplyMarkup")).toHaveLength(0);
    fail(false);await click("awgp|claim");
    expect(docs().at(-1)?.payload.document.filename).toBe("Test-DE.conf");
    expect(docs().at(-1)?.payload.chat_id).toBe(100);
    expect(calls.at(-1)?.method).toBe("editMessageReplyMarkup");
    expect(JSON.stringify(last())).not.toContain("awgp|claim");
    await click("awgp|claim");expect(docs()).toHaveLength(2);
    await click("awgp|file");expect(docs()).toHaveLength(3);
    await click("awgp|confirm");expect((await p.state()).confirmed).toBeInstanceOf(Date);
    await click("wg|list");expect(JSON.stringify(last())).not.toContain("awgp|claim");
    expect(control).not.toHaveBeenCalled();
  });
  it("leaves all other users on WG and rejects copied callbacks, groups, other private chats and old file buttons",async()=>{
    await (await open()).bind();vi.stubEnv("GAME_SUBSCRIPTIONS","all");
    const {calls,click,docs,last}=telegram();
    for(const data of ["awgp|stats","awgp|claim","awgp|file","awgp|preview","awgp|confirm"]) {
      await click(data,200);await click(data,100,-1);await click(data,100,200);
    }
    expect(calls).toHaveLength(0);
    await click("wg",200);expect(last().text).toContain("WireGuard");
    await click("wg|file|0",200);expect(last().text).not.toContain("Test-DE");
    for(const data of ["wg","wg|help|windows","wg|card|0","wg|file|0","wg|race|0","wgac|0"]) {
      await click(data);expect(last().text).toContain("AmneziaWG");
    }
    expect(docs()).toHaveLength(0);expect(control).not.toHaveBeenCalled();
    expect(await db.prisma.gameEvent.count()).toBe(1);
  });
  it("is invisible when the pilot overlay is absent",async()=>{
    vi.stubEnv("AWG_OWNER_PILOT","");
    const {click,last,calls}=telegram();
    await click("awgp|preview");expect(calls).toHaveLength(0);
    await click("wg");expect(last().text).toContain("WireGuard");
  });
});
