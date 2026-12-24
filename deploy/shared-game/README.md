# Shared gaming policy

The Moscow entry accepts the existing WireGuard profiles on UDP 443 and the existing 51820 alias. Peer identities and client files are managed independently. The single transit interface wg-game-de uses the source port in game-transit.conf. Its remote port remains 51822. Confirm the local port is free and merge any existing IP local reserved ports before installing the sysctl file.

Install qos.sh under /usr/local/lib/vpnbot-game on both nodes, with vpnbot-game-qos@entry on Moscow or vpnbot-game-qos@exit on the exit. Never run alongside a previous scheduler. Both sides track sustained small established UDP packets to ports 15000–52500 per player. During play and 12 seconds afterwards, the 100 Mbit/s class per interface is shared by large TCP and HTTPS/QUIC packets of active players only. Other traffic uses the direct path. The heuristic can also match other UDP apps.

On Moscow install routes.sh, cdn.py and their two units. Use the existing inet osnova geographic sets for Russian web traffic. The four Fastly addresses use TLS passthrough with an exact package hostname check. Other names there go through the private exit SOCKS. Only authenticated WireGuard clients may reach this listener through DNAT. After a manual recreation of game_entry or osnova outside systemd, reload vpnbot-game-routes.service.

The tmpfiles.d zswap snippet and the sysctl.d settings are tuned for this 956 MiB entry. The disk scheduler and writeback parameters stay at their defaults. Keep a copy of the running values before changing them. Do not copy these settings to the exit.

Run python3 -I -B tests/shared-game-cdn.test.py and, as root on Linux, bash tests/shared-game-network.sh. The network test creates temporary namespaces. Verify both interfaces, existing peer inventory and policy table 22043 after activation. Keep the existing fallback blackhole.

To roll back, stop the shared route unit before the CDN, then stop the QoS instance on each node. Restore previous runtime values, transit port and corresponding files from the private node backup. No user tunnel restart or peer edit is needed.

## Direct racing destinations

The existing entry remains the default. The optional second peer on the German server accepts only the individual racing destinations in racing-routes.txt and an ICMP probe to 10.253.3.1. The client must import a newly downloaded file to add this peer. The Moscow endpoint, client private key, slot and subscription remain unchanged. Preserve the old file for networks where direct UDP is unavailable. Unlisted destinations use the original peer. Extend the server list before issuing new routes, retaining addresses in still-issued clients until retired.

Generate wg-game-fast.key locally under /etc/wireguard on the exit and protect it with mode 0600. Install direct.sh, racing-routes.txt and vpnbot-game-direct.service on the exit. Install leases.py and vpnbot-game-leases@.service on both nodes, using instance exit on the German node and entry in Moscow. The receiver accepts short-lived snapshots of active public keys only from the authenticated Moscow transit peer. Each snapshot can replace or revoke peers. If delivery stops, the forwarding authorization expires in 35 seconds. The collector does not transmit client private keys or profile files. Direct transfers bypass the Moscow byte counter.

After validating admission and the packet path, install a root-owned /etc/wireguard/vpnbot-game-direct.json on Moscow with public_key (exit public key), endpoint (48.102.248.112:443) and routes (the list of individual /32 routes from racing-routes.txt). The game helper appends this peer on download only, preserving original state. To withdraw new distribution, remove this optional metadata while maintaining the direct service for downloaded files. Run bash tests/shared-game-direct.sh in an administrative Linux test environment before activation.
