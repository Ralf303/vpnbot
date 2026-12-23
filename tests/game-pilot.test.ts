import { afterEach, expect, it, vi } from "vitest";
import { createBot } from "../src/bot.js";
import { loadConfig } from "../src/config.js";
import { GameSubscriptionService } from "../src/game-subscription.js";

afterEach(()=>vi.unstubAllEnvs());

function harness() {
  const config = loadConfig({BOT_TOKEN:"test-token",ADMIN_TELEGRAM_ID:"100",DATABASE_URL:"postgresql://test/test"});
  const user = (id:string)=>({id:+id, telegramId:id, firstName:"Player",gameEnabled:id==="200"});
  const db = {
    upsertUser:vi.fn(),getUserByTelegramId:async(id:string)=>user(id),getUserById:async(id:number)=>user(String(id)),
    listConfigsForUserAdmin:async()=>[],stats:async()=>({active:0,expired:0,telegramUsers:3,linkedVkUsers:0}),
  };
  const server = {ready:true,enable:vi.fn(),disable:vi.fn(),download:vi.fn()};
  const service = new GameSubscriptionService(db as any,server as any,config);
  const download=vi.spyOn(service,"downloadDefault").mockResolvedValue(Buffer.from("test"));
  vi.spyOn(service,"list").mockResolvedValue([]);
  const {bot} = createBot(config,db as any,{} as any,{connectionStates:async()=>new Map()} as any,{} as any,
    undefined,undefined,server as any,service);
  bot.botInfo={id:999,first_name:"bot",username:"testbot",is_bot:true} as any;
  const calls:{method:string,payload:any}[]=[];
  bot.api.config.use(async(_next,method,payload)=>{
    calls.push({method,payload});
    return {ok:true,result:true} as any;
  });
  let seq=0;
  async function press(id:number,text:string) {
    calls.length=0;
    const from={id,is_bot:false,first_name:"Client"};
    const message={date:1,message_id:++seq,from,chat:{id,type:"private" as const,first_name:"Client"},text};
    if (text.startsWith("/")) await bot.handleUpdate({update_id:seq,message:{...message,
      entities:[{offset:0,length:text.length,type:"bot_command"}]}});
    else await bot.handleUpdate({update_id:seq,callback_query:{data:text,chat_instance:"1",id:String(seq),from,message}});
    return calls.flatMap(c=>c.payload.reply_markup?.inline_keyboard?.flat().map((b:any)=>b.callback_data)??[]);
  }
  return {press,server,calls,download};
}

it("keeps the subscription pilot private, handles old buttons and never toggles a peer on stale admin callbacks",async()=>{
  vi.stubEnv("GAME_SUBSCRIPTIONS","pilot");
  const {press,server,calls,download}=harness();
  expect(await press(100,"/start")).toContain("wg");
  expect(await press(100,"wg")).toContain("wg|list");
  expect(await press(100,"/adm")).toContain("wgstats");
  expect(await press(100,"au|200")).toContain("wga|200");
  expect(await press(100,"wga|200")).toContain("wgax|new|200");
  await press(100,"aug|200");
  expect(server.enable).not.toHaveBeenCalled();
  expect(server.disable).not.toHaveBeenCalled();
  await press(200,"/adm");
  expect(calls).toHaveLength(0);
  expect(await press(200,"/start")).toContain("ug");
  expect(await press(300,"/start")).not.toContain("wg");
  await press(300,"wg|list");
  expect(calls.map(c=>c.method)).toEqual(["answerCallbackQuery"]);
  await press(200,"ug");
  expect(download).toHaveBeenCalledWith("200");
  expect(server.download).not.toHaveBeenCalled();
  expect(calls.map(c=>c.method)).toContain("sendDocument");
  vi.stubEnv("GAME_SUBSCRIPTIONS","all");
  expect(await press(300,"/start")).toContain("wg");
  expect(await press(300,"m")).toContain("wg");
  expect(await press(300,"wg|list")).toContain("wg");
  expect(calls.at(-1)?.payload.text).not.toContain("Для подключения напиши мне по кнопке ниже");
  expect(calls.at(-1)?.payload.reply_markup.inline_keyboard[0][0].url).toBeTruthy();
});
