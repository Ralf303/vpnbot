import { consumeVkAccountLinkCode, isVkAccountLinkCode } from "./account-link.js";
import type { AppDatabase } from "./database.js";
import type { ConfigService } from "./config-service.js";
import { hasEntryTrial, readEntryTrial, trialCaption, trialPrompt } from "./entry-trial.js";
import { entryInstructions } from "./entry-migration.js";
import { recordDelivery } from "./migration-stats.js";
import type { UserRecord, VpnConfigRecord } from "./domain.js";
import { labeledVpnFileName } from "./file-name.js";
import type { ServerManager } from "./server-manager.js";
import type { EgressService } from "./egress-service.js";
import type { GameSubscriptionService } from "./game-subscription.js";
import type { GameProfileService } from "./game-profile-service.js";
import { EgressAdmin, type EmergencyReply } from "./egress-admin.js";
import { formatValidity, isExpired } from "./time.js";
import type { TrafficService } from "./traffic-service.js";
import {
  VkApiClient,
  type VkLongPollServer,
  type VkLongPollUpdate,
  type VkUserProfile,
} from "./vk-api.js";

const CONFIG_PAGE_SIZE = 5;
const BULK_FILE_DELAY_MS = 500;
const LINK_REQUIRED_MESSAGE = [
  "🔗 Сначала свяжите VK с Telegram.",
  "",
  "Откройте Telegram-бота, нажмите «Связать VK», получите одноразовый код и отправьте его сюда отдельным сообщением.",
].join("\n");

interface VkMessage {
  from_id: number;
  peer_id: number;
  text: string;
  payload?: string;
}

interface VkMessageEvent {
  event_id: string;
  user_id: number;
  peer_id: number;
  conversation_message_id?: number;
  payload?: unknown;
}

export interface VkAction {
  a: string;
  id?: string;
  server?: string;
  page?: number;
}

export interface VkButton {
  label: string;
  action: VkAction;
  color?: "primary" | "secondary" | "positive" | "negative";
}

export class VkBot {
  private abortController: AbortController | null = null;
  private readonly profiles = new Map<number, VkUserProfile>();
  private readonly pendingRename = new Map<string, string>();
  private readonly operationLocks = new Set<string>();
  private readonly emergency: EgressAdmin | undefined;

  constructor(
    private readonly api: VkApiClient,
    private readonly db: AppDatabase,
    private readonly configService: ConfigService,
    private readonly trafficService: TrafficService,
    private readonly serverManager: ServerManager,
    private readonly timezone: string,
    private readonly options: { egress?: EgressService | undefined; adminTelegramId?: string | undefined; adminVkId?: string | undefined; gameProfiles?: GameProfileService | undefined; subscriptions?: GameSubscriptionService | undefined } = {}
  ) { this.emergency = options.egress ? new EgressAdmin(options.egress) : undefined; }

  private async isEmergencyAdmin(vkId: number, peerId: number): Promise<boolean> {
    if (vkId !== peerId || !this.emergency) return false;
    if (this.options.adminVkId === String(vkId)) return true;
    const user = await this.db.getUserByVkId(String(vkId));
    return Boolean(this.options.adminTelegramId && user?.telegramId === this.options.adminTelegramId);
  }

  private emergencyReply(peerId: number): EmergencyReply {
    return async (message, rows) => { await this.api.sendMessage({ peerId, message, keyboard: keyboard(rows) }); };
  }

  async start(): Promise<void> {
    if (this.abortController) throw new Error("VK-бот уже запущен");
    const controller = new AbortController();
    this.abortController = controller;
    console.info(`VK-бот запущен для сообщества ${this.api.groupId}`);
    try {
      while (!controller.signal.aborted) {
        try {
          await this.poll(controller.signal);
        } catch (error) {
          if (controller.signal.aborted) break;
          console.error("Ошибка VK Long Poll", error);
          await wait(2_000, controller.signal).catch(() => {});
        }
      }
    } finally {
      if (this.abortController === controller) this.abortController = null;
    }
  }

  stop(): void {
    this.abortController?.abort();
  }

  private async poll(signal: AbortSignal): Promise<void> {
    let server = await this.api.getLongPollServer();
    while (!signal.aborted) {
      const response = await this.api.checkLongPoll(server, signal);
      if (response.failed === 1 && response.ts) {
        server = { ...server, ts: response.ts };
        continue;
      }
      if (response.failed === 2 || response.failed === 3) return;
      if (response.failed) {
        throw new Error(`VK Long Poll вернул failed=${response.failed}`);
      }
      if (response.ts) server = { ...server, ts: response.ts };
      for (const update of response.updates ?? []) {
        try {
          await this.handleUpdate(update);
        } catch (error) {
          console.error(`Не удалось обработать VK-событие ${update.type}`, error);
        }
      }
    }
  }

  private async handleUpdate(update: VkLongPollUpdate): Promise<void> {
    if (update.type === "message_new") {
      const message = parseMessage(update.object);
      if (message && message.from_id > 0) await this.handleMessage(message);
      return;
    }
    if (update.type === "message_event") {
      const event = parseMessageEvent(update.object);
      if (!event) return;
      await this.api.answerMessageEvent({
        eventId: event.event_id,
        userId: event.user_id,
        peerId: event.peer_id,
      }).catch((error) => console.error("Не удалось подтвердить VK callback", error));
      await this.handleAction(
        event.user_id,
        event.peer_id,
        parseAction(event.payload),
        event.conversation_message_id
      );
    }
  }

  private async handleMessage(message: VkMessage): Promise<void> {
    const actor = `vk:${message.from_id}`;
    if (this.emergency && await this.isEmergencyAdmin(message.from_id, message.peer_id)) {
      const adminAction = parseAction(message.payload);
      if (adminAction?.a.startsWith("eg_")) { await this.emergency.action(actor, adminAction, this.emergencyReply(message.peer_id)); return; }
      if (this.emergency.waiting(actor)) { await this.emergency.text(actor, message.text, this.emergencyReply(message.peer_id)); return; }
      if (["/admin", "админ", "авария"].includes(message.text.trim().toLowerCase())) {
        await this.emergency.action(actor, { a: "eg_list" }, this.emergencyReply(message.peer_id)); return;
      }
    }
    const profile = await this.profile(message.from_id);
    let user = await this.db.upsertVkUser({
      vkId: String(message.from_id),
      peerId: String(message.peer_id),
      ...(profile.screen_name ? { username: profile.screen_name } : {}),
      firstName: profile.first_name || "Пользователь VK",
    });
    const text = message.text.trim();

    if (isVkAccountLinkCode(text)) {
      const linked = await consumeVkAccountLinkCode(this.db, {
        code: text,
        vkId: String(message.from_id),
        peerId: String(message.peer_id),
        ...(profile.screen_name ? { username: profile.screen_name } : {}),
        firstName: profile.first_name || "Пользователь VK",
      });
      if (!linked) {
        await this.api.sendMessage({
          peerId: message.peer_id,
          message: "Код привязки неверен, уже использован или истёк. Получите новый код в Telegram.",
          ...(vkRequiresTelegramLink(user) ? {} : { keyboard: mainKeyboard() }),
        });
        return;
      }
      user = linked;
      await this.api.sendMessage({
        peerId: message.peer_id,
        message: "✅ VK успешно связан с Вашим аккаунтом Telegram. Конфиги и сроки теперь общие.",
        keyboard: mainKeyboard(false, Boolean(linked.gameEnabled && this.options.gameProfiles?.ready)),
      });
      return;
    }

    if (vkRequiresTelegramLink(user)) {
      this.pendingRename.delete(String(message.from_id));
      await this.showLinkRequired(message.peer_id);
      return;
    }

    const pendingConfigId = this.pendingRename.get(String(message.from_id));
    if (pendingConfigId && text) {
      this.pendingRename.delete(String(message.from_id));
      const config = await this.db.getConfig(pendingConfigId);
      const name = normalizeDisplayName(text);
      if (!config || config.userId !== user.id || config.status === "revoked") {
        await this.api.sendMessage({
          peerId: message.peer_id,
          message: "Конфиг не найден.",
          keyboard: mainKeyboard(),
        });
      } else if (!name) {
        await this.api.sendMessage({
          peerId: message.peer_id,
          message: "Название должно содержать от 1 до 40 символов.",
          keyboard: configKeyboard(config.id),
        });
      } else {
        await this.db.updateDisplayName(config.id, name);
        await this.api.sendMessage({
          peerId: message.peer_id,
          message: `✅ Название изменено на «${name}».`,
          keyboard: configKeyboard(config.id),
        });
      }
      return;
    }

    const action = parseAction(message.payload);
    if (action) {
      await this.handleAction(message.from_id, message.peer_id, action);
      return;
    }
    await this.showMain(message.peer_id);
  }

  private async handleAction(
    vkId: number,
    peerId: number,
    action: VkAction | null,
    conversationMessageId?: number
  ): Promise<void> {
    if (action?.a.startsWith("eg_")) {
      if (!this.emergency || !(await this.isEmergencyAdmin(vkId, peerId))) {
        await this.api.sendMessage({ peerId, message: "Недостаточно прав. Аварийное управление доступно только администратору в личном чате." }); return;
      }
      await this.emergency.action(`vk:${vkId}`, action, this.emergencyReply(peerId)); return;
    }
    const user = await this.db.getUserByVkId(String(vkId));
    if (!user || vkRequiresTelegramLink(user)) {
      return this.showLinkRequired(peerId, conversationMessageId);
    }
    if (!action) return this.showMain(peerId, conversationMessageId);

    if (action.a === "main") return this.showMain(peerId, conversationMessageId);
    if (action.a === "game") {
      if (vkId !== peerId || !user.telegramId || !user.gameEnabled || !this.options.gameProfiles?.ready) {
        await this.api.sendMessage({ peerId, message: "Игровой профиль недоступен." });
        return;
      }
      try {
        const awg = process.env.AWG_PUBLIC === "1" && !!this.options.subscriptions;
        const file = this.options.subscriptions
          ? await this.options.subscriptions.downloadDefault(user.telegramId)
          : await this.options.gameProfiles.download(user.id);
        await this.api.sendDocument({
          peerId,
          file,
          fileName: awg ? "gaming-de.conf" : "gaming-via-moscow.conf",
          message: awg
            ? "🎮 Ваш личный игровой профиль AmneziaWG. Установите приложение AmneziaWG и импортируйте этот файл. Сайты будут видеть немецкий IP-адрес. Не передавайте файл другим людям."
            : "🎮 Ваш личный игровой профиль WireGuard. Перед включением отключите обычный VPN. Файл содержит закрытый ключ — не пересылайте его.",
        });
      } catch {
        console.error("Не удалось выдать игровой профиль VK");
        await this.api.sendMessage({ peerId, message: "Не удалось получить игровой профиль. Обратитесь к администратору." });
      }
      return;
    }
    if (action.a === "help") return this.showHelp(peerId, conversationMessageId);
    if (action.a === "list") {
      return this.showConfigs(
        user.id,
        peerId,
        action.page ?? 0,
        conversationMessageId
      );
    }
    if (action.a === "all") return this.downloadAll(user.id, vkId, peerId);
    if (!action.id) return this.showMain(peerId, conversationMessageId);

    const config = await this.db.getConfig(action.id);
    if (!config || config.userId !== user.id || config.status === "revoked") {
      await this.sendOrEdit({
        peerId,
        conversationMessageId,
        message: "Конфиг не найден.",
        keyboard: mainKeyboard(),
      });
      return;
    }
    if (action.a === "cfg") {
      return this.showConfig(config, peerId, conversationMessageId);
    }
    if (process.env.VPN_REISSUE_SERVER_KEY && ["rotate", "rotate-confirm", "entry-finish"].includes(action.a)) {
      if (peerId !== vkId) {
        await this.api.sendMessage({ peerId, message: "Откройте личный чат с ботом." });
        return;
      }
      if (action.a === "entry-finish") {
        await this.showConfig(config, peerId, conversationMessageId);
        return;
      }
      if (action.a === "rotate-confirm" && action.server !== config.clientName) {
        await this.api.sendMessage({ peerId, message: "Откройте карточку конфига заново." });
        return;
      }
      try {
        const next = await this.configService.stageEntry(config);
        await this.api.sendDocument({
          peerId, file: next.file,
          fileName: labeledVpnFileName(next.config.displayName, next.config.clientName),
          message: entryInstructions(next.revokeAt),
        });
        await recordDelivery(this.db, next.config);
      } catch {
        await this.api.sendMessage({ peerId, message: "Не удалось отправить файл. Нажмите «Получить файл» в карточке, чтобы скачать действующий профиль." });
      }
      return;
    }
    if (action.a === "download") {
      if (config.serverKey === process.env.VPN_REISSUE_SERVER_KEY && peerId !== vkId) {
        await this.api.sendMessage({ peerId, message: "Откройте личный чат с ботом." });
        return;
      }
      return this.download(config, peerId);
    }
    if (action.a === "rename") {
      this.pendingRename.set(String(vkId), config.id);
      await this.sendOrEdit({
        peerId,
        conversationMessageId,
        message: `Отправьте новое название для «${config.displayName}» — от 1 до 40 символов.`,
        keyboard: keyboard([[button("Отмена", { a: "cfg", id: config.id })]]),
      });
      return;
    }
    if (action.a === "reissue") {
      return this.showReissueServers(config, peerId, conversationMessageId);
    }
    if (action.a === "entry-trial") {
      if (peerId !== vkId) {
        await this.api.sendMessage({ peerId, message: "Откройте личный чат с ботом для получения файла." });
        return;
      }
      try {
        const { file, expiresAt } = await readEntryTrial(config);
        await this.api.sendDocument({ peerId, file, fileName: labeledVpnFileName(config.displayName, config.clientName), message: trialCaption(expiresAt, this.timezone) });
      } catch {
        await this.api.sendMessage({ peerId, message: "Тестовый файл недоступен. Старый профиль остаётся доступен." });
      }
      return;
    }
    if (action.a === "rotate") {
      if (config.status !== "active" || isExpired(config.expiresAt)) {
        await this.api.sendMessage({ peerId, message: "Просроченный конфиг нельзя перевыпустить." });
        return;
      }
      if (hasEntryTrial(config)) {
        return this.sendOrEdit({ peerId, conversationMessageId, message: trialPrompt, keyboard: keyboard([
          [button("Получить тестовый файл", { a: "entry-trial", id: config.id })],
          [button("Отмена", { a: "cfg", id: config.id })],
        ]) });
      }
      return this.sendOrEdit({
        peerId,
        conversationMessageId,
        message: `🔄 Перевыпустить файл «${config.displayName}»?\n\nБудет создан новый файл. Старый сертификат будет отозван: прежний файл больше не сможет подключаться. Активное соединение может сохраняться до переподключения. Удалите старый профиль из приложения и импортируйте новый. Название и срок действия сохранятся.`,
        keyboard: keyboard([
          [button("✅ Перевыпустить", { a: "rotate-confirm", id: config.id, server: config.clientName }, "negative")],
          [button("❌ Отмена", { a: "cfg", id: config.id })],
        ]),
      });
    }
    if (action.a === "rotate-confirm" && action.server) {
      return this.rotate(config, action.server, peerId);
    }
    if (action.a === "exit-page") return this.showReissueServers(config, peerId, conversationMessageId, action.page ?? 0);
    if (action.a === "reissue-confirm" && action.server) {
      return this.reissue(config, action.server, peerId);
    }
    if (action.a === "exit-confirm" && action.server && action.page !== undefined && this.options.egress) {
      try {
        await this.options.egress.assign(config, action.server, action.page);
        await this.api.sendMessage({ peerId, message: "✅ Выход переключён. Файл и срок действия сохранены. Если открытое соединение прервалось, переподключите VPN.", keyboard: configKeyboard(config.id) });
      } catch (error) { await this.api.sendMessage({ peerId, message: error instanceof Error ? error.message : "Выход не переключён.", keyboard: configKeyboard(config.id) }); }
      return;
    }
  }

  private async showMain(
    peerId: number,
    conversationMessageId?: number
  ): Promise<void> {
    const user = await this.db.getUserByVkId(String(peerId));
    await this.sendOrEdit({
      peerId,
      conversationMessageId,
      message: "👋 VPN-бот\n\nЗдесь можно получить конфиги, проверить срок действия и сменить сервер выхода.",
      keyboard: mainKeyboard(await this.isEmergencyAdmin(peerId, peerId), Boolean(user?.gameEnabled && this.options.gameProfiles?.ready)),
    });
  }

  private async showLinkRequired(
    peerId: number,
    conversationMessageId?: number
  ): Promise<void> {
    await this.sendOrEdit({
      peerId,
      conversationMessageId,
      message: LINK_REQUIRED_MESSAGE,
    });
  }

  private async showHelp(
    peerId: number,
    conversationMessageId?: number
  ): Promise<void> {
    await this.sendOrEdit({
      peerId,
      conversationMessageId,
      message: [
        "ℹ️ Как подключиться",
        "",
        "1. Скачайте .ovpn-файл.",
        "2. Установите OpenVPN Connect.",
        "3. Импортируйте полученный файл и включите VPN.",
        "",
        "Если профиль перестал работать после перевыпуска, удалите старый профиль и импортируйте новый файл.",
      ].join("\n"),
      keyboard: keyboard([[button("Назад", { a: "main" })]]),
    });
  }

  private async showConfigs(
    userId: number,
    peerId: number,
    requestedPage: number,
    conversationMessageId?: number
  ): Promise<void> {
    const configs = await this.db.listVisibleConfigs(userId);
    const totalPages = Math.max(1, Math.ceil(configs.length / CONFIG_PAGE_SIZE));
    const page = Math.max(0, Math.min(requestedPage, totalPages - 1));
    const items = configs.slice(
      page * CONFIG_PAGE_SIZE,
      (page + 1) * CONFIG_PAGE_SIZE
    );
    await this.sendOrEdit({
      peerId,
      conversationMessageId,
      message: configs.length
        ? `🔐 Ваши конфиги: ${configs.length}\nСтраница ${page + 1} из ${totalPages}`
        : "У Вас пока нет VPN-конфигов. Обратитесь к администратору после оплаты.",
      keyboard: configListKeyboard(items, page, totalPages),
    });
  }

  private async showConfig(
    config: VpnConfigRecord,
    peerId: number,
    conversationMessageId?: number
  ): Promise<void> {
    const [traffic, entryName] = await Promise.all([
      this.trafficService.forConfig(config),
      this.serverManager.serverName(config.serverKey),
    ]);
    let serverName = entryName;
    if (this.options.egress?.manages(config)) {
      const state = await this.options.egress.snapshot().catch(() => null);
      serverName = state ? state.nodes.find(n => n.id === (state.assignments[config.clientName] ?? state.default))?.name ?? "Неизвестный выход" : "Статус выхода недоступен";
    }
    const active = config.status === "active" && !isExpired(config.expiresAt);
    await this.sendOrEdit({
      peerId,
      conversationMessageId,
      message: [
        `🔐 ${config.displayName}`,
        `Статус: ${active ? "🟢 действует" : "🔴 срок истёк"}`,
        `Действует ${formatValidity(config.expiresAt, this.timezone)}`,
        `Сервер: ${serverName}`,
        `Подключений сейчас: ${traffic.liveAvailable ? traffic.activeConnections : "нет данных"}`,
        `Трафик: ${formatBytes(traffic.totalBytes)}`,
      ].join("\n"),
      keyboard: configKeyboard(config.id, active),
    });
  }

  private async download(config: VpnConfigRecord, peerId: number): Promise<void> {
    if (config.status !== "active" || isExpired(config.expiresAt)) {
      await this.api.sendMessage({
        peerId,
        message: "Срок действия конфига истёк.",
        keyboard: configKeyboard(config.id, false),
      });
      return;
    }
    try {
      const file = await this.configService.download(config);
      await this.api.sendDocument({
        peerId,
        file,
        fileName: labeledVpnFileName(config.displayName, config.clientName),
        message: `🔐 «${config.displayName}» — действует ${formatValidity(config.expiresAt, this.timezone)}.`,
      });
      await recordDelivery(this.db, config);
    } catch (error) {
      console.error(`Не удалось отправить VK-файл ${config.id}`, error);
      await this.api.sendMessage({
        peerId,
        message: "Не удалось подготовить файл. Попробуйте позднее или обратитесь к администратору.",
        keyboard: configKeyboard(config.id),
      });
    }
  }

  private async downloadAll(
    userId: number,
    vkId: number,
    peerId: number
  ): Promise<void> {
    const lock = `all:${vkId}`;
    if (this.operationLocks.has(lock)) {
      await this.api.sendMessage({
        peerId,
        message: "Файлы уже подготавливаются. Дождитесь итогового сообщения.",
      });
      return;
    }
    this.operationLocks.add(lock);
    try {
      const configs = (await this.db.listVisibleConfigs(userId)).filter(
        (config) => config.status === "active" && !isExpired(config.expiresAt)
      );
      if (configs.length === 0) {
        await this.api.sendMessage({
          peerId,
          message: "У Вас нет действующих конфигов.",
          keyboard: mainKeyboard(),
        });
        return;
      }
      await this.api.sendMessage({
        peerId,
        message: `Подготавливаю файлы: ${configs.length}.`,
      });
      let delivered = 0;
      for (const config of configs) {
        try {
          const file = await this.configService.download(config);
          await this.api.sendDocument({
            peerId,
            file,
            fileName: labeledVpnFileName(config.displayName, config.clientName),
            message: `🔐 ${config.displayName} — ${formatValidity(config.expiresAt, this.timezone)}`,
          });
          if (peerId === vkId) await recordDelivery(this.db, config);
          delivered += 1;
        } catch (error) {
          console.error(`Не удалось массово отправить VK-файл ${config.id}`, error);
        }
        await pause(BULK_FILE_DELAY_MS);
      }
      await this.api.sendMessage({
        peerId,
        message: `✅ Отправлено файлов: ${delivered} из ${configs.length}.`,
        keyboard: mainKeyboard(),
      });
    } finally {
      this.operationLocks.delete(lock);
    }
  }

  private async showReissueServers(
    config: VpnConfigRecord,
    peerId: number,
    conversationMessageId?: number,
    requestedPage = 0
  ): Promise<void> {
    if (this.options.egress?.manages(config)) {
      try {
        const state = await this.options.egress.snapshot();
        const selected = await this.options.egress.configExit(config, state);
        const choices = state.nodes.filter(n => n.status === "ready" && n.id !== selected);
        const page = Math.max(0, Math.min(requestedPage, Math.ceil(choices.length / 4) - 1));
        await this.sendOrEdit({ peerId, conversationMessageId,
          message: choices.length ? "Выберите зарубежный выход. Файл и срок действия останутся прежними; открытые соединения могут прерваться." : "Сейчас нет другого готового зарубежного выхода.",
          keyboard: keyboard([...choices.slice(page * 4, page * 4 + 4).map(n => [button(n.name, { a: "exit-confirm", id: config.id, server: n.id, page: state.revision }, "primary")]),
            ...(choices.length > 4 ? [[button("←", { a: "exit-page", id: config.id, page: Math.max(0, page - 1) }), button("→", { a: "exit-page", id: config.id, page: page + 1 })]] : []),
            [button("Назад", { a: "cfg", id: config.id })]]) });
      } catch { await this.api.sendMessage({ peerId, message: "Не удалось получить список выходов. Текущий конфиг не изменён." }); }
      return;
    }
    if (config.status !== "active" || isExpired(config.expiresAt)) {
      await this.sendOrEdit({
        peerId,
        conversationMessageId,
        message: "Просроченный конфиг нельзя перевыпустить.",
        keyboard: configKeyboard(config.id, false),
      });
      return;
    }
    const servers = (await this.serverManager.listServers()).filter(
      (server) =>
        server.record.status === "ready" &&
        server.record.enabled &&
        server.record.key !== config.serverKey
    );
    if (servers.length === 0) {
      await this.sendOrEdit({
        peerId,
        conversationMessageId,
        message: "Сейчас нет другого доступного сервера для перевыпуска.",
        keyboard: configKeyboard(config.id),
      });
      return;
    }
    await this.sendOrEdit({
      peerId,
      conversationMessageId,
      message: "Выберите сервер для нового файла. Старый профиль будет работать ещё примерно пять минут.",
      keyboard: keyboard([
        ...servers.map((server) => [
          button(server.record.name, {
            a: "reissue-confirm",
            id: config.id,
            server: server.record.key,
          }, "primary"),
        ]),
        [button("Отмена", { a: "cfg", id: config.id })],
      ]),
    });
  }

  private async reissue(
    config: VpnConfigRecord,
    serverKey: string,
    peerId: number
  ): Promise<void> {
    // Old inline messages must not recreate certificates for the Moscow entry.
    if (this.options.egress?.manages(config)) return this.showReissueServers(config, peerId);
    const lock = `reissue:${config.id}`;
    if (this.operationLocks.has(lock)) return;
    this.operationLocks.add(lock);
    try {
      const server = await this.serverManager.getServer(serverKey);
      if (
        !server ||
        server.record.status !== "ready" ||
        !server.record.enabled ||
        server.record.key === config.serverKey
      ) {
        throw new Error("Выбранный сервер недоступен");
      }
      const recreated = await this.configService.recreate(config, serverKey);
      await this.api.sendDocument({
        peerId,
        file: recreated.file,
        fileName: labeledVpnFileName(recreated.config.displayName, recreated.config.clientName),
        message: `✅ «${recreated.config.displayName}» перевыпущен на сервере «${server.record.name}». Старый файл отключится примерно через пять минут.`,
      });
      await recordDelivery(this.db, recreated.config);
      await this.api.sendMessage({
        peerId,
        message: "Импортируйте новый файл в OpenVPN Connect.",
        keyboard: configKeyboard(recreated.config.id),
      });
    } catch (error) {
      console.error(`Не удалось перевыпустить VK-конфиг ${config.id}`, error);
      await this.api.sendMessage({
        peerId,
        message: "Перевыпуск не выполнен. Текущий конфиг оставлен без изменений.",
        keyboard: configKeyboard(config.id),
      });
    } finally {
      this.operationLocks.delete(lock);
    }
  }

  private async rotate(
    config: VpnConfigRecord,
    expectedClientName: string,
    peerId: number
  ): Promise<void> {
    if (config.clientName !== expectedClientName) {
      await this.api.sendMessage({ peerId, message: "Файл уже перевыпущен. Откройте конфиг заново.", keyboard: configKeyboard(config.id) });
      return;
    }
    const lock = `reissue:${config.id}`;
    if (this.operationLocks.has(lock)) return;
    this.operationLocks.add(lock);
    try {
      let previousExit: string | undefined;
      if (this.options.egress?.manages(config)) {
        const state = await this.options.egress.snapshot();
        previousExit = await this.options.egress.configExit(config, state);
      }
      const rotated = await this.configService.rotate(config, expectedClientName);
      let exitWarning = "";
      if (previousExit && this.options.egress) {
        try {
          const state = await this.options.egress.snapshot();
          if (previousExit !== state.default)
            await this.options.egress.assign(rotated.config, previousExit, state.revision);
        } catch (error) {
          console.error(`Не удалось сохранить выход VK-конфига ${config.id}`, error);
          exitWarning = " Проверьте выбранный зарубежный выход в карточке конфига.";
        }
      }
      try {
        await this.api.sendDocument({
          peerId,
          file: rotated.file,
          fileName: labeledVpnFileName(rotated.config.displayName, rotated.config.clientName),
          message: `✅ «${rotated.config.displayName}» перевыпущен. Старый файл больше не подключится. Импортируйте новый файл.${exitWarning}`,
        });
        await recordDelivery(this.db, rotated.config);
      } catch (error) {
        console.error(`Не удалось отправить перевыпущенный VK-конфиг ${config.id}`, error);
        await this.api.sendMessage({ peerId, message: "Файл перевыпущен, но отправить его не удалось. Нажмите «Получить файл» в карточке конфига.", keyboard: configKeyboard(config.id) });
        return;
      }
      await this.api.sendMessage({ peerId, message: `Новый файл действует ${formatValidity(rotated.config.expiresAt, this.timezone)}.${exitWarning}`, keyboard: configKeyboard(config.id) });
    } catch (error) {
      console.error(`Не удалось перевыпустить VK-конфиг ${config.id}`, error);
      await this.api.sendMessage({ peerId, message: "Перевыпуск не выполнен. Откройте карточку конфига и проверьте текущий файл; при необходимости свяжитесь с администратором.", keyboard: configKeyboard(config.id) });
    } finally {
      this.operationLocks.delete(lock);
    }
  }

  private async profile(userId: number): Promise<VkUserProfile> {
    const cached = this.profiles.get(userId);
    if (cached) return cached;
    const profile = await this.api.getUser(userId);
    this.profiles.set(userId, profile);
    return profile;
  }

  private async sendOrEdit(input: {
    peerId: number;
    conversationMessageId?: number | undefined;
    message: string;
    keyboard?: string;
  }): Promise<void> {
    if (input.conversationMessageId !== undefined) {
      try {
        await this.api.editMessage({
          peerId: input.peerId,
          conversationMessageId: input.conversationMessageId,
          message: input.message,
          ...(input.keyboard ? { keyboard: input.keyboard } : {}),
        });
        return;
      } catch (error) {
        console.error(
          `Не удалось отредактировать VK-сообщение ${input.conversationMessageId}`,
          error
        );
      }
    }
    await this.api.sendMessage({
      peerId: input.peerId,
      message: input.message,
      ...(input.keyboard ? { keyboard: input.keyboard } : {}),
    });
  }
}

export function vkRequiresTelegramLink(
  user: Pick<UserRecord, "telegramId"> | null
): boolean {
  return !user?.telegramId;
}

function mainKeyboard(admin = false, gameEnabled = false): string {
  return keyboard([
    [button("🔐 Мои конфиги", { a: "list" }, "primary")],
    [button("📦 Получить все файлы", { a: "all" }, "positive")],
    ...(gameEnabled ? [[button("🎮 Игровой профиль", { a: "game" }, "positive")]] : []),
    [button("ℹ️ Помощь", { a: "help" })],
    ...(admin ? [[button("🛠 Аварийное управление", { a: "eg_list" })]] : []),
  ]);
}

export function configListKeyboard(
  configs: Array<
    Pick<VpnConfigRecord, "id" | "displayName" | "expiresAt" | "status">
  >,
  page: number,
  totalPages: number
): string {
  const rows: VkButton[][] = configs.map((config) => [
    button(
      `${isExpired(config.expiresAt) || config.status !== "active" ? "🔴" : "🟢"} ${config.displayName}${config.expiresAt === null ? " ♾" : ""}`,
      { a: "cfg", id: config.id }
    ),
  ]);
  const navigation: VkButton[] = [];
  if (page > 0) navigation.push(button("←", { a: "list", page: page - 1 }));
  if (page + 1 < totalPages) {
    navigation.push(button("→", { a: "list", page: page + 1 }));
  }
  navigation.push(button("Главное меню", { a: "main" }));
  rows.push(navigation);
  return keyboard(rows);
}

function configKeyboard(configId: string, active = true): string {
  const rows: VkButton[][] = [];
  if (active) {
    rows.push([
      button("📥 Получить файл", { a: "download", id: configId }, "positive"),
    ]);
    rows.push([
      button("🌍 Сменить сервер", { a: "reissue", id: configId }, "primary"),
      button("✏️ Переименовать", { a: "rename", id: configId }),
    ]);
    rows.push([button("🔄 Перевыпустить файл", { a: "rotate", id: configId })]);
  }
  rows.push([button("⬅️ К конфигам", { a: "list" })]);
  return keyboard(rows);
}

function button(
  label: string,
  action: VkAction,
  color: VkButton["color"] = "secondary"
): VkButton {
  return { label, action, color };
}

export function keyboard(rows: VkButton[][]): string {
  return JSON.stringify({
    inline: true,
    buttons: rows.filter((row) => row.length > 0).map((row) =>
      row.map((item) => ({
        action: {
          type: "callback",
          label: item.label,
          payload: JSON.stringify(item.action),
        },
        color: item.color ?? "secondary",
      }))
    ),
  });
}

function parseAction(payload: unknown): VkAction | null {
  try {
    const value = typeof payload === "string" ? JSON.parse(payload) : payload;
    if (!value || typeof value !== "object") return null;
    const action = value as Partial<VkAction>;
    return typeof action.a === "string" ? action as VkAction : null;
  } catch {
    return null;
  }
}

function parseMessage(object: Record<string, unknown> | undefined): VkMessage | null {
  const value = object?.message;
  if (!value || typeof value !== "object") return null;
  const message = value as Partial<VkMessage>;
  if (
    !Number.isInteger(message.from_id) ||
    !Number.isInteger(message.peer_id) ||
    typeof message.text !== "string"
  ) return null;
  return message as VkMessage;
}

function parseMessageEvent(
  object: Record<string, unknown> | undefined
): VkMessageEvent | null {
  if (!object) return null;
  const event = object as Partial<VkMessageEvent>;
  if (
    typeof event.event_id !== "string" ||
    !Number.isInteger(event.user_id) ||
    !Number.isInteger(event.peer_id) ||
    (
      event.conversation_message_id !== undefined &&
      !Number.isInteger(event.conversation_message_id)
    )
  ) return null;
  return event as VkMessageEvent;
}

function normalizeDisplayName(value: string): string | null {
  const normalized = value.trim().replace(/\s+/g, " ");
  return normalized.length >= 1 && normalized.length <= 40 ? normalized : null;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 Б";
  const units = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
  const exponent = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1
  );
  const value = bytes / 1024 ** exponent;
  return `${value.toFixed(exponent === 0 ? 0 : 1)} ${units[exponent]}`;
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timeout);
      reject(new Error("Остановлено"));
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function pause(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
