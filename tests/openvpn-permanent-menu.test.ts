import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createBot } from "../src/bot.js";
import { loadConfig } from "../src/config.js";
import { dateAfterDays, expiryFromDate } from "../src/time.js";

function harness(initial: string | null = "2099-01-30T20:59:59.999Z") {
  const cfg = loadConfig({BOT_TOKEN:"test-token", ADMIN_TELEGRAM_ID:"100", DATABASE_URL:"postgresql://test/test"});
  const user = {id: 2, telegramId:"200", firstName:"Player", gameEnabled:false};
  const legacy = {id: 3, clientName:"oldclient", assignedConfigId:null};
  const row = {id:randomUUID(), serverKey:"new", clientName:"client", userId:2, displayName:"Home",
    expiresAt:initial, updatedAt:"2026-01-01", status:"active"};
  const db = {
    upsertUser:vi.fn(), getUserById:async()=>user, getUserByTelegramId:async()=>user,
    getConfig:async()=>({...row}), getLegacyClient:async()=>legacy, getVkNotificationPeer:async()=>200,
  };
  const service = {
    issue:vi.fn(async (_user,expiresAt)=>({...row,expiresAt})),
    bindLegacy:vi.fn(async (_user,_legacy,expiresAt)=>({...row,expiresAt})),
    changeExpiry:vi.fn(async (_config,expiresAt)=>Object.assign(row,{expiresAt})),
    download:async()=>Buffer.from("fake"),
  };
  const traffic = {forConfig:async()=>({activeConnections:1, liveAvailable:true, uploadBytes:0, downloadBytes:0,totalBytes:0})};
  const vk = {sendMessage:vi.fn(async()=>{})};
  const {bot}=createBot(cfg,db as any,service as any,traffic as any,{serverName:async()=>"Москва"} as any,vk as any);
  bot.botInfo={id:999,first_name:"bot",username:"testbot",is_bot:true} as any;
  const calls:{method:string,payload:any}[]=[];
  bot.api.config.use(async(_next,method,payload)=>{
    calls.push({method,payload});
    return {ok:true,result:true} as any;
  });
  let seq=0;
  async function press(data:string, id=100, group=false) {
    calls.length=0;
    const from={id,is_bot:false,first_name:"Client"};
    const chat=group?{id:-1,type:"group" as const,title:"Test"}:{id,type:"private" as const,first_name:"Client"};
    const message={date:1,message_id:++seq,from,chat,text:data};
    if (/^\d{4}-/.test(data)) await bot.handleUpdate({update_id:seq,message});
    else await bot.handleUpdate({update_id:seq,callback_query:{data,chat_instance:"1",id:String(seq),from,message}});
  }
  const buttons=()=>calls.at(-1)?.payload.reply_markup?.inline_keyboard.flat()??[];
  function button(label:string) {
    const data=buttons().find((b:any)=>b.text.includes(label))?.callback_data;
    expect(data).toBeTruthy();
    return data as string;
  }
  const text=()=>calls.map(c=>c.payload.text??c.payload.caption).join("\n");
  return {press,button,buttons,text,service,row,vk,legacy,user};
}

it.each(["issue","bind","change"])("permanent OpenVPN %s needs the private admin's one-time confirmation",async action=>{
  const h=harness();
  await h.press(action==="issue"?"ai|2":action==="bind"?"abl|2|3":"ae|"+h.row.id);
  const permanent=h.button("♾ Бессрочно");
  await h.press(permanent);
  const confirm=h.button("Подтвердить");
  const method=action==="issue"?h.service.issue:action==="bind"?h.service.bindLegacy:h.service.changeExpiry;
  await h.press(confirm,200);
  await h.press(confirm,100,true);
  expect(method).not.toHaveBeenCalled();
  await h.press(confirm);
  expect(method.mock.calls[0]?.at(-1)).toBeNull();
  expect(h.text()).toContain("действует бессрочно");
  expect(h.text()).not.toContain("до бессрочно");
  if (action==="change") expect(h.vk.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({message:expect.stringContaining("действует бессрочно")}));
  await h.press(confirm);
  expect(method).toHaveBeenCalledTimes(1);
  expect(h.text()).toContain("устарела");
});

it("returns to a period or exact date from permanent and rejects legacy and superseded buttons", async()=>{
  const h=harness(null);
  const edit="ae|"+h.row.id;
  await h.press(edit);
  expect(h.buttons().some((b:any)=>b.text.includes("♾"))).toBe(false);
  const first=h.button("+30");
  await h.press(edit);
  const next=h.button("+30");
  await h.press(first);
  await h.press("dt|e|"+h.row.id+"|30");
  await h.press("dc|e|"+h.row.id);
  expect(h.service.changeExpiry).not.toHaveBeenCalled();
  await h.press(next);
  expect(h.row.expiresAt).toBe(expiryFromDate(dateAfterDays(30,"Europe/Moscow"),"Europe/Moscow"));
  h.row.expiresAt=null;
  await h.press(edit);
  await h.press(h.button("Указать дату"));
  await h.press("2099-04-30");
  expect(h.row.expiresAt).toBe(expiryFromDate("2099-04-30","Europe/Moscow"));
});

it("rejects changed profiles and displays perpetual access on both cards and the file",async()=>{
  const h=harness();
  await h.press("ae|"+h.row.id);
  await h.press(h.button("♾ Бессрочно"));
  h.row.expiresAt=null;
  await h.press(h.button("Подтвердить"));
  expect(h.service.changeExpiry).not.toHaveBeenCalled();
  for (const action of ["ac","uc","dl"]) {
    await h.press(action+"|"+h.row.id,action==="ac"?100:200);
    expect(h.text()).toContain("Действует бессрочно");
  }
});
