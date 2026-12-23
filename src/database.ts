import { PrismaPg } from "@prisma/adapter-pg";
import { randomBytes } from "node:crypto";
import type { Prisma } from "./generated/prisma/client.js";
import { DateTime } from "luxon";
import { campaignId, pilotDeadline } from "./entry-migration.js";
import type { BroadcastChannel, BroadcastRecipient } from "./broadcast-service.js";
import type {
  User,
  VpnConfig,
  LegacyClient,
  MessengerProvider,
  VpnServer,
} from "./generated/prisma/client.js";
import { PrismaClient } from "./generated/prisma/client.js";
import type {
  CompletedTrafficSession,
  LegacyClientRecord,
  PendingRevocationRecord,
  ServerKey,
  ServerTraffic,
  UserRecord,
  VpnConfigRecord,
  VpnServerRecord,
} from "./domain.js";

function mapUser(row: User): UserRecord {
  return {
    id: row.id,
    telegramId: row.telegramId,
    username: row.username,
    firstName: row.firstName,
    gameEnabled: row.gameEnabled,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const ENTRY_GRACE_MS = 60 * 60 * 1000;

async function entryDeadline(tx: Prisma.TransactionClient, configId: string) {
  const pending = await tx.pendingRevocation.findFirst({
    where: { configId, scheduledAt: { gt: new Date() } },
    orderBy: { scheduledAt: "desc" },
    select: { scheduledAt: true },
  });
  return pending?.scheduledAt;
}

async function lockActiveConfig(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM vpn_configs WHERE id = ${id}::uuid FOR UPDATE`;
  const config = await tx.vpnConfig.findUniqueOrThrow({ where: { id } });
  if (config.status !== "active" || config.revokedAt ||
      (config.expiresAt !== null && config.expiresAt.getTime() <= Date.now())) {
    throw new Error("Срок действия конфига истёк");
  }
  return config;
}

function mapConfig(row: VpnConfig): VpnConfigRecord {
  return {
    id: row.id,
    userId: row.userId,
    displayName: row.displayName,
    clientName: row.clientName,
    serverKey: row.serverKey,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    status: row.status,
    isLegacy: row.isLegacy,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    hiddenAt: row.hiddenAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapLegacy(row: LegacyClient): LegacyClientRecord {
  return {
    id: row.id,
    serverKey: row.serverKey,
    clientName: row.clientName,
    assignedConfigId: row.assignedConfigId,
    discoveredAt: row.discoveredAt.toISOString(),
  };
}

function mapServer(row: VpnServer): VpnServerRecord {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    host: row.host,
    port: row.port,
    sshUser: row.sshUser,
    sshPrivateKey: row.sshPrivateKey,
    hostFingerprint: row.hostFingerprint,
    relayPort: row.relayPort,
    relayManaged: row.relayManaged,
    status: row.status,
    enabled: row.enabled,
    isBuiltin: row.isBuiltin,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function subscriptionDates(expiresAt: string | null, hiddenAt: string | null) {
  return {
    expiresAt: expiresAt === null ? null : new Date(expiresAt),
    hiddenAt: hiddenAt === null ? null : new Date(hiddenAt),
  };
}

function configData(config: VpnConfigRecord) {
  return {
    id: config.id,
    userId: config.userId,
    displayName: config.displayName,
    clientName: config.clientName,
    serverKey: config.serverKey,
    ...subscriptionDates(config.expiresAt, config.hiddenAt),
    status: config.status,
    isLegacy: config.isLegacy,
    revokedAt: config.revokedAt ? new Date(config.revokedAt) : null,
    createdAt: new Date(config.createdAt),
    updatedAt: new Date(config.updatedAt),
  };
}

export class AppDatabase {
  readonly prisma: PrismaClient;

  constructor(databaseUrl: string) {
    const adapter = new PrismaPg({ connectionString: databaseUrl, max: 5 });
    this.prisma = new PrismaClient({ adapter });
  }

  async close(): Promise<void> {
    await this.prisma.$disconnect();
  }

  async upsertUser(input: { telegramId: string; username?: string; firstName: string }): Promise<UserRecord> {
    const row = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.upsert({
        where: { telegramId: input.telegramId },
        create: {
          telegramId: input.telegramId,
          username: input.username ?? null,
          firstName: input.firstName,
        },
        update: {
          username: input.username ?? null,
          firstName: input.firstName,
        },
      });
      await tx.messengerIdentity.upsert({
        where: {
          provider_externalId: {
            provider: "telegram",
            externalId: input.telegramId,
          },
        },
        create: {
          userId: user.id,
          provider: "telegram",
          externalId: input.telegramId,
          peerId: input.telegramId,
          username: input.username ?? null,
        },
        update: {
          userId: user.id,
          peerId: input.telegramId,
          username: input.username ?? null,
          canMessage: true,
        },
      });
      return user;
    });
    return mapUser(row);
  }

  async upsertVkUser(input: {
    vkId: string;
    peerId: string;
    username?: string;
    firstName: string;
  }): Promise<UserRecord> {
    const row = await this.prisma.$transaction(async (tx) => {
      const identity = await tx.messengerIdentity.findUnique({
        where: {
          provider_externalId: { provider: "vk", externalId: input.vkId },
        },
        include: { user: true },
      });
      if (identity) {
        await tx.messengerIdentity.update({
          where: { id: identity.id },
          data: {
            peerId: input.peerId,
            username: input.username ?? null,
            canMessage: true,
          },
        });
        return tx.user.update({
          where: { id: identity.userId },
          data: {
            username: identity.user.telegramId
              ? identity.user.username
              : input.username ?? identity.user.username,
            firstName: identity.user.telegramId
              ? identity.user.firstName
              : input.firstName,
          },
        });
      }
      return tx.user.create({
        data: {
          telegramId: null,
          username: input.username ?? null,
          firstName: input.firstName,
          identities: {
            create: {
              provider: "vk",
              externalId: input.vkId,
              peerId: input.peerId,
              username: input.username ?? null,
            },
          },
        },
      });
    });
    return mapUser(row);
  }

  async getUserByVkId(vkId: string): Promise<UserRecord | null> {
    const identity = await this.prisma.messengerIdentity.findUnique({
      where: { provider_externalId: { provider: "vk", externalId: vkId } },
      include: { user: true },
    });
    return identity ? mapUser(identity.user) : null;
  }

  async getUserByTelegramId(telegramId: string): Promise<UserRecord | null> {
    const row = await this.prisma.user.findUnique({ where: { telegramId } });
    return row ? mapUser(row) : null;
  }

  async getUserById(id: number): Promise<UserRecord | null> {
    const row = await this.prisma.user.findUnique({ where: { id } });
    return row ? mapUser(row) : null;
  }

  async setGameEnabled(userId: number, enabled: boolean): Promise<UserRecord> {
    return mapUser(await this.prisma.user.update({
      where: { id: userId },
      data: { gameEnabled: enabled },
    }));
  }

  async searchUsers(query: string): Promise<UserRecord[]> {
    const normalized = query.trim().replace(/^@/, "");
    const rows = await this.prisma.user.findMany({
      where: {
        OR: [
          { telegramId: normalized },
          { username: { equals: normalized, mode: "insensitive" } },
        ],
      },
      orderBy: { updatedAt: "desc" },
      take: 10,
    });
    return rows.map(mapUser);
  }

  async listBroadcastRecipients(excludedTelegramId: string): Promise<string[]> {
    const rows = await this.prisma.user.findMany({
      where: { telegramId: { not: excludedTelegramId } },
      orderBy: { id: "asc" },
      select: { telegramId: true },
    });
    return rows.flatMap(({ telegramId }) => telegramId ? [telegramId] : []);
  }

  async getVkNotificationPeer(userId: number): Promise<number | null> {
    const identity = await this.prisma.messengerIdentity.findUnique({
      where: { userId_provider: { userId, provider: "vk" } },
      select: { peerId: true, canMessage: true },
    });
    return identity?.canMessage && identity.peerId ? Number(identity.peerId) : null;
  }

  async listBroadcastTargets(channel: BroadcastChannel, excludedTelegramId: string): Promise<BroadcastRecipient[]> {
    if (channel === "telegram") {
      const users = await this.prisma.user.findMany({
        where: { telegramId: { not: excludedTelegramId } },
        orderBy: { id: "asc" },
        select: { telegramId: true, username: true },
      });
      return users.flatMap(user => user.telegramId ? [{ id: user.telegramId, username: user.username }] : []);
    }
    const identities = await this.prisma.messengerIdentity.findMany({
      where: { provider: "vk", user: { telegramId: { not: excludedTelegramId } } },
      orderBy: { id: "asc" },
      select: { externalId: true, peerId: true, username: true },
    });
    return identities.map(identity => ({
      id: identity.externalId,
      peerId: identity.peerId ?? identity.externalId,
      username: identity.username,
    }));
  }

  async createAccountLinkToken(input: {
    userId: number;
    provider: MessengerProvider;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.accountLinkToken.deleteMany({
        where: {
          userId: input.userId,
          provider: input.provider,
          consumedAt: null,
        },
      });
      await tx.accountLinkToken.create({ data: input });
    });
  }

  async consumeVkAccountLink(input: {
    tokenHash: string;
    vkId: string;
    peerId: string;
    username?: string;
    firstName: string;
    now?: Date;
  }): Promise<UserRecord | null> {
    const now = input.now ?? new Date();
    const row = await this.prisma.$transaction(async (tx) => {
      const link = await tx.accountLinkToken.findUnique({
        where: { tokenHash: input.tokenHash },
      });
      if (
        !link ||
        link.provider !== "vk" ||
        link.consumedAt ||
        link.expiresAt <= now
      ) return null;

      const existingTarget = await tx.messengerIdentity.findUnique({
        where: {
          userId_provider: { userId: link.userId, provider: "vk" },
        },
      });
      if (existingTarget && existingTarget.externalId !== input.vkId) {
        throw new Error("К этому аккаунту уже привязана другая страница VK");
      }

      const current = await tx.messengerIdentity.findUnique({
        where: {
          provider_externalId: { provider: "vk", externalId: input.vkId },
        },
      });
      if (current && current.userId !== link.userId) {
        await tx.vpnConfig.updateMany({
          where: { userId: current.userId },
          data: { userId: link.userId },
        });
        const moved = await tx.gameProfile.updateMany({
          where: { userId: current.userId, slot: { gt: 0 } },
          data: { userId: link.userId },
        });
        if (moved.count && await tx.gameProfile.count({
          where: { userId: link.userId, slot: { gt: 0 }, status: { not: "revoked" } },
        })) await tx.user.update({ where: { id: link.userId }, data: { gameEnabled: true } });
        await tx.messengerIdentity.update({
          where: { id: current.id },
          data: {
            userId: link.userId,
            peerId: input.peerId,
            username: input.username ?? null,
            canMessage: true,
          },
        });
        const remaining = await tx.messengerIdentity.count({
          where: { userId: current.userId },
        });
        if (remaining === 0) {
          await tx.user.delete({ where: { id: current.userId } });
        }
      } else if (current) {
        await tx.messengerIdentity.update({
          where: { id: current.id },
          data: {
            peerId: input.peerId,
            username: input.username ?? null,
            canMessage: true,
          },
        });
      } else {
        await tx.messengerIdentity.create({
          data: {
            userId: link.userId,
            provider: "vk",
            externalId: input.vkId,
            peerId: input.peerId,
            username: input.username ?? null,
          },
        });
      }

      await tx.accountLinkToken.update({
        where: { id: link.id },
        data: { consumedAt: now },
      });
      return tx.user.findUnique({ where: { id: link.userId } });
    });
    return row ? mapUser(row) : null;
  }

  async insertConfig(config: VpnConfigRecord): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.vpnConfig.create({ data: configData(config) });
      await tx.clientName.upsert({
        where: { name: config.clientName },
        create: { name: config.clientName, configId: config.id },
        update: { configId: config.id },
      });
    });
  }

  async reserveClientName(name: string): Promise<boolean> {
    const inserted = await this.prisma.$executeRaw`
      INSERT INTO "client_names" ("name")
      VALUES (${name})
      ON CONFLICT ("name") DO NOTHING
    `;
    return inserted === 1;
  }

  async insertConfigAndAssignLegacy(config: VpnConfigRecord, legacyId: number): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const legacy = await tx.legacyClient.findFirst({
        where: { id: legacyId, assignedConfigId: null },
        select: { id: true },
      });
      if (!legacy) throw new Error("Этот клиент уже привязан");
      await tx.vpnConfig.create({ data: configData(config) });
      await tx.clientName.upsert({
        where: { name: config.clientName },
        create: { name: config.clientName, configId: config.id },
        update: { configId: config.id },
      });
      await tx.legacyClient.update({ where: { id: legacyId }, data: { assignedConfigId: config.id } });
    });
  }

  async getConfig(id: string): Promise<VpnConfigRecord | null> {
    const row = await this.prisma.vpnConfig.findUnique({ where: { id } });
    return row ? mapConfig(row) : null;
  }

  async listVisibleConfigs(userId: number, now = new Date()): Promise<VpnConfigRecord[]> {
    const rows = await this.prisma.vpnConfig.findMany({
      where: { userId, status: { not: "revoked" }, OR: [{ hiddenAt: null }, { hiddenAt: { gt: now } }] },
      orderBy: [{ expiresAt: "desc" }, { createdAt: "desc" }],
    });
    return rows.map(mapConfig);
  }

  async listConfigsForUserAdmin(userId: number): Promise<VpnConfigRecord[]> {
    const rows = await this.prisma.vpnConfig.findMany({
      where: { userId, status: { not: "revoked" } },
      orderBy: { createdAt: "desc" },
    });
    return rows.map(mapConfig);
  }

  async listReminderCandidates(): Promise<Array<{ config: VpnConfigRecord; user: UserRecord }>> {
    const rows = await this.prisma.vpnConfig.findMany({
      where: { status: "active", expiresAt: { not: null } },
      include: { user: true },
    });
    return rows.map((row) => ({ config: mapConfig(row), user: mapUser(row.user) }));
  }

  async listActiveConfigs(): Promise<VpnConfigRecord[]> {
    return (await this.prisma.vpnConfig.findMany({ where: { status: "active" } })).map(mapConfig);
  }

  async updateDisplayName(id: string, displayName: string): Promise<void> {
    await this.prisma.vpnConfig.update({ where: { id }, data: { displayName } });
  }

  async updateExpiry(id: string, expiresAt: string | null, hiddenAt: string | null): Promise<void> {
    await this.prisma.vpnConfig.update({
      where: { id },
      data: {
        ...subscriptionDates(expiresAt, hiddenAt),
        status: "active",
        revokedAt: null,
      },
    });
  }

  async countExtendableConfigs(): Promise<number> {
    return this.prisma.vpnConfig.count({
      where: { status: "active", revokedAt: null, expiresAt: { not: null } },
    });
  }

  async extendAllActiveConfigs(
    period: { days?: number; months?: number; years?: number }
  ): Promise<number> {
    const configs = await this.prisma.vpnConfig.findMany({
      where: { status: "active", revokedAt: null, expiresAt: { not: null } },
      select: { id: true, expiresAt: true },
    });
    if (configs.length === 0) return 0;

    const updates = await this.prisma.$transaction(
      configs.map(({ id, expiresAt }) => {
        const extended = DateTime.fromJSDate(expiresAt!, { zone: "utc" }).plus(period);
        // A concurrent switch to permanent access must win over a stale bulk extension.
        return this.prisma.vpnConfig.updateMany({
          where: { id, status: "active", revokedAt: null, expiresAt },
          data: {
            expiresAt: extended.toJSDate(),
            hiddenAt: extended.plus({ days: 10 }).toJSDate(),
          },
        });
      })
    );
    return updates.reduce((total, result) => total + result.count, 0);
  }

  async replaceClient(
    id: string,
    clientName: string,
    serverKey: ServerKey,
    expiresAt: string | null,
    hiddenAt: string | null
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.vpnConfig.update({
        where: { id },
        data: {
          clientName,
          serverKey,
          isLegacy: false,
          ...subscriptionDates(expiresAt, hiddenAt),
          status: "active",
          revokedAt: null,
        },
      });
      await tx.clientName.update({ where: { name: clientName }, data: { configId: id } });
    });
  }

  async reserveEntryMigration(config: VpnConfigRecord, newServer: string) {
    return this.prisma.$transaction(async tx => {
      const current = await lockActiveConfig(tx, config.id);
      const existing = await tx.entryMigration.findUnique({ where: { configId: config.id } });
      if (existing && [existing.oldClient, existing.newClient].includes(config.clientName)) return existing;
      if (!existing && current.serverKey === newServer) {
        const revokeAt = await entryDeadline(tx, config.id);
        if (revokeAt) return { current: mapConfig(current), revokeAt };
      }
      if (existing || current.clientName !== config.clientName || current.serverKey !== config.serverKey) {
        throw new Error("Откройте карточку конфига заново");
      }
      const newClient = "mv" + randomBytes(8).toString("hex");
      await tx.clientName.create({ data: { name: newClient, configId: config.id } });
      return tx.entryMigration.create({ data: {
        configId: config.id, oldServer: current.serverKey, oldClient: current.clientName, newServer, newClient,
      } });
    }, { timeout: 60_000 });
  }

  async issueReservedEntry(configId: string, newClient: string, issue: () => Promise<Buffer>) {
    return this.prisma.$transaction(async tx => {
      const current = await lockActiveConfig(tx, configId);
      const m = await tx.entryMigration.findUnique({ where: { configId } });
      if (!m && current.clientName === newClient) {
        const revokeAt = await entryDeadline(tx, configId);
        if (revokeAt) return { file: null, config: mapConfig(current), revokeAt };
      }
      if (!m || m.newClient !== newClient) throw new Error("Этот переход уже завершён");
      // The durable reservation survives a process or SSH failure. The helper can return the same file on retry.
      const file = await issue();
      const record = current.clientName === m.newClient ? current : await tx.vpnConfig.update({
        where: { id: configId, serverKey: m.oldServer, clientName: m.oldClient },
        data: { serverKey: m.newServer, clientName: m.newClient, isLegacy: false },
      });
      const campaign = await tx.entryCampaign.findFirst({ where: {
        id: campaignId, source: m.oldServer, target: m.newServer, startedAt: { not: null },
        canceledAt: null, finishedAt: null,
      } });
      const revokeAt = campaign?.until ?? pilotDeadline(current.userId, configId, m.oldServer, m.oldClient, m.newServer)
        ?? new Date(Date.now() + ENTRY_GRACE_MS);
      await tx.pendingRevocation.create({ data: {
        configId, clientName: m.oldClient, serverKey: m.oldServer, scheduledAt: revokeAt,
      } });
      await tx.entryMigration.delete({ where: { configId } });
      return { file, config: mapConfig(record), revokeAt };
    }, { timeout: 60_000 });
  }

  async replaceClientAndScheduleRevocation(
    id: string,
    clientName: string,
    serverKey: ServerKey,
    expiresAt: string | null,
    hiddenAt: string | null,
    previousServerKey: ServerKey,
    previousClientName: string,
    scheduledAt: string
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.vpnConfig.update({
        where: { id },
        data: {
          clientName,
          serverKey,
          isLegacy: false,
          ...subscriptionDates(expiresAt, hiddenAt),
          status: "active",
          revokedAt: null,
        },
      });
      await tx.clientName.update({
        where: { name: clientName },
        data: { configId: id },
      });
      await tx.pendingRevocation.create({
        data: {
          configId: id,
          serverKey: previousServerKey,
          clientName: previousClientName,
          scheduledAt: new Date(scheduledAt),
        },
      });
    });
  }

  async listDuePendingRevocations(
    now = new Date()
  ): Promise<PendingRevocationRecord[]> {
    const rows = await this.prisma.pendingRevocation.findMany({
      where: { scheduledAt: { lte: now } },
      orderBy: { scheduledAt: "asc" },
    });
    return rows.map((row) => ({
      id: row.id,
      configId: row.configId,
      serverKey: row.serverKey,
      clientName: row.clientName,
      scheduledAt: row.scheduledAt.toISOString(),
      attempts: row.attempts,
    }));
  }

  async completePendingRevocation(id: number): Promise<void> {
    await this.prisma.pendingRevocation.deleteMany({ where: { id } });
  }

  async markPendingRevocationFailed(id: number, error: string): Promise<void> {
    await this.prisma.pendingRevocation.updateMany({
      where: { id },
      data: {
        attempts: { increment: 1 },
        lastError: error.slice(0, 2000),
      },
    });
  }

  async restoreClient(config: VpnConfigRecord): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.vpnConfig.update({
        where: { id: config.id },
        data: {
          clientName: config.clientName,
          serverKey: config.serverKey,
          isLegacy: config.isLegacy,
          ...subscriptionDates(config.expiresAt, config.hiddenAt),
          status: config.status,
          revokedAt: config.revokedAt ? new Date(config.revokedAt) : null,
        },
      });
      await tx.clientName.upsert({
        where: { name: config.clientName },
        create: { name: config.clientName, configId: config.id },
        update: { configId: config.id },
      });
    });
  }

  async importTrafficEvents(
    serverKey: ServerKey,
    events: CompletedTrafficSession[]
  ): Promise<void> {
    if (events.length === 0) return;
    const clientNames = [...new Set(events.map((event) => event.clientName))];
    const mappings = await this.prisma.clientName.findMany({
      where: { name: { in: clientNames } },
      select: { name: true, configId: true },
    });
    const configByClient = new Map(
      mappings.map(({ name, configId }) => [name, configId])
    );
    const batchSize = 500;
    for (let offset = 0; offset < events.length; offset += batchSize) {
      const batch = events.slice(offset, offset + batchSize);
      await this.prisma.trafficEvent.createMany({
        data: batch.map((event) => ({
          serverKey,
          eventId: event.eventId,
          configId: configByClient.get(event.clientName) ?? null,
          clientName: event.clientName,
          uploadBytes: BigInt(event.uploadBytes),
          downloadBytes: BigInt(event.downloadBytes),
          connectedAt: new Date(event.connectedAt * 1000),
          disconnectedAt: new Date(event.disconnectedAt * 1000),
        })),
        skipDuplicates: true,
      });
    }

    await this.prisma.$executeRaw`
      UPDATE "traffic_events" AS events
      SET "config_id" = names."config_id"
      FROM "client_names" AS names
      WHERE events."server_key" = ${serverKey}
        AND events."config_id" IS NULL
        AND names."name" = events."client_name"
        AND names."config_id" IS NOT NULL
    `;
  }

  async trafficForConfig(configId: string): Promise<ServerTraffic> {
    const totals = await this.prisma.trafficEvent.aggregate({
      where: { configId },
      _sum: { uploadBytes: true, downloadBytes: true },
    });
    return {
      uploadBytes: Number(totals._sum.uploadBytes ?? 0n),
      downloadBytes: Number(totals._sum.downloadBytes ?? 0n),
    };
  }

  async clientNamesForConfig(configId: string): Promise<string[]> {
    return (
      await this.prisma.clientName.findMany({
        where: { configId },
        select: { name: true },
      })
    ).map((row) => row.name);
  }

  async completedTrafficByServer(): Promise<Record<ServerKey, ServerTraffic>> {
    const rows = await this.prisma.trafficEvent.groupBy({
      by: ["serverKey"],
      _sum: { uploadBytes: true, downloadBytes: true },
    });
    const result: Record<ServerKey, ServerTraffic> = {};
    for (const row of rows) {
      result[row.serverKey] = {
        uploadBytes: Number(row._sum.uploadBytes ?? 0n),
        downloadBytes: Number(row._sum.downloadBytes ?? 0n),
      };
    }
    return result;
  }

  async trafficByConfigIds(configIds: string[]): Promise<Map<string, ServerTraffic>> {
    const result = new Map<string, ServerTraffic>();
    if (configIds.length === 0) return result;
    const rows = await this.prisma.trafficEvent.groupBy({
      by: ["configId"],
      where: { configId: { in: configIds } },
      _sum: { uploadBytes: true, downloadBytes: true },
    });
    for (const row of rows) {
      if (!row.configId) continue;
      result.set(row.configId, {
        uploadBytes: Number(row._sum.uploadBytes ?? 0n),
        downloadBytes: Number(row._sum.downloadBytes ?? 0n),
      });
    }
    return result;
  }

  async updateInactiveExpiry(id: string, expiresAt: string | null, hiddenAt: string | null): Promise<void> {
    await this.prisma.vpnConfig.update({
      where: { id },
      data: subscriptionDates(expiresAt, hiddenAt),
    });
  }

  async markExpired(id: string, certificateRevoked: boolean): Promise<void> {
    await this.endAccess(id, { status: "expired", revokedAt: certificateRevoked ? new Date() : null });
  }

  async markRevoked(id: string): Promise<void> {
    const now = new Date();
    await this.endAccess(id, { status: "revoked", revokedAt: now, hiddenAt: now });
  }

  private async endAccess(id: string, data: Prisma.VpnConfigUpdateInput): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.vpnConfig.update({ where: { id }, data }),
      this.prisma.pendingRevocation.updateMany({
        where: { configId: id, scheduledAt: { gt: now } },
        data: { scheduledAt: now },
      }),
    ]);
  }

  async notificationWasSent(configId: string, kind: string, localDate: string): Promise<boolean> {
    return Boolean(await this.prisma.notification.findUnique({
      where: { configId_kind_localDate: { configId, kind, localDate } },
      select: { id: true },
    }));
  }

  async markNotificationsSent(
    items: Array<{ configId: string; kind: string }>,
    localDate: string
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      for (const { configId, kind } of items) {
        await tx.notification.upsert({
          where: { configId_kind_localDate: { configId, kind, localDate } },
          create: { configId, kind, localDate },
          update: {},
        });
      }
    });
  }

  async syncLegacyClients(serverKey: ServerKey, clientNames: string[]): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.legacyClient.deleteMany({ where: { serverKey, assignedConfigId: null } });
      for (const clientName of clientNames) {
        await tx.clientName.upsert({
          where: { name: clientName },
          create: { name: clientName },
          update: {},
        });
        await tx.legacyClient.upsert({
          where: { serverKey_clientName: { serverKey, clientName } },
          create: { serverKey, clientName, discoveredAt: now },
          update: { discoveredAt: now },
        });
      }
    });
  }

  async listUnassignedLegacyClients(serverKey: ServerKey): Promise<LegacyClientRecord[]> {
    const rows = await this.prisma.legacyClient.findMany({
      where: { serverKey, assignedConfigId: null },
      orderBy: { clientName: "asc" },
    });
    return rows.map(mapLegacy);
  }

  async getLegacyClient(id: number): Promise<LegacyClientRecord | null> {
    const row = await this.prisma.legacyClient.findUnique({ where: { id } });
    return row ? mapLegacy(row) : null;
  }

  async nextConfigNumber(userId: number): Promise<number> {
    return await this.prisma.vpnConfig.count({ where: { userId } }) + 1;
  }

  async stats(): Promise<{
    telegramUsers: number;
    linkedVkUsers: number;
    active: number;
    expired: number;
    perServer: Record<ServerKey, number>;
  }> {
    const now = new Date();
    const [telegramUsers, linkedVkUsers, active, expired, grouped] =
      await Promise.all([
        this.prisma.user.count({ where: { telegramId: { not: null } } }),
        this.prisma.messengerIdentity.count({
          where: {
            provider: "vk",
            user: { telegramId: { not: null } },
          },
        }),
        this.prisma.vpnConfig.count({
          where: { status: "active", OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        }),
        this.prisma.vpnConfig.count({
          where: {
            status: { not: "revoked" },
            expiresAt: { lte: now },
            hiddenAt: { gt: now },
          },
        }),
        this.prisma.vpnConfig.groupBy({
          by: ["serverKey"],
          where: { status: { not: "revoked" } },
          _count: { _all: true },
        }),
      ]);
    const perServer: Record<ServerKey, number> = {};
    for (const row of grouped) perServer[row.serverKey] = row._count._all;
    return { telegramUsers, linkedVkUsers, active, expired, perServer };
  }

  async listServers(): Promise<VpnServerRecord[]> {
    const rows = await this.prisma.vpnServer.findMany({
      orderBy: [{ isBuiltin: "desc" }, { id: "asc" }],
    });
    return rows.map(mapServer);
  }

  async getServerByKey(key: string): Promise<VpnServerRecord | null> {
    const row = await this.prisma.vpnServer.findUnique({ where: { key } });
    return row ? mapServer(row) : null;
  }

  async getServerByHost(host: string): Promise<VpnServerRecord | null> {
    const row = await this.prisma.vpnServer.findFirst({ where: { host } });
    return row ? mapServer(row) : null;
  }

  async upsertBuiltinServer(input: {
    key: string;
    name: string;
    host: string;
    port: number;
    sshUser: string;
    sshPrivateKey: string;
    hostFingerprint: string;
  }): Promise<VpnServerRecord> {
    const row = await this.prisma.vpnServer.upsert({
      where: { key: input.key },
      create: {
        key: input.key,
        name: input.name,
        host: input.host,
        port: input.port,
        sshUser: input.sshUser,
        sshPrivateKey: input.sshPrivateKey,
        hostFingerprint: input.hostFingerprint,
        status: "ready",
        enabled: true,
        isBuiltin: true,
      },
      update: {
        name: input.name,
        host: input.host,
        port: input.port,
        sshUser: input.sshUser,
        sshPrivateKey: input.sshPrivateKey,
        hostFingerprint: input.hostFingerprint,
      },
    });
    return mapServer(row);
  }

  async createServerPlaceholder(input: {
    key: string;
    name: string;
    host: string;
    port: number;
    sshUser: string;
    sshPrivateKey: string;
    hostFingerprint: string;
    relayPort?: number;
    relayManaged?: boolean;
  }): Promise<VpnServerRecord> {
    const row = await this.prisma.vpnServer.create({
      data: {
        key: input.key,
        name: input.name,
        host: input.host,
        port: input.port,
        sshUser: input.sshUser,
        sshPrivateKey: input.sshPrivateKey,
        hostFingerprint: input.hostFingerprint,
        relayPort: input.relayPort ?? null,
        relayManaged: input.relayManaged ?? true,
        status: "pending",
        enabled: false,
        isBuiltin: false,
      },
    });
    return mapServer(row);
  }

  async updateServer(key: string, data: {
    name?: string;
    host?: string;
    port?: number;
    sshUser?: string;
    sshPrivateKey?: string;
    hostFingerprint?: string;
    relayPort?: number | null;
    relayManaged?: boolean;
    enabled?: boolean;
    status?: "ready" | "pending" | "error";
    lastError?: string | null;
  }): Promise<VpnServerRecord> {
    const row = await this.prisma.vpnServer.update({ where: { key }, data });
    return mapServer(row);
  }

  async deleteServer(key: string): Promise<{
    configs: number;
    legacyClients: number;
    pendingRevocations: number;
  }> {
    return this.prisma.$transaction(async (tx) => {
      const server = await tx.vpnServer.findUnique({
        where: { key },
        select: { key: true },
      });
      if (!server) throw new Error("Сервер не найден");
      const [configs, legacyClients, pendingRevocations] = await Promise.all([
        tx.vpnConfig.count({ where: { serverKey: key } }),
        tx.legacyClient.count({ where: { serverKey: key } }),
        tx.pendingRevocation.count({ where: { serverKey: key } }),
      ]);
      await tx.pendingRevocation.deleteMany({ where: { serverKey: key } });
      await tx.legacyClient.deleteMany({ where: { serverKey: key } });
      await tx.vpnServer.delete({ where: { key } });
      return { configs, legacyClients, pendingRevocations };
    });
  }

  async serverDeletionImpact(key: string): Promise<{
    configs: number;
    legacyClients: number;
    pendingRevocations: number;
  }> {
    const [configs, legacyClients, pendingRevocations] = await Promise.all([
      this.prisma.vpnConfig.count({ where: { serverKey: key } }),
      this.prisma.legacyClient.count({ where: { serverKey: key } }),
      this.prisma.pendingRevocation.count({ where: { serverKey: key } }),
    ]);
    return { configs, legacyClients, pendingRevocations };
  }

  async maxDynamicServerId(): Promise<number> {
    const [servers, configs, legacyClients, trafficEvents, pendingRevocations] =
      await Promise.all([
      this.prisma.vpnServer.findMany({
        where: { key: { startsWith: "srv_" } },
        select: { key: true },
      }),
      this.prisma.vpnConfig.findMany({
        where: { serverKey: { startsWith: "srv_" } },
        distinct: ["serverKey"],
        select: { serverKey: true },
      }),
      this.prisma.legacyClient.findMany({
        where: { serverKey: { startsWith: "srv_" } },
        distinct: ["serverKey"],
        select: { serverKey: true },
      }),
      this.prisma.trafficEvent.findMany({
        where: { serverKey: { startsWith: "srv_" } },
        distinct: ["serverKey"],
        select: { serverKey: true },
      }),
      this.prisma.pendingRevocation.findMany({
        where: { serverKey: { startsWith: "srv_" } },
        distinct: ["serverKey"],
        select: { serverKey: true },
      }),
      ]);
    const keys = new Set<string>();
    for (const { key } of servers) keys.add(key);
    for (const { serverKey } of [
      ...configs,
      ...legacyClients,
      ...trafficEvents,
      ...pendingRevocations,
    ]) keys.add(serverKey);
    let max = 0;
    for (const key of keys) {
      const value = Number(key.slice(4));
      if (Number.isSafeInteger(value) && value > max) max = value;
    }
    return max;
  }

  async nextRelayPort(start: number, end: number): Promise<number> {
    const rows = await this.prisma.vpnServer.findMany({
      where: { relayPort: { not: null } },
      select: { relayPort: true },
    });
    const used = new Set(rows.flatMap((row) =>
      row.relayPort === null ? [] : [row.relayPort]
    ));
    for (let port = start; port <= end; port += 1) {
      if (!used.has(port)) return port;
    }
    throw new Error(`Нет свободных relay-портов в диапазоне ${start}–${end}`);
  }
}
