# Shared gaming policy

The Moscow entry accepts the existing WireGuard profiles on UDP 443 and the existing 51820 alias. Peer identities and client files are managed independently. The single transit interface wg-game-de uses the source port in game-transit.conf. Its remote port remains 51822. Confirm the local port is free and merge any existing IP local reserved ports before installing the sysctl file.

Install qos.sh under /usr/local/lib/vpnbot-game on both nodes, with vpnbot-game-qos@entry on Moscow or vpnbot-game-qos@exit on the exit. Never run alongside a previous scheduler. Both sides track sustained small established UDP packets to ports 15000–52500 per player. During play and 12 seconds afterwards, the 100 Mbit/s class per interface is shared by large TCP and HTTPS/QUIC packets of active players only. Other traffic uses the direct path. The heuristic can also match other UDP apps.

On Moscow install routes.sh, cdn.py and their two units. Use the existing inet osnova geographic sets for Russian web traffic. The four Fastly addresses use TLS passthrough with an exact package hostname check. Other names there go through the private exit SOCKS. Only authenticated WireGuard clients may reach this listener through DNAT. After a manual recreation of game_entry or osnova outside systemd, reload vpnbot-game-routes.service.

The tmpfiles.d zswap snippet and the sysctl.d settings are tuned for this 956 MiB entry. The disk scheduler and writeback parameters stay at their defaults. Keep a copy of the running values before changing them. Do not copy these settings to the exit.

Run python3 -I -B tests/shared-game-cdn.test.py and, as root on Linux, bash tests/shared-game-network.sh. The network test creates temporary namespaces. Verify both interfaces, existing peer inventory and policy table 22043 after activation. Keep the existing fallback blackhole.

To roll back, stop the shared route unit before the CDN, then stop the QoS instance on each node. Restore previous runtime values, transit port and corresponding files from the private node backup. No user tunnel restart or peer edit is needed.
