# LiveStage Bridge: the projector behind the set

LiveStage Bridge is a small separate app (its own repository, `crownemmanuel/livestage-bridge`) for the computer that drives a projector behind the set. It shows one picture full screen on the projector, a night sky for example, and LiveStage tells it which, scene by scene. Its operator window stays on that computer's main screen; the picture goes on the screen chosen in its Settings, always on top.

## What the projector shows

LiveStage works it out from the live program alone (`src/core/bridge.ts`, `bridgeTarget`):

| Live show | Bridge |
|-----------|--------|
| Nothing live, standby | Black |
| Blackout | Fades to black over the blackout's fade |
| TAKE with a **video** transition | Black while the transition video plays, then the new scene's picture fades up (1.5 s, or the video's fade-out if longer) |
| TAKE with **fade to black** | Fades to black over the first half, the new picture fades up over the second |
| TAKE with a crossfade, dissolve, wipe, burn or travel | Crossfades to the new picture over the transition |
| TAKE with a cut | Cuts |
| A scene without a bridge picture | Black |
| A **Bridge (projector)** cue action | `image`: that picture, `black`, or `scene`: back to the scene's own picture, over the action's fade |

### Videos (sunrise, dusk to night)

A picture can be a video (H.264 MP4, 16:9, no sound needed; LiveStage Bridge 0.2+, bridge protocol 2). A scene's own video loops. A **Bridge (projector)** cue with a video plays it once from the cue's moment and holds its last frame (or loops, if set), so a sunrise or a dusk-to-night animation runs with the wall's own time-lapse: put the bridge cue in the same cue as the wall's background change. LiveStage sends where the video should be (`offset`): put up late, after a reconnect or a sync, it starts at the right second. Firing the cue again restarts it. An older bridge gets black instead, and Settings says to update it.

A scene's picture is `Scene.bridgeImage` (an image asset; Build → scene settings → **Bridge picture**). It is read from the show file, so changing it for the live scene shows at once (no `update_live_scene` needed). A cue action's choice is scene state (`SceneRuntime.bridge`, set by the reducer), so seeks, reloads and crash recovery keep it. Two scenes in a row with the same picture leave it up through a crossfade (a video transition still blacks it out).

## The link

- **Finding it.** The bridge announces itself on StageNet ([STAGENET.md](STAGENET.md)) as app `bridge` with `ports.http`. Settings → **LiveStage Bridge** lists the bridges heard; **Use** fills in the address. On another subnet, type its IP (the bridge shows its addresses in its Settings).
- **Protocol.** HTTP + JSON on port **1465** ([shared/bridgeProtocol.ts](../shared/bridgeProtocol.ts), the same file in both repositories): `hello`, `images`, `PUT images/<sha256>`, `scenes`, `show`.
- **Pictures travel by content.** Images are named by their sha256. When the bridge is found, and 1.5 s after any edit that touches bridge pictures or the scene list, LiveStage asks which images it holds, sends only the missing ones (`bridge_push_images` in `src-tauri/src/bridge.rs`, hashes cached by path, size and date), then sends the scene list (code, name, group, picture). Then it puts up what the show wants.
- **Follow / manual takeover.** The bridge's operator can switch off *Follow LiveStage*: the bridge then refuses `show` (423) and LiveStage's Settings and `bridge_status` say MANUAL TAKEOVER.
- **The show file carries the pictures.** They are ordinary image assets, so packages and cloud sync carry them to the other computers; whichever computer drives the bridge sends them. The link itself (`io.bridge`: on, address, port) belongs to the computer and is never taken from another machine's show file (`core/showMerge.ts`).
- **Never in the way of the show.** Every request runs in the Rust shell off the main thread with a short timeout and is never awaited by the show; a missing bridge just shows as not answering, and the next answer brings it up to date. With the link off nothing polls or subscribes (`startBridgeWhenOn`).

| Piece | Where |
|-------|-------|
| What to show | `src/core/bridge.ts` |
| Link: hello every 3 s, sync, following the program | `src/engine/bridge.ts` |
| HTTP + image push | `src-tauri/src/bridge.rs` (`bridge_http`, `bridge_push_images`) |
| Settings | `src/ui/io/IoDialog.tsx` → `BridgeSection` |
| Scene picture | `src/ui/builder/SceneSettings.tsx` |
| Cue action | `bridge` in `core/types.ts`, `core/runtime.ts`, `ui/builder/CueEditor.tsx` |
| MCP | `bridge_status`, `bridge_link`, `bridge_sync`, `bridge_show` |

## On the bridge computer

Install LiveStage Bridge from its GitHub releases (it updates itself from Settings → Check for updates). Allow it through the firewall the first time (macOS: Allow incoming connections; Windows: Private networks). TCP 1465 and UDP 1449 must be open between the two computers. In its Settings pick the projector's screen; the picture opens there full screen and on top, and closes (never covers the operator's screen) when that screen is unplugged.
