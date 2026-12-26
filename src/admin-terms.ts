import { InlineKeyboard } from "grammy";

// Both issue menus use the same presets. The first three are days, not months.
const presets = {
  "30": { days: 30 }, "60": { days: 60 }, "90": { days: 90 },
  "6m": { months: 6 }, "1y": { years: 1 },
};

export function presetDuration(code: string) {
  return Object.hasOwn(presets, code) ? presets[code as keyof typeof presets] : undefined;
}

export function adminTermKeyboard(prefix: string, back: string, allowPermanent = true) {
  const keyboard = new InlineKeyboard()
    .text("+30 дней", prefix + "30")
    .text("+60 дней", prefix + "60")
    .text("+90 дней", prefix + "90")
    .row()
    .text("+6 месяцев", prefix + "6m")
    .text("+1 год", prefix + "1y")
    .row()
    .text("📅 Указать дату", prefix + "date");
  if (allowPermanent) keyboard.text("♾ Бессрочно", prefix + "forever");
  return keyboard.row().text("⬅️ Назад", back);
}
