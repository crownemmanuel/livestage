# StageNet in LiveStage

StageNet is how StageMics, LiveStage and StageLight find each other on the show network, so nobody has to type IP addresses into Settings (or retype them after DHCP hands out new ones). The protocol is [shared/stagenet.ts](../shared/stagenet.ts), the same file in all three repositories: change it in all three.

## How it works

- Each app broadcasts a `here` message on UDP port **1449** every 2 seconds, on every IPv4 network it has. A `here` says which app it is, its name, computer, version, addresses, the ports others use to reach it (`osc`, `http`, `remote`), the open show, whether it is the show machine, a status line and the links it keeps to the other apps (with whether they answer).
- An app that is not heard for 7 seconds drops off the list; a closing app says `bye`.
- `who` asks everyone to answer at once; `ping` / `pong` tests a link (round trip in ms); `outline?` asks LiveStage for its running order.
- Each app sends from a second UDP socket on a port of its own (`ctl` in its `here`). Answers and pings go there, because several apps on one computer share port 1449 and a datagram sent straight to it reaches only one of them.
- Broadcasts stay inside one subnet. A computer on another subnet (or a network that drops broadcasts) is reached by adding its address by hand: LiveStage then asks it with `who` every beat.

Discovery is read-only: nothing in StageNet changes a show, a desk, a light or the wall.

LiveStage Bridge (the projector computer behind the set, [BRIDGE.md](BRIDGE.md)) announces itself as app `bridge` with `ports.http` (1465). Older StageMics / StageLight copies of `shared/stagenet.ts` do not know that app id and simply ignore its `here`.

## In LiveStage

| Piece | Where |
|-------|-------|
| UDP pipe (beacon socket on 1449 with SO_REUSEADDR/SO_REUSEPORT, ctl socket, broadcast to every network) | `src-tauri/src/stagenet.rs`: `stagenet_start`, `stagenet_send`, `stagenet_broadcast`, `stagenet_interfaces`, event `stagenet://msg` |
| Protocol: announce, answer `who` / `ping` / `outline?`, peer table, manual addresses, link test | `src/engine/stageNet.ts` (operator window of the desktop app only; inert in a browser) |
| Running order for `outline` (scenes in order with their group, groups in the order their first scene comes) | `src/core/stageNetOutline.ts` |
| Settings | StageMics and StageLight sections: the instances found, **Use** fills in the IP and OSC port (1451 / 1461 when a peer names none); **Test the link** = StageNet ping plus the link's own `/sound/ping` → hello (or StageLight's ping). Diagnostics → **Show network**: every app heard, its version, show, links and a ping button, and addresses to ask by hand |
| MCP | `network_peers`, `network_test` (read-only) |
| Check | `pnpm stagenet:check` (outline from a sample show, split/join, encode/decode, peer table; no network) |

LiveStage announces `ports: {}` (it serves nothing on the network except the answers on its `ctl` port), protocols `stagenet`, `sound` (the StageMics OSC protocol it speaks) and `agent`, the project name as its show, `showMachine: true` while the output window is open, and its StageMics / StageLight links (`ok` from their hello pings; unknown while Listen for OSC is off).

The manual addresses and the install id (`livestage.stagenet.*` in local storage) belong to the computer, not the show file, so cloud sync and show packages are untouched.

### StageMics importing LiveStage's scenes

StageMics used to read LiveStage's running order through the agent bridge (port 1431, needing `node mcp/server.ts`), and failed with "agent bridge not running" when it was not. With StageNet it sends `outline?` to LiveStage's `ctl` port and gets the running order back in `outline` datagrams (scene id, name, group id; groups id and name), the same fields it reads from a `project.json`. The agent bridge still works as before; it is just no longer needed for this.

## On each computer

- **macOS** asks once whether LiveStage may accept incoming network connections: choose **Allow**, or nothing is heard. If it was denied: System Settings → Network → Firewall → Options, set LiveStage to allow.
- **Windows** shows a Defender Firewall prompt the first time: tick **Private networks** (and Public if the show network is marked public) and Allow.
- The show network must let UDP broadcast through (it does on an ordinary switch). If an app does not show up, add its address under Settings → Show network.
- If Show network says the port could not be opened, another program holds UDP 1449 without sharing it: LiveStage still answers and pings by address, but hears no broadcasts.

## Manual takeover

StageMics and StageLight have Manual takeover: while it is on they ignore every remote show command (LiveStage's cues included) until their own operator turns it off. LiveStage reads it from `/sound/hello`'s 5th value and `/stagelight/hello`'s 7th, or from their StageNet `here` (`takeover: true`) when the hello is not heard, and shows an amber "MANUAL TAKEOVER on StageMics: your cues for it are ignored…" line above the Show-mode monitors and in Settings → StageMics / StageLight (`src/ui/TakeoverBanner.tsx`). The link still shows answering.
