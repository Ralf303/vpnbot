import { DateTime } from "luxon";

export function entryInstructions(revokeAt: Date): string {
  const deadline = DateTime.fromJSDate(revokeAt, { zone: "Europe/Moscow" }).toFormat("HH:mm 'МСК' (dd.MM)");
  return [
    "✅ Конфигурация успешно обновлена!",
    `Старый файл продолжит работать до ${deadline}, затем отключится автоматически.`,
    "Импортируйте новый файл в OpenVPN и проверьте подключение. До указанного времени при повторном перевыпуске вы получите этот же файл.",
    "Срок действия подписки сохранён.",
  ].join("\n\n");
}
