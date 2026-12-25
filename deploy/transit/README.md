# Moscow transit recovery

The entry runs two independent WireGuard links to the exit on UDP 51822.
The first port in each pool in `links.json` is the fallback in the corresponding
`/etc/wireguard/<interface>.conf`. The client-facing services keep their existing ports.

| Interface | Traffic | Initial UDP port | Probe at the exit |
| --- | --- | ---: | --- |
| wg-game-de | Game WireGuard | 51043 | 10.243.86.2 |
| wg-msk-out | OpenVPN | 51143 | 10.243.87.2 |

The timer runs about ten seconds after the previous run finishes. Each check
sends two echo requests bound to the tunnel. After three consecutive misses
with no new received packets, a worker sets the next available local listen
port and sends another probe. The exit learns the authenticated peer's new
endpoint. Routing tables, keys, peer lists and client ports stay in place.
A full unsuccessful pass pauses changes for 120 seconds while probes continue.
An unavailable device or failed probe command is logged as an error.
This check covers the link to the exit. It cannot repair an offline host,
a stopped service, a broken client connection or an outage beyond the exit.

## Installation on the entry

1. Run `python3 -B tests/transit-recovery.test.py` and, as root on Linux,
   `bash tests/transit-recovery-netns.sh`. The integration test creates isolated
   network namespaces and removes them on exit.
2. Keep root-only backups of the two WireGuard configurations and the sysctl
   settings on the entry. Check for port conflicts. Merge all ports in
   `links.json` into `net.ipv4.ip_local_reserved_ports` both live and in sysctl.d.
   The reference list is in `../shared-game/90-vpnbot-memory.conf`.
3. Set only `ListenPort` in the two interface configurations (mode 0600).
   Keep UDP 51822 on the exit and allow ICMP echo to the tunnel addresses.
4. Install `recover.py` and `links.json` under `/usr/local/lib/vpnbot-transit/`
   owned by root, and the service and timer in `/etc/systemd/system/`.
   Install `restore.conf` as `90-transit-recovery.conf` in the individual
   `wg-quick@<interface>.service.d` directories for these two links only.
   Preserve existing routing hooks.
5. Run `systemctl daemon-reload`. Check that both wg-quick instances are enabled.
   Run `systemctl start vpnbot-transit-recovery.service` and verify
   `/var/lib/vpnbot-transit/*.port` before enabling
   `systemctl enable --now vpnbot-transit-recovery.timer`.

The boot hook restores only a previously verified port in the configured pool.
Transient counters are held under `/run/vpnbot-transit`. A successful probe
persists a new port without rewriting private configuration files.
Check `journalctl -u vpnbot-transit-recovery.service -n 40` and compare
`wg show <interface> listen-port` to the corresponding saved port.

For manual maintenance, stop the timer and wait for any active check to finish.
To retire the feature, disable the timer with `--now`, remove only its two
instance drop-ins, service and timer files, then run `systemctl daemon-reload`.
The current listen ports keep working. Preserve reserved ports for active links.
Restore the original files from the backup only if reverting the boot defaults.
