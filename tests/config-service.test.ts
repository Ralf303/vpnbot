import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConfigService,
  type ServerResolver,
  type VpnOperations,
} from "../src/config-service.js";
import { AppDatabase } from "../src/database.js";
import { entryInstructions, entryPilot } from "../src/entry-migration.js";
import { deliverEntryBatch, entryInvitation, registerEntryPilot } from "../src/entry-pilot.js";
import { Bot } from "grammy";
import { loadConfig } from "../src/config.js";
import { createBot } from "../src/bot.js";
import type { VpnServerTarget } from "../src/openvpn.js";
import { createCleanDatabase } from "./database-fixture.js";

function serverTarget(
  key: string,
  clients: string[],
  relay?: { host: string; port: number }
): VpnServerTarget {
  return {
    key,
    name: key === "new" ? "Новый сервер" : key === "old" ? "Старый сервер" : key,
    host: `${key}.test`,
    port: 22,
    username: "vpn-bot",
    privateKey: Buffer.from("key"),
    hostFingerprint: "SHA256:test",
    helperCommand: "sudo /usr/local/sbin/openvpn-bot-helper",
    ...(relay ? { relay } : {}),
  };
}

class FakeVpn implements VpnOperations {
  async ensureMigrationClient(target: VpnServerTarget, name: string) {
    if (!this.clients.get(target.key)?.includes(name)) await this.createClient(target, name);
    return this.downloadClient(target, name);
  }
  async activeSessions() { return []; }
  async suspendClient(): Promise<"suspended"> { return "suspended"; }
  async resumeClient(): Promise<"unchanged"> { return "unchanged"; }
  readonly calls: string[] = [];
  readonly clients = new Map<string, string[]>([
    ["new", []],
    ["old", []],
  ]);
  readonly enabled = new Map<string, boolean>([
    ["new", true],
    ["old", true],
  ]);
  readonly listFailures = new Set<string>();
  failRevokeOn = "";

  async listClients(server: VpnServerTarget): Promise<string[]> {
    this.calls.push(`list:${server.key}`);
    if (this.listFailures.has(server.key))
      throw new Error(`${server.key} unavailable`);
    return [...(this.clients.get(server.key) ?? [])];
  }

  async createClient(server: VpnServerTarget, client: string): Promise<Buffer> {
    this.calls.push(`create:${server.key}:${client}`);
    this.clients.get(server.key)!.push(client);
    return Buffer.from("client\ndev tun\nproto tcp-client\nremote vpn.test 1194\n");
  }

  async downloadClient(server: VpnServerTarget, client: string): Promise<Buffer> {
    this.calls.push(`download:${server.key}:${client}`);
    return Buffer.from("client\ndev tun\nproto tcp-client\nremote vpn.test 1194\n");
  }

  async revokeClient(server: VpnServerTarget, client: string): Promise<void> {
    this.calls.push(`revoke:${server.key}:${client}`);
    if (server.key === this.failRevokeOn)
      throw new Error(`${server.key} unavailable`);
  }
}

class FakeResolver implements ServerResolver {
  readonly relays = new Map<string, { host: string; port: number }>();

  constructor(private readonly vpn: FakeVpn) {}

  async resolveTarget(serverKey: string): Promise<VpnServerTarget | null> {
    if (!this.vpn.clients.has(serverKey)) return null;
    return serverTarget(serverKey, [], this.relays.get(serverKey));
  }

  async usableTargets(): Promise<VpnServerTarget[]> {
    return [...this.vpn.enabled.entries()]
      .filter(([, enabled]) => enabled)
      .map(([key]) => serverTarget(key, [], this.relays.get(key)));
  }
}

let db: AppDatabase;
let vpn: FakeVpn;
let resolver: FakeResolver;
let service: ConfigService;

beforeEach(async () => {
  db = await createCleanDatabase();
  vpn = new FakeVpn();
  resolver = new FakeResolver(vpn);
  service = new ConfigService(db, vpn, resolver);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await db.close();
});

describe("ConfigService", () => {
  it("отправляет двум владельцам разные профили под одним именем VPN #1.ovpn", async () => {
    const cfg = loadConfig({ BOT_TOKEN: "test-token", ADMIN_TELEGRAM_ID: "999", DATABASE_URL: "postgresql://localhost/test" });
    const { bot } = createBot(cfg, db, service, {} as never, {} as never);
    bot.botInfo = { id: 999, is_bot: true, first_name: "Bot", username: "test_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false };
    const issue = async (id: number) => service.issue(
      await db.upsertUser({ telegramId: String(id), firstName: "Tester" }), "2099-01-01T00:00:00.000Z"
    );
    const a = await issue(123);
    const b = await issue(456);
    expect(a.clientName).not.toEqual(b.clientName);
    vi.spyOn(vpn, "downloadClient").mockImplementation(async (_, name) =>
      Buffer.from("client\ndev tun\nremote vpn.test 1194\n# " + name + "\n"));
    const sent: unknown[] = [];
    bot.api.config.use(async (_prev, method, payload: any) => {
      if (method === "sendDocument") sent.push([payload.chat_id, payload.document.filename, (await payload.document.toRaw()).toString()]);
      return { ok: true, result: true } as any;
    });
    const click = (id: number, configId: string) => bot.handleUpdate({ update_id: id, callback_query: {
      id: String(id), data: "dl|" + configId, from: { id, first_name: "Tester", is_bot: false }, chat_instance: "1",
      message: { message_id: 1, date: 1, chat: { id, type: "private" }, text: "menu" }
    } });
    await click(123, b.id);
    expect(sent).toHaveLength(0);
    await Promise.all([click(123, a.id), click(456, b.id)]);
    expect(sent).toHaveLength(2);
    expect(sent).toContainEqual([123, "VPN #1.ovpn", expect.stringContaining(a.clientName)]);
    expect(sent).toContainEqual([456, "VPN #1.ovpn", expect.stringContaining(b.clientName)]);
  });

  it("isolates the pilot, resumes only missing files and preserves the common cutoff", async () => {
    vi.useFakeTimers({toFake:["Date"]});
    vi.setSystemTime(new Date("2026-12-14T01:00:00Z"));
    const admin=await db.upsertUser({telegramId:"123",firstName:"Admin"});
    const other=await db.upsertUser({telegramId:"456",firstName:"Other"});
    const expires="2099-01-01T00:00:00.000Z";
    vpn.enabled.set("new",false);
    const files=[];
    for(let i=0;i<9;i++) files.push(await service.issue(admin,expires));
    const untouched=await service.issue(other,expires);
    vpn.enabled.set("new",true);
    vi.stubEnv("VPN_REISSUE_SERVER_KEY","new");
    const main=await service.issue(admin,expires);
    const until="2026-12-17T19:00:00.000Z";
    const plan={telegramId:"123",userId:admin.id,token:"123456789012345678901234",source:"old",target:"new",until,files};
    vi.stubEnv("ENTRY_PILOT",Buffer.from(JSON.stringify(plan)).toString("base64url"));
    const pilot=entryPilot()!;
    expect(entryInvitation(pilot,true).text).toContain("17 декабря в 22:00 МСК");
    expect(entryInvitation(pilot,true).text).toContain("WireGuard");
    expect(entryInvitation(pilot,false).text).not.toContain("WireGuard");
    const bot=new Bot("test-token");
    bot.botInfo={id:999,is_bot:true,first_name:"Bot",username:"test_bot",can_join_groups:false,can_read_all_group_messages:false,supports_inline_queries:false};
    const cfg=loadConfig({BOT_TOKEN:"test-token",ADMIN_TELEGRAM_ID:"123",VPN_ENTRY_SERVER_KEY:"old",DATABASE_URL:"postgresql://localhost/test"});
    const locks=new Set<string>();
    registerEntryPilot(bot,cfg,db,service,locks);
    const calls:string[]=[];
    const names:string[]=[];
    let fail=true;
    bot.api.config.use(async (_prev,method,payload:any)=>{
      calls.push(method);
      if(method==="sendDocument") names.push(payload.document.filename);
      if(method==="sendDocument" && payload.caption.includes("4/9") && fail) throw new Error("test failure");
      return {ok:true,result:true} as any;
    });
    const click=(id:number,group=false)=>bot.handleUpdate({update_id:1,callback_query:{id:"a",data:"ep|"+pilot.token,
      from:{id,first_name:"Tester",is_bot:false},chat_instance:"1",
      message:{message_id:1,date:1,chat:group?{id:-1,type:"group",title:"test"}:{id,type:"private"},text:"menu"}}});
    await click(456);
    await click(123,true);
    expect(calls).toEqual(["answerCallbackQuery","answerCallbackQuery"]);
    expect(await db.prisma.pendingRevocation.count()).toBe(0);
    await click(123);
    await click(123);
    await vi.waitFor(()=>expect(locks.size).toBe(0),{timeout:5000});
    expect(calls.filter(c=>c==="sendDocument")).toHaveLength(9);
    expect(names).toEqual(files.map(f=>f.displayName+".ovpn"));
    expect(calls).not.toContain("editMessageReplyMarkup");
    expect(await db.prisma.notification.count({where:{kind:{startsWith:"entry-file/"}}})).toBe(8);
    const pending=await db.prisma.pendingRevocation.findMany();
    expect(pending).toHaveLength(9);
    expect(pending.every(p=>p.scheduledAt.toISOString()===until && p.serverKey==="old")).toBe(true);
    expect(await db.listDuePendingRevocations(new Date(Date.parse(until)-1))).toHaveLength(0);
    expect(await db.listDuePendingRevocations(new Date(until))).toHaveLength(9);
    expect(await db.getConfig(main.id)).toEqual(main);
    expect(await db.getConfig(untouched.id)).toEqual(untouched);
    expect(vpn.clients.get("old")).toHaveLength(10);
    for(const f of files) expect(await db.getConfig(f.id)).toMatchObject({displayName:f.displayName,expiresAt:f.expiresAt,serverKey:"new"});
    fail=false;
    calls.length=0;
    await click(123);
    await vi.waitFor(()=>expect(locks.size).toBe(0),{timeout:5000});
    expect(calls.filter(c=>c==="sendDocument")).toHaveLength(1);
    expect(calls).toContain("editMessageReplyMarkup");
    expect(await deliverEntryBatch(db,new ConfigService(db,vpn,resolver),pilot,vi.fn())).toEqual({done:9,sent:0});
    expect(vpn.clients.get("new")).toHaveLength(10);
    expect((await service.stageEntry(untouched)).revokeAt.getTime()).toBe(Date.now()+3600000);
  });
  it("выдаёт все новые профили на выбранном входе независимо от загрузки", async () => {
    vi.stubEnv("VPN_REISSUE_SERVER_KEY", "new");
    vpn.clients.get("new")!.push("existing");
    resolver.relays.set("new", { host: "198.51.100.42", port: 443 });
    const user = await db.upsertUser({ telegramId: "entry-issue", firstName: "Test" });
    const first = await service.issue(user, "2099-01-01T00:00:00Z");
    const second = await service.issue(user, "2099-01-01T00:00:00Z");
    expect([first.serverKey, second.serverKey]).toEqual(["new", "new"]);
    expect((await service.download(first)).toString()).toContain("remote 198.51.100.42 443");
    expect(vpn.calls.some(call => call.includes(":old"))).toBe(false);
    expect(await db.prisma.pendingRevocation.count()).toBe(0);
  });

  it("при недоступном входе не выдаёт файл через другой сервер", async () => {
    vi.stubEnv("VPN_REISSUE_SERVER_KEY", "missing");
    const user = await db.upsertUser({ telegramId: "entry-offline", firstName: "Test" });
    await expect(service.issue(user, "2099-01-01T00:00:00Z")).rejects.toThrow("не подключён");
    expect(vpn.calls).toEqual([]);
    expect(await db.prisma.vpnConfig.count()).toBe(0);
  });

  it("при продлении сохраняет рабочий файл, а замену отозванному создаёт на новом входе", async () => {
    vpn.enabled.set("new", false);
    const user = await db.upsertUser({ telegramId: "entry-renew", firstName: "Test" });
    const old = await service.issue(user, "2099-01-01T00:00:00Z");
    vpn.enabled.set("new", true);
    vi.stubEnv("VPN_REISSUE_SERVER_KEY", "new");
    const renewed = await service.changeExpiry(old, "2099-02-01T00:00:00Z");
    expect(renewed.clientName).toBe(old.clientName);
    expect(renewed.serverKey).toBe("old");
    await db.markExpired(old.id, true);
    const replacement = await service.changeExpiry(renewed, "2099-03-01T00:00:00Z");
    expect(replacement.serverKey).toBe("new");
    expect(replacement.clientName).not.toBe(old.clientName);
  });

  it("keeps one replacement and a fixed one-hour deadline across concurrent requests and restarts", async () => {
    vpn.enabled.set("new", false);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T20:45:00Z"));
    const user = await db.upsertUser({ telegramId: "entry", firstName: "Test" });
    const old = await service.issue(user, "2099-01-01T00:00:00Z");
    expect(old.serverKey).toBe("old");
    vpn.enabled.set("new", true);
    vi.stubEnv("VPN_REISSUE_SERVER_KEY", "new");
    const ensure = vi.spyOn(vpn, "ensureMigrationClient");
    const [stage, retry] = await Promise.all([service.stageEntry(old), service.stageEntry(old)]);
    expect(stage.config.clientName).toBe(retry.config.clientName);
    expect(stage.config.serverKey).toBe("new");
    expect(stage.revokeAt.toISOString()).toBe("2026-12-10T21:45:00.000Z");
    expect(entryInstructions(stage.revokeAt)).toContain("00:45 МСК (11.12)");
    expect(retry.revokeAt).toEqual(stage.revokeAt);
    expect(await service.download(stage.config)).toEqual(stage.file);
    vi.setSystemTime(stage.revokeAt.getTime() - 1);
    const restarted = new ConfigService(db, vpn, resolver);
    expect(await restarted.stageEntry(stage.config)).toEqual(stage);
    expect(await restarted.stageEntry(old)).toEqual(stage);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(vpn.calls.some(call => call.startsWith("revoke:"))).toBe(false);
    expect(await db.listDuePendingRevocations()).toHaveLength(0);
    vi.setSystemTime(stage.revokeAt);
    expect(await db.listDuePendingRevocations()).toMatchObject([
      { clientName: old.clientName, serverKey: "old" },
    ]);
    const again = await restarted.stageEntry(stage.config);
    expect(again.config.clientName).not.toBe(stage.config.clientName);
    expect(again.revokeAt.getTime() - stage.revokeAt.getTime()).toBe(3_600_000);
    expect(await restarted.stageEntry(again.config)).toEqual(again);
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(await db.prisma.pendingRevocation.count()).toBe(2);
    expect(await db.prisma.entryMigration.count()).toBe(0);
  });

  it("recovers a failed issue and retires the secondary credential on subscription revocation", async () => {
    vpn.enabled.set("new", false);
    const user = await db.upsertUser({ telegramId: "entry-retry", firstName: "Test" });
    const old = await service.issue(user, "2099-01-01T00:00:00Z");
    vpn.enabled.set("new", true);
    vi.stubEnv("VPN_REISSUE_SERVER_KEY", "new");
    vi.spyOn(vpn, "ensureMigrationClient").mockRejectedValueOnce(new Error("SSH timeout"));
    await expect(service.stageEntry(old)).rejects.toThrow("SSH timeout");
    expect((await db.getConfig(old.id))?.clientName).toBe(old.clientName);
    const m = await db.prisma.entryMigration.findUniqueOrThrow({ where: { configId: old.id } });
    const next = await service.stageEntry(old);
    expect(next.config.clientName).toBe(m.newClient);
    expect(await db.listDuePendingRevocations()).toHaveLength(0);
    await service.revoke(next.config);
    expect(await db.listDuePendingRevocations()).toMatchObject([{ clientName: old.clientName }]);
    expect(await db.prisma.entryMigration.count()).toBe(0);
  });
  it("подставляет relay-порт именно того сервера, где лежит конфиг", async () => {
    resolver.relays.set("new", { host: "198.51.100.10", port: 4443 });
    vpn.enabled.set("old", false);
    const user = await db.upsertUser({ telegramId: "relay", firstName: "Relay" });
    const config = await service.issue(user, "2027-01-01T20:59:59.999Z");

    const file = await service.download(config);
    expect(file.toString("utf8")).toContain("remote 198.51.100.10 4443");
  });

  it("при равной нагрузке создаёт новый клиент на сервере с лексикографически первым ключом", async () => {
    const user = await db.upsertUser({ telegramId: "100", firstName: "Иван" });
    const config = await service.issue(user, "2027-01-01T20:59:59.999Z");
    expect(["new", "old"]).toContain(config.serverKey);
    expect(config.clientName).toMatch(/^[a-z]{12}$/);
    expect(vpn.calls).toContain(`create:${config.serverKey}:${config.clientName}`);
    expect(await db.listVisibleConfigs(user.id)).toHaveLength(1);
  });

  it("выбирает сервер с меньшим количеством действующих клиентов", async () => {
    vpn.clients.get("new")!.push("new_one", "new_two");
    const user = await db.upsertUser({ telegramId: "102", firstName: "Пётр" });
    const config = await service.issue(user, "2027-01-01T20:59:59.999Z");

    expect(config.serverKey).toBe("old");
    expect(vpn.calls).toContain(`create:old:${config.clientName}`);
  });

  it("использует доступный сервер, если второй не отвечает", async () => {
    vpn.listFailures.add("old");
    vpn.clients.get("new")!.push("a", "b", "c");
    const user = await db.upsertUser({ telegramId: "103", firstName: "Ольга" });
    const config = await service.issue(user, "2027-01-01T20:59:59.999Z");

    expect(config.serverKey).toBe("new");
  });

  it("не выдаёт конфиги на выключенном сервере", async () => {
    vpn.enabled.set("new", false);
    const user = await db.upsertUser({ telegramId: "109", firstName: "Тест" });
    const config = await service.issue(user, "2027-01-01T20:59:59.999Z");

    expect(config.serverKey).toBe("old");
  });

  it("выдаёт разные технические имена и не меняет их при переименовании", async () => {
    const user = await db.upsertUser({ telegramId: "101", firstName: "Анна" });
    const first = await service.issue(user, "2027-01-01T20:59:59.999Z");
    const second = await service.issue(user, "2027-02-01T20:59:59.999Z");

    expect(first.clientName).not.toBe(second.clientName);
    await db.updateDisplayName(first.id, "Рабочий ноутбук 💻");
    const renamed = (await db.getConfig(first.id))!;
    await service.download(renamed);

    expect(renamed.displayName).toBe("Рабочий ноутбук 💻");
    expect(renamed.clientName).toBe(first.clientName);
    expect(vpn.calls.at(-1)).toBe(`download:${first.serverKey}:${first.clientName}`);
  });

  it("откатывает перенос, если старый клиент не удалось отозвать", async () => {
    const user = await db.upsertUser({ telegramId: "100", firstName: "Иван" });
    await db.syncLegacyClients("old", ["legacy_one"]);
    const legacy = (await db.listUnassignedLegacyClients("old"))[0]!;
    const config = await service.bindLegacy(user, legacy, "2027-01-01T20:59:59.999Z");
    vpn.failRevokeOn = "old";

    await expect(service.moveToServer(config, "new")).rejects.toThrow(
      "old unavailable"
    );
    const restored = (await db.getConfig(config.id))!;
    expect(restored.serverKey).toBe("old");
    expect(restored.clientName).toBe("legacy_one");
    expect(vpn.calls.some((call) => call.startsWith("revoke:new:"))).toBe(true);
  });

  it("повторно выдаёт старый конфиг без переноса", async () => {
    const user = await db.upsertUser({ telegramId: "104", firstName: "Мария" });
    await db.syncLegacyClients("old", ["legacy_download"]);
    const legacy = (await db.listUnassignedLegacyClients("old"))[0]!;
    const config = await service.bindLegacy(user, legacy, "2027-01-01T20:59:59.999Z");

    expect(config.displayName).toBe("legacy_download.ovpn");
    expect(config.clientName).toBe("legacy_download");
    await expect(service.download(config)).resolves.toBeInstanceOf(Buffer);
    expect(vpn.calls.at(-1)).toBe("download:old:legacy_download");
  });

  it("позволяет администратору скачать существующий просроченный конфиг без перевыпуска", async () => {
    const user = await db.upsertUser({ telegramId: "108", firstName: "Игорь" });
    const config = await service.issue(user, "2020-01-01T20:59:59.999Z");
    const createCallsBeforeDownload = vpn.calls.filter((call) =>
      call.startsWith("create:")
    ).length;

    await expect(service.downloadExisting(config)).resolves.toBeInstanceOf(Buffer);
    expect(vpn.calls.at(-1)).toBe(`download:${config.serverKey}:${config.clientName}`);
    expect(vpn.calls.filter((call) => call.startsWith("create:"))).toHaveLength(
      createCallsBeforeDownload
    );
  });

  it("перевыпускает конфиг на выбранном сервере и планирует отложенный отзыв", async () => {
    const user = await db.upsertUser({ telegramId: "105", firstName: "Сергей" });
    const original = await service.issue(user, "2027-03-01T20:59:59.999Z");
    await db.updateDisplayName(original.id, "Рабочий компьютер");
    const renamed = (await db.getConfig(original.id))!;
    const targetKey = original.serverKey === "new" ? "old" : "new";

    const recreated = await service.recreate(renamed, targetKey);

    expect(recreated.config.id).toBe(original.id);
    expect(recreated.config.displayName).toBe("Рабочий компьютер");
    expect(recreated.config.expiresAt).toBe(original.expiresAt);
    expect(recreated.config.serverKey).toBe(targetKey);
    expect(recreated.config.clientName).not.toBe(original.clientName);
    expect(vpn.calls).not.toContain(
      `revoke:${original.serverKey}:${original.clientName}`
    );
    expect(recreated.file).toBeInstanceOf(Buffer);
    const pending = await db.prisma.pendingRevocation.findMany();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      configId: original.id,
      serverKey: original.serverKey,
      clientName: original.clientName,
      attempts: 0,
    });
    expect(pending[0]!.scheduledAt.getTime()).toBeGreaterThan(
      Date.now() + 4 * 60 * 1000
    );
  });

  it("перевыпускает файл на том же сервере с немедленным отзывом старого сертификата", async () => {
    const user = await db.upsertUser({ telegramId: "106", firstName: "Ирина" });
    const original = await service.issue(user, "2027-03-01T20:59:59.999Z");
    await db.updateDisplayName(original.id, "Мой телефон");

    const rotated = await service.rotate(original, original.clientName);

    expect(rotated.config.id).toBe(original.id);
    expect(rotated.config.displayName).toBe("Мой телефон");
    expect(rotated.config.expiresAt).toBe(original.expiresAt);
    expect(rotated.config.serverKey).toBe(original.serverKey);
    expect(rotated.config.clientName).not.toBe(original.clientName);
    expect(vpn.calls).toContain(`revoke:${original.serverKey}:${original.clientName}`);
    expect(await db.prisma.pendingRevocation.count()).toBe(0);
    await expect(service.rotate(original, original.clientName)).rejects.toThrow("уже был перевыпущен");
  });

  it("принудительно переносит конфиг на выбранный сервер", async () => {
    const user = await db.upsertUser({ telegramId: "107", firstName: "Максим" });
    const original = await service.issue(user, "2027-05-01T20:59:59.999Z");
    const targetKey = original.serverKey === "new" ? "old" : "new";

    const moved = await service.moveToServer(original, targetKey);

    expect(moved.config.serverKey).toBe(targetKey);
    expect(moved.config.clientName).not.toBe(original.clientName);
    expect(vpn.calls).toContain(`create:${targetKey}:${moved.config.clientName}`);
    expect(vpn.calls).toContain(`revoke:${original.serverKey}:${original.clientName}`);
    await expect(service.moveToServer(moved.config, targetKey)).rejects.toThrow(
      "уже находится"
    );
  });

  it("переносит конфиг с уже удалённого сервера без отката", async () => {
    const user = await db.upsertUser({ telegramId: "orphan", firstName: "Олег" });
    await db.syncLegacyClients("old", ["orphan_client"]);
    const legacy = (await db.listUnassignedLegacyClients("old"))[0]!;
    const config = await service.bindLegacy(
      user,
      legacy,
      "2027-06-01T20:59:59.999Z"
    );
    vpn.clients.delete("old");

    const moved = await service.moveToServer(config, "new");

    expect(moved.config.serverKey).toBe("new");
    expect(moved.config.clientName).not.toBe("orphan_client");
    expect(vpn.calls).not.toContain("revoke:old:orphan_client");
  });
});
