import { InlineKeyboard } from "grammy";
import { DateTime } from "luxon";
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
  const sessions = (key: string) => live(async () => {
    const result = await traffic.activeSessionsForServer(key);
    return result.liveAvailable ? new Set(result.sessions.map(s => s.clientName)) : null;
  });
  const [accounts, pending, moves, history, oldLive, newLive, oldWG, newWG] = await Promise.all([
    db.prisma.user.findMany({
      select: {
        id: true, username: true, firstName: true, telegramId: true, gameEnabled: true,
        configs: {
          where: { status: "active", expiresAt: { gt: now }, revokedAt: null, serverKey: { in: [oldKey,newKey] } },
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
    sessions(oldKey), sessions(newKey),
    game ? live(() => game.activity(false)) : null, game ? live(() => game.activity(true)) : null,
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
  return { people, at: Date.now(), oldLive, newLive, oldWG, newWG, pending };
}

type Snapshot = Awaited<ReturnType<typeof migrationSnapshot>>;
const sections = { old: "Остались старые файлы", new: "Есть новые файлы", live: "Онлайн на старой Москве",
  sent: "Подтверждена отправка", used: "Подключались к новой Москве",
  check: "Есть новые файлы без входа", game: "Игровые профили" };
type Section = keyof typeof sections;
const stamp = (d: Date | number) => DateTime.fromMillis(+d, { zone: "Europe/Moscow" }).toFormat("dd.MM HH:mm");
const progress = (n: number, total: number) => n + " из " + total;
const recent = (at: number, time?: number) => !!time && time >= at - 180000;
const PAGE = 7;

export function migrationView(s: Snapshot, route: string) {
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
  const lines = ["🚚 Переезд в новую Москву", stamp(s.at) + " МСК"];
  const [_, tab, pageText, person] = route.split("|");
  const section = tab as Section;
  if (!Object.hasOwn(sections, section)) {
    const overlap = counts.new.filter(u => u.files.some(f => !f.modern)).length;
    const liveCount = (available: unknown, count: number) => available ? String(count) : "нет данных";
    lines.push("", "🔐 OpenVPN · действующие профили",
      "На новой Москве — " + progress(fresh.length, all.length),
      "Осталось перенести — " + old.length + " · пользователей " + counts.old.length,
      "Есть файлы на обеих площадках — " + overlap + " чел.",
      "Отправка нового файла подтверждена — " + progress(fresh.filter(f => f.delivered).length, fresh.length),
      "Подключались по новому файлу — " + progress(fresh.filter(f => f.connected).length, fresh.length),
      "Сейчас онлайн · профили",
      "Старая — " + liveCount(s.oldLive, all.filter(f => f.oldOnline).length) +
      "   Новая — " + liveCount(s.newLive, fresh.filter(f => f.online).length),
      "Ждут отключения на старой — " + s.pending.length,
      "", "🎮 WireGuard · без отдельного профиля админа",
      "На новой Москве — " + progress(games.filter(g => g.modern).length, games.length) +
      " · осталось " + games.filter(g => !g.modern).length,
      "Связь за 3 мин · старая — " + liveCount(s.oldWG, games.filter(g => recent(s.at,g.old)).length) +
      "   новая — " + liveCount(s.newWG, games.filter(g => recent(s.at,g.next)).length),
      "Ждут отключения на старой — " + games.filter(g => g.retire).length,
      "", "Отправки OpenVPN учитываются с 13.12.2026. Старые выдачи могли не попасть в журнал.",
      "На кнопках — число людей. Один человек может быть в нескольких списках.");
    for (const key of Object.keys(sections) as Section[]) {
      if (key === "live" && !s.oldLive) continue;
      keyboard.text(sections[key] + " · " + counts[key].length, "ms|" + key + "|0").row();
    }
  } else {
    const users = counts[section];
    const page = Math.min(Number(pageText) || 0, Math.max(Math.ceil(users.length/PAGE)-1,0));
    const list = "ms|" + section + "|" + page;
    const u = person ? rows.find(v => v.id === Number(person)) : null;
    if (u) {
      lines.push("", u.label);
      for (const f of u.files) {
        const status = f.online ? "онлайн" : f.last ? "был вход " + stamp(f.last) :
          s.newLive ? "вход не отмечен" : "онлайн неизвестен";
        lines.push("• " + f.name.replace(/\s+/g," ").slice(0,45) + " · " + (f.modern ?
          "новая · " + (f.delivered ? "отправлен" : "нет данных об отправке") + " · " + status :
          "старая · " + (f.oldOnline === null ? "нет данных" : f.oldOnline ? "онлайн" : "офлайн")));
        for (const p of f.overlaps) lines.push("  Старый до " + stamp(p.scheduledAt) + (f.oldOnline ? " · онлайн" : ""));
      }
      if (u.game) {
        const wg = u.game;
        const handshake = (t: number | undefined) => t ? stamp(t) : t === 0 ? "не было" : "нет данных";
        lines.push("", "🎮 WireGuard · " + (wg.modern ? "новая" : "старая"));
        if (!wg.modern || wg.retire) lines.push("Последняя связь со старой — " + handshake(wg.old));
        if (wg.modern) lines.push("Последняя связь с новой — " + handshake(wg.next));
        if (wg.retire) lines.push("Старый до " + stamp(wg.retire));
      }
      keyboard.text("👤 Карточка пользователя", "au|" + u.id).row().text("⬅️ К списку",list).row();
    } else {
      lines.push("", sections[section] + " · " + users.length + " чел.");
      if (section !== "game") lines.push("На кнопках — действующие профили. Нажми на имя для подробностей.");
      for (const u of users.slice(page*PAGE,(page+1)*PAGE)) {
        const n = u.files.filter(f => f.modern).length;
        const note = section === "game" ? (u.game!.modern ? "новая" : "старая") :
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
  if (!s.oldLive || !s.newLive) lines.push("⚠️ Нет части данных об активных подключениях OpenVPN.");
  if (!s.oldWG || !s.newWG) lines.push("⚠️ Нет части данных о связи WireGuard.");
  keyboard.text("🔄 Обновить", "refresh|" + route).text("🛠 Админ-панель","a");
  return { text: lines.join("\n"), keyboard };
}
