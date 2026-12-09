import { readFile } from "node:fs/promises";
import type { VpnConfigRecord } from "./domain.js";
import { isExpired } from "./time.js";

export function hasEntryTrial(config: VpnConfigRecord): boolean {
  return config.id === process.env.VPN_ENTRY_TRIAL_CONFIG_ID &&
    config.clientName === process.env.VPN_ENTRY_TRIAL_CLIENT;
}

export const trialPrompt = "Бот выдаст второй файл для проверки нового российского входа. Импортируйте его отдельным профилем. Старый файл останется рабочим на время теста.";
export const trialCaption = "Тест нового российского входа с прежним выходом в Германии. Импортируйте файл отдельным профилем. Кнопка «Получить файл» по-прежнему выдаёт исходный профиль.";

export async function readEntryTrial(config: VpnConfigRecord): Promise<Buffer> {
  if (!hasEntryTrial(config) || config.status !== "active" || isExpired(config.expiresAt)) {
    throw new Error("Тестовый профиль недоступен");
  }
  return readFile("/run/secrets/vpn-entry-trial.ovpn");
}
