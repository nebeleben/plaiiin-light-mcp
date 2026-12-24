import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Need } from '../lamp/access';
import type { FleetLamp } from '../store/fleet';
import { LampHttpError, LampUnreachable } from '../lamp/errors';
import { lampClock, sharedStart, startReport, startScene } from '../lamp/start';
import { checkOnePerTarget, PlayStore, type PlayEntry } from '../store/plays';
import { confirmContent, stable } from './confirm';
import { errorText, explain, failure, guard, result, type ToolContext } from './context';
import { fanout } from './fanout';
import { getScene, sceneName } from './scenes';
import { refreshSwarms } from './swarm';

const READ: Need = { minRole: 'user' };
const CONTROL: Need = { perm: 'control', minRole: 'user' };
const confirmArg = z.string().optional().describe('Token from a previous needsConfirmation answer');
const playName = z.string().min(1).max(64).describe('Play name (1–64 characters, unique without regard to case)');
const WHERE = 'Plays live on this computer, in `plays.json` next to the fleet; they are separate from the Theater in the apps. ' +
  'Use `lamps_list`, `swarms_list` and `scenes_list` for the lamp names, swarm ids and scene names to use.';

const entryShape = z.object({
  lamp: z.string().min(1).optional().describe('A lamp name or deviceId (give this or `swarm`)'),
  swarm: z.string().min(1).optional().describe('A swarm id from `swarms_list` (give this or `lamp`)'),
  scene: sceneName.optional().describe('The scene to show, stored on that lamp (give this or `off`)'),
  off: z.boolean().optional().describe('true: switch the target off (give this or `scene`)'),
});

/** The fleet lamps an entry means: a lamp by deviceId, else by name (any case); a swarm's members in fleet order. */
export function membersOf(fleet: FleetLamp[], e: PlayEntry): FleetLamp[] {
  const t = e.target;
  if ('swarm' in t) return fleet.filter((l) => l.swarmId === t.swarm);
  const byId = t.deviceId ? fleet.find((l) => l.deviceId === t.deviceId) : undefined;
  const found = byId ?? fleet.find((l) => l.name.toLowerCase() === t.lamp.toLowerCase());
  return found ? [found] : [];
}

type EntryArg = z.infer<typeof entryShape>;

function build(ctx: ToolContext, args: EntryArg[]): PlayEntry[] {
  const entries = args.map((a, i): PlayEntry => {
    const n = i + 1;
    if ((a.lamp === undefined) === (a.swarm === undefined)) throw new Error(`entry ${n}: give exactly one of lamp and swarm`);
    if ((a.scene === undefined) === (a.off !== true)) throw new Error(`entry ${n}: give exactly one of scene and off`);
    const action = a.scene !== undefined ? { scene: a.scene } : { off: true as const };
    if (a.swarm !== undefined) return { target: { swarm: a.swarm.trim() }, action };
    let l: FleetLamp;
    try { l = ctx.registry.lookup(a.lamp!); } catch (e) { throw new Error(`entry ${n}: ${e instanceof Error ? e.message : String(e)}`); }
    return { target: { lamp: l.name, deviceId: l.deviceId }, action };
  });
  checkOnePerTarget(entries);
  return entries;
}

const hasSwarm = (entries: PlayEntry[]) => entries.some((e) => 'swarm' in e.target);
const entryCount = (n: number) => `${n} ${n === 1 ? 'entry' : 'entries'}`;

/** Why a scene entry's lamp did not start it: a 404 is the scene itself missing, or a start look the lamp cannot show. */
function startFailure(err: unknown, l: FleetLamp, scene: boolean): string {
  if (scene && err instanceof LampHttpError && err.status === 404) {
    return err.message === 'no such scene' ? 'scene missing on lamp' : `scene cannot start: ${err.message}`;
  }
  return explain(err, l, CONTROL);
}

/** What each scene entry's lamps say about the scene; nothing is sent but reads. */
async function warningsFor(ctx: ToolContext, entries: PlayEntry[]): Promise<string[]> {
  if (hasSwarm(entries)) await refreshSwarms(ctx);
  const fleet = ctx.registry.list();
  const out: string[] = [];
  for (const e of entries) {
    if (!('scene' in e.action)) continue;
    const scene = e.action.scene;
    const members = membersOf(fleet, e);
    if (!members.length) { if ('swarm' in e.target) out.push(`swarm ${e.target.swarm}: no known member`); continue; }
    const seen = await fanout(ctx, members.map((l) => l.deviceId), READ, (c) => getScene(c, scene).then((s) => ({ has: s !== null })));
    for (const r of seen) {
      if (!r.ok) out.push(`${r.lamp}: could not be asked whether it has scene ${scene} (${r.reason})`);
      else if (!r.has) out.push(`${r.lamp}: no scene ${scene}`);
    }
  }
  return out;
}

/** What one entry reports: where it went, what it did, and the lamp that got the request (or why none did). */
async function runEntry(
  ctx: ToolContext, e: PlayEntry, candidates: FleetLamp[], startAt: number | undefined, shared: boolean, refused: string | undefined,
): Promise<Record<string, unknown>> {
  const head = { target: e.target, ...('scene' in e.action ? { scene: e.action.scene } : { off: true }) };
  if (!candidates.length) return { ...head, ok: false, reason: refused ?? ('swarm' in e.target ? 'swarm has no known member' : 'lamp not known to this assistant') };
  let first: string | undefined;
  let unreachable: string | undefined;
  for (const l of candidates) {
    try {
      const r = await ctx.registry.call(l.deviceId, async (c) => {
        if ('scene' in e.action) return startReport(await startScene(c, e.action.scene, { startAt, on: true }), shared);
        await c.send('POST', '/api/power', { on: false });
        return {};
      });
      return { ...head, ok: true, lamp: l.name, ...r };
    } catch (err) {
      const reason = startFailure(err, l, 'scene' in e.action);
      if (err instanceof LampUnreachable) unreachable ??= reason;
      else first ??= reason;
    }
  }
  return { ...head, ok: false, reason: (first ?? unreachable)! };
}

export function registerPlaysTools(server: McpServer, ctx: ToolContext): void {
  const store = new PlayStore(ctx.stateDir);

  server.registerTool('plays_list', {
    title: 'List Plays',
    description: `List the Plays: named lists of entries, each naming one lamp or one swarm and what it does (show a scene stored on it, or switch off). ${WHERE} ` +
      'An entry whose lamp is not known to this assistant, or whose swarm has no known member, carries a `problem`. ' +
      "`unreadable: 'plays.json'` means the file exists but cannot be read as Plays: it is kept, and moved aside on the next save. Makes no lamp request.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => guard(async () => {
    const fleet = ctx.registry.list();
    const plays = store.list().map((p) => ({
      name: p.name,
      entries: p.entries.map((e) => {
        const here = membersOf(fleet, e)[0];
        const target = 'swarm' in e.target
          ? { swarm: e.target.swarm }
          : { lamp: here?.name ?? e.target.lamp, ...(e.target.deviceId ? { deviceId: e.target.deviceId } : {}) };
        const problem = 'swarm' in e.target
          ? (here ? undefined : 'swarm has no known member')
          : (here ? undefined : 'lamp not known to this assistant');
        return { ...target, ...e.action, ...(problem ? { problem } : {}) };
      }),
    }));
    return result({ plays, count: plays.length, ...(store.unreadable() ? { unreadable: 'plays.json' } : {}) });
  }));

  server.registerTool('play_put', {
    title: 'Create or replace a Play',
    description: `Create a Play, or replace the one of that name, from 1–64 entries: each exactly one of \`lamp\` / \`swarm\` and exactly one of \`scene\` / \`off\`; ` +
      `one entry per lamp or swarm. ${WHERE} Scenes missing on a lamp are reported as \`warnings\`; the Play is saved anyway. ` +
      'Replacing a Play with different entries first returns {needsConfirmation, summary, confirm}: show it and repeat with `confirm` only after the user agrees. ' +
      '`movedAside` names the backup an unreadable `plays.json` was moved to before the save.',
    inputSchema: { name: playName, entries: z.array(entryShape).min(1).max(64), confirm: confirmArg },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args) => guard(async () => {
    const entries = build(ctx, args.entries);
    const old = store.get(args.name);
    if (old && stable(old.entries) !== stable(entries)) {
      const ask = confirmContent(ctx, 'play_put', args, args.confirm, entries, [old.name],
        `Replace the Play "${old.name}" (${entryCount(old.entries.length)}) with ${entryCount(entries.length)}.`);
      if (ask) return result(ask);
    }
    const { play, replaced, movedAside } = store.put(args.name, entries);
    let warnings: string[];
    try {
      warnings = await warningsFor(ctx, entries);
    } catch (e) {
      warnings = [`the scenes could not be checked (${errorText(e)})`];
    }
    return result({ ok: true, name: play.name, entries: play.entries.length, replaced,
      ...(movedAside ? { movedAside } : {}), ...(warnings.length ? { warnings } : {}) });
  }));

  server.registerTool('play_delete', {
    title: 'Delete a Play',
    description: `Delete a Play. Always two-step: the first call returns {needsConfirmation, summary, confirm}; show it to the user and repeat with \`confirm\` only after they agree. ${WHERE}`,
    inputSchema: { name: playName, confirm: confirmArg },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async (args) => guard(async () => {
    const p = store.get(args.name);
    if (!p) return failure(`no Play "${args.name}"`);
    const ask = confirmContent(ctx, 'play_delete', args, args.confirm, p.entries, [p.name],
      `Delete the Play "${p.name}" (${entryCount(p.entries.length)}). This can't be undone.`);
    if (ask) return result(ask);
    store.delete(p.name);
    return result({ ok: true, deleted: p.name });
  }));

  server.registerTool('play_start', {
    title: 'Start a Play',
    description: 'Apply a Play: its scene entries switch their lamps on and, when there are two or more, start together at one shared moment; ' +
      'its `off` entries switch off. Lamps without an entry are left alone, and one failing entry never stops the others (each result says `ok` or why not). ' +
      'A swarm entry is one request to one member, the swarm relays it; if that member fails the next is tried. ' +
      '`clock: false` on a result means that lamp started on arrival instead of at the shared moment (no time sync, or firmware older than 2.10; ' +
      'still a success); `timed: true` means the scene runs a timeline. ' +
      'Writes nothing to a lamp. Needs the `control` permission on AI keys. ' + WHERE,
    inputSchema: { name: playName },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ name }) => guard(async () => {
    const play = store.get(name);
    if (!play) return failure(`no Play "${name}"`);
    if (hasSwarm(play.entries)) await refreshSwarms(ctx);
    const fleet = ctx.registry.list();
    const plan = await Promise.all(play.entries.map(async (e) => {
      const members = membersOf(fleet, e);
      const allowed: FleetLamp[] = [];
      let refused: string | undefined;
      for (const l of members) {
        const r = await ctx.registry.refusalFresh(l, CONTROL);
        if (r) refused ??= r; else allowed.push(l);
      }
      return { e, allowed, refused };
    }));
    const starting = plan.filter((p) => 'scene' in p.e.action && p.allowed.length);
    const shared = starting.length >= 2;
    const startAt = shared
      ? await sharedStart(starting.map((p) => () => ctx.registry.call(p.allowed[0]!.deviceId, lampClock)))
      : undefined;
    const results = await Promise.all(plan.map((p) => runEntry(ctx, p.e, p.allowed, startAt, shared, p.refused)));
    return result({ play: play.name, results });
  }));
}
