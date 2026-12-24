---
name: plays
description: Use when the user wants several PlaiiinLight lamps set with one command — a Play ("movie night", "all to the party look", "everything off except the hall") — or wants to create, change, start or delete one, with the plaiiin-lamps play tools.
---

# Plays: several lamps, one command

A **Play** is a named list of entries. Each entry names one **lamp** or one **swarm** and what it
does: show a **scene** stored on it, or switch **off**. Lamps without an entry are left alone.
Starting a Play switches the lamps of its scene entries on and, when there are two or more scene
entries, starts them together at one shared moment (so timed scenes run in step); `off` entries
switch off.

Plays are kept on this computer, for this assistant (`plays.json` next to the fleet). They are
separate from the Theater tab of the apps: a Play made here does not appear there, and the other
way round. A Play only points at scenes by name — the scenes themselves live on the lamps (scenes
skill).

## Tools

- `plays_list` — every Play with its entries, alphabetically. An entry is `{lamp, deviceId}` or
  `{swarm}` plus `{scene}` or `{off: true}`. An entry with a `problem` ("lamp not known to this
  assistant", "swarm has no known member") cannot run until the fleet is fixed. Makes no lamp request.
  `unreadable: "plays.json"` means the file exists but cannot be read as Plays: it is kept, and the
  next `play_put` moves it aside and names the backup in `movedAside` — tell the user both.
- `play_put` — `{name, entries, confirm?}`; each entry has exactly one of `lamp` (name or deviceId)
  and `swarm` (a swarm id), and exactly one of `scene` (a scene name) and `off: true`. Creates the
  Play or replaces the one of that name.
- `play_start` — `{name}`. Needs `control` on the lamps it sends to.
- `play_delete` — `{name, confirm?}`, always two-step.

Names are 1–64 characters, unique without regard to case; a Play has up to 64 entries, at most
one per lamp or swarm.

## Building a Play

1. `lamps_list` for lamp names, `swarms_list` for swarm ids (a swarm entry means every lamp of that
   swarm; use it instead of listing members one by one).
2. `scenes_list` per lamp to see which scene names exist where. A swarm's members mirror scenes by
   name, but each needs its own copy of the scene (scenes skill: `scene_copy`).
3. `play_put` with the entries:

```json
{ "name": "Movie night",
  "entries": [ { "lamp": "tower", "scene": "Movie" },
               { "swarm": "a1b2c3", "scene": "Cozy" },
               { "lamp": "strip", "off": true } ] }
```

After saving, `play_put` asks the lamps whether they have the named scene and returns `warnings`
for those that lack it or could not be asked ("tower: no scene Movie"). The Play is saved anyway;
pass the warnings on and offer to create or copy the scene.

To change a Play, read it with `plays_list`, edit and write the whole Play back with `play_put`.
To rename one, `play_put` it under the new name and `play_delete` the old one.

## Starting a Play

`play_start` returns `{play, results}`, one result per entry, and one failing entry never stops
the others:

- `{target, ok: true, lamp}` — `lamp` is the one that got the request (for a swarm, one member; the
  swarm relays it).
- `timed: true` — that scene runs a timeline.
- `clock: false` — that lamp started on arrival instead of at the shared moment, a little off the
  others: it has no time (time sync, the app's Time tab — an AI key cannot switch it on) or its
  firmware is older than 2.10. It is still a success; tell the user.
- `{target, ok: false, reason}` — for example "lamp not known to this assistant", "swarm has no
  known member", "scene missing on lamp", "scene cannot start: no such script" (its start look
  needs an effect or image the lamp lacks), an unreachable lamp ("192.168.1.20:80 unreachable …",
  naming its address), or a refusal naming the missing permission. Report which entries failed and
  why; do not retry with another tool.

A Play never writes a scene, effect or image to a lamp; it only starts what is already there.

## Confirmations and access

`play_put` over an existing Play with different entries, and every `play_delete`, first return
`{needsConfirmation, summary, confirm}`. Show the summary to the user, wait for an explicit yes, then
repeat the identical call with `confirm`. Never pass `confirm` on your own. Starting a Play needs no
confirmation.

Starting needs `control` on each lamp (AI keys; user or higher otherwise). Keeping Plays needs
nothing: they are only a list on this computer. A refusal names the missing permission — tell the
user (lamp-access skill).
