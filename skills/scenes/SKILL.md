---
name: scenes
description: Use when the user wants to save, recall, edit, copy or delete a scene ("mood", "preset", "good night look", "sunrise that changes over time") on PlaiiinLight lamps, or to sync scenes between lamps or swarms — with the plaiiin-lamps scene tools.
---

# Scenes on PlaiiinLight lamps

A **scene** is a named snapshot stored on the lamp (up to 32 per lamp), recalled in one call by
every app, Home Assistant, the swarm and you. Its document has optional fields — an absent field
means "leave as is":

```json
{ "script": "blaze", "params": { "speed": 2 }, "image": "img-003",
  "color": [255, 140, 40], "brightness": 120, "mode": "js" }
```

- `script` (an effect on that lamp) implies js mode; `image` (a saved image id **of that lamp**)
  implies frame mode; `mode` is used only when neither is given (e.g. `api` + `color` = solid).
- **Power is not part of a scene.** Activating leaves the lamp on or off; on an off lamp the content
  shows at the next power-on. Capture never records power. Only write `on` when the user
  explicitly wants a "good night" / "wake up" scene that switches power.
- Names: 1–32 of letters, digits, `_`, `-`.

## Tools

- `scenes_list` — scenes with their documents and which one is `active`. `scene_get` — one document.
- `scene_capture` — save what the lamp shows right now (effect + tunes, image, colour, brightness).
  The easiest way: set the lamp up, then capture. Capture onto a timed scene is refused at once
  ("scene has a timeline: capture to a new name"): capture to a new name.
- `scene_put` — write a document directly. The script must exist on the lamp; the image id must be
  one of its saved images. More than 32 fails with "scene store full".
- `scene_activate` — apply it (needs `control`). Lamps in one swarm mirror a scene: per swarm one
  member gets the request and the others report `viaSwarm` — that is success, not a skip. Power is
  left alone unless you pass `on: true`. See "Timed scenes" for starting several lamps together.
- `scene_copy` — copy a scene from one lamp to others the way the apps' swarm sync does:
  - an uploaded script travels along (source + its tune values); a built-in script must already
    exist on the target;
  - the scene's image is saved on the target (deduped: an identical image is reused) and the copied
    scene points at the target's new image id; a target with a different grid gets the scene
    **without** the image plus a `warning` — say so;
  - the copy is written without power.
- `library_save_scene` / `library_push_scene` — keep a scene (with script and image pixels, and those
  of its cues) on this computer and write it to lamps later, with the same rules as `scene_copy`.
- `scene_delete` — two-step, names the lamps that actually have it.

Use `swarms_list` before copying across lamps: lamps already in one swarm share scenes by name
when activated, but each still needs its own copy of the scene to exist.

## Timed scenes

A scene can change by itself over time. Besides its own look (the **start look**) it may carry:

- `cues` — up to 16 looks. A cue has `at` (seconds after the start, above 0, at most 86400, rising
  from cue to cue), an optional `fade` (seconds to glide from the previous look into this one,
  0–3600) and any of the look fields above (`script`, `params`, `image`, `color`, `brightness`,
  `mode`, `on`). An absent field means keep.
- `loop` — seconds (1–3600) after which the timeline starts over. Without it the scene runs once and
  stays on its last look.
- `fade` on the scene — seconds (0–3600) to glide back to the start look at each repeat; it needs
  `loop` and must end before the first cue.

```json
{ "color": [255, 80, 0], "brightness": 80, "loop": 60, "fade": 2,
  "cues": [ { "at": 10, "fade": 3, "color": [0, 120, 255] },
            { "at": 30, "script": "calm" } ] }
```

Colour, brightness and numeric tunes glide over a `fade`; effect, image, mode and power cut at the
cue's time. Other limits: 16 tunes (`params` entries) per look, 4 KB per document, and a cue with
`params` needs its `script`. The lamp checks how the fields relate (times must rise, a cue must
start before the loop ends, a scene `fade` needs `loop` and must end before the first cue) and its
message comes back as that lamp's `reason` — read it, fix the document, try again.

- **The lamp must support it.** `scenes_list` returns `timedScenes`. When it is not `true`,
  `scene_put` and the copy tools refuse a timed document for that lamp with "this lamp cannot play
  timed scenes with its current firmware" — tell the user to update its firmware (fleet-ota skill).
- **Change one by writing it back whole.** `scene_get`, edit, `scene_put` the whole document. A
  document with none of `cues`, `loop` and `fade` removes a stored timeline (the tool adds the
  `cues: []` the lamp needs), and the confirmation says so: "removes its timeline (N cues)" or
  "replaces its timeline". Show it to the user — it is easy to lose a timeline that way.
- **Capture is not for timed scenes.** `scene_capture` onto a scene that has a timeline fails at
  once, before any confirmation; capture to a new name.
- **Copies carry every cue's effect and image**, not only the start look's. A cue image that is for
  another grid is left out of the copy with a `warning` naming the cue ("cue at 30 s: image not
  copied …"); a built-in effect that only a cue names and the target lacks also gives a `warning`
  (the lamp skips that cue's effect and applies the rest of the cue). Pass the warnings on. A
  missing built-in effect in the start look fails that lamp, as for a plain scene.
- **Starting several lamps together.** `scene_activate` on two or more lamps or swarms (a swarm
  counts once) reads one lamp's clock and starts them all at one shared moment about a second
  ahead, so a timed scene runs in step. A result with `clock: false` means that lamp started on
  arrival instead of at the shared moment, a little off the others: it has no time (time sync, the
  app's Time tab — an AI key cannot switch it on) or its firmware is older than 2.10. It is still
  a success; tell the user. A loop on lamps that have the time runs by the clock, so they stay in
  step however long it runs. `timed: true` in a result means the scene runs a timeline.
- **After writing a scene to several lamps of one swarm, wait about a second** before starting it,
  so the swarm has settled.
- **Watching and ending a run.** `lamp_state` shows the running `timeline` (position, length,
  whether it loops, whether it still waits for its start). What ends a run: a change of colour,
  brightness, effect, image, mode or a tune, streaming, and saving or deleting the scene. Power
  does not (the timeline keeps moving while the lamp is off).

## Confirmations

Overwriting a scene (put / capture / copy / push onto an existing name, or a copy that would replace
a different script of the same name) and every delete first return
`{needsConfirmation, summary, confirm}`. Show the summary to the user, wait for an explicit yes, then
repeat the identical call with `confirm`. Never pass `confirm` on your own.

## Access

Writing, capturing and deleting need `scenes` on an AI key (creator or admin otherwise); activating
needs `control`. A refusal names the missing permission — tell the user (lamp-access skill).
