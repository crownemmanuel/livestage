// The agent control catalogue: every command an AI agent can send to the running app.
//
// One list, two readers:
//  - mcp/server.ts (Node) turns each entry into an MCP tool, with this description and schema;
//  - src/agent/handlers.ts (operator window) must implement every entry, which TypeScript checks.
//
// Keep this file free of imports and non-erasable TypeScript (enums, namespaces): Node loads it
// directly with type stripping. When a feature is added to the app, add or extend a command here
// and its handler, then bump AGENT_SPEC_VERSION (see AGENTS.md).

export const AGENT_SPEC_VERSION = 55;

/** Default local port of the bridge between the MCP server and the operator window. */
export const AGENT_PORT = 1431;

type Schema = Record<string, unknown>;

export interface CommandSpec {
  description: string;
  /** JSON Schema of the arguments (an object). */
  params: Schema;
  /** Reaches the audience, the lighting console or another machine. */
  live?: boolean;
  /** Changes nothing. */
  readOnly?: boolean;
  /** Changes or deletes show data that is hard to get back. */
  destructive?: boolean;
}

// ---------------------------------------------------------------- schema helpers

const str = (description: string, extra: Schema = {}): Schema => ({ type: "string", description, ...extra });
const num = (description: string, extra: Schema = {}): Schema => ({ type: "number", description, ...extra });
const int = (description: string, extra: Schema = {}): Schema => ({ type: "integer", description, ...extra });
const bool = (description: string): Schema => ({ type: "boolean", description });
const oneOf = (values: readonly (string | number | boolean | null)[], description: string): Schema => ({ enum: values, description });
const obj = (description: string): Schema => ({ type: "object", description, additionalProperties: true });
const anyValue = (description: string): Schema => ({ description });
const args = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const target = oneOf(
  ["preview", "program"],
  "preview = the rehearsal monitor (never reaches the audience); program = the LIVE wall.",
);
const sceneRef = str('A scene: its id, running-order code ("1.2"), number ("7") or exact name.');
const componentRef = str("A component of the scene: its id or exact name.");
const cueRef = str('A cue of the scene: its id, exact name, or 1-based position like "#3".');
const transition = obj(
  'A TransitionSpec: {kind: "cut"|"crossfade"|"fadeblack"|"dissolve"|"video"|"travel"|"wipe"|"burn", duration (s), videoAssetId, audioAssetId, travelDistance, direction?, softness?, fadeOut? (video: seconds it fades into the scene at its end; unset or 0 = a cut)}. Missing fields take defaults.',
);
const path = str(
  'Slash path into app state. Roots: project (the show file), show (live/preview runtime), io (MIDI/OSC status and log), ui (mode, selection). Array elements are addressed by id, then by index; "-" appends. E.g. "project/scenes/scene_ab12/components/rain_x9/params/intensity", "project/output/canvasWidth", "show/program/runtime/cuePointer".',
);

// ---------------------------------------------------------------- the catalogue

export const AGENT_COMMANDS = {
  // ------------------------------------------------ look
  status: {
    readOnly: true,
    description:
      "Overview of the running app: mode, selected scene, what is on the LIVE wall (scene, next cue, standby, blackout, freeze, transition), the preview, output window health (with each playing video's engine and decoder stats, the WebCodecs players and the files refused by WebCodecs), the video engine setting, show timers, MIDI/OSC status, StageMics reach, StageLight link, save state. Start here.",
    params: args({}),
  },
  list_scenes: {
    readOnly: true,
    description: "Running order: every scene with its code (1.2), id, name, group, environment, component/cue counts, whether it is selected or live, skip: true when it is skipped in the show, and preshow: true for a pre-show scene (black or holding, taken before the show; at the very top outside any group it is numbered 0 and the other codes stay; set with scene_update {patch: {preshow: true}}). Groups are listed too.",
    params: args({ query: str("Only scenes whose name contains this (case-insensitive).") }),
  },
  get_scene: {
    readOnly: true,
    description: "One scene as stored (components, cues, camera shots, stage markers, transition, look), plus cueKinds: per cue what it changes (does: wall, sound, sends to lights / mics / signal, externalOnly) and the badge the cue lists show. Thumbnails are left out.",
    params: args({ scene: sceneRef }, ["scene"]),
  },
  timeline: {
    readOnly: true,
    description:
      "A scene as the Build timeline lays it out, in scene seconds: when each cue fires (`start`; a GO cue sits at its planned `hold` after the cue before, guessed from how long that cue runs when `holdSet` is false; set it with cue_update {patch: {hold}}), and per track what plays when: clips (with the idle loops that fill the waits and when a clip waited for its cut point), backgrounds, layers, effects, camera moves, sounds (their length, fades, carried in from or into other scenes) and lights / MIDI / OSC. Each item names the cue and action that put it there.",
    params: args({ scene: sceneRef }),
  },
  get_runtime: {
    readOnly: true,
    description:
      "Playback state of the preview or live scene: scene time, frozen?, GO pointer and next cue, nextCueAuto (the next cue would fire by itself; go fires it early), cues fired, visible layers, active effects, current background, video-actor clips, pending delayed actions.",
    params: args({ target }, ["target"]),
  },
  list_assets: {
    readOnly: true,
    description: "The media library (images, videos, 3D models, audio) with ids to use in components and cues. Videos carry a one-line `format` and `problems` when the wall may not play them well (see asset_check). `alphaPacked` marks a transparent video stored as one H.264 file, colour over matte (see schema, topic assets). `rel` is the asset's place in this computer's workspace (`<scene folder>/<images|audio|video|other>/<file>`), `playsFrom` where it plays from now (workspace, library, bundled or url). Audio carries `audioRole` (music, voice, ambience, sfx: its icon and colour on the live mixer), set with patch project/assets/<id>/audioRole or guessed from the name.",
    params: args({ type: oneOf(["image", "video", "model", "audio"], "Only this type."), query: str("Name contains (case-insensitive).") }),
  },
  get: {
    readOnly: true,
    description: "Read any value in the app by path (see `path`). Use for anything the other tools do not show. Big values are summarised at `depth`.",
    params: args({ path, depth: int("How many levels to expand before summarising (default 6).") }, ["path"]),
  },
  schema: {
    readOnly: true,
    description:
      "Reference for building show content, generated from the running app so it is always current: component kinds with their default fields, cue action types with defaults, effect types with parameter ranges, transition kinds, I/O message shapes, output settings (output_settings), path syntax.",
    params: args({ topic: oneOf(["components", "cueActions", "effects", "transitions", "io", "assets", "room", "output", "all"], "What to describe (default all).") }),
  },
  screenshot: {
    readOnly: true,
    description:
      "A picture of the preview or program monitor as rendered in the operator window (the 3D/media canvas; DOM overlays such as standby, blackout and the timer clock are reported in text). The monitor must be on screen (Show mode shows both).",
    params: args({ target, width: int("Image width in pixels (default 960, max 1920).") }, ["target"]),
  },
  io_log: {
    readOnly: true,
    description: "Recent MIDI/OSC/show-control log lines (in, out, info, errors), newest last.",
    params: args({ limit: int("How many lines (default 40).") }),
  },
  playback_log: {
    description:
      "Every hitch of the wall picture since the log was last cleared (kept in the operator, last 300), oldest first, each with the live scene (code, name) and its scene time: stall = an output frame over 40 ms (the wall stood still while its videos played on, then jumped), with the bus message before it; seek = a hard seek of a video playing on the wall (a visible jump), with the file, its engine (element = the platform <video>; webcodecs = a decoder restart), its worst drift and its start-up lag; late = a clip on the WebCodecs player drew older frames than the clock's in that second (frames, skipped, worst lag in driftMaxMs: its decoder fell behind); operator = the operator window was busy that long (cues and delayed actions fired that late, and the output heard of them that late), with the live scene's last fired cue. Also the output's learned seek time and which engine plays the wall's videos. Clear it before a run-through, read it after. clear = empty it after reading.",
    params: args({ limit: int("How many events, newest (default 100)."), clear: bool("Empty the log after reading it.") }),
  },
  stagelight_status: {
    readOnly: true,
    description:
      "The StageLight lighting-desk link: on/off, address and port, mirror on/off, reach (answering / sent / error / off), StageLight's last hello (version, output armed or preview only, running page and cue), its last GO announcement and its last refusal, catalog state and size, and timecode (available, selected pages, active page, entry, seconds, paused, error). Sends nothing.",
    params: args({}),
  },
  stagelight_catalog: {
    description:
      "What StageLight has, to pick from: pages with their cue lists (number, entryId, name, auto-follow), named triggers (id, name, what each does) and library cues, as last read from StageLight (StageLight 0.3+; kept in the show file, so it also works while StageLight is off). StageLight messages given to cue_add, cue_update, markers, run_action, io_send and stagelight_send may name pages, cues, triggers and library cues by name or number: they are stored as these IDs, with the names in `label`. refresh = ask StageLight again first (it only asks; nothing changes on the desk).",
    params: args({ refresh: bool("Re-read the catalog from StageLight before answering.") }),
  },
  bridge_status: {
    readOnly: true,
    description:
      "The LiveStage Bridge link (the projector computer behind the set, docs/BRIDGE.md): on/off, address, whether it answers (its hello: name, version, follow = false means MANUAL TAKEOVER on the bridge, what it shows, its projector screen, how many images it holds, the show it was last synced with), the last sync (pictures, sent now, failures), what the live show wants on it now (image asset or black, and why: transition video, blackout, the scene) and what was last sent. Sends nothing.",
    params: args({}),
  },
  bridge_link: {
    description:
      "Set up the link to the LiveStage Bridge (Settings → LiveStage Bridge). Only the fields given change. enabled is this computer's own switch (never taken from another machine's show file). The bridge's HTTP port is 1465; network_peers lists bridges heard on StageNet (app \"bridge\", ports.http). Waits briefly and returns bridge_status. A scene's picture is project/scenes/<id>/bridgeImage (an image or video asset id, a video loops; patch it, or null for black); a cue action {type: \"bridge\", op: \"image\"|\"black\"|\"scene\", assetId, fade, loop, delay} changes it mid-scene (a video plays once from that moment and holds its last frame unless loop).",
    params: args({
      enabled: bool("Drive the bridge from this computer."),
      host: str("The bridge computer's IP address (127.0.0.1 on this computer)."),
      port: int("The bridge's HTTP port (1465)."),
    }),
  },
  bridge_sync: {
    live: true,
    description: "Push the show to the bridge now: the bridge pictures it does not hold yet (by sha256) and the scene list (code, name, group, picture), then put up what the live show wants. It happens by itself when the bridge is found and after edits; this forces it. Returns bridge_status.",
    params: args({}),
  },
  bridge_show: {
    live: true,
    description: "Put a picture on the bridge projector now, outside the show's own logic (a test, or a fix during a scene): an image or video asset (sent first if the bridge lacks it; videos need LiveStage Bridge 0.2+) or black. The next change of the live show (a TAKE, a bridge cue, a blackout) replaces it. Returns what was sent.",
    params: args({ assetId: { type: ["string", "null"], description: "Image or video asset id, or null for black." }, fade: num("Seconds to fade (default 1)."), offset: num("Video: start this many seconds in."), loop: bool("Video: loop (default: play once and hold the last frame).") }, ["assetId"]),
  },
  network_peers: {
    readOnly: true,
    description:
      "StageNet, the show network's discovery (UDP 1449): what this LiveStage announces (name, addresses, ctl port, show, show machine = output window open, links to StageMics and StageLight with ok true/false/null) and every app it hears (StageMics, StageLight, other LiveStage): id, app, name, computer, ip, version, ports (osc, http, remote), protocols, open show, showMachine, busy, status, its links and how many seconds ago it was heard; manual = added by address. Also the addresses asked by hand and the last time an app read the running order. Sends nothing. Desktop app only.",
    params: args({}),
  },
  network_test: {
    readOnly: true,
    description: "Ping an app StageNet has seen (its ctl port) and return the round trip in ms with its app and version. Discovery only: it changes nothing on that app, its desk or its lights.",
    params: args({ peer: str("The peer's id from network_peers, its name, its ip, or ip:ctl."), timeoutMs: int("How long to wait for the pong (default 1500).") }, ["peer"]),
  },
  list_store_actions: {
    readOnly: true,
    description: "Names of the raw store actions `call_action` can invoke (project store and show store), for features without a dedicated tool.",
    params: args({}),
  },

  // ------------------------------------------------ run the show
  select_scene: {
    description: "Select a scene: it loads in the PREVIEW (never the wall) and becomes the one the builder edits.",
    params: args({ scene: sceneRef }, ["scene"]),
  },
  take: {
    live: true,
    description:
      "TAKE a scene LIVE onto the wall with its own transition, or the one given. Pending delayed actions of the old scene are cancelled. fromCue: start the scene at that cue instead of the top (recovery, or a rehearsal jump), as Show mode's TAKE does with a cue picked in the preview cue list: the scene comes up as it would look having played to that cue (every cue before it fired at its Build-timeline time, GO cues at their planned hold, their layers, backgrounds and clips in place; prior music and ambience recalled only with scene.chaseMusic and the project master on), that cue fires as the scene comes up and GO points at the cue after it. The cues before it count as passed (their time, follow and marker cues never fire). Their lights / mics are not replayed one by one: only the state they leave goes out (the last StageLight goCue / stop, blackout, master, LED wall; the last StageMics scene and cue, and mic / voice-effect changes after it; a Hog list's last GO to a set cue or release), unless the cue taken from sets it itself; triggers, GO-next steps, raw OSC / MIDI / MSC, timers, announcements and blackout of skipped cues are not sent. Without fromCue it is a normal TAKE from the top (whatever cue the operator picked in the UI). The result's from says the cue and the scene time it came up at.",
    params: args({ scene: sceneRef, transition, fromCue: cueRef }, ["scene"]),
  },
  cue: {
    live: true,
    description:
      "Cue list control. go = fire the next cue (past the last cue a flowing group takes its next scene), including one that would fire by itself (nextCueAuto: true), which then fires early; fire = fire cue `index` and rewind the list to it (the cues after it are un-fired, GO points at the next one). A cue already passed (index before the GO pointer, or already fired) takes the scene back to that cue's moment as the run had it and plays on from there: what later cues put up is gone, they are up again, and markers and time cues ahead fire again as playback reaches them. An ordinary next GO leaves music running. On program, out-of-order jumps in an opted-in scene rebuild at the music_at plan. With recall off, a fire ahead leaves current music alone and a rewind moves the picture while retaining playing audio. The selected cue always runs its own actions; back/skip = move the GO pointer; set = put the pointer on `index`; repeat = re-run the last fired cue. On program, go/fire during a video transition end the transition at once so the cue is seen.",
    params: args({ target, op: oneOf(["go", "fire", "back", "skip", "set", "repeat"], "What to do."), index: int("0-based cue index for fire/set.") }, ["target", "op"]),
  },
  preview_step: {
    description: "Show the preview as the scene looks after its first `step` cues (0 = as taken). Nothing is sent out.",
    params: args({ step: int("Number of cues applied.") }, ["step"]),
  },
  preview_time: {
    description:
      "Show the PREVIEW as the selected scene looks `seconds` into its Build timeline (see timeline): every cue fired at its timeline time (GO cues at their planned hold), every action up to that moment applied at its own time, then held on that frame. Resume (freeze or transport) plays on from there, with the rest of those cues still to come. Nothing is sent out.",
    params: args({ seconds: num("Scene seconds on the timeline.") }, ["seconds"]),
  },
  preview_run: {
    description:
      "Run the show in the PREVIEW, as Build's Run show button does: the scene (default: the one in the preview) starts from its TAKE, GO cues fire by themselves at their planned holds on the timeline, take-scene actions go on to the next scene (carrying music that keeps playing), and a scene that ends without one goes on to the next in running order. Nothing is sent out. on: false stops the run and leaves the preview where it is. The run goes on until stopped (the operator sees a Run · Stop chip under the preview, and picking a scene ends it): always stop your run when you are done.",
    params: args({ on: bool("true = start a run, false = stop it."), scene: sceneRef }, ["on"]),
  },
  run_action: {
    live: true,
    description:
      "Run one cue action right now (its delay still applies), without adding it to a cue: show a layer, start rain, play a clip, move the camera, play a sound, ramp video speed... See schema topic cueActions. On program it reaches the wall; blackout/send/timer/announce only act on program.",
    params: args({ target, action: obj("A CueAction, e.g. {type: \"effect\", effectId, op: \"start\", delay: 0}. `delay` defaults to 0.") }, ["target", "action"]),
  },
  seek: {
    live: true,
    description:
      "Put the scene at `seconds` after the TAKE, like scrubbing a video: the run is rebuilt as it played to there (GO cues where they were pressed in this run, cues that fire by themselves where they fire), so layers, videos, sounds, effects and the GO pointer are what they were at that moment. Cues after it are up again and markers and time cues ahead fire again as playback reaches them; skipped outward messages are never replayed. An opted-in StageLight page receives the destination timecode. Held stays held. On program it only works while the scene is held (freeze/transport hold). To scrub in a video's own time, use transport.",
    params: args({ target, seconds: num("Scene time in seconds.") }, ["target", "seconds"]),
  },
  freeze: {
    live: true,
    description: "Freeze every moving thing in the scene, or resume exactly where it stopped. Same as transport hold/resume.",
    params: args({ target, op: oneOf(["pause", "resume", "toggle"], "pause = freeze.") }, ["target", "op"]),
  },
  drive: {
    live: true,
    description:
      "Hold to move: walk the scene's drive layers (a torch crowd, a procession) across the wall, as the operator does by holding → / ← (↑ / ↓ = faster / slower). forward / back start them going, stop stops them, faster / slower change the speed by 25 %, rate sets it (1 = each layer's own speed), status reads where each is (progress 0..1 of its distance). Moves the drive layers on screen, or just `layer`. A layer only moves while it is shown, between where it stands and its drive distance. Set a layer up with patch on its `drive` field (schema topic components).",
    params: args(
      {
        target,
        op: oneOf(["status", "forward", "back", "stop", "faster", "slower", "rate"], "What to do. Default status."),
        layer: str("A drive layer's id or name (default: every drive layer on screen)."),
        rate: num("rate: the speed, 1 = normal (0.2 .. 4)."),
      },
      ["target"],
    ),
  },
  transport: {
    live: true,
    description:
      "Inspect, hold, resume, toggle, seek or nudge media on the target. A video or playing sound uses file seconds. Choose scene for whole-scene seconds. Seeking a playing source moves the scene and its scheduled cues together. A stopped actor clip moves only that actor. On program, hold before seeking or nudging. The videos list includes active sounds. Selected StageLight pages follow program transport independently of music recall.",
    params: args(
      {
        target,
        op: oneOf(["status", "hold", "resume", "toggle", "seek", "nudge"], "What to do. Default status."),
        seconds: num("seek: file seconds to go to. nudge: seconds to move (negative = back)."),
        source: str('Which source: a key from `videos` ("componentId", "sound:assetId", "actorId:clipId" or "scene"), or a component name. Default: the scene\'s main playing video.'),
      },
      ["target"],
    ),
  },
  blackout: {
    live: true,
    description: "Fade the whole LIVE wall to black, or bring it back.",
    params: args({ on: bool("true = black."), fade: num("Fade seconds (default 0.6).") }, ["on"]),
  },
  standby: {
    live: true,
    description: "Put the LIVE wall on the standby title card (or take it off).",
    params: args({ on: bool("true = standby.") }, ["on"]),
  },
  preshow_check: {
    live: true,
    description:
      "Pre-show check (More → Pre-show check… in the app): the whole show plays itself on the LIVE wall, top to bottom, sending lights, sound and mics their cues as in the show. Automatic cues (time, follow, video marker) fire by themselves; each GO cue is pressed once what the cues before it started has played out (clips, non-looping videos, voice and effect sounds, camera moves, the transition in; not loops, music or ambience beds) plus `gap` seconds, and a finished scene hands over to the next in running order the same way. An automatic cue that has not fired well after its planned moment is pressed with GO and reported. Ends after the last scene (left on the wall). op start (from the top, the pre-show scene included, or from `scene`), stop (the wall stays where it is), status (default). Returns on, status, seconds to the next GO / TAKE, issues (cues that never fired, automatic cues it had to press) and presses.",
    params: args({
      op: oneOf(["status", "start", "stop"], "What to do. Default status."),
      gap: num("Seconds between the end of what plays and the next GO / TAKE (default 3; remembered on this computer)."),
      scene: sceneRef,
    }),
  },
  cancel_pending: {
    description: "Cancel delayed actions and follow cues still waiting to fire.",
    params: args({ target }, ["target"]),
  },
  restart_preview: {
    description: "Restart the preview scene from its beginning (as if just taken).",
    params: args({}),
  },
  timer: {
    live: true,
    description: "Run a show timer (pre-show, intermission...): start, pause, reset, restart, or add `seconds` (negative to take away).",
    params: args(
      { timer: str("Timer id or exact name."), op: oneOf(["start", "pause", "reset", "restart", "add"], "What to do."), seconds: num("For add.") },
      ["timer", "op"],
    ),
  },
  announce: {
    live: true,
    description: "Play a front-of-house announcement through the program audio, or stop the one playing (announcement = null).",
    params: args({ announcement: { type: ["string", "null"], description: "Announcement id or exact name; null stops." } }, ["announcement"]),
  },
  mixer: {
    live: true,
    description:
      "Live mixer: list every audio source sounding on the LIVE wall (cue sounds, video with its sound on) with its volume trim, or set one. The trim multiplies the designed volume (1 = as designed, 0 = silent) and is saved in the show file as its sound levels (project/mix), so it travels with packages and cloud sync. Levels are kept per scene: setting one saves it for the scene that is LIVE (key \"<sceneId>/<key>\"), and a sound carried into another scene glides (~1 s) to that scene's level, or to the show-wide level (the key alone) where the scene has none; scope \"show\" sets the show-wide level instead, and volume null drops the live scene's own level. Each source's `level` is what applies in the live scene and `sceneLevel` is true when that scene has its own. reset = true puts every source back in every scene (and clears the saved levels). Without source/volume it only reads. `trims` is every saved level, playing or not. Each source's `signal` is its peak level right now in dBFS after its fader (what the Live audio panel's meter shows; -120 = silent, null = not metered: video on the platform <video> player, or no reading); reading it switches the meters on for a few seconds in the window that plays the sound. `speakers` = each surround speaker's level (left, right, back1, back2): it scales everything sent to that speaker (a sound action's speakers, an announcement, thunder), not sound on the main output; set one with source \"back1\" (or \"Back 1\", \"speaker:back1\") and volume; saved in project/mix as \"speaker:<id>\".",
    params: args({
      source: str('Mixer key from the list ("sound:<assetId>" or a component id), a sound or component name, an asset id, or a speaker ("back1", "Back 1", "speaker:back1").'),
      volume: { type: ["number", "null"], description: "Trim 0..1 for that source (1 = as designed); null drops the live scene's own level (the show-wide one applies again)." },
      scope: { type: "string", enum: ["scene", "show"], description: "scene (default): the level for the scene that is live; show: the show-wide level, used where a scene has none of its own. Speakers are always show-wide." },
      reset: bool("Put every source back to its designed volume, in every scene."),
    }),
  },
  fader_controller: {
    live: true,
    description:
      "The fader controller of this computer (Settings → Fader controller; Show Mode → Live audio → the sliders icon draws it): a MIDI box (Donner STARRYCTRL, Mackie Control layout) whose faders ride the LIVE mixer's trims (the same levels as `mixer`, saved in project/mix) and whose buttons run show actions (GO, take live, scenes). Per computer, never in the show file. Without arguments it only reads: the setup, its status, the ports it can open, and each strip as it stands now (`view`: the sources it rides, its level = the loudest of them, where the hardware fader is, `pickedUp` false = with pickup on, the fader must reach the level before it moves the sound). " +
      "Setup: {enabled, input, output (MIDI port names; the STARRYCTRL shows two ports that send the same, use one for both), pickup (soft takeover), feedback (send levels and lights to the controller), strips: [{id, label?, target, level, mute, solo, active}], buttons: [{id, control, action}], goLight (a control lit while the next cue waits for GO; default R on strip 1, note 0)}. " +
      'target: {type:"group", groups:["music"|"voice"|"ambience"|"sfx"|"other"|"video", ...]} (every playing source of those kinds; other = cue sounds of no known kind, video = video sound), {type:"master"} (everything), {type:"speaker", speaker:"left"|"right"|"back1"|"back2"} (that surround speaker\'s level: everything sent to it; always there, playing or not; Solo does nothing on it), {type:"slot", index} (the Nth source playing, 0-based, in the order `mixer` lists them), {type:"source", key} (one mixer key), or null. A strip over several sources moves them together and keeps their balance. active = a light on while the strip has sound. ' +
      'Controls (channel 0-based, 0 = MIDI channel 1): {type:"pitchbend", channel} (MCU fader), {type:"cc", channel, cc, mode:"absolute"|"relative"} (relative = Mackie knob: 1..63 right, 65..127 left), {type:"note", channel, note}. STARRYCTRL in DAW mode: faders pitch bend ch 1-8, knobs relative CC 16-23, Mute notes 16-23, Solo 8-15, Rec 0-7, Select (□) 24-31, Play 94, Stop 93, Rec 95, Rewind 91, FF 92, Up 96, Down 97, Left 98, Right 99 (channel 1). ' +
      "A go button only fires when the live scene's next cue waits for GO (never an AUTO cue: accidental-press guard; its light shows when it would work). Button action = a trigger action: go, back, takeSelected (take live the scene in preview), takeNext, selectNext, selectPrev, blackout/standby {on}, freeze {op}, take/select {sceneId}, fireCue {sceneId, index}. " +
      "set merges the given fields into the setup (strips / buttons replace their list), or `strip` + `stripSet` changes one strip. reset = the STARRYCTRL layout (faders 1-5 music, ambience, voice + video sound, effects, other sounds; 6 Back 1 speaker, 7 Back 2 speaker; 8 master; knobs = playing #1-8; □ lit while a strip plays; Play = GO, Record (●) = take live, Up / Down = previous / next scene; SHIFT sends no MIDI). inject acts on raw MIDI bytes as if the controller sent them (moves real levels and runs button actions on the live show). learn waits for the next control moved on the controller and assigns it.",
    params: args({
      set: obj("Fields to change: {enabled?, input?, output?, pickup?, feedback?, strips?, buttons?, goLight?}."),
      strip: str('One strip to change with stripSet: its id ("fader1", "knob3") or 1-based position.'),
      stripSet: obj("Fields of that strip to change: {label?, target?, level?, mute?, solo?, active?} (null clears)."),
      reset: bool("Put back the STARRYCTRL layout and buttons (keeps on/off and ports)."),
      inject: { type: "array", items: { type: "integer" }, description: "Raw MIDI bytes as if from the controller, e.g. [224, 0, 64] = fader 1 to the middle, [144, 94, 127] = Play (GO)." },
      learn: { type: ["object", "null"], description: '{strip, slot: "level"|"mute"|"solo"|"active"}: assign the next control moved on the controller (null stops). strip may be a button id (slot ignored).' },
    }),
  },
  stream_deck: {
    live: true,
    description:
      "The Elgato Stream Deck of this computer (15-key and XL; plugged in, it maps itself with no setup). Without arguments it only reads: status (off | waiting = none plugged in | connected | unsupported), the device, the setup and the page shown now as keys (key = 0-based index, left to right, top to bottom; label, sub = the small line, big = a timer's time, state = playing | queued | on | running…, dim = a clip that would jump from the pose the character is in, or nothing is live). " +
      "Pages: home (Show mode, Sounds, Timers), show (the LIVE scene's video character clips, its effects on the bottom row when they fit), sounds (every sound file, running order of first use; press plays it on the live wall with its cue's level / loop / trim, press again while it plays fades it out), timers (press starts a show timer; a running one is left alone). Key 0 is Back on every page but home; pages that do not fit get ◀ / ▶ on the bottom corners. " +
      "press acts exactly like the key on the deck (works without a deck too, on the 15-key layout): on show and sounds it changes the LIVE wall and its sound. page jumps to a page. set changes this computer's setup {enabled, brightness 0..100}; per computer, never in the show file.",
    params: args({
      press: { type: ["integer", "string"], description: "Key to press: 0-based index, or the label of a key on the page shown now." },
      page: oneOf(["home", "show", "sounds", "timers"], "Show this page (before press, when both are given)."),
      offset: int("With page: first item shown (paged pages)."),
      set: obj("Setup to change: {enabled?, brightness?}."),
    }),
  },
  music_at: {
    readOnly: true,
    description:
      "Music and ambience at TAKE or immediately before a cue on the planned run, with file offsets in seconds, cue plan, learned timings, live offsets and effective chase, master and sceneEnabled switches. Set scene_update {patch: {chaseMusic: true}} to opt in and patch project/chaseMusic to false to disable all. A manual cue hold overrides learned seconds, then Build estimates. Normal GO never jumps.",
    params: args({ scene: sceneRef, cue: cueRef }, ["scene"]),
  },
  audio_output: {
    live: true,
    description:
      "Where the whole app's sound goes (cue sounds, thunder, announcements, video sound), for this computer. Lists the native devices (CoreAudio on macOS, Dante Virtual Soundcard / Dante Via included; on the Mac choosing one makes it the Mac's default output while the app runs) and the web engine's outputs (setSinkId; on Windows every playback device, Dante Virtual Soundcard included when it runs in WDM mode as 'DVS Transmit 1-2' … one per stereo pair, each with dante: true/false), plus the current choice, the computer's default output (webDefault) and webNamesHidden (true = the webview still hides its outputs: on Windows that means no microphone-capable input exists to unlock them, e.g. Dante Virtual Soundcard is not running). danteNotListed appears when Dante Virtual Soundcard is installed but Windows lists none of its outputs (stopped or in ASIO mode): it says what the operator must change in Dante Virtual Soundcard; the app cannot play to ASIO. Pass device to route: a native UID, a web deviceId or an exact device name; null goes back to the computer's default. Without device it only reads.",
    params: args({
      device: { type: ["string", "null"], description: "Device UID / deviceId / exact name to route to; null = computer default. Omit to read." },
      engine: oneOf(["native", "web"], "Which engine's device to pick when a name exists in both (default: native)."),
    }),
  },
  speakers: {
    live: true,
    description:
      "The surround speakers of this computer (Settings → Audio): left, right, back1, back2, each one channel of a sound card. A sound action, an announcement (speakers: [...]) or the lightning effect's thunder (param thunderSpeakers: \"back1,back2\") can be sent to any of them instead of the main output (a sound can also move between them as it plays: its pans, or a sound.move cue action, see schema cueActions); left + right (or back1 + back2) together play it in stereo, one alone in mono. device: \"main\" = a channel of the main output (see audio_output), or any other output listed in outputs, by deviceId or exact name: on Windows a web output (e.g. \"DVS Transmit 3-4\"); on the Mac any CoreAudio device (a Focusrite, headphones), which the app joins with the main output into one device, \"LiveStage Speakers\", the Mac's default output while it runs (combined shows each card's channel offset). channel is 1-based, counted on that card. state says how each speaker is reached now (ok, main output, or fallback: why). A speaker not set up (null) or whose card is missing plays on the main output. Without arguments it only reads (setup + the web outputs that can be chosen). set replaces the named speakers only. test plays a short noise burst on one speaker alone, out loud in the room.",
    params: args({
      set: obj("Speakers to change: {left: {device: \"main\", channel: 1}, back1: {device: \"DVS Transmit 3-4\", channel: 1}, back2: null}. null = not set up."),
      test: oneOf(["left", "right", "back1", "back2"], "Play a short burst on this speaker alone."),
    }),
  },
  timer_overlay: {
    live: true,
    description: "Put a show timer's clock on the LIVE wall over everything, or take it off (timer = null).",
    params: args({ timer: { type: ["string", "null"], description: "Timer id or exact name; null removes." } }, ["timer"]),
  },
  next_transition: {
    description: "Choose the transition for the next TAKE (null = each scene's own).",
    params: args({ transition: { type: ["object", "null"], description: "A TransitionSpec or null." } }, ["transition"]),
  },
  io_send: {
    live: true,
    description:
      "Send a message to the outside world now: Hog 4 lighting, StageLight (the lighting desk; stagelight_send also reports StageLight's answer), StageMics (mics, voice effects, its scenes and cues; StageMics owns the dLive sound desk), Custom OSC, MIDI Show Control or MIDI. See schema topic io for shapes. Hog playback numbers go as strings. A StageMics sceneId null means the LIVE scene. Returns the exact OSC sent for StageMics and StageLight messages.",
    params: args({ message: obj("An IoMessage, e.g. {type: \"hog\", op: \"go\", item: \"House Light\", kind: \"cuelist\", number: \"205\", cue: \"\", master: \"\"}, {type: \"stagelight\", op: \"trigger\", name: \"lion.leap\"}, {type: \"sound\", op: \"mic\", who: \"Joseph\", live: false}. master (GO only) = a master number whose fader goes to full first, for a list parked on a lowered fader.") }, ["message"]),
  },
  stagemics_status: {
    readOnly: true,
    description:
      "StageMics (the mic app that owns the dLive sound desk): whether LiveStage's link to it is on, its address, whether it answered recently, its version and desk connection, its active cue and mic states, and the catalog's state and revision. Nothing is sent.",
    params: args({}),
  },
  stagemics_catalog: {
    description:
      "What StageMics has, to pick from: its scenes in running order (id, code, name, aliases = the LiveStage scene ids each stands for) with their cues (1-based number, id, label), as last read from StageMics (protocol 2; kept in the show file, so it also works while StageMics is off). StageMics messages given to cue_add, cue_update, markers, run_action and io_send may name a scene by StageMics id, code, name or a LiveStage scene, and a cue by number: with the catalog they are stored as StageMics' scene id and cue id, with the names in `label`. scene = only that StageMics scene. refresh = ask StageMics again first (it only asks; no mic changes).",
    params: args({ refresh: bool("Re-read the catalog from StageMics before answering."), scene: str("Only this scene: a StageMics scene id, code or name, or a LiveStage scene id it stands for.") }),
  },
  stagelight_link: {
    live: true,
    description:
      "Set up the link to StageLight, the lighting desk (OSC; Settings → StageLight). Only the fields given change. enabled is this computer's own switch (never taken from another machine's show file). StageLight's show port is 1461; dev desks use others (1471). mirror = also send every live TAKE as trigger \"scene.<code>\" and every GO as \"cue.<code>.<n>\". code = StageLight's optional code from another computer (Settings → Other computers in StageLight); without it StageLight answers /stagelight/error \"…needs its code…\". Switching it on also switches on OSC listening (project/io/osc/enabled), which StageLight's replies need. Pings StageLight and returns stagelight_status.",
    params: args({
      enabled: bool("Send to StageLight from this computer."),
      host: str("StageLight's IP address (127.0.0.1 on this computer)."),
      port: int("StageLight's OSC listen port."),
      mirror: bool("Mirror live TAKE / GO as named triggers."),
      code: str("StageLight's optional code (4–12 digits; Settings → Other computers in StageLight). Sent with every ping so StageLight lets this computer in. \"\" = no code."),
      timecodePages: { type: "array", items: { type: "string" }, description: "Replace the list of page IDs that follow Program playback, hold and scrub through absolute goCue actions. [] switches it off. Requires timecode-v1." },
    }),
  },
  wall_video: {
    description:
      "The wall video link (docs/WALL_VIDEO_LINK.md): streams what the LED wall shows (the operator window's PROGRAM monitor, composited with transitions, standby and blackout; or the PREVIEW monitor) to StageLight's virtual LED wall, as small JPEG frames over a WebSocket to ws://<StageLight host>:<port>/wall/in; StageLight delays its visualizer's lights by the measured latency so light cues land with their frame. Off at every app start; while off none of it runs. With source preview, a PREVIEW cue's StageLight messages are sent too, but only while StageLight says its output is not armed (so rehearsal never moves real lights). Only the fields given change; returns the status: state (off / starting / connecting / connected / error), StageLight's hello, waiting (why nothing is captured, e.g. the program monitor is not on screen), viewers (StageLight windows showing it; information only, nothing but the switch stops the stream), frames sent / dropped, fps, kbps, frame size, main-thread capture ms (mean, max), worker encode ms, StageLight's measured latency / jitter / light delay / clock offset, and preview light cues sent / held back.",
    params: args({
      on: bool("Switch the link on or off."),
      source: oneOf(["program", "preview"], "Which operator monitor to stream: program (default: the same picture the LED wall shows, taken from the operator window's PROGRAM monitor, never from the output window) or preview (the rehearsal monitor)."),
      width: int("Stream width in pixels (768, 1024 or 1536 suit the 4:1 wall; the height follows the wall's aspect). Default 1024."),
      fps: int("Frames per second, 5-30. Default 25."),
      quality: num("JPEG quality 0.3-0.95. Default 0.7."),
      port: int("StageLight's wall video ingest port (its LIGHTS_WALL_PORT). Default 1455. The host is the StageLight link's (stagelight_link)."),
    }),
  },
  stagelight_send: {
    live: true,
    description:
      "Send one command to StageLight now (it may change the real lights when StageLight's output is armed) and report what went out and what StageLight answered: a refusal (/stagelight/error, e.g. unknown page or trigger) or its GO announcement, within a fraction of a second. No answer is normal for accepted commands unless StageLight announces to this computer. Needs the link on (stagelight_link).",
    params: args(
      {
        message: obj(
          'A StageLight message (type "stagelight" optional): {op: "go", page: ""} next cue ("" = running page) | {op: "goCue", page: "Act 1", cue: "4"} | {op: "trigger", name: "lion.leap"} | {op: "back"} | {op: "stop"|"clear", fade: null} | {op: "releasePage", page: "Act 1", fade: 0} (release only the cues running from that page) | {op: "blackout", on: true} | {op: "master", level: 0.8} | {op: "play", cue: "Warm wash", fade: null} | {op: "ledwall", media: "off"}. Pages and cues by StageLight name, ID or 1-based number.',
        ),
      },
      ["message"],
    ),
  },
  io_inject: {
    description: "Pretend a MIDI or OSC message arrived (tests triggers without hardware). The matching trigger acts on the show as if it were real.",
    params: args(
      { message: obj('{kind: "osc", address: "/sls/go", args: []} or {kind: "midi", bytes: [144, 60, 127]}.') },
      ["message"],
    ),
  },
  output_window: {
    live: true,
    description: "Open, close or check the audience output window.",
    params: args({ op: oneOf(["open", "close", "status"], "What to do.") }, ["op"]),
  },
  ui: {
    description:
      "Operator UI state: switch between Show, Build and Room mode (Room: a scene or an image drawn onto the LED wall in a photo of the room; preview only), choose what Room shows, select a component in the builder, solo components or sounds in the preview, mute sounds in the preview, or hide components from the preview while building.",
    params: args({
      mode: oneOf(["show", "builder", "room"], "App mode."),
      roomView: { type: "string", description: "Room mode: the room photo to show (a project.roomViews id or name; one per lighting state). Room photos are show data: add them with upsert/patch on project/roomViews (schema topic room)." },
      roomShow: { type: ["string", "null"], description: "Room mode: what is on the wall, an image or video asset (id or name), or null / \"preview\" for the preview monitor (the selected scene as it plays)." },
      component: { type: ["string", "null"], description: "Select this component of the selected scene (id or name; null = none)." },
      solo: { type: ["array", "string", "null"], items: { type: "string" }, description: "Solo these in the preview (replaces the list): components (id or name) are the only ones seen, with only their own sound; `sound:<assetId or name>` entries are the only cue sounds heard (with no component soloed the picture stays whole). [] or null = everything." },
      muted: { type: ["array", "null"], items: { type: "string" }, description: "Cue sounds silenced in the preview while building (replaces the list): `sound:<assetId>`, an asset id or its name. The show is unchanged." },
      hidden: { type: "array", items: { type: "string" }, description: "Components hidden from the preview (replaces the list)." },
      takeFrom: { type: ["string", "null"], description: "Show mode: pick a cue of the selected scene (id, exact name or \"#3\") for the operator's TAKE button to start the scene from (it then reads \"Take from 3\"; see take fromCue), or null to take from the top again. A choice in the operator window only, never saved; a TAKE of that scene, a click elsewhere or another scene clears it. The selected scene must not be the live one." },
    }),
  },
  update_live_scene: {
    live: true,
    description: "Push edits of the scene that is LIVE onto the wall without restarting it (the live scene otherwise keeps the copy taken at TAKE). Call it after every edit to the live scene, then re-fire the edited cue or tell the operator what to re-trigger to see the change.",
    params: args({}),
  },

  // ------------------------------------------------ build
  scene_create: {
    description: "Add a new scene (environment none = flat media plates; or a 3D environment). Returns it. It is not selected or taken: use select_scene to see it in the preview.",
    params: args({
      name: str("Scene name."),
      after: str("Put it right after this scene (ref); default: end of the show."),
      group: str("Group id or name to put it in."),
      props: obj("Scene fields to set on top of the defaults (environment, notes, transition, look...)."),
    }),
  },
  scene_update: {
    description: "Change scene fields by deep merge (objects merge, arrays and values replace): name, notes, environment, transition, chaseMusic (opt in to music recall on jumps, default false, gated by project/chaseMusic), stopCarriedSounds (true: taking it fades out music still playing from earlier scenes), skip (true: skipped in the show like a hidden slide; GO, flow, take-next, the run and take-scene actions aimed at it go on to the next scene; null or false plays it again), look, cameraMotion, plateLight, framing, markers, cameraShots, defaultShotId...",
    params: args({ scene: sceneRef, patch: obj("Fields to merge.") }, ["scene", "patch"]),
  },
  scene_duplicate: {
    description: "Copy a scene (new ids for everything). Returns the copy's id.",
    params: args({ scene: sceneRef }, ["scene"]),
  },
  scene_delete: {
    destructive: true,
    description: "Delete a scene from the show.",
    params: args({ scene: sceneRef }, ["scene"]),
  },
  scene_move: {
    description: "Move a scene up or down the running order (inside its group, or over a whole group when loose).",
    params: args({ scene: sceneRef, by: int("Steps: negative = earlier, positive = later.") }, ["scene", "by"]),
  },
  scene_group: {
    description: 'Put a scene in a group, take it out (group = null), or start a new group with it (group = "new").',
    params: args({ scene: sceneRef, group: { type: ["string", "null"], description: 'Group id or name, "new", or null.' } }, ["scene", "group"]),
  },
  group_update: {
    description: "Change a scene group: rename/recolour/flow/collapse (patch), move it (by), or dissolve it (ungroup: its scenes stay).",
    params: args(
      {
        group: str("Group id or name."),
        patch: obj("Fields: name, color (amber|red|orange|green|teal|blue|violet|pink|gray), flow, collapsed."),
        by: int("Move the group by this many rows."),
        ungroup: bool("Dissolve the group."),
      },
      ["group"],
    ),
  },
  component_add: {
    description:
      "Add a component to a scene, built from the app's defaults for its kind, then `props` merged on top. Kinds: background, video, image, model, actor (lion), effect (needs `effect`), procedural (needs `element`), clipActor, text, names, route. See schema topic components.",
    params: args(
      {
        scene: sceneRef,
        kind: oneOf(["background", "video", "image", "model", "actor", "effect", "procedural", "clipActor", "text", "names", "route"], "Component kind."),
        effect: oneOf(["rain", "snow", "lightning", "fog", "haze", "wind", "daynight", "shake", "projectile", "stars", "glow", "heat", "lights"], "For kind effect."),
        element: oneOf(["birds", "sheep", "campfire", "town-lights"], "For kind procedural."),
        name: str("Display name."),
        props: obj("Fields merged over the defaults (e.g. media: {assetId}, text, params...)."),
        index: int("Position in the component stack (default: top)."),
      },
      ["scene", "kind"],
    ),
  },
  component_update: {
    description: "Change a component by deep merge (objects merge, arrays and values replace). E.g. {params: {intensity: 0.9}}, {media: {assetId, loop: true}}, {screen: {x: 0.3}}, {initiallyVisible: false}.",
    params: args({ scene: sceneRef, component: componentRef, patch: obj("Fields to merge.") }, ["scene", "component", "patch"]),
  },
  component_remove: {
    destructive: true,
    description: "Remove a component (cue actions pointing at it are removed too).",
    params: args({ scene: sceneRef, component: componentRef }, ["scene", "component"]),
  },
  component_arrange: {
    description: "Duplicate a component, or move it up/down the stack (later = drawn on top).",
    params: args({ scene: sceneRef, component: componentRef, op: oneOf(["duplicate", "up", "down"], "What to do.") }, ["scene", "component", "op"]),
  },
  cue_add: {
    description:
      'Add a cue to a scene. A cue is {name, notes, actions: CueAction[], fire?, hold? (planned seconds from the previous cue to this manual GO), badge?}; badge = the big badge in the cue lists (absent = automatic from the actions: lights / mics / signal for a cue that only sends; or lights | mics | signal | sound | note | warning | none); fire = {mode: "go"} (default) | {mode: "time", at} | {mode: "follow", after} | {mode: "video"} (fired by a media marker with cueId). Action types: schema topic cueActions. Lighting is type "send" with a message: {type: "send", message: {type: "stagelight", op: "goCue", page: "Act 1", cue: "4"}, delay: 0} or a Hog message.',
    params: args(
      {
        scene: sceneRef,
        cue: obj("The cue (id optional)."),
        index: int("0-based position (default: end)."),
      },
      ["scene", "cue"],
    ),
  },
  cue_update: {
    description: "Change a cue by deep merge (actions are replaced as a whole when given: to edit or remove one action, get_scene, change the list, send it back).",
    params: args({ scene: sceneRef, cue: cueRef, patch: obj("Fields to merge: name, notes, actions, fire, hold (GO cues: planned seconds after the cue before, for the timeline and music recall. null resets to automatic), badge (lights | mics | signal | sound | note | warning | none; null = automatic from the actions).") }, ["scene", "cue", "patch"]),
  },
  cue_remove: {
    destructive: true,
    description: "Delete a cue from a scene.",
    params: args({ scene: sceneRef, cue: cueRef }, ["scene", "cue"]),
  },
  cue_move: {
    description: "Move a cue to a new 0-based position in its scene.",
    params: args({ scene: sceneRef, cue: cueRef, to: int("New index.") }, ["scene", "cue", "to"]),
  },
  markers: {
    description:
      "Time markers on a scene's videos (a video layer, a video background, or a clip of a video actor): when the LIVE video reaches `at` seconds, the marker sends its message (Hog, StageLight, MIDI, OSC) or runs one of the scene's cues. Markers fire from PROGRAM only, once per pass, never for a stretch scrubbed over (they fire again when playback passes them after a scrub back). list = every video with its markers; upsert = add, or change by id (message replaced as a whole); remove = by id or name.",
    params: args(
      {
        scene: sceneRef,
        op: oneOf(["list", "upsert", "remove"], "What to do (default list)."),
        media: str("upsert/remove: the video: component id or name (a video layer, a media background or a video actor)."),
        clip: str("For a video actor: the clip's id or name."),
        marker: obj('upsert: {id?, name?, at: seconds, message?: IoMessage, cue?: cue ref (id, name or "#2") to run instead of sending}. E.g. {name: "Leap", at: 1.8, message: {type: "stagelight", op: "trigger", name: "lion.leap"}}. A new marker without message or cue sends a StageLight GO when the StageLight link is on, else a Hog GO.'),
        id: str("remove: the marker's id or name."),
      },
      ["scene"],
    ),
  },
  upsert: {
    description:
      "Insert or replace an item (matched by its `id`) in any list in the show file: camera shots, media markers, clips of a video actor, timers, announcements, effect presets, I/O triggers, OSC targets, Hog lighting items... A missing id is generated.",
    params: args(
      {
        path: str('Path of the list, e.g. "project/timers", "project/io/hogItems", "project/scenes/<scene>/cameraShots", "project/scenes/<scene>/components/<comp>/media/markers".'),
        item: obj("The item. Replacing merges onto the existing item."),
        index: int("Position for a new item (default: end)."),
      },
      ["path", "item"],
    ),
  },
  remove: {
    destructive: true,
    description: "Remove an item (by id or index) from any list in the show file.",
    params: args({ path: str("Path of the list."), item: str("Item id, or index.") }, ["path", "item"]),
  },
  patch: {
    description:
      "Edit anything in the show file with path operations, applied together as one change: set (replace value), merge (deep merge object), insert (into a list at the index in the path, or \"-\" to append), remove. Returns the previous values so a change can be undone. Setting an asset's `rel` or `macRel` points it at that workspace file at once (its url and Mac twin are resolved again, as on load).",
    params: args(
      {
        ops: {
          type: "array",
          description: "Operations in order.",
          items: {
            type: "object",
            properties: { op: oneOf(["set", "merge", "insert", "remove"], "Operation."), path, value: anyValue("New value (set/merge/insert).") },
            required: ["op", "path"],
          },
        },
      },
      ["ops"],
    ),
  },
  asset_import: {
    description:
      "Add media to the library: a local file (copied into the show's library; files under the project's public/ folder are linked instead) or a URL the app can load. Videos are probed (codec, size, keyframes) and checked against what the wall plays; one the wall would not play well (H.264 wider than 4096 px, far bigger than the wall, long keyframe gaps, no fast start) is re-encoded into the wall format on the way in (desktop app, needs ffmpeg). Returns the asset id, the probe and any remaining problems.",
    params: args({
      file: str("Absolute path of a local file (read by the MCP server)."),
      url: str("Or a URL / app path (e.g. /media/lion-proof/clean-plate.jpg)."),
      name: str("Display name (default: the file name)."),
      type: oneOf(["image", "video", "model", "audio"], "Default: from the extension."),
      hasAlpha: bool("Video/image has transparency (never re-encoded)."),
      alphaPacked: bool("The video is already alpha-packed: opaque H.264 at twice the picture's height, colour (premultiplied) in the top half, matte in the bottom half. Played as a transparent video."),
      optimise: bool("Re-encode a video that the wall would not play well (default true). false: only probe and report."),
    }),
  },
  asset_plan: {
    description:
      "Add a planned sound to the library: music picked but not downloaded yet (e.g. a Suno song). It has no file; sound cues can use it now and the timeline shows it at `duration`, but nothing plays until the file arrives. To bring the file in later: copy it into the show folder, patch project/assets/<id>/rel to it and remove project/assets/<id>/planned (list_assets shows planned ones, playsFrom \"planned\").",
    params: args(
      {
        name: str("Display name."),
        source: str("Where it comes from, e.g. \"suno\"."),
        ref: str("The source's own id (Suno song id), to download it later."),
        link: str("Page to hear it, e.g. https://suno.com/song/<id>."),
        duration: num("Expected length in seconds."),
        note: str("One line for the operator: what it is for."),
        audioRole: oneOf(["music", "voice", "ambience", "sfx"], "Mixer icon and colour (default: guessed from the name)."),
      },
      ["name", "source"],
    ),
  },
  asset_check: {
    readOnly: true,
    description:
      "What a video file is (codec, profile/level, size, frame rate, keyframe gap, bit rate, audio, fast start) and whether the wall will play it well: problems with severity error (will not play or will not look right) or warn (plays, but costs or stalls), each saying whether optimising fixes it. For a transparent video it also says whether it could be alpha-packed (`canPack`, `pack`: one H.264 file on the GPU path instead of HEVC-alpha / VP9 twins). One asset, or every video in the library. Also reports the encoder tools on this machine (ffmpeg, hardware encoder). Desktop app only.",
    params: args({ asset: str("Asset id or exact name; omit for all videos."), reprobe: bool("Read the file again even when a probe is stored.") }),
  },
  asset_optimise: {
    description:
      "Re-encode a library video into the wall format: H.264 High, scaled to fit the wall canvas (never upscaled), a keyframe every half second, stereo AAC, fast start. The asset then points at the new file and the old library copy is deleted. Skipped when the file already plays well unless force. Refuses media that ships with the app, and alpha video unless `pack`. With `pack`, a transparent video (VP9 / VP8 alpha WebM, ProRes 4444) becomes an alpha-packed one: the same wall rules, the frame twice the picture's height with the colour on top and the matte below, written beside the source as <name>.packed.mp4; the asset then plays that one file on Mac and Windows (alphaPacked: true, its HEVC-alpha twin dropped) and the transparent sources stay where they are, listed in `kept` for archiving. A file in the workspace is never deleted either: `rel` moves to the new file and the old one is listed in `kept`. Reports progress to the operator; takes seconds to minutes.",
    params: args({ asset: str("Asset id or exact name."), force: bool("Re-encode even when no problem was found."), pack: bool("Alpha-pack a transparent video (colour over matte in one H.264 file).") }, ["asset"]),
  },
  asset_reveal: {
    description:
      "Open the operator's file manager (Finder, Explorer) with an asset's file selected, the same as the folder button on a media field in Scene Builder. Useful when the operator asks where a file lives. Desktop app only; media embedded in a release build has no file to show.",
    params: args({ asset: str("Asset id or exact name.") }, ["asset"]),
  },
  workspace_get: {
    readOnly: true,
    description:
      "This computer's workspace: the folder that holds each show's media finals as <root>/<show>/<scene folder>/<images|audio|video|other>/<file>, plus the current show's folder and how many assets point into it (`rel`). The root is a per-computer setting (never in the show file); default ~/Documents/LiveStage. Desktop app only.",
    params: args({}),
  },
  workspace_set: {
    description:
      "Set this computer's workspace root (an absolute folder path; omit `path` or pass null for the default ~/Documents/LiveStage). The folder is created if missing. Moves and copies nothing: media already in another workspace stays there, and assets resolve against the new root. Desktop app only.",
    params: args({ path: { type: ["string", "null"], description: "Absolute folder path; null/omitted = the default." } }),
  },
  asset_remove: {
    destructive: true,
    description: "Remove an asset from the library (components using it lose their media).",
    params: args({ asset: str("Asset id or exact name.") }, ["asset"]),
  },
  output_settings: {
    description: "Change output settings by deep merge: canvasWidth/Height (LED canvas pixels), scaling (fit | fill | stretch | native; stretch fills a display of another shape, e.g. 1920×720 that the LED processor rescales onto a 3072×768 wall), targetFps, backgroundColor, safeArea, testPattern, standby card, timerOverlay style, monitorName, fullscreen, videoEngine (auto | webcodecs | element: what plays the wall's videos; auto = WebCodecs on Mac and Windows (same as webcodecs); element is the way back if WebCodecs misbehaves; videos on screen reload when it changes; see schema topic output).",
    params: args({ patch: obj("Fields to merge.") }, ["patch"]),
  },
  project: {
    description:
      "Whole-show operations: save now; export the show file to `file`; import a show file from `file` (replaces the whole show); reset to the built-in demo show (replaces everything); rename. When the file's sound levels differ from this computer's, import changes nothing until `levels` says which to keep (ask the operator).",
    destructive: true,
    params: args(
      {
        op: oneOf(["save", "export", "import", "reset_demo", "rename"], "What to do."),
        file: str("Absolute path for export/import (handled by the MCP server)."),
        name: str("For rename."),
        levels: oneOf(["local", "incoming"], "For import when the sound levels differ: keep this computer's (local) or take the file's (incoming)."),
      },
      ["op"],
    ),
  },
  package_export: {
    description:
      "Write a show package: a folder (<name>.slshow) with the show file, a versioned manifest (per-scene hashes) and every media file the show uses, so another computer gets the identical show. Each export gets the next version number. Desktop app only.",
    params: args({ dir: str('Absolute path of the package folder to write; ".slshow" is added if missing. An older package at that path is replaced once the new one is complete.') }, ["dir"]),
  },
  package_import: {
    destructive: true,
    description:
      "Take in a show package from another computer. Scenes and settings changed only in the package are taken, ones changed only here are kept; ones changed on both sides are conflicts. Without choices for every conflict (or `resolve`), nothing changes and the plan is returned. Refuses while a scene is live unless allowLive. Desktop app only.",
    params: args(
      {
        dir: str("Absolute path of the .slshow package folder."),
        mode: oneOf(["merge", "replace"], "merge (default when this show has taken in this show before) or replace the whole show (default otherwise). Machine settings (output display, MIDI ports) are always kept."),
        choices: obj('Conflict key → "incoming" | "local" | "media" (keep this scene, add the incoming media) | "both" (keep this scene, add the incoming one as a copy). Keys come from the plan, e.g. "scene:scene_ab12", "order", "output". "mix" is the sound levels: levels changed on this computer that differ from the package\'s are always a conflict, also in replace mode ("local" keeps this computer\'s levels, "incoming" takes the package\'s).'),
        resolve: oneOf(["local", "incoming"], "Choice for conflicts not listed in choices."),
        dryRun: bool("Only return the plan (versions, conflicts, what would change)."),
        allowLive: bool("Take it in even though a scene is live on the wall (the operator confirmed)."),
      },
      ["dir"],
    ),
  },
  cloud_status: {
    readOnly: true,
    description:
      "Cloud sync (Firebase, off until the operator enters keys and signs in under More → Cloud sync): whether it is set up, the signed-in account, this show's sent/received versions and the cloud's latest version. Sign-in is only done by the operator in the app.",
    params: args({}),
  },
  cloud_push: {
    live: true,
    description:
      "Send this show to the cloud as the next version (uploads only media the cloud does not have, by SHA-256; an asset whose workspace file exists here is sent from that file). Refuses if the cloud has a version this computer has not taken in (pull first, or force), and while a scene is live unless allowLive. The cloud keeps the newest 30 versions: after the push, older ones and the media only they used are deleted for good (removedVersions, removedMedia in the result). Desktop app only.",
    params: args({
      force: bool("Push even though the cloud has a newer version this computer has not taken in (the other computer will merge it)."),
      allowLive: bool("Push even though a scene is live (the operator confirmed)."),
    }),
  },
  cloud_pull: {
    destructive: true,
    description:
      "Take in the cloud's latest version, or with `version` go back to an older one the cloud still has (cloud_versions lists them): same plan, conflict choices and rules as package_import (dryRun for the plan; choices or resolve for conflicts; nothing changes while a conflict has no choice; allowLive when a scene is live). Downloads only media that is missing or different here. A restore (`version`) always replaces the whole show on this computer, dropping changes made since; the cloud and other computers change only when it is pushed afterwards (it goes up as the next version, no force needed). Desktop app only.",
    params: args({
      showId: str("Which show in the cloud (default: this show, or the only one there)."),
      version: num("Restore this version number instead of taking in the latest (replaces the whole show; dryRun shows what differs)."),
      mode: oneOf(["merge", "replace"], "As for package_import."),
      choices: obj('Conflict key → "incoming" | "local" | "media" | "both".'),
      resolve: oneOf(["local", "incoming"], "Choice for conflicts not listed in choices."),
      dryRun: bool("Only return the plan."),
      allowLive: bool("Take it in even though a scene is live on the wall (the operator confirmed)."),
    }),
  },
  cloud_versions: {
    readOnly: true,
    description:
      "The versions of a show the cloud still has, newest first (the newest 30 are kept): number, when and where each was made, scene count, media size, and which is current. Restore one with cloud_pull {version}. Desktop app only, signed in.",
    params: args({ showId: str("Which show in the cloud (default: this show).") }),
  },
  update_check: {
    readOnly: true,
    description:
      "App updates from the project's GitHub releases: this app's version and whether a newer one is published (with its release notes). Downloads and installs nothing. Desktop app only.",
    params: args({}),
  },
  update_install: {
    live: true,
    destructive: true,
    description:
      "Only when the operator asked: download the update update_check found, install it and restart the app. The audience output window closes with the app and has to be reopened (output_window). Refused while a scene is live on the wall, and in development builds. The app answers before it restarts; call status again after a minute or two.",
    params: args({ version: str("The version update_check reported; refused if the available update is a different one.") }, ["version"]),
  },
  call_action: {
    description:
      "Escape hatch: call a raw store action by name with JSON arguments (see list_store_actions), e.g. store show, action setLionControl, args [{armed: true}]. Actions that take a function cannot be called this way.",
    params: args(
      { store: oneOf(["project", "show"], "Which store."), action: str("Action name."), args: { type: "array", description: "Positional arguments.", items: {} } },
      ["store", "action"],
    ),
  },
  eval: {
    destructive: true,
    description:
      "Development builds only: run JavaScript in the operator window (async function body; `return` a JSON value). In scope: project, show, io (stores), ops (operator engine), core (factories, runtime). Last resort for debugging.",
    params: args({ code: str("Function body.") }, ["code"]),
  },
} satisfies Record<string, CommandSpec>;

export type AgentCommand = keyof typeof AGENT_COMMANDS;

// ---------------------------------------------------------------- wire protocol (WebSocket, JSON)

/** MCP server → app. */
export interface AgentRequest {
  id: number;
  method: AgentCommand | "hello";
  params: Record<string, unknown>;
}

/** App → MCP server. `content` carries images; `result` is JSON. */
export interface AgentResponse {
  id: number;
  result?: unknown;
  image?: { data: string; mimeType: string };
  error?: string;
}

/** First message the app sends after connecting. */
export interface AgentHello {
  hello: "app";
  specVersion: number;
  dev: boolean;
  tauri: boolean;
  project: string;
}
