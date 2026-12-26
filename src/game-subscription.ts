import { DateTime } from "luxon";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import type { AppDatabase } from "./database.js";
import type { GameProfile, Prisma } from "./generated/prisma/client.js";
import type { GameProfileService } from "./game-profile-service.js";
import { massExtensionPeriod } from "./mass-extension.js";
import { daysUntilExpiry, expiryFromDate, extendedExpiryDate } from "./time.js";
import { AwgGateway, publicAwg } from "./awg-gateway.js";

type Tx = Prisma.TransactionClient;
type Gateway = Pick<GameProfileService, "control" | "activity">;
export type GameRow = Omit<GameProfile, "updatedAt" | "issued" | "syncAction"> &
  Partial<Pick<GameProfile, "issued" | "syncAction">>;
type Action = "extend" | "date" | "permanent" | "suspend" | "resume" | "revoke" | "rename";
const inventory = z.object({
  capacity: z.number().int().positive(),
  profiles: z.array(z.object({slot: z.number().int().nonnegative(), active: z.boolean(), suspended: z.boolean()})),
});
export const gameMode = () => {
  const mode = process.env.GAME_SUBSCRIPTIONS ?? "off";
  if (!["off","pilot","all"].includes(mode)) throw new Error("Invalid GAME_SUBSCRIPTIONS");
  return mode;
};

function label(text: string) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 40 || /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(trimmed)) throw Error("Недопустимое имя");
  return trimmed;
}

function expiry(isoDate: string, zone: string) {
  const iso = expiryFromDate(isoDate, zone);
  if (!iso || Date.parse(iso) <= Date.now()) throw Error("Недопустимый срок");
  return new Date(iso);
}

async function lock(tx: Tx, slot: number) {
  if (!Number.isSafeInteger(slot) || slot < 0 || slot > 999999999) throw Error("Недопустимый номер");
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(75123, ${slot}::integer)`;
}

// Serialize short entitlement mutations only. SSH is retried independently under a slot lock.
async function mutations(tx: Tx) {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(75124, 0)`;
}

const grantKey = "wireguard:existing-30:v1";
const txOptions = {timeout: 65000, maxWait: 10000};

export class GameSubscriptionService {
  constructor(private readonly db: AppDatabase, private readonly server: Gateway,
    private readonly config: Pick<AppConfig,"adminTelegramId"|"timezone">,
    private readonly awg: Pick<AwgGateway,"control"|"activity"> | undefined = publicAwg() ? new AwgGateway() : undefined) {}

  visibleFor(id: string) {
    return gameMode() === "all" || (gameMode() === "pilot" && id === this.config.adminTelegramId);
  }
  async inventory() {
    const raw = await (this.awg ?? this.server).control("inventory", 0);
    return inventory.parse(JSON.parse(raw.toString("utf8")));
  }
  activity() { return this.awg ? this.awg.activity() : this.server.activity(true); }

  // Only legacy WireGuard profiles have a Moscow migration row. New AWG peers never get one.
  async legacyWireGuard(slot: number) {
    return !!this.awg && slot > 0 && !!await this.db.prisma.gameMigration.findUnique({where:{slot}});
  }

  private async issueAwg(tx: Tx, row: GameProfile) {
    if (!this.awg || row.slot <= 0) throw Error("Нет доступа");
    const requestId = `awg:profile:${row.slot}:${row.userId}:${row.createdAt.toISOString()}`;
    const issued = await tx.gameEvent.findUnique({where:{requestId}});
    const file = await this.awg.control(issued ? "get" : "enable",row.slot);
    if (!issued) await tx.gameEvent.create({data:{requestId,slot:row.slot,action:"awg-profile"}});
    return file;
  }

  // Explicit maintenance operation only. No sending, key creation or changes to wg.
  async importExisting(apply = false, now = DateTime.now()) {
    if (this.awg) throw Error("Импорт WireGuard завершён");
    const live = await this.inventory();
    return this.db.prisma.$transaction(async tx => {
      await mutations(tx);
      const done = await tx.gameEvent.findUnique({where:{requestId:grantKey}});
      if (done) return {alreadyApplied:true, granted:await tx.gameEvent.count({where:{action:"launch-30"}}), until:done.afterAt};
      const admin = await tx.user.findUniqueOrThrow({where:{telegramId:this.config.adminTelegramId}});
      const owners = await tx.user.findMany({where:{gameEnabled:true},orderBy:{id:"asc"}});
      const moves = await tx.gameMigration.findMany();
      const slots = new Set(live.profiles.map(p=>p.slot));
      if (!slots.has(0) || live.profiles.some(p=>!p.active || p.suspended) ||
          live.profiles.length !== slots.size || moves.some(m=>m.retireAt || !slots.has(m.slot)) ||
          live.profiles.some(p=>!moves.some(m=>m.slot===p.slot) || (p.slot!==0 && !owners.some(u=>u.id===p.slot))) ||
          owners.some(u=>u.id>=100000000) || owners.length+1>live.capacity ||
          await tx.gameProfile.count()) throw Error("Нужна сверка пользователей и профилей на новой Москве");
      const until = now.setZone(this.config.timezone).plus({days:30}).endOf("day").toJSDate();
      if (apply) {
        await tx.gameProfile.create({data:{slot:0, userId:admin.id,displayName:"game-msk2",issued:true}});
        for (const owner of owners) {
          await tx.gameProfile.create({data:{slot:owner.id,userId:owner.id,displayName:"Игровой #1",
            issued:slots.has(owner.id),expiresAt:until}});
          await tx.gameEvent.create({data:{requestId:grantKey+":"+owner.id,action:"launch-30",slot:owner.id,afterAt:until}});
        }
        await tx.gameEvent.create({data:{requestId:grantKey,action:"launch-complete",afterAt:until}});
      }
      return {alreadyApplied:false,applied:apply,granted:owners.length,issued:slots.size-1,
        waiting:owners.length+1-slots.size,until};
    },txOptions);
  }

  get(slot:number) {
    return this.db.prisma.gameProfile.findUnique({where:{slot}});
  }
  list(userId:number) {
    return this.db.prisma.gameProfile.findMany({where:{userId,status:{not:"revoked"}},orderBy:{slot:"asc"}});
  }
  async listFor(telegramId:string) {
    const user = await this.db.getUserByTelegramId(telegramId);
    if (!user) return [];
    return (await this.list(user.id)).filter(r=>r.slot || telegramId===this.config.adminTelegramId);
  }
  async rename(telegramId:string,slot:number,displayName:string) {
    if (!slot) throw Error("Служебный профиль");
    await this.db.prisma.$transaction(async tx=>{
      await lock(tx,slot);
      await tx.gameProfile.update({where:{slot,user:{telegramId},status:{not:"revoked"}},data:{displayName: label(displayName)}});
    });
  }

  async downloadDefault(telegramId:string) {
    const rows = await this.listFor(telegramId);
    const row = rows.find(r=>r.slot>0 && this.available(r));
    if (!row) throw Error("Нет активного игрового профиля");
    return this.download(telegramId,row.slot);
  }
  private available(r:GameProfile) {
    return r.status==="active" && !r.syncAction && (!r.expiresAt || r.expiresAt.getTime()>Date.now() ||
      (gameMode()==="pilot" && r.slot<100000000));
  }
  async download(telegramId:string,slot:number) {
    return this.db.prisma.$transaction(async tx=>{
      await lock(tx,slot);
      const row = await tx.gameProfile.findFirstOrThrow({where:{slot,user:{telegramId}}});
      if ((!slot && telegramId!==this.config.adminTelegramId) || !this.available(row)) throw Error("Нет доступа");
      const file = this.awg ? await this.issueAwg(tx,row) : await this.server.control(row.issued?"get":"enable",slot);
      if (!row.issued) {
        await tx.gameProfile.update({where:{slot},data:{issued:true}});
        if (!this.awg) await tx.gameMigration.upsert({where:{slot},create:{slot},update:{}});
      }
      return file;
    },txOptions);
  }

  // A committed intent remains retryable on SSH failure, including process crashes.
  async sync(slot:number) {
    if (!slot) throw Error("Служебный профиль");
    return this.db.prisma.$transaction(async tx=>{
      await lock(tx,slot);
      const row = await tx.gameProfile.findUniqueOrThrow({where:{slot}});
      const op = row.syncAction;
      if (!op) return row;
      if (op!=="enable" && op!=="disable" && op!=="suspend" && op!=="resume") throw Error("Неизвестная операция");
      if (!this.awg) await this.server.control(op,slot);
      else if (op === "enable") await this.issueAwg(tx,row);
      else {
        const legacy = await tx.gameMigration.findUnique({where:{slot}});
        const work = [this.awg.control(op,slot)];
        if (legacy) work.push(this.server.control(op,slot));
        // Keep the committed intent for retry if either side is temporarily down.
        const results = await Promise.allSettled(work);
        if (results.some(x=>x.status==="rejected")) throw Error("Синхронизация игрового конфига не завершена");
      }
      if (op==="disable") await tx.gameMigration.deleteMany({where:{slot}});
      return tx.gameProfile.update({where:{slot},data:{syncAction:null,issued:op!=="disable"}});
    },txOptions);
  }

  async create(userId:number,name:string|null,expiresAt:Date|null,requestId:string) {
    const slot = await this.db.prisma.$transaction(async tx=>{
      await mutations(tx);
      const existing = await tx.gameEvent.findUnique({where:{requestId}});
      if (existing?.action==="create" && existing.slot) {
        const previous = await tx.gameProfile.findUniqueOrThrow({where:{slot:existing.slot}});
        if (previous.userId!==userId) throw Error("Другой владелец");
        return previous.slot;
      }
      if (existing || !requestId || (expiresAt!==null && !(expiresAt.getTime()>Date.now()))) throw Error("Неверные данные");
      const count = await tx.gameProfile.count({where:{...(this.awg?{slot:{gt:0}}:{}), OR:[{status:{not:"revoked"}},{syncAction:"disable"}]}});
      if (count>=252) throw Error("Нет свободных адресов");
      let displayName = name;
      if (displayName === null) {
        // Allocate under the mutation lock, once per request. Keep revoked numbers
        // reserved and skip names already chosen manually by this user.
        const previous = await tx.gameProfile.findMany({where:{userId,slot:{gt:0}},select:{displayName:true}});
        const names = new Set(previous.map(r => r.displayName));
        let n = previous.length + 1;
        while (names.has(`Игровой #${n}`)) n++;
        displayName = `Игровой #${n}`;
      }
      const row = await tx.gameProfile.create({data:{userId,displayName:label(displayName),expiresAt,syncAction:"enable"}});
      await tx.gameEvent.create({data:{requestId,slot:row.slot,action:"create",afterAt:expiresAt}});
      await tx.user.update({where:{id:userId},data:{gameEnabled:true}});
      return row.slot;
    },txOptions);
    return this.sync(slot);
  }
  async change(slot:number,action:Action,value:string,requestId:string) {
    if (!slot || !requestId) throw Error("Служебный профиль");
    await this.db.prisma.$transaction(async tx=>{
      await mutations(tx);
      await lock(tx,slot);
      const event = await tx.gameEvent.findUnique({where:{requestId}});
      if (event) {
        if (event.slot===slot && event.action===action) return;
        throw Error("Повторная операция");
      }
      const row = await tx.gameProfile.findUniqueOrThrow({where:{slot}});
      if (row.status==="revoked" || (row.syncAction && action!=="revoke")) throw Error("Профиль недоступен");
      const data: Prisma.GameProfileUpdateInput = {};
      const zone = this.config.timezone;
      if (action==="date" || action==="extend" || action==="permanent") {
        if (action==="permanent") {
          data.expiresAt = null;
        } else if (action==="extend") {
          const period = massExtensionPeriod(value);
          if (!period) throw Error("Недопустимый срок");
          const from = row.expiresAt ?? new Date();
          data.expiresAt = expiry(extendedExpiryDate(from.toISOString(),period.duration,zone),zone);
        } else {
          data.expiresAt = expiry(value,zone);
        }
        if (row.status==="expired") {
          data.status="active";
          if (row.issued) data.syncAction="resume";
        }
      } else if (action==="suspend" && row.status==="active") {
        data.status="suspended";
        if (row.issued) data.syncAction="suspend";
      } else if (action==="resume" && row.status==="suspended" && (!row.expiresAt || row.expiresAt.getTime()>Date.now())) {
        data.status="active";
        if (row.issued) data.syncAction="resume";
      } else if (action==="revoke") {
        data.status="revoked";
        // An interrupted first issuance might already have placed the peer on the host.
        data.syncAction="disable";
      } else if (action==="rename") data.displayName=label(value);
      else throw Error("Операция недоступна");
      const saved = await tx.gameProfile.update({where:{slot},data});
      if (action==="revoke" && !await tx.gameProfile.count({
        where:{userId:row.userId,slot:{gt:0},status:{not:"revoked"}}
      })) await tx.user.update({where:{id:row.userId},data:{gameEnabled:false}});
      await tx.gameEvent.create({data:{requestId,slot,action,beforeAt:row.expiresAt,afterAt:saved.expiresAt}});
    },txOptions);
    return this.sync(slot);
  }

  async extendAll(days:number,requestId:string) {
    if (!Number.isInteger(days) || days<1 || days>3650 || !requestId) throw Error("Недопустимое продление");
    return this.db.prisma.$transaction(async tx=>{
      await mutations(tx);
      if (await tx.gameEvent.findUnique({where:{requestId}})) return 0;
      const now = new Date();
      const rows = await tx.gameProfile.findMany({
        where:{status:"active",expiresAt:{gt:now},syncAction:null,slot:{gt:0}},
      });
      const events = rows.map(r=>({requestId:requestId+":"+r.slot,slot:r.slot,action:"bulk",
        beforeAt:r.expiresAt,afterAt:DateTime.fromJSDate(r.expiresAt!,{zone:this.config.timezone}).plus({days}).toJSDate()}));
      if (events.length) {
        await tx.gameEvent.createMany({data:events});
        await tx.$executeRaw`UPDATE game_profiles AS p SET expires_at = e.after_at, updated_at = now()
          FROM game_events AS e WHERE e.slot = p.slot AND e.action = 'bulk'
          AND e.request_id = ${requestId} || ':' || p.slot::text`;
      }
      await tx.gameEvent.create({data:{requestId,action:"bulk-complete"}});
      return events.length;
    },txOptions);
  }

  async stats() {
    const [rows,times,info] = await Promise.all([
      this.db.prisma.gameProfile.findMany({where:{slot:{gt:0},status:{not:"revoked"}}}),
      this.activity().catch(()=>null),this.inventory().catch(()=>null),
    ]);
    const active = rows.filter(r=>r.status==="active" && (!r.expiresAt || r.expiresAt.getTime()>Date.now()) && !r.syncAction);
    const eligible = active.filter(r=>r.expiresAt!==null).length;
    return {
      users:new Set(rows.map(r=>r.userId)).size, total:rows.length, active:active.length, eligible,
      permanent:active.length-eligible,
      expired:rows.filter(r=>r.status==="expired" || (r.status==="active" && r.expiresAt && +r.expiresAt<=Date.now())).length,
      suspended:rows.filter(r=>r.status==="suspended").length,
      soon:active.filter(r=>r.expiresAt && daysUntilExpiry(r.expiresAt.toISOString(),this.config.timezone)<=3).length,
      recent:times ? active.filter(r=>(times.get(r.slot)??0)>Date.now()-180000).length : null,
      monthly:eligible*100,free:info ? info.capacity-new Set([...rows.map(r=>r.slot),...info.profiles.map(r=>r.slot)]).size : null
    };
  }

  async reconcile(now = new Date()) {
    if (gameMode()==="off") return;
    // The pilot never expires an existing customer's access. Activation is an explicit release step.
    if (gameMode()==="all" && process.env.GAME_EXPIRY_ENABLED==="true") {
      const threshold = new Date(+now-86400000);
      const due = {slot:{gt:0},status:"active" as const,expiresAt:{lte:threshold},syncAction:null};
      for (const {slot} of await this.db.prisma.gameProfile.findMany({where:due,select:{slot:true}})) {
        await this.db.prisma.$transaction(async tx=>{
          await mutations(tx);
          await lock(tx,slot);
          const row = await tx.gameProfile.findFirst({where:{...due,slot}});
          if (!row) return;
          await tx.gameProfile.update({where:{slot}, data:{status:"expired",syncAction:row.issued?"suspend":null}});
          await tx.gameEvent.create({data:{requestId:"expiry:"+slot+":"+row.expiresAt!.toISOString(),
            slot,action:"expired",beforeAt:row.expiresAt,afterAt:row.expiresAt}});
        },txOptions);
      }
    }
    const queued = await this.db.prisma.gameProfile.findMany({where:{syncAction:{not:null}},select:{slot:true}});
    for (const {slot} of queued) {
      try { await this.sync(slot); }
      catch { console.warn("Ожидает синхронизации WireGuard",slot); }
    }
  }
}
