import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Need } from '../lamp/access';
import type { FleetLamp } from '../store/fleet';
import { PlayStore, type PlayEntry } from '../store/plays';
import { confirmContent, stable } from './confirm';
import { failure, guard, result, type ToolContext } from './context';
import { fanout } from './fanout';
import { getScene, sceneName } from './scenes';
import { refreshSwarms } from './swarm';

const READ: Need = { minRole: 'user' };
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
  return args.map((a, i) => {
    const n = i + 1;
    if ((a.lamp === undefined) === (a.swarm === undefined)) throw new Error(`entry ${n}: give exactly one of lamp and swarm`);
    if ((a.scene === undefined) === (a.off !== true)) throw new Error(`entry ${n}: give exactly one of scene and off`);
    const action = a.scene !== undefined ? { scene: a.scene } : { off: true as const };
    if (a.swarm !== undefined) return { target: { swarm: a.swarm.trim() }, action };
    let l: FleetLamp;
    try { l = ctx.registry.lookup(a.lamp!); } catch (e) { throw new Error(`entry ${n}: ${e instanceof Error ? e.message : String(e)}`); }
    return { target: { lamp: l.name, deviceId: l.deviceId }, action };
  });
}

/** What each scene entry's lamps say about the scene; nothing is sent but reads. */
async function warningsFor(ctx: ToolContext, entries: PlayEntry[]): Promise<string[]> {
  await refreshSwarms(ctx);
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

export function registerPlaysTools(server: McpServer, ctx: ToolContext): void {
  const store = new PlayStore(ctx.stateDir);

  server.registerTool('plays_list', {
    title: 'List Plays',
    description: `List the Plays: named lists of entries, each naming one lamp or one swarm and what it does (show a scene stored on it, or switch off). ${WHERE} ` +
      'An entry whose lamp is not known to this assistant, or whose swarm has no known member, carries a `problem`. Makes no lamp request.',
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
    return result({ plays, count: plays.length });
  }));

  server.registerTool('play_put', {
    title: 'Create or replace a Play',
    description: `Create a Play, or replace the one of that name, from 1–64 entries: each exactly one of \`lamp\` / \`swarm\` and exactly one of \`scene\` / \`off\`; ` +
      `one entry per lamp or swarm. ${WHERE} Scenes missing on a lamp are reported as \`warnings\`; the Play is saved anyway. ` +
      'Replacing a Play with different entries first returns {needsConfirmation, summary, confirm}: show it and repeat with `confirm` only after the user agrees.',
    inputSchema: { name: playName, entries: z.array(entryShape).min(1).max(64), confirm: confirmArg },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args) => guard(async () => {
    const entries = build(ctx, args.entries);
    const old = store.get(args.name);
    if (old && stable(old.entries) !== stable(entries)) {
      const ask = confirmContent(ctx, 'play_put', args, args.confirm, entries, [old.name],
        `Replace the Play "${old.name}" (${old.entries.length} entries) with ${entries.length} entries.`);
      if (ask) return result(ask);
    }
    const { play, replaced } = store.put(args.name, entries);
    const warnings = await warningsFor(ctx, entries);
    return result({ ok: true, name: play.name, entries: play.entries.length, replaced, ...(warnings.length ? { warnings } : {}) });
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
      `Delete the Play "${p.name}" (${p.entries.length} entries). This can't be undone.`);
    if (ask) return result(ask);
    store.delete(p.name);
    return result({ ok: true, deleted: p.name });
  }));
}
