import { join } from 'node:path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { allows, type Need } from '../lamp/access';
import type { LampClient } from '../lamp/client';
import { LampHttpError } from '../lamp/errors';
import { builtIn, listing, present, readTunes, type Listing } from '../lamp/scripts';
import type { FleetLamp } from '../store/fleet';
import { Library } from '../store/library';
import { copyScene, findSavedImage, imageFor, type ImagePayload, type SceneDoc, type ScriptPayload } from '../sync/copy';
import { confirmContent, digest, stable } from './confirm';
import { explain, failure, guard, lampArg, lampsArg, normLamps, result, type ToolContext } from './context';
import { fanout, single, swarmFanout } from './fanout';
import { fetchImage, gridOf } from './images';
import { lampClock, sharedStart, startReport, startScene } from '../lamp/start';
import { canPlayTimed, hasTimeline, looks, mentionsTimeline, TIMED_UNSUPPORTED, timelineNote } from '../lamp/timeline';

const READ: Need = { minRole: 'user' };
/** Write / delete / capture scenes. */
const SCENES: Need = { perm: 'scenes', minRole: 'creator' };
/** Activate a scene (`POST /api/scenes/<n>/activate`). */
const CONTROL: Need = { perm: 'control', minRole: 'user' };

const PER_LAMP = 'Returns one result per lamp: `{lamp, ok: true, …}` or `{lamp, ok: false, skipped?, reason}`.';
const NEEDS_SCENES = 'Needs the `scenes` permission on AI keys, creator or admin otherwise.';
const CONFIRM_NOTE =
  'If a target already has a scene of that name (or, for a copy, a different script of the name of a script it carries), the first call ' +
  'returns {needsConfirmation, summary, confirm}: show the summary to the user and repeat the call with `confirm` only after they agree.';

export const sceneName = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/, '1–32 letters, digits, _ or -').describe('Scene name (1–32 letters, digits, _ or -)');
const confirmArg = z.string().optional().describe('Token from a previous needsConfirmation answer');
/** What a scene or a cue shows; the fields are the same, every one optional. */
const lookShape = {
  on: z.boolean().optional().describe('Power. Leave out: a scene does not change power (only set it for a deliberate "good night"/"wake up" scene)'),
  mode: z.enum(['stream', 'api', 'js', 'frame']).optional(),
  script: z.string().min(1).optional().describe('Effect name (implies js mode); must exist on the lamp'),
  params: z.record(z.string(), z.number()).optional().describe('Tune values for the script'),
  image: z.string().min(1).optional().describe('Saved image id (implies frame mode); ids are per lamp'),
  color: z.array(z.number().int().min(0).max(255)).length(3).optional().describe('[r, g, b] with 0–255 each'),
  brightness: z.number().int().min(0).max(255).optional(),
};
const cue = z.object({
  at: z.number().gt(0).max(86400).describe('Seconds after the scene starts; cues must rise (above 0, at most 86400)'),
  fade: z.number().min(0).max(3600).optional().describe('Seconds to glide from the previous look into this one (0–3600)'),
  ...lookShape,
}).strict();
const sceneDoc = z.object({
  ...lookShape,
  fade: z.number().min(0).max(3600).optional().describe('Seconds to glide back to the start look at each repeat (0–3600); needs `loop`'),
  loop: z.number().min(1).max(3600).optional().describe('Seconds after which the timeline starts over (1–3600)'),
  cues: z.array(cue).max(16).optional().describe('Timeline: up to 16 looks, each at a rising time in seconds; `[]` removes a stored timeline'),
}).strict().describe('Scene document; every field optional, an absent field means "leave as is"');

const enc = (n: string) => encodeURIComponent(n);
const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** A scene with everything needed to recreate it on another lamp: the scripts and images its looks name (images by the id the scene uses). */
interface Bundle { scene: SceneDoc; scripts: ScriptPayload[]; images: Record<string, ImagePayload> }

/** The scene on a lamp, or null when it has none of that name. */
export async function getScene(c: LampClient, name: string): Promise<SceneDoc | null> {
  try {
    return await c.get<SceneDoc>(`/api/scenes/${enc(name)}`);
  } catch (e) {
    if (e instanceof LampHttpError && e.status === 404) return null;
    throw e;
  }
}

/** A script to carry along: source and tunes for an uploaded one, the name only for a built-in or missing one. */
async function scriptPayload(c: LampClient, ls: Listing, name: string): Promise<ScriptPayload> {
  if (!present(ls, name) || builtIn(ls, name)) return { name };
  const params = await readTunes(c, name);
  return { name, source: await c.getText(`/api/js/${enc(name)}`), ...(params ? { params } : {}) };
}

/** The scene plus, for every look (start look and cues), its script and its image pixels, from one lamp. */
async function readBundle(c: LampClient, name: string): Promise<Bundle> {
  const scene = await getScene(c, name);
  if (!scene) throw new Error(`no scene ${name} on this lamp`);
  const bundle: Bundle = { scene, scripts: [], images: {} };
  let ls: Listing | undefined;
  const tried = new Set<string>();
  for (const { look } of looks(scene)) {
    const { script, image } = look;
    if (typeof script === 'string' && !bundle.scripts.some((s) => s.name === script)) {
      ls ??= await listing(c);
      bundle.scripts.push(await scriptPayload(c, ls, script));
    }
    if (typeof image === 'string' && !tried.has(image)) {
      tried.add(image);
      const img = await fetchImage(c, image).catch(() => undefined);
      if (img) bundle.images[image] = img;
    }
  }
  return bundle;
}

const imageKey = (i: ImagePayload) => ({ w: i.w, h: i.h, label: i.label ?? null, pixels: digest(Buffer.from(i.pixels).toString('base64')) });
const bundleKey = (b: Bundle) => ({
  scene: b.scene, scripts: b.scripts,
  images: Object.fromEntries(Object.entries(b.images).map(([id, i]) => [id, imageKey(i)])),
});

const sansPower = (s: SceneDoc): SceneDoc => { const { on: _p, ...rest } = s; return rest; };
const sameDoc = (a: object, b: object) => stable(a) === stable(b);

/**
 * What copyScene would store on a lamp with this grid: the scene without power, every image field as the
 * id of an identical image already saved there (one for another grid, or without pixels, left out).
 * Undefined when an image would first have to be saved there — then the scene changes anyway.
 */
async function expectedScene(c: LampClient, grid: { w: number; h: number }, b: Bundle): Promise<SceneDoc | undefined> {
  const doc = structuredClone(sansPower(b.scene));
  const found = new Map<string, string | undefined>();
  for (const { look } of looks(doc)) {
    if (look.image === undefined) continue;
    const img = imageFor(b.images, look.image);
    if (!img || img.w !== grid.w || img.h !== grid.h) { delete look.image; continue; }
    const id = look.image as string;
    if (!found.has(id)) found.set(id, await findSavedImage(c, img));
    const there = found.get(id);
    if (!there) return undefined;
    look.image = there;
  }
  return doc;
}

/**
 * What a confirmation is bound to for one lamp's scene: the lamp and what the summary said happens to its
 * timeline. A timeline saved on the lamp after the summary was shown changes the key, so the old token is refused
 * and the new summary names it.
 */
const sceneKey = (deviceId: string, note: string | undefined) => `scene@${deviceId}${note ? `:${note}` : ''}`;

/** Each lamp's stored scene as the confirmation step read it (null: none of that name); a lamp missing here was not read. */
type StoredScenes = Map<string, SceneDoc | null>;

/**
 * Which of `targets` would lose something: a scene of that name that the copy would change, or a different
 * uploaded script of the name of a script the bundle carries the source of. Only lamps that may write scenes are looked at,
 * and a lamp that will refuse a timed scene is not named. `stored` is what was read, for the write step.
 */
async function overwrites(ctx: ToolContext, targets: FleetLamp[], name: string, b: Bundle): Promise<{ replacing: string[]; what: string[]; stored: StoredScenes }> {
  const ids = targets.filter((l) => allows(l, SCENES)).map((l) => l.deviceId);
  const seen = await fanout(ctx, ids, READ, async (c, l) => {
    if (hasTimeline(b.scene) && !(await canPlayTimed(c))) return { existing: undefined, scene: false, note: undefined, scripts: [] as string[] };
    const existing = await getScene(c, name);
    let scene = false;
    let note: string | undefined;
    if (existing) {
      const expected = await expectedScene(c, await gridOf(c, l), b);
      scene = !expected || !sameDoc(sansPower(existing), expected);
      if (scene) note = timelineNote(existing, expected ?? b.scene);
    }
    const scripts: string[] = [];
    const uploaded = b.scripts.filter((s) => s.source !== undefined);
    if (uploaded.length) {
      const ls = await listing(c);
      for (const s of uploaded) {
        if (present(ls, s.name) && !builtIn(ls, s.name) && (await c.getText(`/api/js/${enc(s.name)}`)) !== s.source) scripts.push(s.name);
      }
    }
    return { existing, scene, note, scripts };
  });
  const replacing: string[] = [];
  const what: string[] = [];
  const stored: StoredScenes = new Map();
  for (const r of seen) {
    if (!r.ok) continue;
    if (r.existing !== undefined) stored.set(r.deviceId, r.existing);
    if (r.scene) { replacing.push(sceneKey(r.deviceId, r.note)); what.push(`scene "${name}" on ${r.lamp}${r.note ? ` (${r.note})` : ''}`); }
    for (const s of r.scripts) { replacing.push(`script ${s}@${r.deviceId}`); what.push(`script "${s}" on ${r.lamp}`); }
  }
  return { replacing, what, stored };
}

/**
 * `doc` as it must be sent: a document that says nothing of the timeline would keep a stored one, an explicit
 * empty `cues` removes it — but only a timeline the confirmation step saw (`seen`, and so named in the summary).
 * A lamp it could not read is read now; a timeline found then fails that lamp and nothing is written to it.
 */
async function dropsStoredTimeline(c: LampClient, name: string, doc: SceneDoc, seen: SceneDoc | null | undefined): Promise<SceneDoc> {
  if (mentionsTimeline(doc)) return doc;
  if (seen !== undefined) return seen && hasTimeline(seen) ? { ...doc, cues: [] } : doc;
  const stored = await getScene(c, name);
  if (stored && hasTimeline(stored)) throw new Error('its scene has a timeline: run again to confirm');
  return doc;
}

/** Write a bundle to `targets` (after the confirmation step). Shared by scene_copy and library_push_scene. */
async function writeBundle(
  ctx: ToolContext, tool: string, args: { confirm?: string }, targets: FleetLamp[], name: string, b: Bundle, from?: string,
): Promise<CallToolResult> {
  const { replacing, what, stored } = await overwrites(ctx, targets, name, b);
  if (replacing.length) {
    const ask = confirmContent(ctx, tool, args, args.confirm, bundleKey(b), [...replacing, ...targets.map((l) => `to@${l.deviceId}`)],
      `Overwrite ${what.join(', ')}${from ? ` with the scene from ${from}` : ' with the library scene'}.`);
    if (ask) return result(ask);
  }
  return result({ results: await fanout(ctx, targets.map((l) => l.deviceId), SCENES, async (c, l) => {
    if (hasTimeline(b.scene) && !(await canPlayTimed(c))) throw new Error(TIMED_UNSUPPORTED);
    const scene = await dropsStoredTimeline(c, name, b.scene, stored.get(l.deviceId));
    const warnings = await copyScene(c, await gridOf(c, l), { name, scene, scripts: b.scripts, images: b.images });
    return { name, ...(warnings.length ? { warning: warnings.join('; ') } : {}) };
  }) });
}

export function registerScenesTools(server: McpServer, ctx: ToolContext): void {
  const library = new Library(join(ctx.stateDir, 'library'));

  server.registerTool('scenes_list', {
    title: 'List scenes',
    description: 'List the scenes saved on a lamp (name and document; up to 32), which one is active (`active`, null when the lamp no longer shows it) and whether the lamp can play timed scenes (`timedScenes`, left out when the lamp could not be asked). Read-only.',
    inputSchema: { lamp: lampArg },
    annotations: ro,
  }, async ({ lamp }) => guard(() => single(ctx, lamp, READ, async (c) => {
    const r = await c.get<{ scenes?: Array<{ name: string; scene: SceneDoc }> }>('/api/scenes');
    const st = await c.get<{ scene?: string | null }>('/api/state').catch(() => undefined);
    const scenes = r.scenes ?? [];
    const timed = await canPlayTimed(c).catch(() => undefined);
    return { scenes, count: scenes.length, max: 32, active: st?.scene ?? null, ...(timed !== undefined ? { timedScenes: timed } : {}) };
  })));

  server.registerTool('scene_get', {
    title: 'Read a scene',
    description: 'Read one scene document from a lamp. Read-only.',
    inputSchema: { lamp: lampArg, name: sceneName },
    annotations: ro,
  }, async ({ lamp, name }) => guard(() => single(ctx, lamp, READ, async (c) => {
    const scene = await getScene(c, name);
    if (!scene) throw new Error(`no scene ${name} on this lamp`);
    return { name, scene };
  })));

  server.registerTool('scene_put', {
    title: 'Write a scene',
    description:
      'Create or overwrite a scene on lamps from a document (`script` must exist on the lamp, `image` is a saved image id ' +
      'of that lamp; a scene does not change power unless `on` is given explicitly). Up to 32 scenes per lamp (more fails ' +
      'with "scene store full"). A timed scene adds `cues` (looks at rising times), `loop` and `fade`, e.g. ' +
      '`{"color":[255,80,0],"loop":60,"fade":2,"cues":[{"at":10,"fade":3,"color":[0,120,255]}]}`; the lamp must report ' +
      '`timedScenes` (see scenes_list). To change a timed scene read it with scene_get, change it and write the whole document ' +
      'back: a document without cues, loop and fade removes a stored timeline. ' +
      `${CONFIRM_NOTE} ${NEEDS_SCENES} ${PER_LAMP}`,
    inputSchema: { lamps: lampsArg, name: sceneName, doc: sceneDoc, confirm: confirmArg },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args) => guard(async () => {
    const targets = ctx.registry.resolveTargets(normLamps(args.lamps));
    const { stale, stored } = await differing(ctx, targets, args.name, args.doc);
    if (stale.length) {
      const ask = confirmContent(ctx, 'scene_put', args, args.confirm, args.doc, stale.map((s) => sceneKey(s.deviceId, s.note)),
        `Overwrite scene "${args.name}" on ${stale.map((s) => (s.note ? `${s.lamp} (${s.note})` : s.lamp)).join(', ')}.`);
      if (ask) return result(ask);
    }
    return result({ results: await fanout(ctx, targets.map((l) => l.deviceId), SCENES, async (c, l) => {
      if (hasTimeline(args.doc) && !(await canPlayTimed(c))) throw new Error(TIMED_UNSUPPORTED);
      await c.send('PUT', `/api/scenes/${enc(args.name)}`, await dropsStoredTimeline(c, args.name, args.doc, stored.get(l.deviceId)));
      return { name: args.name };
    }) });
  }));

  server.registerTool('scene_capture', {
    title: 'Capture the current state as a scene',
    description:
      'Save what a lamp shows right now (effect + tunes, image, colour, brightness; not power) as a scene. Replacing an ' +
      `existing scene of that name first returns {needsConfirmation, summary, confirm}: show it and repeat with \`confirm\` only after the user agrees. ` +
      `A scene with a timeline is never captured over: that fails at once (capture to a new name). ${NEEDS_SCENES}`,
    inputSchema: { lamp: lampArg, name: sceneName, confirm: confirmArg },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async (args) => guard(async () => {
    const l = ctx.registry.lookup(args.lamp);
    const refused = await ctx.registry.refusalFresh(l, SCENES);
    if (refused) return failure(`${l.name}: ${refused}`);
    const existing = await ctx.registry.call(l.deviceId, (c) => getScene(c, args.name)).catch(() => null);
    if (existing && hasTimeline(existing)) {
      return result({ lamp: l.name, deviceId: l.deviceId, ok: false, reason: 'scene has a timeline: capture to a new name' }, true);
    }
    if (existing) {
      const ask = confirmContent(ctx, 'scene_capture', args, args.confirm, existing, [`scene@${l.deviceId}`],
        `Replace the scene "${args.name}" on ${l.name} with what the lamp shows now.`);
      if (ask) return result(ask);
    }
    return single(ctx, args.lamp, SCENES, async (c) => {
      const r = await c.send<{ scene?: SceneDoc }>('POST', `/api/scenes/${enc(args.name)}/capture`);
      return { name: args.name, scene: r.scene ?? null };
    });
  }));

  server.registerTool('scene_activate', {
    title: 'Activate a scene',
    description:
      'Apply a saved scene on lamps (effect/image/colour/brightness). Two or more lamps or swarms (a swarm counts once) start at one ' +
      "shared moment read from a lamp's clock, so a timed scene runs in step; then `clock: false` on a lamp means it started on arrival " +
      'instead (no time sync, or firmware older than 2.10; still a success). `timed: true` means the scene runs a timeline. ' +
      'Power is left alone unless `on: true` switches the lamps on. ' +
      'Lamps in one swarm mirror it, so one member gets the request and the others report `viaSwarm`. ' +
      'Needs the `control` permission on AI keys. ' + PER_LAMP,
    inputSchema: { lamps: lampsArg, name: sceneName, on: z.boolean().optional().describe('true: also switch the lamps on; leave out to keep their power') },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ lamps, name, on }) => guard(async () => {
    let startAt: number | undefined;
    let shared = false;
    const prepare = async (groups: FleetLamp[][]) => {
      shared = groups.length >= 2;
      if (shared) startAt = await sharedStart(groups.map((g) => () => ctx.registry.call(g[0]!.deviceId, lampClock)));
    };
    return result({ results: await swarmFanout(ctx, normLamps(lamps), CONTROL, async (c) => (
      { name, active: true, ...startReport(await startScene(c, name, { startAt, on }), shared) }
    ), prepare) });
  }));

  server.registerTool('scene_delete', {
    title: 'Delete a scene',
    description:
      'Delete a scene from lamps. Always two-step: the first call returns {needsConfirmation, summary, confirm} naming the lamps ' +
      `that have it; show it to the user and repeat with \`confirm\` only after they agree. ${NEEDS_SCENES} ${PER_LAMP}`,
    inputSchema: { lamps: lampsArg, name: sceneName, confirm: confirmArg },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async (args) => guard(async () => {
    const targets = ctx.registry.resolveTargets(normLamps(args.lamps));
    const skipped: Array<{ lamp: string; deviceId: string; ok: false; skipped: true; reason: string }> = [];
    const checkable: FleetLamp[] = [];
    for (const l of targets) {
      const refused = await ctx.registry.refusalFresh(l, SCENES);
      if (refused) skipped.push({ lamp: l.name, deviceId: l.deviceId, ok: false, skipped: true, reason: refused });
      else checkable.push(l);
    }
    const seen = await fanout(ctx, checkable.map((l) => l.deviceId), READ, (c) => getScene(c, args.name).then((s) => ({ has: s !== null })));
    const real: FleetLamp[] = [];
    for (const r of seen) {
      const l = checkable.find((x) => x.deviceId === r.deviceId)!;
      if (r.ok && r.has) real.push(l);
      else skipped.push({ lamp: r.lamp, deviceId: r.deviceId, ok: false, skipped: true, reason: r.ok ? `no scene ${args.name} on this lamp` : r.reason });
    }
    if (!real.length) return result({ results: skipped });
    const ids = real.map((l) => l.deviceId);
    const ask = confirmContent(ctx, 'scene_delete', args, args.confirm, { name: args.name, ids: [...ids].sort() }, ids,
      `Delete the scene "${args.name}" from ${real.map((l) => l.name).join(', ')}. This can't be undone.`);
    if (ask) return result({ ...ask, ...(skipped.length ? { skipped } : {}) });
    const done = await fanout(ctx, ids, SCENES, async (c) => {
      await c.send('DELETE', `/api/scenes/${enc(args.name)}`);
      return { deleted: args.name };
    });
    return result({ results: [...done, ...skipped] });
  }));

  server.registerTool('scene_copy', {
    title: 'Copy a scene between lamps',
    description:
      'Copy a scene from one lamp to others as the apps\' swarm sync does: the uploaded scripts (source + tune values) and the ' +
      'images of the scene and of each of its cues travel along (an image is saved on the target, the scene points at its new id); ' +
      'a target with another grid gets the scene without that image and a `warning`; a built-in script the scene itself names must ' +
      'exist on the target, one only a cue names gives a `warning` when it is missing. A timed scene is only copied to lamps that ' +
      `report \`timedScenes\`. The scene is written without power. ${CONFIRM_NOTE} ${NEEDS_SCENES} ${PER_LAMP}`,
    inputSchema: { from: lampArg.describe('Source lamp name or deviceId'), name: sceneName, to: lampsArg, confirm: confirmArg },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args) => guard(async () => {
    const from = ctx.registry.lookup(args.from);
    const refused = await ctx.registry.refusalFresh(from, READ);
    if (refused) return failure(`${from.name}: ${refused}`);
    let b: Bundle;
    try {
      b = await ctx.registry.call(from.deviceId, (c) => readBundle(c, args.name));
    } catch (e) {
      return failure(`${from.name}: ${explain(e, from, READ)}`);
    }
    const targets = ctx.registry.resolveTargets(normLamps(args.to)).filter((l) => l.deviceId !== from.deviceId);
    return writeBundle(ctx, 'scene_copy', args, targets, args.name, b, from.name);
  }));

  server.registerTool('library_save_scene', {
    title: 'Save a scene to the library',
    description:
      'Save a scene from a lamp into the library on this computer under the same name, with the uploaded scripts (source + ' +
      'tune values) and image pixels of the scene and its cues, so it can be pushed to other lamps. Replacing a different library entry first returns ' +
      '{needsConfirmation, summary, confirm}: show it and repeat with `confirm` only after the user agrees. Reads the lamp only.',
    inputSchema: { lamp: lampArg, name: sceneName, confirm: confirmArg },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args) => guard(async () => {
    const [r] = await fanout(ctx, [args.lamp], READ, (c) => readBundle(c, args.name));
    if (!r!.ok) return result(r, true);
    const b: Bundle = { scene: r!.scene, scripts: r!.scripts, images: r!.images };
    const doc = toLibrary(b);
    const exists = library.list('scenes').includes(args.name);
    const replaced = exists && digest(library.readScene(args.name)) !== digest(doc);
    if (replaced) {
      const ask = confirmContent(ctx, 'library_save_scene', args, args.confirm, doc, [args.name],
        `Replace the library scene "${args.name}" with the one from ${r!.lamp}.`);
      if (ask) return result(ask);
    }
    library.writeScene(args.name, doc);
    const start = b.scripts.find((s) => s.name === b.scene.script);
    return result({ lamp: r!.lamp, deviceId: r!.deviceId, ok: true, name: args.name, replaced,
      script: start?.name ?? null, scriptSource: start?.source !== undefined, image: !!imageFor(b.images, b.scene.image),
      scripts: b.scripts.map((s) => s.name), images: Object.keys(b.images).length });
  }));

  server.registerTool('library_push_scene', {
    title: 'Push a library scene to lamps',
    description:
      'Write a scene from the library on this computer to lamps, with its scripts and images (as scene_copy). ' +
      `${CONFIRM_NOTE} ${NEEDS_SCENES} ${PER_LAMP}`,
    inputSchema: { name: sceneName.describe('Library scene name (see library_list)'), lamps: lampsArg, confirm: confirmArg },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args) => guard(async () => {
    const b = fromLibrary(library.readScene(args.name));
    const targets = ctx.registry.resolveTargets(normLamps(args.lamps));
    return writeBundle(ctx, 'library_push_scene', args, targets, args.name, b);
  }));
}

/** Targets whose existing scene differs from `doc` (scene_put only asks when something would change), and what was read. */
async function differing(
  ctx: ToolContext, targets: FleetLamp[], name: string, doc: SceneDoc,
): Promise<{ stale: Array<{ lamp: string; deviceId: string; note?: string }>; stored: StoredScenes }> {
  const ids = targets.filter((l) => allows(l, SCENES)).map((l) => l.deviceId);
  const seen = await fanout(ctx, ids, READ, (c) => getScene(c, name).then((scene) => ({ scene })));
  const out: Array<{ lamp: string; deviceId: string; note?: string }> = [];
  const stored: StoredScenes = new Map();
  for (const r of seen) {
    if (r.ok) stored.set(r.deviceId, r.scene);
    if (!r.ok || !r.scene || sameDoc(r.scene, doc)) continue;
    const note = timelineNote(r.scene, doc);
    out.push({ lamp: r.lamp, deviceId: r.deviceId, ...(note ? { note } : {}) });
  }
  return { stale: out, stored };
}

const imageToFile = (i: ImagePayload) => ({ w: i.w, h: i.h, ...(i.label ? { label: i.label } : {}), pixels: Buffer.from(i.pixels).toString('base64') });
const imageFromFile = (j: LibraryImageFile): ImagePayload =>
  ({ w: j.w, h: j.h, pixels: new Uint8Array(Buffer.from(j.pixels, 'base64')), ...(j.label ? { label: j.label } : {}) });
interface LibraryImageFile { w: number; h: number; label?: string; pixels: string }

/**
 * Library file: `{scene, script?: {name, source?, params?}, image?: {w, h, label?, pixels: base64}, scripts?, images?}`.
 * `script` and `image` are the start look's; `scripts` holds the other scripts the cues name, `images` maps
 * the other image ids the cues name.
 */
function toLibrary(b: Bundle): object {
  const script = b.scripts.find((s) => s.name === b.scene.script);
  const image = imageFor(b.images, b.scene.image);
  const scripts = b.scripts.filter((s) => s.name !== b.scene.script);
  const images = Object.entries(b.images).filter(([id]) => id !== b.scene.image);
  return {
    scene: b.scene,
    ...(script ? { script } : {}),
    ...(image ? { image: imageToFile(image) } : {}),
    ...(scripts.length ? { scripts } : {}),
    ...(images.length ? { images: Object.fromEntries(images.map(([id, i]) => [id, imageToFile(i)])) } : {}),
  };
}

/** Also accepts files written before timed scenes, and a plain scene document (a file dropped into the library by hand). */
function fromLibrary(o: object): Bundle {
  const j = o as { scene?: SceneDoc; script?: ScriptPayload; image?: LibraryImageFile; scripts?: ScriptPayload[]; images?: Record<string, LibraryImageFile> };
  if (!j.scene || typeof j.scene !== 'object') return { scene: o as SceneDoc, scripts: [], images: {} };
  const images: Record<string, ImagePayload> = {};
  if (j.image && typeof j.scene.image === 'string') images[j.scene.image] = imageFromFile(j.image);
  for (const [id, i] of Object.entries(j.images ?? {})) images[id] = imageFromFile(i);
  return { scene: j.scene, scripts: [...(j.script ? [j.script] : []), ...(j.scripts ?? [])], images };
}
