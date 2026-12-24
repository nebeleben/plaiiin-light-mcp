import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
    expect(ask.summary).toContain('Replace the Play "P" (1 entries) with 2 entries.');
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

  it('makes no lamp request to list', async () => {
    const t = await harness();
    const { a, b } = await fleet(t);
    await t.call('play_put', { name: 'P', entries: [{ lamp: 'Alpha', scene: 'Movie' }] });
    const before = [a, b].map((f) => f.state.requests.length);
    await t.call('plays_list');
    expect([a, b].map((f) => f.state.requests.length)).toEqual(before);
  });
});
