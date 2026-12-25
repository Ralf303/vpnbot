import { describe, expect, it } from "vitest";
import {
  awgAnnouncement, awgCard, awgGuide, awgHome, awgInfo, awgTrouble, type AwgScreen,
} from "../src/awg-view.js";

const contact = "https://t.me/example_admin";
const keys = (screen: AwgScreen) => screen.keyboard.inline_keyboard.flat()
  .map(button => "callback_data" in button ? button.callback_data : "url" in button ? button.url : null);
const devices = {
  ios: "https://apps.apple.com/app/amneziawg/id6478942365",
  android: "https://play.google.com/store/apps/details?id=org.amnezia.awg",
  windows: "https://github.com/amnezia-vpn/amneziawg-windows-client/releases/latest",
  macos: "https://apps.apple.com/app/amneziawg/id6478942365",
  linux: "https://amnezia.org/downloads",
};

describe("Переход на AmneziaWG", () => {
  it("предлагает получить файл без перевыпуска и не назначает срок отключения", () => {
    const announce = awgAnnouncement();
    expect(keys(announce)).toEqual(["awgp|claim", "awgp|guide"]);
    expect(announce.text).toContain("немецкий IP");
    expect(announce.text).toContain("Переход бесплатный");
    expect(announce.text).toContain("WireGuard пока продолжит работать");
    expect(announce.text).toContain("предупрежу заранее");
    expect(announce.text).not.toMatch(/перевыпуст|\d+ (?:дн|час)|\d{2}\.\d{2}/i);
  });

  it("не даёт редактировать исходный слот и экранирует пользовательское название", () => {
    const card = awgCard("Руль & <ПК>", "Бессрочный доступ", true, true, 0, contact);
    expect(keys(card)).toEqual(["awgp|file", "wg|help", "wg|list", "m"]);
    expect(card.text).toContain("Руль &amp; &lt;ПК&gt;");
    expect(card.text).toContain("Бессрочный доступ");
    expect(card.text).toContain("зарегистрировал подключение");
    expect(card.text).not.toMatch(/онлайн|подключён сейчас/i);
    expect(card.text).toContain("повторно импортировать файл не нужно");
  });

  it("различает отсутствие данных и отсутствие подтверждения, скрывает недоступную выдачу", () => {
    const pending = awgCard("Игровой", "Бессрочный доступ", true, false, 0);
    expect(pending.text).toContain("пока не подтвердил");
    const unavailable = awgCard("Игровой", "Бессрочный доступ", false, null, 0);
    expect(unavailable.text).toContain("Нет данных");
    expect(keys(unavailable)).toEqual(["wg|help", "wg|list", "m"]);
  });

  it("предупреждает о возможных проблемах с российскими сайтами при подключении через Германию", () => {
    const text = awgHome().text.replace(/<\/?b>/g, "");
    expect(text).toContain("В отличие от OpenVPN");
    expect(text).toContain("Российские сайты видят немецкий IP-адрес");
    expect(text).toContain("некоторые из них могут работать некорректно");
  });

  it("оставляет знакомую навигацию в игровом меню", () => {
    expect(awgHome().text).toContain("100 ₽ за календарный месяц");
    expect(keys(awgHome())).toEqual(["wg|list", "wg|info", "wg|help", "m"]);
    expect(keys(awgInfo())).toEqual(["wg|list", "wg|help", "wg"]);
    expect(keys(awgTrouble(contact))).toEqual([contact, "wg|list", "wg|help"]);
    const chooser = keys(awgGuide(contact));
    expect(chooser).toEqual([...Object.keys(devices).map(id => "wg|help|" + id), "wg|trouble", contact, "wg"]);
    expect(keys(awgGuide(contact, "constructor"))).toEqual(chooser);
  });

  it.each(Object.entries(devices))("показывает пошаговую установку для %s", (device, url) => {
    const guide = awgGuide(contact, device);
    expect(keys(guide)).toEqual([url, "wg|list", "wg|trouble", "wg|help"]);
    expect(guide.text).toContain(device === "linux" ? "AmneziaVPN" : "AmneziaWG");
    expect(guide.text).toContain(".conf");
    expect(guide.text).toContain("повторно импортировать файл не нужно");
    expect(guide.text.match(/^[1-4]\. /gm)).toHaveLength(4);
    expect(guide.text).not.toMatch(/удалите|отключите|перевыпустите/i);
  });
});
