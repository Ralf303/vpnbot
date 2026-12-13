const CLIENT_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function vpnFileName(clientName: string): string {
  if (!CLIENT_NAME.test(clientName)) {
    throw new Error("Недопустимое техническое имя VPN-конфига");
  }
  return `${clientName}.ovpn`;
}

export function labeledVpnFileName(
  displayName: string,
  clientName: string
): string {
  const technicalName = vpnFileName(clientName);
  // Only used as attachment metadata. The gateway still uses the client ID.
  const label = displayName
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069<>:;"\/\\|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[. ]+|[. ]+$/g, "")
    .replace(/(?:\.ovpn)+$/i, "");
  const safeLabel = Array.from(label).slice(0, 60).join("").replace(/[. ]+$/g, "");
  if (!safeLabel || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(safeLabel)) return technicalName;
  return safeLabel + ".ovpn";
}
