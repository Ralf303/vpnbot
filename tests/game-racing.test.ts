import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { racingGameProfile, racingRoutes } from "../src/game-racing.js";

const key = Buffer.alloc(32, 1).toString("base64");
const config = (port: number) => Buffer.from(
  "[Interface]\nPrivateKey = test\nAddress = 10.220.0.4/32\nMTU = 1360\n\n" +
  "[Peer]\nPublicKey = original\nEndpoint = 81.177.26.78:" + port +
  "\nAllowedIPs = 0.0.0.0/0\nPersistentKeepalive = 25\n");

afterEach(() => vi.unstubAllEnvs());
describe("racing profile", () => {
  it("uses the exact restricted server allowlist", () => {
    const expected = readFileSync("deploy/shared-game/racing-routes.txt", "utf8").trim().split(/\r?\n/);
    expect(racingRoutes).toEqual(expected);
    expect(expected.every(cidr => cidr.endsWith("/32"))).toBe(true);
    expect(expected).not.toContain("151.101.3.52/32");
  });
  it.each([443,51820])("preserves the original peer on %i and all keys", port => {
    vi.stubEnv("GAME_RACING_PEER_KEY", key);
    const file = config(port);
    const result = racingGameProfile(file)!;
    expect(result.subarray(0,file.length)).toEqual(config(port));
    expect(file).toEqual(config(port));
    expect(result.toString().match(/\[Peer\]/g)).toHaveLength(2);
    expect(result.toString()).toContain("Endpoint = 48.102.248.112:8443");
    expect(racingGameProfile(result)).toBeUndefined();
  });
  it("fails closed with invalid key, wrong server or extra peer", () => {
    for (const k of ["", Buffer.alloc(32).toString("base64"), key+"\n[Peer]"]) {
      vi.stubEnv("GAME_RACING_PEER_KEY", k);
      expect(racingGameProfile(config(443))).toBeUndefined();
    }
    vi.stubEnv("GAME_RACING_PEER_KEY", key);
    expect(racingGameProfile(config(5000))).toBeUndefined();
    expect(racingGameProfile(Buffer.from("[Interface]\n[Peer]\n"))).toBeUndefined();
  });
});
