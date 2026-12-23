import { readFile } from "node:fs/promises";
import { X509Certificate } from "node:crypto";
import type { VpnConfigRecord } from "./domain.js";
import { formatDate, isExpired } from "./time.js";

export function hasEntryTrial(config: VpnConfigRecord): boolean {
  return !process.env.VPN_REISSUE_SERVER_KEY && config.id === process.env.VPN_ENTRY_TRIAL_CONFIG_ID &&
    config.clientName === process.env.VPN_ENTRY_TRIAL_CLIENT;
}

export const trialPrompt = "Бот выдаст второй файл для проверки нового российского входа. Импортируйте его отдельным профилем. Старый файл останется рабочим на время теста.";
export function trialCaption(expiresAt: string, timezone: string): string {
  return `Тест нового российского входа с прежним выходом в Германии до ${formatDate(expiresAt, timezone)}. Импортируйте файл отдельным профилем. Кнопка «Получить файл» по-прежнему выдаёт исходный профиль.`;
}

export async function readEntryTrial(config: VpnConfigRecord): Promise<{ file: Buffer; expiresAt: string }> {
  if (!hasEntryTrial(config) || config.status !== "active" || isExpired(config.expiresAt)) {
    throw new Error("Тестовый профиль недоступен");
  }
  const file = await readFile("/run/secrets/vpn-entry-trial.ovpn");
  const block = file.toString("utf8").match(/<cert>([\s\S]*?)<\/cert>/)?.[1];
  if (!block) throw new Error("В тестовом профиле отсутствует сертификат");
  const cert = new X509Certificate(block);
  const now = Date.now();
  const end = Math.min(Date.parse(cert.validTo), config.expiresAt === null ? Infinity : Date.parse(config.expiresAt));
  if (now < Date.parse(cert.validFrom) || now >= end) throw new Error("Тестовый сертификат недействителен");
  return { file, expiresAt: new Date(end).toISOString() };
}
