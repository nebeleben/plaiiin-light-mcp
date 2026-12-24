import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlayStore, targetKey, type PlayEntry } from '../src/store/plays';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function tmp(): string { const d = mkdtempSync(join(tmpdir(), 'lamp-plays-')); dirs.push(d); return d; }

const entries = (): PlayEntry[] => [
  { target: { lamp: 'tower', deviceId: 'aa11' }, action: { scene: 'Movie' } },
  { target: { lamp: 'strip' }, action: { off: true } },
  { target: { swarm: 's1' }, action: { scene: 'Cozy' } },
];
const literal = (id: string) => [{
  id, name: 'Movie night',
  entries: [
    { target: { lamp: 'tower', deviceId: 'aa11' }, action: { scene: 'Movie' } },
    { target: { lamp: 'strip' }, action: { off: true } },
    { target: { swarm: 's1' }, action: { scene: 'Cozy' } },
  ],
}];

describe('PlayStore', () => {
  it("writes the apps' format", () => {
    const d = tmp();
    const { play, replaced } = new PlayStore(d).put('Movie night', entries());
    expect(replaced).toBe(false);
    expect(play.id).toMatch(/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/);
    const raw = readFileSync(join(d, 'plays.json'), 'utf8');
    expect(JSON.parse(raw)).toEqual(literal(play.id));
    expect(raw.replace(/\s/g, '')).toContain('"target":{"lamp":"tower","deviceId":"aa11"},"action":{"scene":"Movie"}');
    expect(raw.replace(/\s/g, '')).toContain('"target":{"lamp":"strip"},"action":{"off":true}');
    expect(raw.replace(/\s/g, '')).toContain('{"id":"' + play.id + '","name":"Movienight","entries":');
  });

  it('reads a file the apps wrote', () => {
    const d = tmp();
    const id = '7B0E2A4C-1111-4222-8333-444455556666';
    writeFileSync(join(d, 'plays.json'),
      '[{"id":"' + id + '","name":"Movie night","entries":[{"target":{"lamp":"tower","deviceId":"aa11"},"action":{"scene":"Movie"}},{"target":{"lamp":"strip"},"action":{"off":true}},{"target":{"swarm":"s1"},"action":{"scene":"Cozy"}}]}]');
    const s = new PlayStore(d);
    expect(s.list()).toEqual(literal(id));
    expect(s.get(' MOVIE night ')?.id).toBe(id);
  });

  it('names are unique without regard to case, the id survives a replace', () => {
    const s = new PlayStore(tmp());
    const a = s.put('Movie night', entries());
    const b = [{ target: { lamp: 'x' }, action: { off: true as const } }];
    const r = s.put('  movie NIGHT ', b);
    expect(r.replaced).toBe(true);
    expect(r.play.id).toBe(a.play.id);
    expect(s.list()).toEqual([{ id: a.play.id, name: 'movie NIGHT', entries: b }]);
  });

  it('lists alphabetically', () => {
    const s = new PlayStore(tmp());
    for (const n of ['banana', 'Cherry', 'apple']) s.put(n, []);
    expect(s.list().map((p) => p.name)).toEqual(['apple', 'banana', 'Cherry']);
  });

  it('deletes', () => {
    const s = new PlayStore(tmp());
    s.put('A', []);
    expect(s.delete('nope')).toBe(false);
    expect(s.delete(' a ')).toBe(true);
    expect(s.list()).toEqual([]);
    expect(s.get('A')).toBeUndefined();
  });

  it('refuses bad input', () => {
    const d = tmp();
    const s = new PlayStore(d);
    const lamp = (n: string, deviceId?: string): PlayEntry =>
      ({ target: deviceId ? { lamp: n, deviceId } : { lamp: n }, action: { off: true } });
    expect(() => s.put('  ', [])).toThrow('a Play needs a name of 1–64 characters');
    expect(() => s.put('x'.repeat(65), [])).toThrow('a Play needs a name of 1–64 characters');
    const many = Array.from({ length: 65 }, (_, i) => lamp('l' + i, 'd' + i));
    expect(() => s.put('big', many)).toThrow('a Play has at most 64 entries');
    expect(() => s.put('dup', [lamp('tower', 'aa11'), lamp('tower2', 'aa11')]))
      .toThrow('two entries for the same lamp or swarm (tower2)');
    const sw: PlayEntry = { target: { swarm: 's1' }, action: { off: true } };
    expect(() => s.put('dup', [sw, sw])).toThrow('two entries for the same lamp or swarm (s1)');
    expect(existsSync(join(d, 'plays.json'))).toBe(false);
  });

  it('targetKey', () => {
    expect(targetKey({ swarm: 's1' })).toBe('swarm:s1');
    expect(targetKey({ lamp: 'tower', deviceId: 'aa11' })).toBe('lamp:aa11');
    expect(targetKey({ lamp: 'tower' })).toBe('lamp:tower');
  });

  it('never overwrites a file it cannot read', () => {
    const d = tmp();
    writeFileSync(join(d, 'plays.json'), '{broken');
    const s = new PlayStore(d);
    expect(s.list()).toEqual([]);
    expect(s.get('x')).toBeUndefined();
    expect(s.put('A', entries()).movedAside).toBe('plays.unreadable.json');
    expect(s.list().map((p) => p.name)).toEqual(['A']);
    expect(readFileSync(join(d, 'plays.unreadable.json'), 'utf8')).toBe('{broken');
  });

  it('treats an entry of another shape as unreadable', () => {
    const d = tmp();
    const bad = '[{"id":"1","name":"A","entries":[{"target":{"lamp":"t"},"action":{"scene":5}}]}]';
    writeFileSync(join(d, 'plays.json'), bad);
    const s = new PlayStore(d);
    expect(s.list()).toEqual([]);
    expect(s.unreadable()).toBe(true);
    expect(s.put('B', []).movedAside).toBe('plays.unreadable.json');
    expect(readFileSync(join(d, 'plays.unreadable.json'), 'utf8')).toBe(bad);
    expect(s.unreadable()).toBe(false);
  });

  it('a missing file is no Plays, not unreadable', () => {
    const d = tmp();
    const s = new PlayStore(d);
    expect(s.unreadable()).toBe(false);
    expect(s.put('A', []).movedAside).toBeUndefined();
    expect(s.put('B', []).movedAside).toBeUndefined();
  });

  it('rethrows any other read error and moves or writes nothing', () => {
    const d = tmp();
    mkdirSync(join(d, 'plays.json'));
    const s = new PlayStore(d);
    expect(() => s.list()).toThrow(/EISDIR/);
    expect(() => s.get('A')).toThrow(/EISDIR/);
    expect(() => s.unreadable()).toThrow(/EISDIR/);
    expect(() => s.put('A', entries())).toThrow(/EISDIR/);
    expect(() => s.delete('A')).toThrow(/EISDIR/);
    expect(readdirSync(d)).toEqual(['plays.json']);
  });

  it('never replaces an earlier backup', () => {
    const d = tmp();
    const s = new PlayStore(d);
    writeFileSync(join(d, 'plays.unreadable.json'), 'first');
    for (const [i, text] of ['{two', '{three'].entries()) {
      writeFileSync(join(d, 'plays.json'), text);
      expect(s.put('A', []).movedAside).toBe(`plays.unreadable-${i + 2}.json`);
    }
    expect(readFileSync(join(d, 'plays.unreadable.json'), 'utf8')).toBe('first');
    expect(readFileSync(join(d, 'plays.unreadable-2.json'), 'utf8')).toBe('{two');
    expect(readFileSync(join(d, 'plays.unreadable-3.json'), 'utf8')).toBe('{three');
  });

  it('delete on an unreadable file finds nothing and moves nothing', () => {
    const d = tmp();
    writeFileSync(join(d, 'plays.json'), '{broken');
    const s = new PlayStore(d);
    expect(s.delete('A')).toBe(false);
    expect(readdirSync(d)).toEqual(['plays.json']);
    expect(readFileSync(join(d, 'plays.json'), 'utf8')).toBe('{broken');
  });
});
