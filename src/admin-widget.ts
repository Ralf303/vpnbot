import type { Bot } from "grammy";
import { DateTime } from "luxon";
import type { AppDatabase } from "./database.js";
import { mailingStatus, type Snapshot } from "./migration-stats.js";
import { widgetHtml } from "./widget-html.js";

export async function widgetData(db: AppDatabase, snapshot: Promise<Snapshot>) {
  const today = DateTime.now().setZone("Europe/Moscow").startOf("day");
  const first = today.minus({ days: 6 }).toJSDate();
  const [s, stats, days] = await Promise.all([
    snapshot, db.stats(),
    db.prisma.$queryRaw<{day:string, bytes:bigint}[]>`
      SELECT to_char(disconnected_at AT TIME ZONE 'Europe/Moscow','YYYY-MM-DD') AS day,
             SUM(upload_bytes + download_bytes)::bigint AS bytes
      FROM traffic_events WHERE disconnected_at >= ${first}
      GROUP BY 1`,
  ]);
  const week = Array.from({length:7}, (_,i) => {
    const day = today.minus({days:6-i});
    const bytes = days.find(d=>d.day === day.toISODate())?.bytes ?? 0n;
    return [day.toFormat("dd"), Math.round(Number(bytes)/1e7)/100];
  });
  const files = s.people.flatMap(u=>u.files);
  const fresh = files.filter(f=>f.modern);
  const games = s.people.flatMap(u=>u.game ? [u.game] : []);
  const stamp = (d:Date|number) => DateTime.fromMillis(+d,{zone:"Europe/Moscow"}).toFormat("dd.MM HH:mm");
  const c = s.campaign;
  const data = JSON.stringify({
    time: stamp(s.at), users: stats.telegramUsers, active: stats.active, expired: stats.expired, week,
    total: files.length, moved: fresh.length, sent: fresh.filter(f=>f.delivered).length,
    used: fresh.filter(f=>f.connected).length, remaining: s.people.filter(u=>u.files.some(f=>!f.modern)).length,
    old: s.oldLive?.size ?? null, online: s.newLive?.size ?? null,
    game: games.length, wg: games.filter(g=>g.modern).length,
    mail: mailingStatus(s), until: c && !c.canceledAt && !c.finishedAt ? stamp(c.until) : "",
  });
  if (Buffer.byteLength(data)>1024) throw new Error("Слишком большой объём данных виджета");
  return data;
}

// Telegram Bot API widget methods are available through grammY's raw method proxy.
type WidgetApi = {
  sendWidget(payload: {chat_id:string,html:string,chat_data:string,allow_queries:true,protect_content:true,
    width:number,caption:string}): Promise<unknown>;
  answerWidgetQuery(payload:{widget_query_id:string,data:string}): Promise<unknown>;
  editMessageWidgetData(payload:{chat_id:string,message_id:number,chat_data:string}): Promise<unknown>;
};
type Query = {id:string, from:{id:number}, chat?:{type:string,id:number}, message_id?:number,
  data:string, type?:{type:string}};
export type Panel = "menu" | "search" | "ms" | "left";

export function registerWidget(bot: Bot, admin: string, load: ()=>Promise<string>,
  open: (tab:Panel)=>Promise<void>, clear: ()=>void) {
  // Register before the normal account upsert and pending text handlers.
  bot.use(async (ctx,next) => {
    const q = (ctx.update as {widget_query?: Query}).widget_query;
    const api = ctx.api.raw as unknown as WidgetApi;
    if (q) {
      if (q.chat?.type !== "private" || !q.message_id || String(q.from.id)!==admin ||
          q.chat.id!==q.from.id || (q.type && q.type.type!=="data")) return;
      if (q.data==="adm:refresh") {
        try {
          const data = await load();
          await api.answerWidgetQuery({widget_query_id:q.id,data});
          await api.editMessageWidgetData({chat_id:admin,message_id:q.message_id,chat_data:data}).catch(()=>{});
        } catch { console.warn("Не удалось обновить виджет"); }
      } else if (/^adm:(menu|search|ms|left)$/.test(q.data)) {
        await api.answerWidgetQuery({widget_query_id:q.id,data:"ok"});
        clear();
        await open(q.data.slice(4) as Panel);
      }
      return;
    }
    const text = ctx.message?.text;
    if (!text || !/^\/adm(?:@\w+)?(?:\s|$)/i.test(text)) return next();
    if (ctx.chat?.type!=="private" || String(ctx.from?.id)!==admin || ctx.chat.id!==ctx.from?.id) return;
    clear();
    try {
      await api.sendWidget({chat_id:admin,html:widgetHtml,chat_data:await load(),allow_queries:true,
        width:370,protect_content:true,caption:"Cloak VPN · Панель управления"});
    } catch (e) {
      console.warn("Панель Telegram недоступна", (e as {error_code?:number})?.error_code);
      await open("menu");
    }
  });
}
