import { InlineKeyboard, type Api } from "grammy";
import type { AppDatabase } from "./database.js";
import type { GameProfileService } from "./game-profile-service.js";
import { broadcastText } from "./broadcast-service.js";

// Explicitly invoked by the operator after approval. Never part of bot startup.
export async function gameAudience(db: AppDatabase) {
  const migrated = await db.prisma.gameMigration.findMany({ select: { slot: true } });
  const players = await db.prisma.user.findMany({
    where: { gameEnabled: true, id: { notIn: migrated.map(row => row.slot) } },
    select: { telegramId: true, identities: { where: { provider: "telegram", canMessage: true } } },
    orderBy: { id: "asc" },
  });
  const recipients = players.flatMap(player => player.telegramId &&
    player.identities.some(identity => identity.externalId === player.telegramId) ? [player.telegramId] : []);
  return { recipients, unreachable: players.length - recipients.length };
}

export async function announceGameMigration(
  db: AppDatabase, service: GameProfileService, api: Pick<Api, "sendMessage">,
  approvedText: string, approvedRecipients: string[]
) {
  if (!service.rollout || !approvedText.trim()) throw new Error("Рассылка пока недоступна");
  const { recipients, unreachable } = await gameAudience(db);
  if (unreachable || JSON.stringify(recipients) !== JSON.stringify(approvedRecipients)) {
    throw new Error("Перепроверьте список получателей");
  }
  const reply_markup = new InlineKeyboard().text("🎮 Получить новый игровой профиль", "gm");
  return broadcastText(recipients, approvedText, async (id, text) => {
    await api.sendMessage(id, text, { reply_markup });
  });
}
