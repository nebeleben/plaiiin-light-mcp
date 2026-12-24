/**
 * Copying scripts, images and scenes to a lamp — the same semantics as the swarm sync in the
 * PlaiiinLight apps. Used by the image, scene and effect copy tools.
 */
import type { LampClient } from '../lamp/client';
import { listing, present, putSource, putTunes } from '../lamp/scripts';
import { looks } from '../lamp/timeline';

/** A saved lamp state (firmware docs/protocol.md "Scenes"); every field optional. */
export interface SceneDoc {
  on?: boolean; mode?: string; script?: string; params?: Record<string, number>;
  image?: string; color?: number[]; brightness?: number;
  [k: string]: unknown;
}
/** A script to copy. No `source` = nothing to copy (a built-in): the target must already have it. */
export interface ScriptPayload { name: string; source?: string; params?: Record<string, number> }
/** An image to copy: row-major RGB, w·h·3 bytes. */
export interface ImagePayload { w: number; h: number; pixels: Uint8Array; label?: string }

interface ImageList { images?: Array<{ name: string; w: number; h: number; label?: string }> }

const enc = (n: string) => encodeURIComponent(n);
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.from(a).equals(Buffer.from(b));

/** Write the script (when it has a source) and its tune values; without a source the target must have it. */
export async function copyScript(c: LampClient, s: ScriptPayload): Promise<void> {
  if (s.source !== undefined) await putSource(c, s.name, s.source);
  else if (!present(await listing(c), s.name)) throw new Error(`script ${s.name} isn't on this lamp`);
  if (s.params && Object.keys(s.params).length) await putTunes(c, s.name, s.params);
}

/** The lamp's image ids/labels/sizes. */
export async function listImages(c: LampClient): Promise<NonNullable<ImageList['images']>> {
  return (await c.get<ImageList>('/api/images')).images ?? [];
}

/** A saved image's pixels and size (from the `X-Frame-W`/`X-Frame-H` headers). */
export async function readImage(c: LampClient, id: string): Promise<{ w: number; h: number; pixels: Uint8Array }> {
  const r = await c.getBinary(`/api/images/${enc(id)}`);
  const w = Number(r.headers['x-frame-w']), h = Number(r.headers['x-frame-h']);
  if (!(w > 0 && h > 0) || r.data.length !== w * h * 3) throw new Error(`image ${id}: the lamp sent ${r.data.length} bytes without a matching size`);
  return { w, h, pixels: new Uint8Array(r.data) };
}

/** The id of an identical image already saved on the lamp (same size, label and pixels), if any. */
export async function findSavedImage(c: LampClient, img: ImagePayload): Promise<string | undefined> {
  const label = img.label || undefined;
  for (const e of await listImages(c)) {
    if (e.w !== img.w || e.h !== img.h || (e.label || undefined) !== label) continue;
    if (same((await readImage(c, e.name)).pixels, img.pixels)) return e.name;
  }
  return undefined;
}

/**
 * Save `img` on the lamp and return its id there. An identical image already saved (same size, label
 * and pixels) is reused, so repeated copies don't fill the lamp's 30 slots. Saving goes through the
 * lamp's frame (the firmware snapshots its current frame), which is put back afterwards — also when
 * saving fails.
 */
export async function copyImage(c: LampClient, img: ImagePayload): Promise<string> {
  const label = img.label || undefined;
  const existing = await findSavedImage(c, img);
  if (existing) return existing;
  const previous = await c.getBinary('/api/frame').then((r) => r.data, () => undefined);
  await c.sendBinary('POST', '/api/frame', Buffer.from(img.pixels));
  const restore = async () => {
    if (previous && previous.length === img.pixels.length) await c.sendBinary('POST', '/api/frame', previous).catch(() => undefined);
  };
  try {
    const r = await c.send<{ name?: string }>('POST', '/api/images', label ? { label } : {});
    if (!r.name) throw new Error('the lamp saved the image but returned no id');
    return r.name;
  } finally {
    await restore();
  }
}

/** The image `id` names in `images`, if any (own keys only: ids come from lamps and library files). */
export function imageFor(images: Record<string, ImagePayload> | undefined, id: unknown): ImagePayload | undefined {
  return images && typeof id === 'string' && Object.hasOwn(images, id) ? images[id] : undefined;
}

/**
 * Write a scene to a lamp with a `w`×`h` grid. The scripts its looks (the start look and every cue)
 * name travel along, each once and the start look's first: one the start look names must arrive, one
 * named only by cues may be missing (the lamp skips that part of the cue) and only gives a warning. Each image is re-saved on
 * the target once and every look naming it rewritten to the new id — or, when it is for another grid
 * (or its pixels aren't available), left out of those looks with a warning. The scene is written
 * without the scene-level power (`on`); a cue keeps its own. `p.scene` is not changed.
 * Returns the warnings.
 */
export async function copyScene(
  c: LampClient, grid: { w: number; h: number },
  p: { name: string; scene: SceneDoc; scripts?: ScriptPayload[]; images?: Record<string, ImagePayload> },
): Promise<string[]> {
  const warnings: string[] = [];
  const { on: _power, ...scene } = structuredClone(p.scene);
  const all = looks(scene);
  const scripts = p.scripts ?? [];
  // The start look's script first: if it fails, the copy fails before any cue script was written.
  const ordered = [...scripts.filter((s) => s.name === scene.script), ...scripts.filter((s) => s.name !== scene.script)];
  for (const s of ordered) {
    if (scene.script === s.name) { await copyScript(c, s); continue; }
    try {
      await copyScript(c, s);
    } catch (e) {
      const why = s.source === undefined ? "isn't on this lamp" : `not copied (${(e as Error).message})`;
      for (const { where, look } of all) if (look.script === s.name) warnings.push(`${where}: effect ${s.name} ${why}`);
    }
  }
  const saved = new Map<string, string>();
  for (const { where, look } of all) {
    if (look.image === null) delete look.image;
    if (look.image === undefined) continue;
    const img = imageFor(p.images, look.image);
    if (img && img.w === grid.w && img.h === grid.h) {
      const id = look.image as string;
      if (!saved.has(id)) saved.set(id, await copyImage(c, img));
      look.image = saved.get(id);
    } else {
      const why = img ? `image not copied (needs a ${img.w}×${img.h} lamp)` : 'image not copied';
      warnings.push(look === scene ? why : `${where}: ${why}`);
      delete look.image;
    }
  }
  await c.send('PUT', `/api/scenes/${enc(p.name)}`, scene);
  return warnings;
}
