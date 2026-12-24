import type { SceneDoc } from '../sync/copy';
import { stable } from '../tools/confirm';
import type { LampClient } from './client';

export const TIMED_UNSUPPORTED = 'this lamp cannot play timed scenes with its current firmware';

const cueList = (doc: SceneDoc): unknown[] => (Array.isArray(doc.cues) ? doc.cues : []);

/** True when the document carries a timeline: at least one cue, or a `loop` or `fade`. */
export function hasTimeline(doc: SceneDoc): boolean {
  return cueList(doc).length > 0 || doc.loop !== undefined || doc.fade !== undefined;
}

/** True when the document says anything about the timeline, even an empty `cues` (which removes one). */
export function mentionsTimeline(doc: SceneDoc): boolean {
  return 'cues' in doc || 'loop' in doc || 'fade' in doc;
}

const timelineOf = (doc: SceneDoc) => ({ cues: cueList(doc), loop: doc.loop ?? null, fade: doc.fade ?? null });

/** What writing `next` over `stored` does to a timeline, for the confirmation text; undefined when nothing is lost. */
export function timelineNote(stored: SceneDoc | null, next: SceneDoc): string | undefined {
  if (!stored || !hasTimeline(stored)) return undefined;
  if (!hasTimeline(next)) {
    const n = cueList(stored).length;
    if (n > 0) return `removes its timeline (${n} ${n === 1 ? 'cue' : 'cues'})`;
    return stored.loop !== undefined ? `removes its timeline (loop of ${Number(stored.loop)} s)` : 'removes its timeline';
  }
  return stable(timelineOf(stored)) === stable(timelineOf(next)) ? undefined : 'replaces its timeline';
}

/** Whether the lamp reports it can play timed scenes (`timedScenes` in `GET /api`). */
export async function canPlayTimed(c: LampClient): Promise<boolean> {
  const info = await c.get<{ timedScenes?: unknown }>('/api');
  return info.timedScenes === true;
}

/** The document itself, then each cue, as the looks a timed scene shows. The objects are the document's own. */
export function looks(doc: SceneDoc): Array<{ where: string; look: Record<string, unknown> }> {
  const out: Array<{ where: string; look: Record<string, unknown> }> = [{ where: 'start look', look: doc }];
  for (const cue of cueList(doc)) out.push({ where: `cue at ${Number((cue as { at: number }).at)} s`, look: cue as Record<string, unknown> });
  return out;
}
