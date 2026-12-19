# Agent control (MCP)

An AI agent (Claude Code, Claude Desktop, or any MCP client) can drive the running app: look at it, run the show, and build scenes, cues and settings. It goes through the same stores and engine the operator uses, so everything it does shows up in the UI and saves like an operator edit.

```
agent ⇄ stdio (MCP) ⇄ mcp/server.ts ⇄ WebSocket 127.0.0.1:1431 ⇄ operator window (src/agent/bridge.ts)
```

## Set up

The MCP server is registered for Claude Code in [.mcp.json](../.mcp.json) (`node mcp/server.ts`, Node 22.18+ for TypeScript type stripping). Claude Code asks once to allow it. For another client, use:

```json
{ "command": "node", "args": ["/absolute/path/to/livestage/mcp/server.ts"] }
```

Then run the app as usual (`pnpm tauri dev`, `pnpm dev` + http://localhost:1430, or the installed build). The operator window connects to the bridge by itself within a few seconds, and keeps retrying while no agent is running.

- **Agent badge** (top bar, next to the save tick): shows while an agent is connected; its tooltip says how many changes it made and the last one. Click it to disconnect and switch agent control off on this machine; click the crossed-out badge to allow it again.
- Every change an agent makes is written to the I/O log as `Agent → <tool>` (Settings → Monitor).
- Several agent sessions can run at once: the first MCP server hosts the bridge, later ones relay through it and take over if it exits.
- Desktop app and a browser tab both open? Both connect. Agents drive the desktop app unless told otherwise (`connections` tool, or `SLS_AGENT_APP=browser`).
- Port: `SLS_AGENT_PORT` for the MCP server, `localStorage["sls.agentPort"]` or `VITE_SLS_AGENT_PORT` (build time) in the app. A second test instance on its own port never takes commands meant for the show machine.

### Safety

- The bridge listens on 127.0.0.1 only. App connections must come from the dev server or the desktop shell origin; a second MCP server proves itself with a token in `~/.salvation-live/agent-1431.token`, which web pages cannot read.
- Tools that reach the audience, the lighting console or another machine are marked **[LIVE]**. The server's instructions tell agents to use them during a show only when the operator asks.
- `eval` (run JavaScript in the operator window) only works in development builds.
- The preview never reaches the wall; edits change the show file and the preview, and the live scene keeps its own copy until `update_live_scene` or the next TAKE.

## Tools

Scene, component, cue, group, timer and asset arguments accept ids or names; scenes also take their code (`1.2`) or number.

| Tool | What it does |
| --- | --- |
| **Look** | |
| `status` | Overview: mode, selection, the live scene (time, next cue, layers, effects, clips), wall state, preview, output window (each playing video's engine and decoder stats, WebCodecs players, files WebCodecs refused), the video engine setting and the operator's own WebCodecs players, timers, MIDI/OSC, errors, bridge |
| `list_scenes` | Running order with codes, groups, counts, selected/live flags, `skip` for scenes skipped in the show |
| `get_scene` | One scene as stored, plus `cueKinds`: what each cue changes (`does`: wall, sound, sends to lights / mics / signal, `externalOnly`) and the badge the cue lists show |
| `get_runtime` | Playback state of preview or program |
| `timeline` | A scene as the Build timeline lays it out: cue start times (GO cues at planned holds) and every track's items in scene seconds |
| `list_assets` | Media library |
| `get` | Any value by path (`project/…`, `show/…`, `io/…`, `ui/…`) |
| `schema` | Live reference: component defaults, cue action types, effect parameters, transitions, I/O messages (with every StageLight and StageMics shape, and the OSC each StageLight one becomes), output settings (`topic: "output"`, with what `videoEngine` does) |
| `screenshot` | Picture of the preview or program monitor (the window must be drawing) |
| `io_log` | MIDI/OSC/agent log |
| `playback_log` | Every hitch of the wall picture since it was cleared, with scene and scene time: output frames over 40 ms (`stall`), hard seeks of playing videos (`seek`, with the engine, drift and start-up lag; on WebCodecs a decoder restart), frames a WebCodecs clip drew late (`late`), operator-window hold-ups (`operator`, with the last cue fired). Also the video engine setting. Clear it before a run-through, read it after |
| `stagemics_status` | StageMics (owns the dLive): link on, address, answering, its version and desk connection, active cue and mic states, catalog state and revision. Sends nothing |
| `stagemics_catalog` | StageMics' scenes (id, code, name, the LiveStage scenes each stands for) with their cues (number, id, label), as last read (kept in the show file); `refresh` re-reads it, `scene` narrows it. StageMics messages given to any tool may name scenes and cues loosely: with the catalog they are stored as StageMics' scene and cue ids with a `label` |
| `stagelight_status` | Read the link, reach, hello, manual takeover, last GO and refusal, and catalog status. `timecode` reports available, pages, active page and entry, elapsed seconds, pause state and last send error. Sends nothing |
| `bridge_status` | LiveStage Bridge link ([BRIDGE.md](BRIDGE.md)): on, address, answering (its hello: name, version, follow / manual takeover, what it shows, projector screen, images held, show synced), last sync, what the live show wants on the projector now and why, last sent. Sends nothing |
| `stagelight_catalog` | StageLight's pages with cue lists (entry IDs, names, auto-follow), named triggers and library cues, as last read (kept in the show file); `refresh` re-reads it. StageLight messages given to any tool may use names or numbers: they are stored as these IDs with a `label` |
| `network_peers` | StageNet (UDP 1449, [STAGENET.md](STAGENET.md)): what this LiveStage announces and every StageMics, StageLight and LiveStage it hears (name, computer, ip, version, ports, open show, show machine, status, links with ok), addresses asked by hand, last running-order read. Sends nothing |
| `network_test` | Ping a peer from `network_peers` (id, name, ip or ip:ctl) over StageNet: round trip in ms, its app and version. Discovery only |
| `list_store_actions` | Raw store actions for `call_action` |
| `connections` | Connected app windows; choose desktop or browser |
| **Run the show** | |
| `select_scene` | Load a scene in the preview |
| `take` [LIVE] | TAKE a scene live with an optional transition. `fromCue` builds the picture up to a cue, restores eligible music only with recall enabled, catches up the final light and mic state, fires the chosen cue and points GO at the next cue |
| `cue` [LIVE] | GO, fire, set pointer, back, skip or repeat in preview or program. A normal GO leaves music running. A manual program jump in an opted-in scene locates the picture and beds at the planned cue time. Re-firing a passed cue with recall off leaves current audio playing unless the fired actions change it |
| `preview_step` | Preview the scene as it looks after N cues |
| `preview_time` | Preview the scene as it looks N seconds into its Build timeline (GO cues at their planned holds), held on that frame |
| `preview_run` | Run the show in the preview from a scene's TAKE: GO cues fire at their planned holds, takes go on to the next scene; `on: false` stops it |
| `run_action` [LIVE] | Run any cue action now. Existing `effect` actions control Day / Night, rain and fog; `effect.param` adjusts their live settings. Unlit photographic/baked GLB surfaces follow the same night/storm grade as media. |
| `transport` [LIVE] | Hold, resume, seek or nudge a video, cue sound (`sound:<assetId>`) or the whole scene (`scene`). Program must be held to seek. The returned `videos` source list includes audio. Selected StageLight pages follow program transport ([VIDEO_TRANSPORT.md](VIDEO_TRANSPORT.md)) |
| `seek`, `freeze` [LIVE] | Scene clock: put the scene at any moment as the run played to there (program only while held), freeze / resume |
| `drive` [LIVE] | Hold to move: walk a scene's drive layers (a torch crowd) forward / back / stop, faster / slower, or read where they are; the operator does the same by holding → / ← (↑ / ↓ speed). Set a layer up with its `drive` field |
| `cancel_pending`, `restart_preview` | Pending actions, restart the preview |
| `blackout`, `standby` [LIVE] | Wall-wide controls |
| `preshow_check` [LIVE] | Pre-show check: the show plays itself on the wall, top to bottom (GO cues pressed `gap` s after what plays has finished); start / stop / status with what never fired |
| `timer`, `timer_overlay`, `announce` [LIVE] | Show timers, on-screen clock, front-of-house announcements |
| `mixer` [LIVE] | Live mixer: list what is sounding on the wall (cue sounds, video with sound) and trim one source's volume, or reset all. The trims are the show's sound levels, saved in the show file (`project/mix`), per scene: a level set is kept for the live scene (`<sceneId>/<key>`), carried sounds glide to the next scene's level, and `scope: "show"` sets the show-wide fallback. Each source's `signal` is its peak level now (dBFS after its fader, as the panel's meter shows). `speakers` = each surround speaker's level (everything sent to it); set one with source `back1` |
| `music_at` | Inspect the cue plan, learned timings and expected music and ambience offsets at TAKE or before a cue. Includes current live offsets, `sceneEnabled`, `master` and effective `chase`. Opt in via `scene_update {patch: {chaseMusic: true}}`. Set `project/chaseMusic` to false with `patch` to bypass all scenes |
| `audio_output` [LIVE] | List this computer's audio outputs (native CoreAudio devices on the Mac; every Windows playback device through the webview; Dante flagged in both; on Windows `danteNotListed` says when Dante Virtual Soundcard needs switching to WDM mode) and route all of the app's sound to one, or back to the computer default |
| `fader_controller` [LIVE] | This computer's MIDI fader controller (Donner STARRYCTRL): read or change its setup (ports, pickup, lights, strips = what each fader / knob rides and its Mute / Solo / light controls, buttons = GO, take live, scenes), see each strip now (level, fader position, picked up), learn a control, put back the STARRYCTRL layout (faders 1-5 sound kinds, 6 Back 1 speaker, 7 Back 2 speaker, 8 master), or inject MIDI as if the controller sent it. Per computer, not in the show file |
| `stream_deck` [LIVE] | This computer's Elgato Stream Deck: read its status and the page shown now as keys (label, state), jump to a page (home, show, sounds, timers) or press a key exactly as on the deck (works without a deck too, on the 15-key layout); turn it off or set the brightness. Show mode and Sounds keys change the live wall and its sound. Per computer, not in the show file |
| `speakers` [LIVE] | This computer's surround speakers (left, right, back1, back2): which sound card and channel each one is (on the Mac any output device, joined with the main output into one combined device while the app runs); set them, or play a test burst on one. Sound actions, announcements (`speakers`) and thunder (`thunderSpeakers`) choose among them; a sound action's `pans` moves it between them as it plays, and the `sound.move` cue action moves a playing sound (schema topic cueActions) |
| `next_transition` | Transition for the next TAKE |
| `io_send` [LIVE] | Send MIDI / OSC / MSC / Hog 4 (lighting items by name; `master` raises a fader before a GO) or StageMics commands (`{type: "sound", op: "mic", who: "Joseph", live: false}` …; StageMics acts on the dLive). Returns the exact OSC sent for StageMics and StageLight |
| `stagelight_send` [LIVE] | Send one StageLight command now (GO page or cue, named trigger, back, stop, clear, blackout, master, library cue, LED wall) and report the OSC sent and StageLight's answer: a refusal with its reason, or its GO announcement |
| `io_inject` | Simulate an incoming MIDI/OSC message to test triggers |
| `output_window` [LIVE] | Open, close or check the audience output |
| `ui` | Show/Build/Room mode, selected component, solo (one component, or one sound as `sound:<assetId>`), hidden components; in Room mode `roomView` (which room photo) and `roomShow` (an image or video asset on the wall, or the preview). Room photos are `project.roomViews` (schema topic `room`); `takeFrom` picks the cue of the selected scene that Show mode's TAKE starts from (null = from the top). `status` → `preview.takeFrom` shows the pick |
| `update_live_scene` [LIVE] | Push edits onto the running live scene |
| **Build** | |
| `scene_create`, `scene_update`, `scene_duplicate`, `scene_delete`, `scene_move`, `scene_group` | Scenes and running order; `scene_update {patch: {skip: true}}` skips a scene in the show (like a hidden slide). Set `chaseMusic` on a scene to recall beds on jumps (off by default) |
| `group_update` | Rename, recolour, flow, move or dissolve a group |
| `component_add`, `component_update`, `component_remove`, `component_arrange` | Components (built from the app's defaults, deep-merged edits). Model components accept complete textured GLB environments as well as individual props; imported textures use hardware-capped anisotropic filtering automatically. |
| `cue_add`, `cue_update`, `cue_remove`, `cue_move` | Cues, with any actions and fire mode. A manual GO can set `hold` in seconds after the previous cue, e.g. `cue_update {patch: {hold: 10}}`. Use null to return to automatic timing. A StageLight action is `{type: "send", message: {type: "stagelight", op: "goCue", page: "Act 1", cue: "4"}}`; StageLight messages are checked (a trigger needs a name, GO cue a page) and tidied. To edit or remove one action, `get_scene`, change the list and `cue_update` it back. `badge` (optional) overrides the cue-list badge: `lights`, `mics`, `signal`, `sound`, `note`, `warning`, `none`; `null` = automatic (a cue that only sends gets one per destination) |
| `markers` | Time markers by video name: list every video's markers (and what each does), add or change one (`{name, at, message}` or `cue` to run instead), remove one. Markers send from PROGRAM only, once per pass, never while scrubbing |
| `stagelight_link` [LIVE] | Configure the StageLight link, mirror TAKE and GO, ping and return status. `timecodePages` replaces the list of page IDs following media via absolute `goCue` actions. Pass `[]` to disable. Requires a `timecode-v1` hello ([SHOW_CONTROL.md](SHOW_CONTROL.md#follow-media-timecode)) |
| `wall_video` | Wall video link ([WALL_VIDEO_LINK.md](WALL_VIDEO_LINK.md)): switch the stream of what the LED wall shows (the operator's PROGRAM monitor, or the preview: `source`) to StageLight's virtual LED wall on or off and set its width, fps, JPEG quality and port; returns its status (state, viewers, frames sent / dropped, fps, kbps, capture and encode ms, StageLight's latency / jitter / light delay, preview light cues sent / held). Off at every start; while on, preview cues also send their StageLight messages to an unarmed StageLight |
| `bridge_link` | Set up the LiveStage Bridge link (on, IP, HTTP port 1465) and return `bridge_status`. Scene pictures are `project/scenes/<id>/bridgeImage`; cue action `bridge` changes it mid-scene |
| `bridge_sync` | Push the bridge pictures it lacks (by sha256) and the scene list to the bridge now, then put up what the live show wants (it also happens by itself) |
| `bridge_show` | Put an image asset (or black) on the bridge projector now, outside the show's own logic; the next TAKE, bridge cue or blackout replaces it |
| `upsert`, `remove` | Any list by path: camera shots, media markers, clips, timers, announcements, triggers, OSC targets, Hog items, presets (StageLight messages in markers are checked as in `cue_add`) |
| `patch` | Set / merge / insert / remove anything in the show file in one change; returns the old values |
| `asset_import`, `asset_remove` | Library media (local file or URL). An imported video is probed and, when the wall would not play it well, re-encoded into the wall format on the way in (`optimise: false` to only report). `alphaPacked: true` imports a file that is already alpha-packed |
| `asset_plan` | A planned sound: music picked but not downloaded yet (a Suno song: `source`, `ref`, `link`, `duration`). Cues can use it now and the timeline shows it at its length; nothing plays until the file arrives (then set `rel` and remove `planned`). Tagged "planned" in the library and the cue list |
| `asset_check` | What a video is (codec, size, frame rate, keyframe gap, bit rate, audio) and whether the wall plays it well: problems with severity and whether optimising fixes them; for a transparent video, whether it can be alpha-packed (`canPack`, `pack`); the encoder tools on this machine |
| `asset_optimise` | Re-encode a library video into the wall format (H.264, fitted to the wall, keyframe every ½ s, fast start); `force` when no problem was found. `pack: true` turns a transparent video (VP9 / VP8 alpha WebM, ProRes 4444) into an alpha-packed one: one H.264 file, colour over matte, that plays on the GPU path on Mac and Windows (`alphaPacked` on the asset, `<name>.packed.mp4` beside the source). The files the asset no longer plays stay on disk and come back in `kept`, to be archived |
| `asset_reveal` | Open the operator's Finder / Explorer with an asset's file selected (desktop app only) |
| `workspace_get`, `workspace_set` | This computer's workspace folder (default `~/Documents/LiveStage`): where each show's media finals live as `<root>/<show>/<scene folder>/<images\|audio\|video\|other>/<file>`. `workspace_get` reports the root, the show folder and how many assets have a `rel`; `workspace_set {path}` changes the root (moves nothing). `list_assets` shows each asset's `rel` and `playsFrom`; `schema` topic `assets` explains `rel` |
| `output_settings` | Wall size, scaling, standby card, timer style, `videoEngine` (auto / webcodecs / element: what plays the wall's videos) |
| `project` | Save, export/import a show file, reset to the demo, rename. Import needs `levels` (`local` or `incoming`) when the file's sound levels differ from this computer's |
| `package_export` | Write a show package (show file, versioned manifest, every media file) for another computer; desktop app ([SHOW_PACKAGE.md](SHOW_PACKAGE.md)) |
| `package_import` | Take in a show package: `dryRun` for the plan, per-conflict `choices` (`incoming`, `local`, `media`, `both`) or `resolve`; the `mix` conflict (sound levels set here that differ from the package's) needs a choice in replace mode too; refuses while live unless `allowLive` |
| `cloud_status` | Cloud sync (Firebase): set up, account, local and cloud versions |
| `cloud_push` [LIVE] | Push this show as the next cloud version (refused when the cloud is ahead, unless `force`); the cloud keeps the newest 30 versions |
| `cloud_pull` | Take in the cloud's latest version, like `package_import`; with `version`, restore an older one (replaces the show) |
| `cloud_versions` | The versions the cloud still has, to restore from |
| `update_check` | This app's version and whether a newer release is published on GitHub, with its notes ([RELEASES.md](RELEASES.md)) |
| `update_install` [LIVE] | Only when the operator asks: download the update, install it and restart the app (the output window closes); refused while a scene is live and in development builds |
| `call_action` | Call any store action by name (escape hatch) |
| `eval` | Development builds: run JavaScript in the operator window |

## How it fits together

- [src/agent/spec.ts](../src/agent/spec.ts): the command catalogue (names, descriptions, JSON Schemas, live/destructive/read-only). The MCP server lists these as tools; nothing is duplicated.
- [src/agent/handlers.ts](../src/agent/handlers.ts): the implementation of each command against the stores and `engine/operator.ts`. Typed as `Record<AgentCommand, Handler>`, so a command without a handler does not compile.
- [src/agent/paths.ts](../src/agent/paths.ts): path addressing, deep merge, patch operations and JSON-safe summaries.
- [src/agent/bridge.ts](../src/agent/bridge.ts): the operator window's WebSocket client, the on/off switch and the I/O log lines.
- [src/render/snap.ts](../src/render/snap.ts): screenshots, taken by the compositor right after it draws a frame.
- [mcp/server.ts](../mcp/server.ts): the MCP server (stdio), the bridge host/relay, and the file-system parts (reading files for `asset_import`, show-file export/import).
- [mcp/check.ts](../mcp/check.ts): smoke test (`pnpm mcp:check`, `node mcp/check.ts --build`).

### Recipe: a StageLight cue from a cue and from a video

```text
stagelight_link {enabled: true, host: "127.0.0.1", port: 1461}        → reach "answering" (needs project/io/osc/enabled)
cue_add {scene: "1.2", cue: {name: "Lights up", actions: [{type: "send", message: {type: "stagelight", op: "goCue", page: "Act 1", cue: "4"}}]}}
markers {scene: "1.2", op: "upsert", media: "Lion", clip: "Run", marker: {name: "Leap", at: 1.8, message: {type: "stagelight", op: "trigger", name: "lion.leap"}}}
stagelight_send {message: {op: "trigger", name: "lion.leap"}}           → wire + StageLight's answer (only when the operator asks: it may move real lights)
wall_video {on: true}                                                  → state "connected", viewers, fps; off again with {on: false}
```

`node mcp/check.ts --build` exercises the StageLight cue action and markers in a scratch scene (nothing is sent); `node mcp/check.ts --stagelight 1471` pings, GOes and fires a trigger on a development desk through the app, then puts the link back.

Keeping it in step with new features: see the checklist in [AGENTS.md](../AGENTS.md).
