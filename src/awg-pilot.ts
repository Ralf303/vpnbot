import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AppDatabase } from "./database.js";

// This is a binding to the existing, immutable admin slot. Never provision peers here.
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const manifest = z.object({
  telegramId: z.string().regex(/^[1-9]\d+$/),
  userId: z.number().int().positive(),
  createdAt: z.string().datetime(),
  slot: z.literal(0),
  file: hash, peer: hash, label: z.string().regex(/^[A-Za-z0-9_-]{1,15}$/),
}).strict();
const heartbeat = z.object({
  peer: hash, observedAt: z.number().int().positive(), handshakeAt: z.number().int().nonnegative(),
}).strict();
export const pilotEnabled = () => process.env.AWG_OWNER_PILOT === "1";
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
type Action = "bound" | "invited" | "delivered" | "claimed" | "confirmed";

export class AwgPilot {
  private constructor(
    private db: AppDatabase, private record: z.infer<typeof manifest>,
    private dir: string, private pulse: string,
  ) {}
  static async open(db: AppDatabase, ownerId: string,
    dir = "/run/secrets/awg_pilot", pulse = "/run/awg-activity/activity.json") {
    const record = manifest.parse(JSON.parse(await readFile(join(dir, "binding.json"), "utf8")));
    if (record.telegramId !== ownerId) throw Error("Wrong pilot owner");
    return new AwgPilot(db, record, dir, pulse);
  }
  private key(action: Action | "") {
    return `awg:v1:${this.record.slot}:${this.record.userId}:${this.record.createdAt}:${this.record.peer}:${this.record.file}:${action}`;
  }
  private event(action: Action) {
    return {requestId: this.key(action), slot: 0, action: "awg-" + action};
  }
  private async profile() {
    await this.db.prisma.gameProfile.findFirstOrThrow({
      where: {slot: 0, userId: this.record.userId, user: {telegramId: this.record.telegramId},
        createdAt: new Date(this.record.createdAt), issued: true, status: "active", syncAction: null, expiresAt: null},
      select: {slot: true},
    });
    const file = await readFile(join(this.dir, "profile.conf"));
    if (file.length < 100 || file.length > 16384 || sha(file) !== this.record.file)
      throw Error("Pilot profile mismatch");
    return {file, name: this.record.label};
  }
  // CLI only. Neither startup nor an inline callback can bind a different profile.
  async bind() {
    await this.profile();
    await this.db.prisma.gameEvent.createMany({data: [this.event("bound")], skipDuplicates: true});
  }
  async state() {
    const {name} = await this.profile();
    const events = await this.db.prisma.gameEvent.findMany({
      where: {slot: 0, requestId: {startsWith: this.key("")}},
      select: {requestId: true, createdAt: true},
    });
    const at = (action: Action) => events.find(e => e.requestId === this.key(action))?.createdAt;
    if (!at("bound")) throw Error("Pilot not bound");
    const last = await this.activity();
    return {name, userId: this.record.userId, last, invited: at("invited"), delivered: at("delivered"), claimed: at("claimed"), confirmed: at("confirmed")};
  }
  private async activity(): Promise<number | null> {
    try {
      const d = heartbeat.parse(JSON.parse(await readFile(this.pulse, "utf8")));
      const age = Date.now()/1000 - d.observedAt;
      if (d.peer !== this.record.peer || age < -10 || age > 150 || d.handshakeAt > d.observedAt) return null;
      return d.handshakeAt * 1000;
    } catch { return null; }
  }
  async remember(action: "invited" | "confirmed") {
    const state = await this.state();
    if (action === "confirmed" && !state.delivered) throw Error("No delivered file");
    await this.db.prisma.gameEvent.createMany({data: [this.event(action)], skipDuplicates: true});
  }
  async deliver(once: boolean, send: (bytes: Buffer) => Promise<void>) {
    const {file} = await this.profile();
    // A Telegram failure rolls back the claim. A separate lock never blocks billing or VPN sync.
    return this.db.prisma.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ok: boolean}[]>`SELECT pg_try_advisory_xact_lock(75125, 0) AS ok`;
      if (!row?.ok) return "busy" as const;
      const has = (action: Action) => tx.gameEvent.findUnique({where: {requestId: this.key(action)}});
      if (!(await has("bound"))) throw Error("Pilot not bound");
      if (once && await has("claimed")) return "duplicate" as const;
      await send(file);
      await tx.gameEvent.createMany({
        data: once ? [this.event("delivered"), this.event("claimed")] : [this.event("delivered")],
        skipDuplicates: true,
      });
      return "sent" as const;
    }, {timeout: 30000});
  }
}
