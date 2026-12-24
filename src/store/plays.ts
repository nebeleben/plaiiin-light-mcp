import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type PlayTarget = { lamp: string; deviceId?: string } | { swarm: string };
export type PlayAction = { scene: string } | { off: true };
export interface PlayEntry { target: PlayTarget; action: PlayAction }
export interface Play { id: string; name: string; entries: PlayEntry[] }

const MAX_NAME = 64;
const MAX_ENTRIES = 64;

/** Identity of a target: a swarm by id, a lamp by deviceId (or by name when it has none). */
export const targetKey = (t: PlayTarget): string =>
  'swarm' in t ? `swarm:${t.swarm}` : `lamp:${t.deviceId ?? t.lamp}`;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';

/** A shape check; returns a copy in the file's key order, or null for anything else. */
function parseEntry(v: unknown): PlayEntry | null {
  if (!isObj(v) || !isObj(v.target) || !isObj(v.action)) return null;
  const t = v.target, a = v.action;
  let target: PlayTarget;
  if (isStr(t.swarm)) target = { swarm: t.swarm };
  else if (isStr(t.lamp) && (t.deviceId === undefined || isStr(t.deviceId))) {
    target = t.deviceId === undefined ? { lamp: t.lamp } : { lamp: t.lamp, deviceId: t.deviceId };
  } else return null;
  let action: PlayAction;
  if (isStr(a.scene)) action = { scene: a.scene };
  else if (a.off === true) action = { off: true };
  else return null;
  return { target, action };
}

function parsePlays(text: string): Play[] | null {
  let j: unknown;
  try { j = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(j)) return null;
  const out: Play[] = [];
  for (const p of j) {
    if (!isObj(p) || !isStr(p.id) || !isStr(p.name) || !Array.isArray(p.entries)) return null;
    const entries = p.entries.map(parseEntry);
    if (entries.some((e) => e === null)) return null;
    out.push({ id: p.id, name: p.name, entries: entries as PlayEntry[] });
  }
  return out;
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Throws when two entries name the same lamp or swarm. */
export function checkOnePerTarget(entries: PlayEntry[]): void {
  const seen = new Set<string>();
  for (const e of entries) {
    const k = targetKey(e.target);
    if (seen.has(k)) {
      throw new Error(`two entries for the same lamp or swarm (${'swarm' in e.target ? e.target.swarm : e.target.lamp})`);
    }
    seen.add(k);
  }
}

/** `<dir>/plays.json` in the lamp apps' format. Read on every call, written atomically. */
export class PlayStore {
  private readonly file: string;

  constructor(private readonly dir: string) {
    this.file = join(dir, 'plays.json');
  }

  list(): Play[] {
    const plays = this.read() ?? [];
    return plays.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  get(name: string): Play | undefined {
    return (this.read() ?? []).find((p) => same(p.name, name));
  }

  /** True when `plays.json` exists but cannot be read as Plays (it is moved aside on the next save). */
  unreadable(): boolean {
    return this.read() === null;
  }

  /** `movedAside`: the backup's file name, when an unreadable file had to be moved aside first. */
  put(name: string, entries: PlayEntry[]): { play: Play; replaced: boolean; movedAside?: string } {
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > MAX_NAME) throw new Error('a Play needs a name of 1–64 characters');
    if (entries.length > MAX_ENTRIES) throw new Error('a Play has at most 64 entries');
    checkOnePerTarget(entries);
    const read = this.read();
    const movedAside = read === null ? this.moveAside() : undefined;
    const plays = read ?? [];
    const i = plays.findIndex((p) => same(p.name, trimmed));
    const id = plays[i]?.id ?? randomUUID().toUpperCase();
    const play: Play = { id, name: trimmed, entries: entries.map((e) => parseEntry(e) as PlayEntry) };
    if (i >= 0) plays[i] = play; else plays.push(play);
    this.write(plays);
    return { play, replaced: i >= 0, ...(movedAside ? { movedAside } : {}) };
  }

  /** An unreadable file holds no Play to delete: nothing is moved or written. */
  delete(name: string): boolean {
    const plays = this.read() ?? [];
    const kept = plays.filter((p) => !same(p.name, name));
    if (kept.length === plays.length) return false;
    this.write(kept);
    return true;
  }

  /** A missing file → no Plays; a file that is not Plays (bad JSON, other shape) → null; any other read error is thrown. */
  private read(): Play[] | null {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    return parsePlays(text);
  }

  /** Move the unreadable file to the first free `plays.unreadable[-N].json`, never over an earlier backup; returns that name. */
  private moveAside(): string {
    let n = 1;
    const name = () => (n === 1 ? 'plays.unreadable.json' : `plays.unreadable-${n}.json`);
    while (existsSync(join(this.dir, name()))) n++;
    renameSync(this.file, join(this.dir, name()));
    return name();
  }

  private write(plays: Play[]): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(plays, null, 2) + '\n');
    renameSync(tmp, this.file);
  }
}
