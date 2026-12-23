// Explicit operator command. Never executed on bot startup.
import { loadConfig } from "./config.js";
import { AppDatabase } from "./database.js";
import { GameProfileService } from "./game-profile-service.js";
import { GameSubscriptionService } from "./game-subscription.js";
import { OpenVpnGateway } from "./openvpn.js";
import { ServerManager } from "./server-manager.js";

const mode = process.argv[2] ?? "--check";
if (!["--check","--apply"].includes(mode) || process.argv.length > 3) throw Error("Use --check or --apply");
const config = loadConfig();
const db = new AppDatabase(config.databaseUrl);
try {
  const vpn = new OpenVpnGateway(config.envServers, key => key);
  const gateway = new GameProfileService(config, new ServerManager(db,vpn,config), db);
  const service = new GameSubscriptionService(db,gateway,config);
  console.info(JSON.stringify(await service.importExisting(mode==="--apply")));
} finally {
  await db.close();
}
