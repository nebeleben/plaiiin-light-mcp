import type { LampClient } from './client';

/**
 * One common start moment (unix ms) for several lamps: the first probe that yields a lamp clock wins, and
 * the moment is that clock plus the time passed since it was read plus a lead, so every lamp has the
 * request before it is due. A probe answering `null` or failing has no clock. `undefined` when no clock
 * turns up within `timeoutMs`. Time passed is measured on a monotonic clock, never the computer's date.
 */
export async function sharedStart(
  probes: Array<() => Promise<number | null>>,
  opts: { timeoutMs?: number; leadMs?: number; elapsedMs?: () => number } = {},
): Promise<number | undefined> {
  const { timeoutMs = 1000, leadMs = 1000, elapsedMs = () => performance.now() } = opts;
  return new Promise<number | undefined>((resolve) => {
    let open = probes.length;
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    const finish = (v: number | undefined) => { clearTimeout(timer); resolve(v); };
    if (open === 0) return finish(undefined);
    for (const probe of probes) {
      probe().catch(() => null).then((now) => {
        if (typeof now === 'number') {
          const arrived = elapsedMs();
          finish(Math.round(now + (elapsedMs() - arrived) + leadMs));
        } else if (--open === 0) finish(undefined);
      });
    }
  });
}

/** The lamp's own time in unix ms, or null when it has none (not synced, or no time yet). */
export async function lampClock(c: LampClient): Promise<number | null> {
  const r = await c.get<{ synced?: boolean; now?: number | null }>('/api/ntp');
  return r.synced === true && typeof r.now === 'number' && r.now > 0 ? r.now : null;
}

export interface SceneStart { timed?: boolean; clock?: boolean; power?: string }

/**
 * Start a scene, optionally at `startAt` and with the lamp switched on. A lamp from before timed scenes
 * ignores the body, so for `on` it is switched through the power call itself.
 */
export async function startScene(c: LampClient, name: string, o: { startAt?: number; on?: boolean }): Promise<SceneStart> {
  const body = {
    ...(o.startAt !== undefined ? { startAt: o.startAt } : {}),
    ...(o.on === true ? { on: true } : {}),
  };
  const r = await c.send<SceneStart & { power?: string } | undefined>(
    'POST', `/api/scenes/${encodeURIComponent(name)}/activate`, Object.keys(body).length ? body : undefined);
  if (o.on === true && r?.power === undefined) await c.send('POST', '/api/power', { on: true });
  return {
    ...(r?.timed !== undefined ? { timed: r.timed } : {}),
    ...(r?.clock !== undefined ? { clock: r.clock } : {}),
    ...(r?.power !== undefined ? { power: r.power } : {}),
  };
}

/**
 * What a start result reports: `timed` as the lamp said, and `clock: false` when more than one start
 * request went out in this call (`shared`) and the lamp did not answer `clock: true` — it started on
 * arrival, not at the shared moment (no time, or firmware without `clock` in its answer).
 */
export function startReport(r: SceneStart, shared: boolean): { timed?: boolean; clock?: false } {
  return {
    ...(r.timed !== undefined ? { timed: r.timed } : {}),
    ...(shared && r.clock !== true ? { clock: false as const } : {}),
  };
}
