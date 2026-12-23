import { randomInt, randomUUID } from "node:crypto";
import { AppDatabase } from "./database.js";
import type {
  LegacyClientRecord,
  ServerKey,
  UserRecord,
  VpnConfigRecord,
} from "./domain.js";
import { vpnFileName } from "./file-name.js";
import { DateTime } from "luxon";
import { hiddenAtFromExpiry, isExpired, isRevocationDue } from "./time.js";
import type { VpnServerTarget } from "./openvpn.js";
import type { VpnProfileOptions } from "./config.js";
import { prepareVpnProfile } from "./vpn-profile.js";
import { hasEntryTrial } from "./entry-trial.js";
import type { ActiveTrafficSession } from "./domain.js";

export interface VpnOperations {
  ensureMigrationClient?(server: VpnServerTarget, clientName: string): Promise<Buffer>;
  activeSessions?(server: VpnServerTarget): Promise<ActiveTrafficSession[]>;
  createClient(server: VpnServerTarget, clientName: string): Promise<Buffer>;
  downloadClient(server: VpnServerTarget, clientName: string): Promise<Buffer>;
  revokeClient(server: VpnServerTarget, clientName: string): Promise<void>;
  suspendClient(server: VpnServerTarget, clientName: string): Promise<"suspended" | "revoked">;
  resumeClient(server: VpnServerTarget, clientName: string): Promise<"resumed" | "unchanged" | "revoked">;
  listClients(server: VpnServerTarget): Promise<string[]>;
}

export interface ServerResolver {
  resolveTarget(serverKey: ServerKey): Promise<VpnServerTarget | null>;
  usableTargets(): Promise<VpnServerTarget[]>;
}

const CLIENT_NAME_LENGTH = 12;
const CLIENT_NAME_ALPHABET = "abcdefghijklmnopqrstuvwxyz";
const RECREATE_GRACE_PERIOD_MS = 5 * 60 * 1000;

function expiredOnRetiredEntry(config: VpnConfigRecord): boolean {
  return config.status === "expired" && config.serverKey === process.env.VPN_RETIRED_ENTRY_KEY;
}

function randomClientName(): string {
  return Array.from(
    { length: CLIENT_NAME_LENGTH },
    () => CLIENT_NAME_ALPHABET[randomInt(CLIENT_NAME_ALPHABET.length)]!
  ).join("");
}

export class ConfigService {
  private readonly rotationLocks = new Set<string>();
  private expiryQueue: Promise<void> = Promise.resolve();

  private async withExpiryLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.expiryQueue;
    let release!: () => void;
    this.expiryQueue = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  constructor(
    private readonly db: AppDatabase,
    private readonly vpn: VpnOperations,
    private readonly servers: ServerResolver,
    private readonly profileOptions: VpnProfileOptions = {
      relay: undefined,
      blockIpv6: false,
    }
  ) {}

  async issue(user: UserRecord, expiresAt: string | null): Promise<VpnConfigRecord> {
    const target = await this.selectIssueTarget();
    const { clientName } = await this.createUniqueClient(target);
    const now = new Date().toISOString();
    const record: VpnConfigRecord = {
      id: randomUUID(),
      userId: user.id,
      displayName: `VPN #${await this.db.nextConfigNumber(user.id)}`,
      clientName,
      serverKey: target.key,
      expiresAt,
      status: "active",
      isLegacy: false,
      revokedAt: null,
      hiddenAt: hiddenAtFromExpiry(expiresAt),
      createdAt: now,
      updatedAt: now,
    };

    try {
      await this.db.insertConfig(record);
      return record;
    } catch (error) {
      await this.vpn
        .revokeClient(target, clientName)
        .catch((rollbackError: unknown) => {
          console.error(
            "Не удалось отозвать клиент после ошибки БД",
            rollbackError
          );
        });
      throw error;
    }
  }

  async bindLegacy(
    user: UserRecord,
    legacy: LegacyClientRecord,
    expiresAt: string | null
  ): Promise<VpnConfigRecord> {
    if (legacy.assignedConfigId) throw new Error("Этот клиент уже привязан");
    if (!(await this.servers.resolveTarget(legacy.serverKey)))
      throw new Error("Сервер этого клиента не подключён к боту");
    const now = new Date().toISOString();
    const record: VpnConfigRecord = {
      id: randomUUID(),
      userId: user.id,
      displayName: vpnFileName(legacy.clientName),
      clientName: legacy.clientName,
      serverKey: legacy.serverKey,
      expiresAt,
      status: "active",
      isLegacy: true,
      revokedAt: null,
      hiddenAt: hiddenAtFromExpiry(expiresAt),
      createdAt: now,
      updatedAt: now,
    };
    await this.db.insertConfigAndAssignLegacy(record, legacy.id);
    return record;
  }

  async download(config: VpnConfigRecord): Promise<Buffer> {
    if (config.status !== "active" || isExpired(config.expiresAt)) {
      throw new Error("Срок действия конфига истёк");
    }
    const target = await this.requireTarget(config.serverKey);
    return prepareVpnProfile(
      await this.vpn.downloadClient(target, config.clientName),
      await this.profileOptionsFor(target)
    );
  }

  async downloadExisting(config: VpnConfigRecord): Promise<Buffer> {
    if (config.status === "revoked") {
      throw new Error("Конфиг отозван");
    }
    const target = await this.requireTarget(config.serverKey);
    return prepareVpnProfile(
      await this.vpn.downloadClient(target, config.clientName),
      await this.profileOptionsFor(target)
    );
  }

  async changeExpiry(
    config: VpnConfigRecord,
    expiresAt: string | null
  ): Promise<VpnConfigRecord> {
    return this.withExpiryLock(async () => {
      const current = await this.db.getConfig(config.id);
      if (!current || current.status === "revoked") throw new Error("Конфиг отозван");
      return this.changeCurrentExpiry(current, expiresAt);
    });
  }

  async suspendExpired(id: string, now: DateTime<true>): Promise<void> {
    await this.withExpiryLock(async () => {
      const current = await this.db.getConfig(id);
      if (!current || current.status !== "active" || !isRevocationDue(current.expiresAt, now)) return;
      const target = await this.requireTarget(current.serverKey);
      const state = await this.vpn.suspendClient(target, current.clientName);
      await this.db.markExpired(id, state === "revoked");
    });
  }

  async extendAllActiveConfigs(period: { days?: number; months?: number; years?: number }): Promise<number> {
    return this.withExpiryLock(() => this.db.extendAllActiveConfigs(period));
  }

  private async changeCurrentExpiry(config: VpnConfigRecord, expiresAt: string | null): Promise<VpnConfigRecord> {
    const hiddenAt = hiddenAtFromExpiry(expiresAt);
    const needsResume = config.status === "expired" || isRevocationDue(config.expiresAt);
    // Keep overdue profiles suspended when editing their date to another overdue date.
    if (needsResume && isExpired(expiresAt)) {
      await this.db.updateInactiveExpiry(config.id, expiresAt, hiddenAt);
      return (await this.db.getConfig(config.id))!;
    }
    // Only the explicitly retired entry may bypass resuming a suspended certificate.
    const retired = expiredOnRetiredEntry(config);
    const successor = process.env.VPN_REISSUE_SERVER_KEY;
    if (retired && (!successor || successor === config.serverKey)) {
      throw new Error("Для продления нужен новый сервер входа");
    }
    const resumeTarget = needsResume && !config.revokedAt && !retired
      ? await this.requireTarget(config.serverKey)
      : null;
    const resumed = resumeTarget ? await this.vpn.resumeClient(resumeTarget, config.clientName) : "unchanged";
    if (retired || config.revokedAt || resumed === "revoked") {
      const target = await this.selectIssueTarget(config.serverKey);
      const { clientName: newClientName } = await this.createUniqueClient(target);
      try {
        await this.db.replaceClient(
          config.id,
          newClientName,
          target.key,
          expiresAt,
          hiddenAt
        );
      } catch (error) {
        await this.vpn
          .revokeClient(target, newClientName)
          .catch((rollbackError: unknown) => {
            console.error(
              "Не удалось отозвать новый клиент после ошибки продления",
              rollbackError
            );
          });
        throw error;
      }
    } else {
      try {
        await this.db.updateExpiry(config.id, expiresAt, hiddenAt);
      } catch (error) {
        if (resumed === "resumed" && resumeTarget)
          await this.vpn.suspendClient(resumeTarget, config.clientName).catch(console.error);
        throw error;
      }
    }
    return (await this.db.getConfig(config.id))!;
  }

  async recreate(
    config: VpnConfigRecord,
    targetServerKey: ServerKey
  ): Promise<{
    config: VpnConfigRecord;
    file: Buffer;
  }> {
    if (config.status !== "active" || isExpired(config.expiresAt)) {
      throw new Error("Срок действия конфига истёк");
    }
    const target = await this.servers.resolveTarget(targetServerKey);
    if (!target) throw new Error("Выбранный VPN-сервер не настроен");
    return this.recreateOnServer(config, target, true);
  }

  async rotate(
    config: VpnConfigRecord,
    expectedClientName: string
  ): Promise<{ config: VpnConfigRecord; file: Buffer }> {
    if (this.rotationLocks.has(config.id)) throw new Error("Перевыпуск уже выполняется");
    this.rotationLocks.add(config.id);
    try {
      const current = await this.db.getConfig(config.id);
      if (!current || current.clientName !== expectedClientName) {
        throw new Error("Файл уже был перевыпущен. Откройте конфиг заново.");
      }
      if (current.status !== "active" || isExpired(current.expiresAt)) {
        throw new Error("Просроченный конфиг нельзя перевыпустить");
      }
      if (process.env.VPN_REISSUE_SERVER_KEY) throw new Error("Откройте карточку для перехода на новый вход");
      if (hasEntryTrial(current)) throw new Error("Откройте карточку для получения тестового файла");
      const target = await this.requireTarget(current.serverKey);
      return this.recreateOnServer(current, target);
    } finally {
      this.rotationLocks.delete(config.id);
    }
  }

  async stageEntry(config: VpnConfigRecord) {
    const key = process.env.VPN_REISSUE_SERVER_KEY;
    if (!key || !this.vpn.ensureMigrationClient) throw new Error("Новый вход недоступен");
    const target = await this.requireTarget(key);
    const m = await this.db.reserveEntryMigration(config, key);
    if ("current" in m) return { config: m.current, file: await this.download(m.current), revokeAt: m.revokeAt };
    if (m.newServer !== key) throw new Error("Изменились настройки входа");
    const { file, config: updated, revokeAt } = await this.db.issueReservedEntry(config.id, m.newClient, async () =>
      prepareVpnProfile(await this.vpn.ensureMigrationClient!(target, m.newClient), await this.profileOptionsFor(target)));
    return { file: file ?? await this.download(updated), config: updated, revokeAt };
  }

  async moveToServer(
    config: VpnConfigRecord,
    targetServerKey: ServerKey
  ): Promise<{
    config: VpnConfigRecord;
    file: Buffer;
  }> {
    if (config.status !== "active" || isExpired(config.expiresAt)) {
      throw new Error("Срок действия конфига истёк");
    }
    if (config.serverKey === targetServerKey) {
      throw new Error("Конфиг уже находится на выбранном сервере");
    }
    const target = await this.servers.resolveTarget(targetServerKey);
    if (!target) throw new Error("Выбранный VPN-сервер не настроен");
    return this.recreateOnServer(config, target);
  }

  private async recreateOnServer(
    config: VpnConfigRecord,
    target: VpnServerTarget,
    delayedRevocation = false
  ): Promise<{
    config: VpnConfigRecord;
    file: Buffer;
  }> {
    if (target.key === process.env.VPN_REISSUE_SERVER_KEY) throw new Error("Используйте кнопку «Перевыпустить файл» для перехода на новую Москву.");
    const previous = delayedRevocation
      ? null
      : await this.servers.resolveTarget(config.serverKey);
    const { clientName: newClientName, file } =
      await this.createUniqueClient(target);
    try {
      if (delayedRevocation) {
        await this.db.replaceClientAndScheduleRevocation(
          config.id,
          newClientName,
          target.key,
          config.expiresAt,
          config.hiddenAt,
          config.serverKey,
          config.clientName,
          new Date(Date.now() + RECREATE_GRACE_PERIOD_MS).toISOString()
        );
      } else {
        await this.db.replaceClient(
          config.id,
          newClientName,
          target.key,
          config.expiresAt,
          config.hiddenAt
        );
      }
    } catch (error) {
      await this.vpn
        .revokeClient(target, newClientName)
        .catch((rollbackError: unknown) => {
          console.error(
            "Не удалось отозвать новый клиент после ошибки пересоздания",
            rollbackError
          );
        });
      throw error;
    }

    if (delayedRevocation) {
      return {
        config: (await this.db.getConfig(config.id))!,
        file,
      };
    }

    if (!previous) {
      console.info(
        `Конфиг ${config.id} перенесён без отзыва старого клиента: сервер ${config.serverKey} удалён или недоступен`
      );
      return {
        config: (await this.db.getConfig(config.id))!,
        file,
      };
    }

    try {
      await this.vpn.revokeClient(previous, config.clientName);
    } catch (error) {
      await this.db.restoreClient(config);
      await this.vpn
        .revokeClient(target, newClientName)
        .catch((rollbackError: unknown) => {
          console.error(
            "Не удалось отозвать новый клиент после отката пересоздания",
            rollbackError
          );
        });
      throw error;
    }

    return {
      config: (await this.db.getConfig(config.id))!,
      file,
    };
  }

  async revoke(config: VpnConfigRecord): Promise<void> {
    await this.withExpiryLock(async () => {
      const current = await this.db.getConfig(config.id);
      if (!current || current.status === "revoked") return;
      if (!current.revokedAt && !expiredOnRetiredEntry(current)) {
        const target = await this.requireTarget(current.serverKey);
        await this.vpn.revokeClient(target, current.clientName);
      }
      await this.db.markRevoked(current.id);
    });
  }

  private async createUniqueClient(target: VpnServerTarget): Promise<{
    clientName: string;
    file: Buffer;
  }> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const clientName = randomClientName();
      if (!(await this.db.reserveClientName(clientName))) continue;
      const file = prepareVpnProfile(
        await this.vpn.createClient(target, clientName),
        await this.profileOptionsFor(target)
      );
      return { clientName, file };
    }
    throw new Error("Не удалось сгенерировать уникальное имя VPN-конфига");
  }

  private async requireTarget(serverKey: ServerKey): Promise<VpnServerTarget> {
    const target = await this.servers.resolveTarget(serverKey);
    if (!target) throw new Error("VPN-сервер этого конфига не подключён к боту");
    return target;
  }

  private async profileOptionsFor(target: VpnServerTarget): Promise<VpnProfileOptions> {
    return {
      ...this.profileOptions,
      relay: target.relay ?? this.profileOptions.relay,
    };
  }

  private async selectIssueTarget(previousServerKey?: ServerKey): Promise<VpnServerTarget> {
    const entryKey = process.env.VPN_REISSUE_SERVER_KEY;
    if (entryKey) return this.requireTarget(entryKey);
    if (previousServerKey) {
      const previous = await this.servers.resolveTarget(previousServerKey);
      if (previous) return previous;
    }

    const candidates = await this.servers.usableTargets();
    const available: Array<{ target: VpnServerTarget; clients: number }> = [];
    for (const target of candidates) {
      try {
        available.push({
          target,
          clients: (await this.vpn.listClients(target)).length,
        });
      } catch (error) {
        console.error(`VPN-сервер ${target.key} недоступен для выдачи`, error);
      }
    }

    if (available.length === 0) {
      throw new Error("Нет доступных VPN-серверов для выдачи конфига");
    }
    available.sort(
      (left, right) =>
        left.clients - right.clients || left.target.key.localeCompare(right.target.key)
    );
    return available[0]!.target;
  }
}
