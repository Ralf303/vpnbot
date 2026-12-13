import { describe, expect, it } from "vitest";
import { labeledVpnFileName, vpnFileName } from "../src/file-name.js";

describe("vpnFileName", () => {
  it("использует только неизменяемое техническое имя", () => {
    expect(vpnFileName("abcdefghjkmn")).toBe("abcdefghjkmn.ovpn");
    expect(vpnFileName("tg100_ab12")).toBe("tg100_ab12.ovpn");
  });

  it("не допускает кириллицу и небезопасные символы", () => {
    expect(() => vpnFileName("Мой телефон")).toThrow();
    expect(() => vpnFileName("../../config")).toThrow();
  });

  it("добавляет понятное название и убирает опасные символы", () => {
    expect(labeledVpnFileName("Телефон / Android", "abcdefghjkmn")).toBe(
      "Телефон _ Android.ovpn"
    );
    expect(labeledVpnFileName("...", "tg100_ab12")).toBe("tg100_ab12.ovpn");
    expect(labeledVpnFileName("elya.ovpn", "tg100_ab12")).toBe("elya.ovpn");
    expect(labeledVpnFileName("Основа", "tg100_ab12")).toBe("Основа.ovpn");
    expect(labeledVpnFileName("CON", "tg100_ab12")).toBe("tg100_ab12.ovpn");
  });

  it("имена файлов разных пользователей не влияют друг на друга", () => {
    for (const id of ["tg100_ab12", "tg200_ba21", "tg100_ab12"]) {
      expect(labeledVpnFileName("VPN #1", id)).toBe("VPN #1.ovpn");
    }
  });
});
