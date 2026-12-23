import { InlineKeyboard } from "grammy";
import { DateTime } from "luxon";
import type { AppDatabase } from "./database.js";
import { mailingStatus, type Snapshot } from "./migration-stats.js";

export async function adminOverview(db: AppDatabase, snapshot: Promise<Snapshot>) {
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
    return Number(bytes) / 1e9;
  });
  const files = s.people.flatMap(u=>u.files);
  const fresh = files.filter(f=>f.modern);
  const peak = Math.max(...week, 0.001);
  const chart = week.map(n => n ? "▁▂▃▄▅▆▇█"[Math.round(n / peak * 7)] : "·").join(" ");
  const gb = (n: number) => n.toFixed(1).replace(".", ",") + " ГБ";
  const remaining = s.people.filter(u => u.files.some(f => !f.modern)).length;
  const time = DateTime.fromMillis(s.at, {zone:"Europe/Moscow"}).toFormat("dd.MM HH:mm");
  const text = [
    "📊 <b>Обзор</b>   ·   <i>" + time + " МСК</i>",
    "",
    "Пользователи Telegram   <b>" + stats.telegramUsers + "</b>",
    "Активные конфиги   <b>" + stats.active + "</b>   ·   Истекли   <b>" + stats.expired + "</b>",
    "",
    "<b>Онлайн сейчас</b>",
    s.retired ? "Москва   <b>" + (s.newLive?.size ?? "—") + "</b>" :
      "Новая Москва   <b>" + (s.newLive?.size ?? "—") + "</b>   ·   Старая   <b>" + (s.oldLive?.size ?? "—") + "</b>",
    "",
    "<blockquote><b>Трафик за 7 дней</b>   ·   " + gb(week.reduce((a,b) => a+b, 0)),
    "<code>" + chart + "</code>   ·   Сегодня " + gb(week[6]!),
    "<i>По завершённым сессиям</i></blockquote>",
    "",
    "🚚 <b>Переезд OpenVPN</b>   ·   " + fresh.length + " из " + files.length,
    "Отправлено файлов   <b>" + fresh.filter(f=>f.delivered).length + "</b>   ·   Входили   <b>" + fresh.filter(f=>f.connected).length + "</b>",
    "📨 " + mailingStatus(s),
  ].join("\n");
  const keyboard = new InlineKeyboard()
    .text("🚚 Переезд", "ms").primary().text("Остались · " + remaining, "ms|old|0").row()
    .text("🔎 Найти клиента", "as").text("🛠 Управление", "a").row()
    .text("🔄 Обновить", "adm");
  return {text,keyboard};
}
