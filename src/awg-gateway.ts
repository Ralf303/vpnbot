import { readFile } from "node:fs/promises";
import { z } from "zod";
import { runSshCommand } from "./ssh-run.js";

export const publicAwg = () => process.env.AWG_PUBLIC === "1";

const key = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);
const server = z.object({
  host: z.ipv4(),
  hostFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  publicKey: key,
}).strict();
const dir = "/run/secrets/awg_service";
type Action = "enable" | "get" | "disable" | "resume" | "suspend" | "activity" | "inventory";

// The only accepted response to enable/get is a single direct, non-owner AWG profile.
export function verifyAwg(file: Buffer, host: string, publicKey: string) {
  const text = file.toString("utf8");
  if (file.length > 2048 || !/^\[Interface\]\nPrivateKey = [a-zA-Z0-9+/]{43}=\nAddress = 10\.247\.27\.(\d{1,3})\/32\n/m.test(text))
    throw Error("Неверный формат игрового конфига");
  const part = Number(/Address = 10\.247\.27\.(\d+)\/32/.exec(text)?.[1]);
  const lines = text.trimEnd().split("\n");
  const names = ["Jc","Jmin","Jmax","S1","S2","S3","S4","H1","H2","H3","H4"];
  if (!Number.isInteger(part) || part<2 || part>253 || lines[0]!=="[Interface]" ||
      lines[3]!=="DNS = 1.1.1.1, 1.0.0.1" || lines[4]!=="MTU = 1280" ||
      !names.every((n,i)=>new RegExp("^"+n+" = [0-9]+(-[0-9]+)?$").test(lines[i+5]??"")) ||
      lines.slice(16).join("\n") !== ["","[Peer]","PublicKey = "+publicKey,
        "AllowedIPs = 0.0.0.0/0","Endpoint = "+host+":443","PersistentKeepalive = 15"].join("\n"))
    throw Error("Неожиданные параметры игрового конфига");
}

export class AwgGateway {
  async control(action: Action, slot: number): Promise<Buffer> {
    const readOnly = action === "inventory" || action === "activity";
    if (!Number.isSafeInteger(slot) || (readOnly ? slot !== 0 : slot <= 0 || slot > 999999999))
      throw Error("Недопустимый номер игрового профиля");
    const target = server.parse(JSON.parse(await readFile(dir+"/target.json", "utf8")));
    const result = await runSshCommand({
      host:target.host, port:22, username:"vpnbot-awg",
      privateKey:await readFile(dir+"/identity"), hostFingerprint:target.hostFingerprint,
      command:"members-v1", input:Buffer.from(action+" "+slot+"\n"), timeoutMs:readOnly ? 8000 : 16000,
    });
    if (action==="enable" || action==="get") verifyAwg(result,target.host,target.publicKey);
    return result;
  }

  async activity() {
    const data = JSON.parse((await this.control("activity",0)).toString("utf8"));
    const times = new Map<number,number>();
    for (const [slot,value] of Object.entries(data)) {
      if (!/^[1-9]\d{0,8}$/.test(slot) || typeof value!=="number" || !Number.isSafeInteger(value) || value<0)
        throw Error("Не удалось проверить активность игрового профиля");
      times.set(Number(slot),value*1000);
    }
    return times;
  }
}
