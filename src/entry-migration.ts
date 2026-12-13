import { DateTime } from "luxon";
import { z } from "zod";

export const campaignId = "openvpn-moscow-2026";
export const pilotSchema = z.object({
  telegramId: z.string().regex(/^\d+$/),
  userId: z.number().int().positive(),
  token: z.string().regex(/^[a-f0-9]{24}$/),
  source: z.string().min(1),
  target: z.string().min(1),
  until: z.iso.datetime(),
  files: z.array(z.object({ id: z.uuid(), clientName: z.string().min(1) })).min(1).max(64),
});
export type EntryPilot = z.infer<typeof pilotSchema>;

export function entryPilot(): EntryPilot | undefined {
  const raw = process.env.ENTRY_PILOT;
  if (!raw) return;
  const batch = pilotSchema.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
  if (batch.source === batch.target || new Set(batch.files.map(f => f.id)).size !== batch.files.length)
    throw new Error("Некорректный список тестового переезда");
  return batch;
}

// Also applies to a normal reissue via Telegram or VK during the pilot.
export function pilotDeadline(userId: number, configId: string, from: string, client: string, to: string) {
  const batch = entryPilot();
  if (!batch || batch.userId !== userId || batch.source !== from || batch.target !== to ||
      !batch.files.some(f => f.id === configId && f.clientName === client)) return;
  const until = new Date(batch.until);
  if (until.getTime() > Date.now()) return until;
}

export function entryInstructions(revokeAt: Date): string {
  const deadline = DateTime.fromJSDate(revokeAt, { zone: "Europe/Moscow" }).toFormat("HH:mm 'МСК' (dd.MM)");
  return [
    "✅ Конфигурация успешно обновлена!",
    `Старый файл продолжит работать до ${deadline}, затем отключится автоматически.`,
    "Импортируйте новый файл в OpenVPN и проверьте подключение. До указанного времени при повторном перевыпуске вы получите этот же файл.",
    "Срок действия подписки сохранён.",
  ].join("\n\n");
}
