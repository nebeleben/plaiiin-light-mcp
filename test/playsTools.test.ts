import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeHarness, type Harness } from './harness';

let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });
const harness = async () => (h = await makeHarness());

async function fleet(t: Harness) {
  const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
  const b = await t.addFake({ deviceId: 'bbbbbbbbbbbb', name: 'Beta' });
  a.state.scenes.set('Movie', { brightness: 40 });
  return { a, b };
}
const saved = (t: Harness) => JSON.parse(readFileSync(join(t.dir, 'plays.json'), 'utf8'));

describe('play tools', () => {
  it('creates and lists a Play', async () => {
    const t = await harness();
    await fleet(t);
    const r = await t.call('play_put', { name: 'Movie night', entries: [{ lamp: 'Alpha', scene: 'Movie' }, { lamp: 'Beta', off: true }] });
    expect(r).toMatchObject({ ok: true, name: 'Movie night', entries: 2, replaced: false });
    expect(r.warnings).toBeUndefined();
    const l = await t.call('plays_list');
    expect(l.count).toBe(1);
    expect(l.plays[0]).toEqual({ name: 'Movie night', entries: [
      { lamp: 'Alpha', deviceId: 'aaaaaaaaaaaa', scene: 'Movie' },
      { lamp: 'Beta', deviceId: 'bbbbbbbbbbbb', off: true },
    ] });
    expect(saved(t)[0].entries.map((e: any) => e.target.deviceId)).toEqual(['aaaaaaaaaaaa', 'bbbbbbbbbbbb']);
  });

  it('takes a lamp by deviceId and a swarm by id', async () => {
    const t = await harness();
    await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    const c = await t.addFake({ deviceId: 'cccccccccccc', name: 'Gamma', swarmId: 's1' });
    await t.addFake({ deviceId: 'dddddddddddd', name: 'Delta', swarmId: 's1' });
    c.state.scenes.set('Cozy', {});
    const r = await t.call('play_put', { name: 'P', entries: [{ lamp: 'aaaaaaaaaaaa', off: true }, { swarm: 's1', scene: 'Cozy' }] });
    expect(r).toMatchObject({ ok: true, entries: 2 });
    const l = await t.call('plays_list');
    expect(l.plays[0].entries).toEqual([{ lamp: 'Alpha', deviceId: 'aaaaaaaaaaaa', off: true }, { swarm: 's1', scene: 'Cozy' }]);
    expect(r.warnings).toEqual(['Delta: no scene Cozy']);
  });

  it('refuses an entry that is not exactly one target and one action', async () => {
    const t = await harness();
    await fleet(t);
    const bad = [
      { lamp: 'Alpha', swarm: 's1', scene: 'x' },
      { lamp: 'Alpha' },
      { lamp: 'Alpha', scene: 'x', off: true },
    ];
    for (const e of bad) {
      const r = await t.call('play_put', { name: 'P', entries: [{ lamp: 'Beta', off: true }, e] });
      expect(r.ok).toBe(false);
      expect(r.reason).toMatch(/entry 2/);
    }
    expect(() => saved(t)).toThrow();
  });

  it('refuses an unknown lamp', async () => {
    const t = await harness();
    await fleet(t);
    const r = await t.call('play_put', { name: 'P', entries: [{ lamp: 'Nope', scene: 'x' }] });
    expect(r.ok).toBe(false);
    expect(() => saved(t)).toThrow();
  });

  it('warns about a missing scene but saves', async () => {
    const t = await harness();
    const { b } = await fleet(t);
    await t.addFake({ deviceId: 'cccccccccccc', name: 'Gamma' });
    const r = await t.call('play_put', { name: 'P', entries: [{ lamp: 'Beta', scene: 'Movie' }, { swarm: 's9', scene: 'Movie' }] });
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual(expect.arrayContaining(['Beta: no scene Movie', 'swarm s9: no known member']));
    await b.close();
    const r2 = await t.call('play_put', { name: 'Q', entries: [{ lamp: 'Beta', scene: 'Movie' }] });
    expect(r2.ok).toBe(true);
    expect(r2.warnings[0]).toContain('could not be asked');
    expect(saved(t).map((p: any) => p.name)).toEqual(['P', 'Q']);
  });

  it('replacing a different Play is two-step, an identical one is not', async () => {
    const t = await harness();
    await fleet(t);
    const one = [{ lamp: 'Alpha', off: true }];
    await t.call('play_put', { name: 'P', entries: one });
    const same = await t.call('play_put', { name: 'P', entries: one });
    expect(same).toMatchObject({ ok: true, replaced: true });
    const two = [{ lamp: 'Alpha', off: true }, { lamp: 'Beta', off: true }];
    const ask = await t.call('play_put', { name: 'P', entries: two });
    expect(ask.needsConfirmation).toBe(true);
    expect(ask.summary).toContain('Replace the Play "P" (1 entry) with 2 entries.');
    expect(saved(t)[0].entries).toHaveLength(1);
    const done = await t.call('play_put', { name: 'P', entries: two, confirm: ask.confirm });
    expect(done).toMatchObject({ ok: true, entries: 2, replaced: true });
    expect(saved(t)).toHaveLength(1);
  });

  it('flags entries whose lamp is gone', async () => {
    const t = await harness();
    await fleet(t);
    await t.call('play_put', { name: 'P', entries: [{ lamp: 'Alpha', off: true }, { lamp: 'Beta', off: true }, { swarm: 's9', off: true }] });
    const ask = await t.call('lamp_forget', { lamp: 'Beta' });
    await t.call('lamp_forget', { lamp: 'Beta', confirm: ask.confirm });
    const l = await t.call('plays_list');
    expect(l.plays[0].entries).toEqual([
      { lamp: 'Alpha', deviceId: 'aaaaaaaaaaaa', off: true },
      { lamp: 'Beta', deviceId: 'bbbbbbbbbbbb', off: true, problem: 'lamp not known to this assistant' },
      { swarm: 's9', off: true, problem: 'swarm has no known member' },
    ]);
  });

  it('deletes in two steps', async () => {
    const t = await harness();
    await fleet(t);
    await t.call('play_put', { name: 'Movie night', entries: [{ lamp: 'Alpha', off: true }, { lamp: 'Beta', off: true }] });
    const ask = await t.call('play_delete', { name: 'movie night' });
    expect(ask.needsConfirmation).toBe(true);
    expect(ask.summary).toContain('Movie night');
    expect(ask.summary).toContain('2 entries');
    expect(saved(t)).toHaveLength(1);
    expect(await t.call('play_delete', { name: 'movie night', confirm: ask.confirm })).toMatchObject({ ok: true, deleted: 'Movie night' });
    expect(saved(t)).toHaveLength(0);
    expect(await t.call('play_delete', { name: 'x' })).toMatchObject({ ok: false, reason: 'no Play "x"' });
  });

  it('plays_list and play_put tell about an unreadable file', async () => {
    const t = await harness();
    await fleet(t);
    writeFileSync(join(t.dir, 'plays.json'), '{broken');
    const l = await t.call('plays_list');
    expect(l).toMatchObject({ plays: [], count: 0, unreadable: 'plays.json' });
    const r = await t.call('play_put', { name: 'P', entries: [{ lamp: 'Alpha', off: true }] });
    expect(r).toMatchObject({ ok: true, movedAside: 'plays.unreadable.json' });
    expect(readFileSync(join(t.dir, 'plays.unreadable.json'), 'utf8')).toBe('{broken');
    expect((await t.call('plays_list')).unreadable).toBeUndefined();
    expect((await t.call('play_put', { name: 'Q', entries: [{ lamp: 'Alpha', off: true }] })).movedAside).toBeUndefined();
  });

  it('refuses two entries for one lamp before any confirmation', async () => {
    const t = await harness();
    await fleet(t);
    await t.call('play_put', { name: 'P', entries: [{ lamp: 'Alpha', off: true }] });
    const r = await t.call('play_put', { name: 'P', entries: [{ lamp: 'Alpha', off: true }, { lamp: 'aaaaaaaaaaaa', scene: 'Movie' }] });
    expect(r).toMatchObject({ ok: false, reason: 'two entries for the same lamp or swarm (Alpha)' });
    expect(r.needsConfirmation).toBeUndefined();
    expect(saved(t)[0].entries).toHaveLength(1);
  });

  it('a saved Play reports ok even when its scenes cannot be checked', async () => {
    const t = await harness();
    await fleet(t);
    const spy = vi.spyOn(t.registry, 'list').mockImplementation(() => { throw new Error('fleet gone'); });
    const r = await t.call('play_put', { name: 'P', entries: [{ lamp: 'Alpha', scene: 'Movie' }] });
    spy.mockRestore();
    expect(r).toMatchObject({ ok: true, name: 'P', warnings: ['the scenes could not be checked (fleet gone)'] });
    expect(saved(t).map((p: any) => p.name)).toEqual(['P']);
  });

  it('a Play of lamp entries asks no lamp for its swarm', async () => {
    const t = await harness();
    const { a, b } = await fleet(t);
    const c = await t.addFake({ deviceId: 'cccccccccccc', name: 'Gamma' });
    a.state.ntp = { synced: true, now: 1_798_000_000_000 };
    const marks = [a, b, c].map((f) => f.state.requests.length);
    await t.call('play_put', { name: 'P', entries: [{ lamp: 'Alpha', scene: 'Movie' }, { lamp: 'Beta', off: true }] });
    await t.call('play_start', { name: 'P' });
    const [ra, rb, rc] = [a, b, c].map((f, i) => f.state.requests.slice(marks[i]));
    expect(rc).toEqual([]);
    for (const r of [ra!, rb!]) expect(r.filter((q) => q.path === '/api/swarm')).toEqual([]);
  });

  it('makes no lamp request to list', async () => {
    const t = await harness();
    const { a, b } = await fleet(t);
    await t.call('play_put', { name: 'P', entries: [{ lamp: 'Alpha', scene: 'Movie' }] });
    const before = [a, b].map((f) => f.state.requests.length);
    await t.call('plays_list');
    expect([a, b].map((f) => f.state.requests.length)).toEqual(before);
  });

  describe('play_start', () => {
    const NOW = 1_798_000_000_000;
    async function trio(t: Harness, opts: { synced?: [boolean, boolean] } = {}) {
      const { a, b } = await fleet(t);
      const c = await t.addFake({ deviceId: 'cccccccccccc', name: 'Gamma' });
      b.state.scenes.set('Movie', { brightness: 50 });
      const sy = opts.synced ?? [true, true];
      a.state.ntp = { synced: sy[0], now: sy[0] ? NOW : null };
      b.state.ntp = { synced: sy[1], now: sy[1] ? NOW : null };
      a.state.on = false; b.state.on = false; c.state.on = true;
      return { a, b, c };
    }
    const put = (t: Harness, entries: unknown[]) => t.call('play_put', { name: 'P', entries });

    it('starts scenes together and switches off', async () => {
      const t = await harness();
      const { a, b, c } = await trio(t);
      await put(t, [{ lamp: 'Alpha', scene: 'Movie' }, { lamp: 'Beta', scene: 'Movie' }, { lamp: 'Gamma', off: true }]);
      const r = await t.call('play_start', { name: 'P' });
      expect(r.play).toBe('P');
      expect(r.results).toHaveLength(3);
      expect(r.results.every((x: any) => x.ok === true)).toBe(true);
      expect(r.results[0]).toMatchObject({ target: { lamp: 'Alpha', deviceId: 'aaaaaaaaaaaa' }, scene: 'Movie', lamp: 'Alpha' });
      expect(r.results[2]).toMatchObject({ off: true, lamp: 'Gamma' });
      expect(a.state.activations).toHaveLength(1);
      expect(typeof a.state.activations[0]!.startAt).toBe('number');
      expect(a.state.activations[0]).toEqual(b.state.activations[0]);
      expect(a.state.activations[0]!.on).toBe(true);
      expect(a.state.on).toBe(true);
      expect(b.state.on).toBe(true);
      expect(c.state.on).toBe(false);
    });

    it('nobody has a clock: every scene entry says clock: false', async () => {
      const t = await harness();
      const { a, b } = await trio(t, { synced: [false, false] });
      await put(t, [{ lamp: 'Alpha', scene: 'Movie' }, { lamp: 'Beta', scene: 'Movie' }, { lamp: 'Gamma', off: true }]);
      const r = await t.call('play_start', { name: 'P' });
      expect(r.results[0]).toMatchObject({ ok: true, clock: false });
      expect(r.results[1]).toMatchObject({ ok: true, clock: false });
      expect(r.results[2]).not.toHaveProperty('clock');
      expect(a.state.activations[0]!.startAt).toBeUndefined();
      expect(b.state.activations[0]!.startAt).toBeUndefined();
    });

    it('two synced lamps share the start, an unsynced one says clock: false', async () => {
      const t = await harness();
      const { a, b } = await trio(t);
      const d = await t.addFake({ deviceId: 'dddddddddddd', name: 'Delta' });
      d.state.scenes.set('Movie', {});
      await put(t, [{ lamp: 'Alpha', scene: 'Movie' }, { lamp: 'Beta', scene: 'Movie' }, { lamp: 'Delta', scene: 'Movie' }]);
      const r = await t.call('play_start', { name: 'P' });
      expect(typeof a.state.activations[0]!.startAt).toBe('number');
      expect(b.state.activations[0]!.startAt).toBe(a.state.activations[0]!.startAt);
      expect(r.results[0]).not.toHaveProperty('clock');
      expect(r.results[1]).not.toHaveProperty('clock');
      expect(r.results[2]).toMatchObject({ ok: true, lamp: 'Delta', clock: false });
    });

    it('a start look the lamp cannot show is not a missing scene', async () => {
      const t = await harness();
      const { a } = await trio(t);
      a.state.scenes.set('Movie', { script: 'nope' });
      await put(t, [{ lamp: 'Alpha', scene: 'Movie' }]);
      const r = await t.call('play_start', { name: 'P' });
      expect(r.results[0]).toMatchObject({ ok: false, reason: 'scene cannot start: no such script' });
    });

    it('a single scene entry starts at once', async () => {
      const t = await harness();
      const { a } = await trio(t);
      await put(t, [{ lamp: 'Alpha', scene: 'Movie' }, { lamp: 'Gamma', off: true }]);
      const r = await t.call('play_start', { name: 'P' });
      expect(r.results[0].ok).toBe(true);
      expect(a.state.activations[0]!.startAt).toBeUndefined();
    });

    it('a lamp without a clock starts on arrival', async () => {
      const t = await harness();
      const { a, b } = await trio(t, { synced: [true, false] });
      await put(t, [{ lamp: 'Alpha', scene: 'Movie' }, { lamp: 'Beta', scene: 'Movie' }]);
      const r = await t.call('play_start', { name: 'P' });
      expect(r.results[1]).toMatchObject({ ok: true, clock: false });
      expect(r.results[0].clock).toBeUndefined();
      expect(a.state.activations).toHaveLength(1);
      expect(b.state.activations).toHaveLength(1);
    });

    it('a missing scene fails that entry only', async () => {
      const t = await harness();
      const { a } = await trio(t);
      await put(t, [{ lamp: 'Alpha', scene: 'Movie' }, { lamp: 'Gamma', scene: 'Movie' }]);
      const r = await t.call('play_start', { name: 'P' });
      expect(r.results[1]).toMatchObject({ ok: false, reason: 'scene missing on lamp' });
      expect(r.results[0].ok).toBe(true);
      expect(a.state.activations).toHaveLength(1);
    });

    it('a forgotten lamp fails that entry only', async () => {
      const t = await harness();
      const { c } = await trio(t);
      await put(t, [{ lamp: 'Beta', scene: 'Movie' }, { lamp: 'Gamma', off: true }]);
      await t.call('lamp_forget', { lamp: 'Beta', confirm: (await t.call('lamp_forget', { lamp: 'Beta' })).confirm });
      const r = await t.call('play_start', { name: 'P' });
      expect(r.results[0]).toMatchObject({ ok: false, reason: 'lamp not known to this assistant' });
      expect(r.results[1].ok).toBe(true);
      expect(c.state.on).toBe(false);
    });

    it('an unreachable lamp fails that entry only', async () => {
      const t = await harness();
      const { a, b, c } = await trio(t);
      await put(t, [{ lamp: 'Alpha', scene: 'Movie' }, { lamp: 'Beta', scene: 'Movie' }, { lamp: 'Gamma', off: true }]);
      await b.close();
      const r = await t.call('play_start', { name: 'P' });
      expect(r.results[1].ok).toBe(false);
      expect(r.results[1].reason).toMatch(/unreachable/);
      expect(r.results[0].ok).toBe(true);
      expect(r.results[2].ok).toBe(true);
      expect(a.state.activations).toHaveLength(1);
      expect(c.state.on).toBe(false);
    });

    it('a swarm entry is one request, with a fallback', async () => {
      const t = await harness();
      const x = await t.addFake({ deviceId: 'xxxxxxxxxxxx', name: 'Xray', swarmId: 's1' });
      const y = await t.addFake({ deviceId: 'yyyyyyyyyyyy', name: 'Yankee', swarmId: 's1' });
      x.state.scenes.set('Cozy', {}); y.state.scenes.set('Cozy', {});
      await t.call('play_put', { name: 'S', entries: [{ swarm: 's1', scene: 'Cozy' }] });
      const r = await t.call('play_start', { name: 'S' });
      expect(r.results).toHaveLength(1);
      expect(r.results[0]).toMatchObject({ target: { swarm: 's1' }, scene: 'Cozy', ok: true, lamp: 'Xray' });
      expect(x.state.activations).toHaveLength(1);
      expect(y.state.activations).toHaveLength(0);
      await x.close();
      const r2 = await t.call('play_start', { name: 'S' });
      expect(r2.results[0]).toMatchObject({ ok: true, lamp: 'Yankee' });
      expect(y.state.activations).toHaveLength(1);
    });

    it('a swarm reports the first failure that is not "unreachable"', async () => {
      const t = await harness();
      const x = await t.addFake({ deviceId: 'xxxxxxxxxxxx', name: 'Xray', swarmId: 's1' });
      await t.addFake({ deviceId: 'yyyyyyyyyyyy', name: 'Yankee', swarmId: 's1' });
      x.state.scenes.set('Cozy', {});
      await t.call('play_put', { name: 'S', entries: [{ swarm: 's1', scene: 'Cozy' }] });
      await x.close();
      const r = await t.call('play_start', { name: 'S' });
      expect(r.results[0]).toMatchObject({ ok: false, reason: 'scene missing on lamp' });
    });

    it('a swarm member whose AI key lacks control is skipped', async () => {
      const t = await harness();
      const x = await t.addFake({ deviceId: 'xxxxxxxxxxxx', name: 'Xray', swarmId: 's1', role: 'ai', perms: ['scenes', 'swarm'] });
      const y = await t.addFake({ deviceId: 'yyyyyyyyyyyy', name: 'Yankee', swarmId: 's1' });
      x.state.scenes.set('Cozy', {}); y.state.scenes.set('Cozy', {});
      await t.call('play_put', { name: 'S', entries: [{ swarm: 's1', scene: 'Cozy' }] });
      expect(t.registry.list().map((l) => l.swarmId)).toEqual(['s1', 's1']);
      const mark = x.state.requests.length;
      const r = await t.call('play_start', { name: 'S' });
      expect(r.results[0]).toMatchObject({ ok: true, lamp: 'Yankee' });
      expect(x.state.requests.slice(mark).filter((q) => q.method !== 'GET')).toEqual([]);
      expect(x.state.activations).toHaveLength(0);
      expect(y.state.activations).toHaveLength(1);
    });

    it('a swarm nobody is in fails', async () => {
      const t = await harness();
      await trio(t);
      await put(t, [{ swarm: 's9', scene: 'Movie' }]);
      const r = await t.call('play_start', { name: 'P' });
      expect(r.results[0]).toMatchObject({ target: { swarm: 's9' }, ok: false, reason: 'swarm has no known member' });
    });

    it('needs control', async () => {
      const t = await harness();
      const ai = await t.addFake({ deviceId: 'dddddddddddd', name: 'Delta', role: 'ai', perms: ['scenes'] });
      ai.state.scenes.set('Movie', {});
      await put(t, [{ lamp: 'Delta', scene: 'Movie' }]);
      const before = ai.state.requests.length;
      const r = await t.call('play_start', { name: 'P' });
      expect(r.results[0].ok).toBe(false);
      expect(r.results[0].reason).toMatch(/control/);
      expect(ai.state.activations).toHaveLength(0);
      expect(ai.state.requests.slice(before).filter((q) => q.method !== 'GET')).toEqual([]);
    });

    it('writes nothing to a lamp', async () => {
      const t = await harness();
      const { a, b, c } = await trio(t);
      await put(t, [{ lamp: 'Alpha', scene: 'Movie' }, { lamp: 'Beta', scene: 'Movie' }, { lamp: 'Gamma', off: true }]);
      const marks = [a, b, c].map((f) => f.state.requests.length);
      await t.call('play_start', { name: 'P' });
      [a, b, c].forEach((f, i) => {
        for (const q of f.state.requests.slice(marks[i])) {
          if (q.method === 'GET') continue;
          expect(q.method).toBe('POST');
          expect(q.path).toMatch(/^\/api\/(scenes\/[\w-]+\/activate|power)$/);
        }
      });
    });

    it('an unknown Play is refused', async () => {
      const t = await harness();
      await trio(t);
      expect(await t.call('play_start', { name: 'x' })).toMatchObject({ ok: false, reason: 'no Play "x"' });
    });
  });
});
