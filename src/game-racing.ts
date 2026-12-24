// A second peer for specific racing hosts, leaving the Moscow default untouched.
// Keep this snapshot in sync with deploy/shared-game/racing-routes.txt.
export const racingRoutes = [
  "10.253.3.1/32",
  "3.123.213.191/32",
  "75.2.101.126/32",
  "76.223.28.68/32",
  "23.109.100.4/32",
  "23.109.103.28/32",
  "88.211.221.196/32",
  "167.235.37.206/32",
  "188.40.153.45/32",
  "188.40.153.46/32",
  "188.40.153.47/32",
  "188.40.153.51/32",
  "188.40.153.52/32",
  "188.40.153.56/32",
] as const;

export function racingGameProfile(file: Buffer): Buffer | undefined {
  const key = process.env.GAME_RACING_PEER_KEY;
  if (!key || !/^[A-Za-z0-9+/]{43}=$/.test(key)) return;
  const decoded = Buffer.from(key, "base64");
  if (decoded.length !== 32 || decoded.toString("base64") !== key || !decoded.some(Boolean)) return;

  // Refuse to change legacy files, multi-peer configurations or other services.
  const text = file.toString("utf8").replace(/\r/g, "");
  const sections = text.match(/^\[[^\]\n]+\]$/gm);
  if (!sections || sections.join(",") !== "[Interface],[Peer]" || text.includes(key)) return;
  const peer = text.slice(text.indexOf("[Peer]"));
  if (!/^Address = 10\.220\.0\.\d{1,3}\/32$/m.test(text) ||
      !/^Endpoint = 81\.177\.26\.78:(443|51820)$/m.test(peer) ||
      !/^AllowedIPs = (0\.0\.0\.0\/0|0\.0\.0\.0\/1,\s*128\.0\.0\.0\/1)$/m.test(peer)) return;
  return Buffer.concat([file, Buffer.from(
    "\n[Peer]\nPublicKey = " + key + "\nEndpoint = 48.102.248.112:8443\nAllowedIPs = " +
    racingRoutes.join(", ") + "\nPersistentKeepalive = 25\n"
  )]);
}
