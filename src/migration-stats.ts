import { InlineKeyboard } from "grammy";
import { DateTime } from "luxon";
import { campaignId } from "./entry-migration.js";
import type { AppDatabase } from "./database.js";
import type { VpnConfigRecord } from "./domain.js";
import type { GameProfileService } from "./game-profile-service.js";
import type { TrafficService } from "./traffic-service.js";

type FileRef = Pick<VpnConfigRecord, "id" | "serverKey" | "clientName">;
const receipt = (c: FileRef) => "entry-file/" + c.serverKey + "/" + c.clientName;

// Only called after a messenger accepts the actual owner's document. A later
// rotation has a different client name and cannot inherit an old receipt.
export async function recordDelivery(db: AppDatabase, c: FileRef) {
  if (c.serverKey !== process.env.VPN_REISSUE_SERVER_KEY) return;
  try {
    await db.markNotificationsSent([{configId: c.id, kind: receipt(c)}],
      DateTime.now().setZone("Europe/Moscow").toISODate()!);
  } catch {
    console.warn("Не удалось записать отправку файла", c.id);
  }
}

async function live<T>(read: () => Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read(), new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), 8500);
    })]);
  } catch { return null; }
  finally { clearTimeout(timer); }
}

export async function migrationSnapshot(db: AppDatabase, traffic: Pick<TrafficService, "activeSessionsForServer">,
  game: Pick<GameProfileService, "activity"> | undefined, oldKey: string, newKey: string) {
  const now = new Date();
  // Keep archived records in migration progress without querying the retired host.
  const retired = oldKey === process.env.VPN_RETIRED_ENTRY_KEY?.trim() || oldKey === newKey;
  const sessions = (key: string) => live(async () => {
    const result = await traffic.activeSessionsForServer(key);
    return result.liveAvailable ? new Set(result.sessions.map(s => s.clientName)) : null;
  });
  const [accounts, pending, moves, history, oldLive, newLive, oldWG, newWG, campaign] = await Promise.all([
    db.prisma.user.findMany({
      select: {
        id: true, username: true, firstName: true, telegramId: true, gameEnabled: true,
        configs: {
          where: { status: "active", OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            revokedAt: null, serverKey: { in: [oldKey,newKey] } },
          select: { id: true, displayName: true, clientName: true, serverKey: true,
            notifications: { where: { kind: { startsWith: "entry-file/" } }, select: { kind: true } } },
          orderBy: [{ displayName: "asc" }, { id: "asc" }],
        },
      }, orderBy: { id: "asc" },
    }),
    db.prisma.pendingRevocation.findMany({ where: { serverKey: oldKey },
      select: { configId: true, clientName: true, scheduledAt: true } }),
    db.prisma.gameMigration.findMany({ where: { slot: { gt: 0 } } }),
    db.prisma.trafficEvent.groupBy({ by: ["clientName"], where: { serverKey: newKey },
      _max: { disconnectedAt: true } }),
    retired ? null : sessions(oldKey), sessions(newKey),
    game && !retired ? live(() => game.activity(false)) : null, game ? live(() => game.activity(true)) : null,
    db.prisma.entryCampaign.findUnique({ where: { id: campaignId }, include: {
      invites: { select: { state: true, userId: true } } } }),
  ]);
  const previous = new Map(history.map(e => [e.clientName, e._max.disconnectedAt]));
  const people = accounts.filter(u => u.gameEnabled || u.configs.length).map(u => {
    const move = moves.find(m => m.slot === u.id);
    const files = u.configs.map(c => {
      const modern = c.serverKey === newKey;
      const overlaps = pending.filter(p => p.configId === c.id);
      const oldOnline = oldLive ? ((!modern && oldLive.has(c.clientName)) ||
        overlaps.some(p => oldLive.has(p.clientName))) : null;
      const online = modern && newLive ? newLive.has(c.clientName) : false;
      const last = modern ? previous.get(c.clientName) : null;
      return { name: c.displayName, modern, oldOnline, online, last, connected: online || !!last,
        delivered: modern && c.notifications.some(n => n.kind === receipt(c)), overlaps };
    });
    const label = u.username ? "@" + u.username : u.firstName + " · " + (u.telegramId ?? u.id);
    return { id: u.id, label: label.replace(/\s+/g," ").slice(0,45), files,
      game: u.gameEnabled ? { modern: !!move, retire: move?.retireAt,
        old: oldWG?.get(u.id), next: newWG?.get(u.id) } : null };
  });
  return { people, at: Date.now(), retired, oldLive, newLive, oldWG, newWG, pending, campaign };
}

export type Snapshot = Awaited<ReturnType<typeof migrationSnapshot>>;
const sections = { old: "Остались старые файлы", new: "Есть новые файлы", live: "Онлайн на старой Москве",
  sent: "Подтверждена отправка", used: "Подключались к новой Москве",
  check: "Есть новые файлы без входа", game: "Игровые профили" };
type Section = keyof typeof sections;
const stamp = (d: Date | number) => DateTime.fromMillis(+d, { zone: "Europe/Moscow" }).toFormat("dd.MM HH:mm");
const progress = (n: number, total: number) => n + " из " + total;
const recent = (at: number, time?: number) => !!time && time >= at - 180000;
const PAGE = 7;
const escape = (v: string) => v.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
function bar(n: number, total: number) {
  const pct = total ? Math.round(n * 100 / total) : 0;
  const fill = Math.round(pct / 10);
  return "<code>" + "▰".repeat(fill) + "▱".repeat(10-fill) + "</code>  <b>" + pct + "%</b>";
}

export function mailingStatus(s: Snapshot) {
  const c = s.campaign;
  if (!c) return "Не запланирована";
  if (c.canceledAt) return "Отменена";
  if (!c.startedAt) return "Старт " + stamp(c.sendAt) + " МСК";
  const sent = c.invites.filter(r => r.state === "sent").length;
  const issues = c.invites.filter(r => ["unknown", "failed"].includes(r.state)).length;
  return "Отправлено " + progress(sent, c.invites.length) + (issues ? " · проверить " + issues : "");
}

export function migrationView(s: Snapshot, route: string) {
  if (s.retired && route.startsWith("ms|live|")) route = "ms";
  const keyboard = new InlineKeyboard();
  const rows = s.people;
  const all = rows.flatMap(u => u.files);
  const old = all.filter(f => !f.modern), fresh = all.filter(f => f.modern);
  const games = rows.flatMap(u => u.game ? [u.game] : []);
  const counts = {
    old: rows.filter(u => u.files.some(f => !f.modern)),
    new: rows.filter(u => u.files.some(f => f.modern)),
    sent: rows.filter(u => u.files.some(f => f.delivered)),
    used: rows.filter(u => u.files.some(f => f.connected)),
    live: rows.filter(u => u.files.some(f => f.oldOnline)),
    check: rows.filter(u => u.files.some(f => f.modern && !f.connected)),
    game: rows.filter(u => u.game).sort((a,b) => Number(a.game!.modern) - Number(b.game!.modern)),
  };
  const lines = ["<b>Москва  ·  Переезд VPN</b>","<i>Обновлено " + stamp(s.at) + " МСК</i>"];
  const [_, tab, pageText, person] = route.split("|");
  const section = tab as Section;
  if (!Object.hasOwn(sections, section)) {
    const overlap = counts.new.filter(u => u.files.some(f => !f.modern)).length;
    const liveCount = (available: unknown, count: number) => available ? String(count) : "нет данных";
    const liveLine = (previous: string, current: string) =>
      (s.retired ? "Москва — " : "Старая — " + previous + "   Новая — ") + current + "</blockquote>";
    const c = s.campaign;
    lines.push("", "📨 <b>Рассылка</b>  ·  " + mailingStatus(s));
    if (c && !c.canceledAt) lines.push((c.finishedAt ? "Переезд завершён" : "Отключение старых файлов") +
      "  ·  <b>" + stamp(c.finishedAt ?? c.until) + " МСК</b>");
    lines.push("", "🔐 <b>OpenVPN</b>  ·  " + progress(fresh.length, all.length),
      bar(fresh.length, all.length),
      "Осталось перенести — " + old.length + " · пользователей " + counts.old.length,
      ...(s.retired ? [] : ["На обоих серверах — " + overlap + " чел."]),
      "Отправка подтверждена — " + progress(fresh.filter(f => f.delivered).length, fresh.length),
      "Подключались — " + progress(fresh.filter(f => f.connected).length, fresh.length),
      "<blockquote>🟢 Онлайн сейчас",
      liveLine(liveCount(s.oldLive, all.filter(f => f.oldOnline).length),
        liveCount(s.newLive, fresh.filter(f => f.online).length)),
      ...(s.retired ? [] : ["Ждут отключения на старой — " + s.pending.length]),
      "", "🎮 <b>WireGuard</b>  ·  " + progress(games.filter(g => g.modern).length, games.length),
      bar(games.filter(g => g.modern).length, games.length),
      "<blockquote>🎧 На связи за 3 минуты",
      liveLine(liveCount(s.oldWG, games.filter(g => recent(s.at,g.old)).length),
        liveCount(s.newWG, games.filter(g => recent(s.at,g.next)).length)),
      ...(s.retired ? [] : ["Ждут отключения на старой — " + games.filter(g => g.retire).length]),
      "", "<i>На кнопках — люди. Отправки учтены с 13.12. Игровой профиль админа исключён.</i>");
    const key = (k: Section, label: string) => keyboard.text(label + " · " + counts[k].length, "ms|" + k + "|0");
    key("old", "⏳ Остались"); key("new", "📁 Новые"); keyboard.row();
    key("sent", "📬 Выдано"); key("used", "✅ Входили"); keyboard.row();
    key("check", "🔎 Без входа"); key("game", "🎮 Игровые"); keyboard.row();
    if (s.oldLive) key("live", "🟢 Онлайн на старой Москве").row();
    if (c && !c.canceledAt && !c.startedAt && +c.sendAt > s.at)
      keyboard.text("Отменить рассылку…", "campaign_cancel").row();
  } else {
    const users = counts[section];
    const page = Math.min(Number(pageText) || 0, Math.max(Math.ceil(users.length/PAGE)-1,0));
    const list = "ms|" + section + "|" + page;
    const u = person ? rows.find(v => v.id === Number(person)) : null;
    if (u) {
      lines.push("", "<b>" + escape(u.label) + "</b>");
      for (const f of u.files) {
        const status = f.online ? "онлайн" : f.last ? "был вход " + stamp(f.last) :
          s.newLive ? "вход не отмечен" : "онлайн неизвестен";
        lines.push((f.modern ? "🟢 " : "🟠 ") + "<b>" + escape(f.name.replace(/\s+/g," ").slice(0,45)) + "</b> · " + (f.modern ?
          "новая · " + (f.delivered ? "отправлен" : "нет данных об отправке") + " · " + status :
          s.retired ? "архив" : "старая · " + (f.oldOnline === null ? "нет данных" : f.oldOnline ? "онлайн" : "офлайн")));
        if (!s.retired) for (const p of f.overlaps) lines.push("  Старый до " + stamp(p.scheduledAt) + (f.oldOnline ? " · онлайн" : ""));
      }
      if (u.game) {
        const wg = u.game;
        const handshake = (t: number | undefined) => t ? stamp(t) : t === 0 ? "не было" : "нет данных";
        lines.push("", "🎮 WireGuard · " + (wg.modern ? "новая" : s.retired ? "ожидает выдачи" : "старая"));
        if (!s.retired && (!wg.modern || wg.retire)) lines.push("Последняя связь со старой — " + handshake(wg.old));
        if (wg.modern) lines.push("Последняя связь с новой — " + handshake(wg.next));
        if (!s.retired && wg.retire) lines.push("Старый до " + stamp(wg.retire));
      }
      keyboard.text("👤 Карточка пользователя", "au|" + u.id).row().text("⬅️ К списку",list).row();
    } else {
      lines.push("", "<b>" + sections[section] + "</b> · " + users.length + " чел.",
        "Страница " + (page + 1) + " из " + Math.max(1,Math.ceil(users.length/PAGE)));
      if (section !== "game") lines.push("На кнопках — действующие профили. Нажми на имя для подробностей.");
      for (const u of users.slice(page*PAGE,(page+1)*PAGE)) {
        const n = u.files.filter(f => f.modern).length;
        const note = section === "game" ? (u.game!.modern ? "новая" : s.retired ? "ожидает выдачи" : "старая") :
          section === "live" ? "онлайн " + u.files.filter(f => f.oldOnline).length :
          section === "sent" ? "отправлено " + progress(u.files.filter(f => f.delivered).length,n) :
          section === "used" || section === "check" ? "вход " + progress(u.files.filter(f => f.connected).length,n) :
          "стар. " + (u.files.length-n) + " · нов. " + n;
        keyboard.text(u.label.slice(0,29) + " · " + note, list + "|" + u.id).row();
      }
      if (page) keyboard.text("← Назад","ms|" + section + "|" + (page-1));
      if ((page+1)*PAGE < users.length) keyboard.text("Далее →","ms|" + section + "|" + (page+1));
      keyboard.row();
    }
    keyboard.text("📊 Сводка", "ms").row();
  }
  if ((!s.retired && !s.oldLive) || !s.newLive) lines.push("⚠️ Нет части данных об активных подключениях OpenVPN.");
  if ((!s.retired && !s.oldWG) || !s.newWG) lines.push("⚠️ Нет части данных о связи WireGuard.");
  keyboard.text("🔄 Обновить", "refresh|" + route).text("📈 Обзор","adm").row().text("🛠 Админ-панель","a");
  return { text: lines.join("\n"), keyboard };
}
