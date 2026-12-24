import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TIMED_UNSUPPORTED } from '../src/lamp/timeline';
import { makeHarness, type Harness } from './harness';

let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });
const harness = async () => (h = await makeHarness());

const SRC = '// @param speed 0..10 = 3 how fast\nfunction shade(x, y, idx, frame, base, params) { emit(255, 0, 0); }';
const GRID = { w: 4, h: 2 };
const reqs = (l: { state: { requests: Array<{ method: string; path: string }> } }, method: string, re: RegExp) =>
  l.state.requests.filter((r) => r.method === method && re.test(r.path)).length;

async function sourceLamp(t: Harness) {
  const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha', grid: GRID });
  a.state.effects.set('blaze', SRC);
  a.state.params.set('blaze', { speed: 7 });
  a.state.images.set('img-001', { ...GRID, label: 'Sunset', data: Buffer.alloc(24, 9) });
  a.state.scenes.set('evening', { script: 'blaze', params: { speed: 7 }, brightness: 90 });
  a.state.scenes.set('pic', { image: 'img-001' });
  return a;
}

describe('scene tools', () => {
  it('lists, reads and captures', async () => {
    const t = await harness();
    const a = await sourceLamp(t);
    a.state.scene = 'evening';
    const l = await t.call('scenes_list', { lamp: 'Alpha' });
    expect(l).toMatchObject({ ok: true, count: 2, active: 'evening' });
    expect(await t.call('scene_get', { lamp: 'Alpha', name: 'evening' })).toMatchObject({ ok: true, scene: { script: 'blaze' } });
    expect(await t.call('scene_get', { lamp: 'Alpha', name: 'nope' })).toMatchObject({ ok: false, reason: expect.stringContaining('no scene nope') });
    expect(await t.call('scene_capture', { lamp: 'Alpha', name: 'snap' })).toMatchObject({ ok: true, name: 'snap' });
    expect(a.state.scenes.has('snap')).toBe(true);
    expect(await t.call('scene_capture', { lamp: 'Alpha', name: 'snap' })).toMatchObject({ needsConfirmation: true });
  });

  it('scene_copy carries script source, tunes and image; other grids get no image', async () => {
    const t = await harness();
    const a = await sourceLamp(t);
    const b = await t.addFake({ deviceId: 'bbbbbbbbbbbb', name: 'Beta', grid: GRID });
    const c = await t.addFake({ deviceId: 'cccccccccccc', name: 'Gamma', grid: { w: 3, h: 3 } });
    const r = await t.call('scene_copy', { from: 'Alpha', name: 'evening', to: ['Beta'] });
    expect(r.results[0]).toMatchObject({ lamp: 'Beta', ok: true });
    expect(b.state.effects.get('blaze')).toBe(SRC);
    expect(b.state.params.get('blaze')).toEqual({ speed: 7 });
    expect(b.state.scenes.get('evening')).toMatchObject({ script: 'blaze', brightness: 90 });

    const p = await t.call('scene_copy', { from: 'Alpha', name: 'pic', to: ['Beta', 'Gamma'] });
    expect(p.results.find((x: any) => x.lamp === 'Beta')).toMatchObject({ ok: true });
    const bs = b.state.scenes.get('pic') as { image: string };
    expect(b.state.images.has(bs.image)).toBe(true);
    expect(b.state.images.get(bs.image)).toMatchObject({ label: 'Sunset' });
    const g = p.results.find((x: any) => x.lamp === 'Gamma');
    expect(g).toMatchObject({ ok: true, warning: expect.stringContaining('needs a 4×2 lamp') });
    expect(c.state.scenes.get('pic')).toEqual({});
    expect(a.state.scenes.get('pic')).toEqual({ image: 'img-001' });
  });

  it('scene_copy asks before overwriting a scene or a different script', async () => {
    const t = await harness();
    await sourceLamp(t);
    const b = await t.addFake({ deviceId: 'bbbbbbbbbbbb', name: 'Beta', grid: GRID });
    b.state.scenes.set('evening', { color: [1, 2, 3] });
    const ask = await t.call('scene_copy', { from: 'Alpha', name: 'evening', to: 'Beta' });
    expect(ask).toMatchObject({ needsConfirmation: true, summary: expect.stringContaining('Beta') });
    expect(b.state.scenes.get('evening')).toEqual({ color: [1, 2, 3] });
    const done = await t.call('scene_copy', { from: 'Alpha', name: 'evening', to: 'Beta', confirm: ask.confirm });
    expect(done.results[0]).toMatchObject({ ok: true });
    expect(b.state.scenes.get('evening')).toMatchObject({ script: 'blaze' });
  });

  it('scene_activate sends one request per swarm', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha', swarmId: 'sw1' });
    const b = await t.addFake({ deviceId: 'bbbbbbbbbbbb', name: 'Beta', swarmId: 'sw1' });
    const c = await t.addFake({ deviceId: 'cccccccccccc', name: 'Gamma' });
    for (const l of [a, b, c]) l.state.scenes.set('calm', { color: [10, 20, 30] });
    const r = await t.call('scene_activate', { lamps: 'all', name: 'calm' });
    expect(r.results).toHaveLength(3);
    const n = [a, b, c].map((l) => reqs(l, 'POST', /\/activate$/));
    expect(n.reduce((x, y) => x + y, 0)).toBe(2);
    expect(n[2]).toBe(1);
    expect(r.results.filter((x: any) => x.viaSwarm)).toHaveLength(1);
    expect(r.results.every((x: any) => x.ok)).toBe(true);
  });

  describe('shared start', () => {
    const NOW = 1_798_000_000_000;
    const pair = async (ntp: [boolean, boolean] = [true, true], extra: Record<string, unknown> = {}) => {
      const t = await harness();
      const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha', ...extra });
      const b = await t.addFake({ deviceId: 'bbbbbbbbbbbb', name: 'Beta', ...extra });
      a.state.ntp = { synced: ntp[0], now: ntp[0] ? NOW : null };
      b.state.ntp = { synced: ntp[1], now: ntp[1] ? NOW : null };
      for (const l of [a, b]) l.state.scenes.set('show', {});
      return { t, a, b };
    };

    it('two lamps get one shared start', async () => {
      const { t, a, b } = await pair();
      const r = await t.call('scene_activate', { lamps: ['Alpha', 'Beta'], name: 'show' });
      const s = a.state.activations[0]!.startAt!;
      expect(s).toBe(b.state.activations[0]!.startAt);
      expect(s).toBeGreaterThanOrEqual(NOW + 1000);
      expect(s).toBeLessThanOrEqual(NOW + 3000);
      expect(r.results.every((x: any) => x.ok && !('clock' in x))).toBe(true);
    });

    it('one lamp starts at once', async () => {
      const { t, a } = await pair();
      await t.call('scene_activate', { lamps: 'Alpha', name: 'show' });
      expect(a.state.activations[0]).toEqual({ name: 'show' });
    });

    it('a lamp without a clock still starts and says so', async () => {
      const { t } = await pair([true, false]);
      const r = await t.call('scene_activate', { lamps: ['Alpha', 'Beta'], name: 'show' });
      const by = (n: string) => r.results.find((x: any) => x.lamp === n);
      expect(by('Alpha')).toMatchObject({ ok: true });
      expect(by('Alpha')).not.toHaveProperty('clock');
      expect(by('Beta')).toMatchObject({ ok: true, clock: false });
    });

    it('nobody has a clock', async () => {
      const { t, a, b } = await pair([false, false]);
      const r = await t.call('scene_activate', { lamps: ['Alpha', 'Beta'], name: 'show' });
      expect(a.state.activations[0]).toEqual({ name: 'show' });
      expect(b.state.activations[0]).toEqual({ name: 'show' });
      expect(r.results.every((x: any) => x.ok && x.clock === false)).toBe(true);
    });

    it('older firmware without clock in its answer says clock: false when several start', async () => {
      const { t } = await pair([true, true], { timedScenes: false });
      const r = await t.call('scene_activate', { lamps: ['Alpha', 'Beta'], name: 'show' });
      expect(r.results.every((x: any) => x.ok && x.clock === false)).toBe(true);
    });

    it('two synced lamps share the start, an unsynced third says clock: false', async () => {
      const { t, a, b } = await pair();
      const c = await t.addFake({ deviceId: 'cccccccccccc', name: 'Gamma' });
      c.state.scenes.set('show', {});
      const r = await t.call('scene_activate', { lamps: ['Alpha', 'Beta', 'Gamma'], name: 'show' });
      const by = (n: string) => r.results.find((x: any) => x.lamp === n);
      expect(typeof a.state.activations[0]!.startAt).toBe('number');
      expect(b.state.activations[0]!.startAt).toBe(a.state.activations[0]!.startAt);
      expect(by('Alpha')).not.toHaveProperty('clock');
      expect(by('Beta')).not.toHaveProperty('clock');
      expect(by('Gamma')).toMatchObject({ ok: true, clock: false });
    });

    it('one swarm and one lone lamp: two requests, one shared start', async () => {
      const { t, a, b } = await pair([true, true], { swarmId: 's1' });
      const c = await t.addFake({ deviceId: 'cccccccccccc', name: 'Gamma' });
      c.state.ntp = { synced: true, now: NOW };
      c.state.scenes.set('show', {});
      const r = await t.call('scene_activate', { lamps: ['Alpha', 'Beta', 'Gamma'], name: 'show' });
      const swarm = [...a.state.activations, ...b.state.activations];
      expect(swarm).toHaveLength(1);
      expect(c.state.activations).toHaveLength(1);
      expect(typeof c.state.activations[0]!.startAt).toBe('number');
      expect(swarm[0]!.startAt).toBe(c.state.activations[0]!.startAt);
      expect(r.results.every((x: any) => x.ok && !('clock' in x))).toBe(true);
    });

    it('on switches the lamps on', async () => {
      const { t, a, b } = await pair();
      a.state.on = false; b.state.on = false;
      await t.call('scene_activate', { lamps: ['Alpha', 'Beta'], name: 'show' });
      expect([a.state.on, b.state.on]).toEqual([false, false]);
      await t.call('scene_activate', { lamps: ['Alpha', 'Beta'], name: 'show', on: true });
      expect([a.state.on, b.state.on]).toEqual([true, true]);
      expect(a.state.activations[1]).toMatchObject({ on: true });
      expect(b.state.activations[1]).toMatchObject({ on: true });
    });

    it('one swarm is one request', async () => {
      const { t, a, b } = await pair([true, true], { swarmId: 's1' });
      const r = await t.call('scene_activate', { lamps: ['Alpha', 'Beta'], name: 'show' });
      expect(a.state.activations.length + b.state.activations.length).toBe(1);
      expect([...a.state.activations, ...b.state.activations][0]).toEqual({ name: 'show' });
      expect(r.results.filter((x: any) => x.viaSwarm)).toHaveLength(1);
    });

    it('results say whether a run is timed', async () => {
      const { t, a } = await pair();
      a.state.scenes.set('show', { cues: [{ at: 5, color: [1, 2, 3] }] });
      const r = await t.call('scene_activate', { lamps: 'Alpha', name: 'show' });
      expect(r.results[0]).toMatchObject({ ok: true, timed: true });
    });
  });

  it('scene_put: validates, asks before overwriting, binds the document', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    const fresh = await t.call('scene_put', { lamps: 'Alpha', name: 'mood', doc: { color: [255, 140, 40] } });
    expect(fresh.results[0]).toMatchObject({ ok: true });
    expect(a.state.scenes.get('mood')).toEqual({ color: [255, 140, 40] });
    const ask = await t.call('scene_put', { lamps: 'Alpha', name: 'mood', doc: { color: [1, 1, 1] } });
    expect(ask).toMatchObject({ needsConfirmation: true });
    const swapped = await t.call('scene_put', { lamps: 'Alpha', name: 'mood', doc: { color: [9, 9, 9] }, confirm: ask.confirm });
    expect(swapped.needsConfirmation).toBe(true);
    expect(swapped.refused).toBeTruthy();
    expect(a.state.scenes.get('mood')).toEqual({ color: [255, 140, 40] });
    const ok = await t.call('scene_put', { lamps: 'Alpha', name: 'mood', doc: { color: [1, 1, 1] }, confirm: ask.confirm });
    expect(ok.results[0]).toMatchObject({ ok: true });
    expect(a.state.scenes.get('mood')).toEqual({ color: [1, 1, 1] });
    // identical document: nothing to lose, no question
    expect((await t.call('scene_put', { lamps: 'Alpha', name: 'mood', doc: { color: [1, 1, 1] } })).results[0].ok).toBe(true);
    // validation
    const bad = await t.client.callTool({ name: 'scene_put', arguments: { lamps: 'Alpha', name: 'bad name', doc: {} } });
    expect(bad.isError).toBe(true);
    const bad2 = await t.client.callTool({ name: 'scene_put', arguments: { lamps: 'Alpha', name: 'x', doc: { colour: 1 } } });
    expect(bad2.isError).toBe(true);
  });

  it('an AI key with only control can activate but not write scenes', async () => {
    const t = await harness();
    const ai = await t.addFake({ deviceId: 'ai0000000001', name: 'Desk', role: 'ai', perms: ['control'] });
    ai.state.scenes.set('calm', { brightness: 50 });
    expect((await t.call('scene_activate', { lamps: 'Desk', name: 'calm' })).results[0]).toMatchObject({ ok: true });
    const put = await t.call('scene_put', { lamps: 'Desk', name: 'new', doc: { brightness: 5 } });
    expect(put.results[0]).toMatchObject({ ok: false, reason: expect.stringContaining('needs scenes') });
    expect(ai.state.scenes.has('new')).toBe(false);
  });

  it('scene_delete binds the resolved lamps and the name', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    const b = await t.addFake({ deviceId: 'bbbbbbbbbbbb', name: 'Beta' });
    for (const l of [a, b]) { l.state.scenes.set('rain', { brightness: 1 }); l.state.scenes.set('fire', { brightness: 2 }); }
    const ask = await t.call('scene_delete', { lamps: 'all', name: 'rain' });
    expect(ask).toMatchObject({ needsConfirmation: true, summary: expect.stringContaining('Alpha') });
    const wrong = await t.call('scene_delete', { lamps: 'all', name: 'fire', confirm: ask.confirm });
    expect(wrong.needsConfirmation).toBe(true);
    expect(a.state.scenes.has('fire')).toBe(true);
    const ask2 = await t.call('scene_delete', { lamps: 'all', name: 'rain' });
    const done = await t.call('scene_delete', { lamps: 'all', name: 'rain', confirm: ask2.confirm });
    expect(done.results.map((x: any) => x.ok)).toEqual([true, true]);
    expect(a.state.scenes.has('rain')).toBe(false);
    expect(b.state.scenes.has('fire')).toBe(true);
  });

  it('library_save_scene / library_push_scene round trip', async () => {
    const t = await harness();
    await sourceLamp(t);
    const b = await t.addFake({ deviceId: 'bbbbbbbbbbbb', name: 'Beta', grid: GRID });
    expect(await t.call('library_save_scene', { lamp: 'Alpha', name: 'evening' })).toMatchObject({ ok: true, script: 'blaze', scriptSource: true, replaced: false });
    expect(await t.call('library_save_scene', { lamp: 'Alpha', name: 'pic' })).toMatchObject({ ok: true, image: true });
    expect((await t.call('library_list', { kind: 'scenes' })).names).toEqual(['evening', 'pic']);
    // unchanged re-save: no question
    expect(await t.call('library_save_scene', { lamp: 'Alpha', name: 'evening' })).toMatchObject({ ok: true, replaced: false });
    const r = await t.call('library_push_scene', { name: 'pic', lamps: ['Beta'] });
    expect(r.results[0]).toMatchObject({ ok: true });
    const id = (b.state.scenes.get('pic') as { image: string }).image;
    expect(b.state.images.get(id)).toMatchObject({ label: 'Sunset' });
    await t.call('library_push_scene', { name: 'evening', lamps: 'Beta' });
    expect(b.state.effects.get('blaze')).toBe(SRC);
    // changed scene on the lamp: replacing the library entry asks
    const edit = { lamps: 'Alpha', name: 'evening', doc: { script: 'blaze', brightness: 10 } };
    await t.call('scene_put', { ...edit, confirm: (await t.call('scene_put', edit)).confirm });
    expect(await t.call('library_save_scene', { lamp: 'Alpha', name: 'evening' })).toMatchObject({ needsConfirmation: true });
  });

  it('scene_put asks when only nested params differ', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    a.state.scenes.set('s', { script: 'b', params: { speed: 1 } });
    const ask = await t.call('scene_put', { lamps: 'Alpha', name: 's', doc: { script: 'b', params: { speed: 9 } } });
    expect(ask.needsConfirmation).toBe(true);
    expect(a.state.scenes.get('s')).toEqual({ script: 'b', params: { speed: 1 } });
  });

  it('re-running an identical scene_copy does not ask again', async () => {
    const t = await harness();
    await sourceLamp(t);
    const b = await t.addFake({ deviceId: 'bbbbbbbbbbbb', name: 'Beta', grid: GRID });
    for (const name of ['evening', 'pic']) {
      const first = await t.call('scene_copy', { from: 'Alpha', name, to: 'Beta' });
      expect(first.results[0].ok).toBe(true);
      const again = await t.call('scene_copy', { from: 'Alpha', name, to: 'Beta' });
      expect(again.needsConfirmation).toBeUndefined();
      expect(again.results[0].ok).toBe(true);
    }
    expect(b.state.images.size).toBe(1);
  });

  it('scene_delete confirms only lamps that have the scene and reports the rest as skipped', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    const b = await t.addFake({ deviceId: 'bbbbbbbbbbbb', name: 'Beta' });
    const u = await t.addFake({ deviceId: 'uuuuuuuuuuuu', name: 'User', role: 'user' });
    a.state.scenes.set('rain', {}); u.state.scenes.set('rain', {});
    const ask = await t.call('scene_delete', { lamps: 'all', name: 'rain' });
    expect(ask.needsConfirmation).toBe(true);
    expect(ask.summary).toContain('Alpha');
    expect(ask.summary).not.toContain('Beta');
    expect(ask.summary).not.toContain('User');
    expect(ask.skipped.map((x: any) => x.lamp).sort()).toEqual(['Beta', 'User']);
    const done = await t.call('scene_delete', { lamps: 'all', name: 'rain', confirm: ask.confirm });
    expect(done.results.filter((x: any) => x.ok).map((x: any) => x.lamp)).toEqual(['Alpha']);
    expect(done.results.filter((x: any) => x.skipped)).toHaveLength(2);
    expect(a.state.scenes.has('rain')).toBe(false);
    expect(u.state.scenes.has('rain')).toBe(true);
    // nothing to delete anywhere: no confirmation
    const none = await t.call('scene_delete', { lamps: 'all', name: 'rain' });
    expect(none.needsConfirmation).toBeUndefined();
    expect(none.results.every((x: any) => x.skipped)).toBe(true);
    void b;
  });
});

describe('timed scenes', () => {
  const TIMED = { color: [255, 80, 0], brightness: 120, loop: 60, fade: 2,
    cues: [{ at: 10, fade: 3, color: [0, 120, 255] }, { at: 30, script: 'blaze', params: { speed: 2 } }] };
  const bodies = (a: { state: { override?: unknown } }, out: string[]) => {
    (a.state as any).override = (req: any, _res: any, path: string, body: Buffer) => {
      if (req.method === 'PUT' && /^\/api\/scenes\//.test(path)) out.push(body.toString());
      return false;
    };
  };

  it('writes and reads a timed scene whole', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    a.state.effects.set('blaze', SRC);
    expect((await t.call('scene_put', { lamps: 'Alpha', name: 'show', doc: TIMED })).results[0]).toMatchObject({ ok: true });
    expect((await t.call('scene_get', { lamp: 'Alpha', name: 'show' })).scene).toEqual(TIMED);
    expect(await t.call('scenes_list', { lamp: 'Alpha' })).toMatchObject({ timedScenes: true });
  });

  it('a plain document over a timed scene removes the timeline and says so', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    a.state.scenes.set('show', structuredClone(TIMED));
    const ask = await t.call('scene_put', { lamps: 'Alpha', name: 'show', doc: { color: [1, 2, 3] } });
    expect(ask).toMatchObject({ needsConfirmation: true, summary: expect.stringContaining('removes its timeline (2 cues)') });
    await t.call('scene_put', { lamps: 'Alpha', name: 'show', doc: { color: [1, 2, 3] }, confirm: ask.confirm });
    expect(a.state.scenes.get('show')).toEqual({ color: [1, 2, 3] });
  });

  it('a new timeline over an old one is announced', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    a.state.scenes.set('show', structuredClone(TIMED));
    const doc = { ...TIMED, cues: [{ at: 5, color: [1, 1, 1] }] };
    const ask = await t.call('scene_put', { lamps: 'Alpha', name: 'show', doc });
    expect(ask).toMatchObject({ needsConfirmation: true, summary: expect.stringContaining('Alpha (replaces its timeline)') });
    await t.call('scene_put', { lamps: 'Alpha', name: 'show', doc, confirm: ask.confirm });
    expect(a.state.scenes.get('show')).toEqual(doc);
  });

  it('leaves a lamp that cannot play timed scenes alone', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    const old = await t.addFake({ deviceId: 'bbbbbbbbbbbb', name: 'Old', timedScenes: false });
    const r = await t.call('scene_put', { lamps: ['Alpha', 'Old'], name: 'show', doc: { loop: 10, cues: [{ at: 1, color: [1, 2, 3] }] } });
    expect(r.results.find((x: any) => x.lamp === 'Alpha')).toMatchObject({ ok: true });
    expect(r.results.find((x: any) => x.lamp === 'Old')).toMatchObject({ ok: false, reason: 'this lamp cannot play timed scenes with its current firmware' });
    expect(a.state.scenes.has('show')).toBe(true);
    expect(old.state.scenes.has('show')).toBe(false);
    expect(reqs(old, 'PUT', /scenes/)).toBe(0);
    expect(await t.call('scenes_list', { lamp: 'Old' })).toMatchObject({ timedScenes: false });
  });

  it('a timeline the confirmation step did not see is kept', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    a.state.scenes.set('show', structuredClone(TIMED));
    let failed = false;
    (a.state as any).override = (req: any, res: any, path: string) => {
      if (failed || req.method !== 'GET' || path !== '/api/scenes/show') return false;
      failed = true;
      res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('busy');
      return true;
    };
    const r = await t.call('scene_put', { lamps: 'Alpha', name: 'show', doc: { color: [1, 2, 3] } });
    expect(r.needsConfirmation).toBeUndefined();
    expect(r.results[0]).toMatchObject({ ok: false, reason: 'its scene has a timeline: run again to confirm' });
    expect(a.state.scenes.get('show')).toEqual(TIMED);
    expect(reqs(a, 'PUT', /scenes/)).toBe(0);
  });

  it('the confirmed write uses what the confirmation step read', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    a.state.scenes.set('show', structuredClone(TIMED));
    const ask = await t.call('scene_put', { lamps: 'Alpha', name: 'show', doc: { color: [1, 2, 3] } });
    const before = reqs(a, 'GET', /^\/api\/scenes\/show$/);
    await t.call('scene_put', { lamps: 'Alpha', name: 'show', doc: { color: [1, 2, 3] }, confirm: ask.confirm });
    expect(reqs(a, 'GET', /^\/api\/scenes\/show$/) - before).toBe(1);
    expect(a.state.scenes.get('show')).toEqual({ color: [1, 2, 3] });
  });

  it('a timeline saved after the summary was shown is not removed by that confirmation', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    a.state.scenes.set('show', { color: [9, 9, 9] });
    const doc = { color: [1, 2, 3] };
    const ask = await t.call('scene_put', { lamps: 'Alpha', name: 'show', doc });
    expect(ask.summary).toBe('Overwrite scene "show" on Alpha.');
    // another client saves a timed scene of that name before the user agrees
    a.state.scenes.set('show', structuredClone(TIMED));
    const again = await t.call('scene_put', { lamps: 'Alpha', name: 'show', doc, confirm: ask.confirm });
    expect(again).toMatchObject({ needsConfirmation: true, refused: expect.any(String) });
    expect(again.summary).toContain('removes its timeline (2 cues)');
    expect(a.state.scenes.get('show')).toEqual(TIMED);
    expect(reqs(a, 'PUT', /scenes/)).toBe(0);
    // the new summary names it; agreeing to that one removes it
    const done = await t.call('scene_put', { lamps: 'Alpha', name: 'show', doc, confirm: again.confirm });
    expect(done.results[0]).toMatchObject({ ok: true });
    expect(a.state.scenes.get('show')).toEqual(doc);
  });

  it('scenes_list leaves timedScenes out when the lamp cannot be asked', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    a.state.scenes.set('show', {});
    (a.state as any).override = (req: any, res: any, path: string) => {
      if (req.method !== 'GET' || path !== '/api') return false;
      res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('busy');
      return true;
    };
    const l = await t.call('scenes_list', { lamp: 'Alpha' });
    expect(l).toMatchObject({ ok: true, count: 1 });
    expect(l).not.toHaveProperty('timedScenes');
  });

  it('scene_capture onto a timed scene fails before any confirmation', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    a.state.scenes.set('show', structuredClone(TIMED));
    const r = await t.call('scene_capture', { lamp: 'Alpha', name: 'show' });
    expect(r).toMatchObject({ lamp: 'Alpha', ok: false, reason: 'scene has a timeline: capture to a new name' });
    expect(r.needsConfirmation).toBeUndefined();
    expect(reqs(a, 'POST', /capture$/)).toBe(0);
    expect(a.state.scenes.get('show')).toEqual(TIMED);
  });

  it("passes the lamp's own refusal on", async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    const r = await t.call('scene_put', { lamps: 'Alpha', name: 'show', doc: { cues: [{ at: 20 }, { at: 10 }] } });
    expect(r.results[0]).toMatchObject({ ok: false, reason: expect.stringContaining('cue times must rise') });
    expect(a.state.scenes.has('show')).toBe(false);
  });

  it('refuses shapes the lamp would refuse', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    const many = Array.from({ length: 17 }, (_, i) => ({ at: i + 1 }));
    for (const doc of [{ cues: many }, { cues: [{ at: 0 }] }, { loop: 0 }, { fade: 3601 }, { cues: [{ at: 1, bogus: 1 }] }]) {
      const r = await t.client.callTool({ name: 'scene_put', arguments: { lamps: 'Alpha', name: 'x', doc } });
      expect(r.isError, JSON.stringify(doc)).toBe(true);
    }
    expect(reqs(a, 'PUT', /scenes/)).toBe(0);
  });

  it('a plain scene over a plain scene sends no cues field', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha' });
    a.state.scenes.set('mood', { color: [1, 1, 1] });
    const sent: string[] = [];
    bodies(a, sent);
    const ask = await t.call('scene_put', { lamps: 'Alpha', name: 'mood', doc: { color: [2, 2, 2] } });
    await t.call('scene_put', { lamps: 'Alpha', name: 'mood', doc: { color: [2, 2, 2] }, confirm: ask.confirm });
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!)).toEqual({ color: [2, 2, 2] });
  });
});

describe('copying timed scenes', () => {
  const CALM = '// @param speed 0..10 = 3 how fast\nfunction shade(x, y, idx, frame, base, params) { emit(0, 0, 255); }';
  const SHOW = { script: 'blaze', image: 'img-001', on: true, brightness: 90, loop: 60,
    cues: [{ at: 10, fade: 2, script: 'calm' }, { at: 20, image: 'img-002', on: false }] };

  async function timedSource(t: Harness) {
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha', grid: GRID });
    a.state.effects.set('blaze', SRC);
    a.state.effects.set('calm', CALM);
    a.state.params.set('calm', { speed: 1 });
    a.state.images.set('img-001', { ...GRID, label: 'Sunset', data: Buffer.alloc(24, 9) });
    a.state.images.set('img-002', { ...GRID, label: 'Moon', data: Buffer.alloc(24, 5) });
    a.state.scenes.set('show', structuredClone(SHOW));
    return a;
  }
  /** A target that already holds an unrelated image, so copied images get other ids than on the source. */
  async function target(t: Harness, deviceId: string, name: string, opts: { timedScenes?: boolean } = {}) {
    const l = await t.addFake({ deviceId, name, grid: GRID, ...opts });
    l.state.images.set('img-001', { ...GRID, label: 'Other', data: Buffer.alloc(24, 1) });
    return l;
  }
  const idOf = (l: { state: { images: Map<string, { label?: string }> } }, label: string) =>
    [...l.state.images].find(([, i]) => i.label === label)?.[0];
  /** SHOW as it should land on `l`: its images under the target's ids, the scene-level `on` dropped. */
  const landed = (l: Parameters<typeof idOf>[0]) => {
    const { on: _on, ...rest } = structuredClone(SHOW);
    return { ...rest, image: idOf(l, 'Sunset'), cues: [rest.cues[0], { ...rest.cues[1], image: idOf(l, 'Moon') }] };
  };

  it('scene_copy moves a timed scene with its cue script and cue image', async () => {
    const t = await harness();
    await timedSource(t);
    const b = await target(t, 'bbbbbbbbbbbb', 'Beta');
    const r = await t.call('scene_copy', { from: 'Alpha', name: 'show', to: 'Beta' });
    expect(r.results[0]).toMatchObject({ lamp: 'Beta', ok: true });
    expect(r.results[0].warning).toBeUndefined();
    expect(b.state.effects.get('blaze')).toBe(SRC);
    expect(b.state.effects.get('calm')).toBe(CALM);
    expect(b.state.params.get('calm')).toEqual({ speed: 1 });
    expect(b.state.images.get(idOf(b, 'Sunset')!)).toMatchObject({ data: Buffer.alloc(24, 9) });
    expect(b.state.images.get(idOf(b, 'Moon')!)).toMatchObject({ data: Buffer.alloc(24, 5) });
    expect(idOf(b, 'Sunset')).not.toBe('img-001');
    expect(b.state.scenes.get('show')).toEqual(landed(b));
  });

  it('copying the same timed scene twice asks nothing the second time', async () => {
    const t = await harness();
    await timedSource(t);
    const b = await target(t, 'bbbbbbbbbbbb', 'Beta');
    expect((await t.call('scene_copy', { from: 'Alpha', name: 'show', to: 'Beta' })).results[0].ok).toBe(true);
    const again = await t.call('scene_copy', { from: 'Alpha', name: 'show', to: 'Beta' });
    expect(again.needsConfirmation).toBeUndefined();
    expect(again.results[0]).toMatchObject({ ok: true });
    expect(b.state.images.size).toBe(3);
  });

  it('a copy over a timed scene names the timeline', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha', grid: GRID });
    a.state.scenes.set('show', { color: [1, 2, 3] });
    const b = await target(t, 'bbbbbbbbbbbb', 'Beta');
    b.state.scenes.set('show', { color: [9, 9, 9], loop: 30, cues: [{ at: 5, color: [0, 0, 9] }] });
    const ask = await t.call('scene_copy', { from: 'Alpha', name: 'show', to: 'Beta' });
    expect(ask).toMatchObject({ needsConfirmation: true, summary: expect.stringContaining('removes its timeline') });
    const done = await t.call('scene_copy', { from: 'Alpha', name: 'show', to: 'Beta', confirm: ask.confirm });
    expect(done.results[0]).toMatchObject({ ok: true });
    expect(b.state.scenes.get('show')).toEqual({ color: [1, 2, 3] });
  });

  it('a copy keeps a timeline the confirmation step did not see', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha', grid: GRID });
    a.state.scenes.set('show', { color: [1, 2, 3] });
    const b = await target(t, 'bbbbbbbbbbbb', 'Beta');
    const stored = { color: [9, 9, 9], loop: 30, cues: [{ at: 5, color: [0, 0, 9] }] };
    b.state.scenes.set('show', structuredClone(stored));
    let failed = false;
    (b.state as any).override = (req: any, res: any, path: string) => {
      if (failed || req.method !== 'GET' || path !== '/api/scenes/show') return false;
      failed = true;
      res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('busy');
      return true;
    };
    const r = await t.call('scene_copy', { from: 'Alpha', name: 'show', to: 'Beta' });
    expect(r.needsConfirmation).toBeUndefined();
    expect(r.results[0]).toMatchObject({ ok: false, reason: 'its scene has a timeline: run again to confirm' });
    expect(b.state.scenes.get('show')).toEqual(stored);
    expect(reqs(b, 'PUT', /scenes/)).toBe(0);
  });

  it('a copy does not remove a timeline saved after its summary was shown', async () => {
    const t = await harness();
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha', grid: GRID });
    a.state.scenes.set('show', { color: [1, 2, 3] });
    const b = await target(t, 'bbbbbbbbbbbb', 'Beta');
    b.state.scenes.set('show', { color: [9, 9, 9] });
    const ask = await t.call('scene_copy', { from: 'Alpha', name: 'show', to: 'Beta' });
    expect(ask.needsConfirmation).toBe(true);
    expect(ask.summary).not.toContain('timeline');
    const stored = { color: [9, 9, 9], loop: 30, cues: [{ at: 5, color: [0, 0, 9] }] };
    b.state.scenes.set('show', structuredClone(stored));
    const again = await t.call('scene_copy', { from: 'Alpha', name: 'show', to: 'Beta', confirm: ask.confirm });
    expect(again).toMatchObject({ needsConfirmation: true, refused: expect.any(String) });
    expect(again.summary).toContain('removes its timeline (1 cue)');
    expect(b.state.scenes.get('show')).toEqual(stored);
    expect(reqs(b, 'PUT', /scenes/)).toBe(0);
  });

  it('a lamp that will refuse a timed scene is not named as an overwrite', async () => {
    const t = await harness();
    await timedSource(t);
    const old = await target(t, 'cccccccccccc', 'Old', { timedScenes: false });
    old.state.scenes.set('show', { color: [1, 1, 1] });
    const r = await t.call('scene_copy', { from: 'Alpha', name: 'show', to: 'Old' });
    expect(r.needsConfirmation).toBeUndefined();
    expect(r.results[0]).toMatchObject({ ok: false, reason: TIMED_UNSUPPORTED });
    expect(old.state.scenes.get('show')).toEqual({ color: [1, 1, 1] });
  });

  it('a different cue-only script on the target is named in the confirmation', async () => {
    const t = await harness();
    await timedSource(t);
    const b = await target(t, 'bbbbbbbbbbbb', 'Beta');
    b.state.effects.set('calm', '// other\nfunction shade() {}');
    const ask = await t.call('scene_copy', { from: 'Alpha', name: 'show', to: 'Beta' });
    expect(ask).toMatchObject({ needsConfirmation: true, summary: expect.stringContaining('script "calm" on Beta') });
    expect(ask.summary).not.toContain('script "blaze"');
    expect(b.state.effects.get('calm')).toBe('// other\nfunction shade() {}');
  });

  it('a repeat copy with a cue image for another grid asks nothing', async () => {
    const t = await harness();
    await timedSource(t);
    const g = await t.addFake({ deviceId: 'gggggggggggg', name: 'Grid3', grid: { w: 3, h: 3 } });
    const first = await t.call('scene_copy', { from: 'Alpha', name: 'show', to: 'Grid3' });
    expect(first.results[0]).toMatchObject({ ok: true, warning: expect.stringContaining('cue at 20 s: image not copied') });
    const again = await t.call('scene_copy', { from: 'Alpha', name: 'show', to: 'Grid3' });
    expect(again.needsConfirmation).toBeUndefined();
    expect(again.results[0]).toMatchObject({ ok: true });
    expect(g.state.images.size).toBe(0);
  });

  it('a timed scene is not copied to a lamp that cannot play it', async () => {
    const t = await harness();
    await timedSource(t);
    const b = await target(t, 'bbbbbbbbbbbb', 'Beta');
    const old = await target(t, 'cccccccccccc', 'Old', { timedScenes: false });
    const r = await t.call('scene_copy', { from: 'Alpha', name: 'show', to: ['Beta', 'Old'] });
    expect(r.results.find((x: any) => x.lamp === 'Old')).toMatchObject({ ok: false, reason: TIMED_UNSUPPORTED });
    expect(r.results.find((x: any) => x.lamp === 'Beta')).toMatchObject({ ok: true });
    expect(b.state.scenes.get('show')).toEqual(landed(b));
    expect(old.state.scenes.has('show')).toBe(false);
    expect(reqs(old, 'PUT', /./)).toBe(0);
  });

  it('the library keeps a timed scene whole', async () => {
    const t = await harness();
    await timedSource(t);
    const b = await target(t, 'bbbbbbbbbbbb', 'Beta');
    const g = await target(t, 'cccccccccccc', 'Gamma');
    const saved = await t.call('library_save_scene', { lamp: 'Alpha', name: 'show' });
    expect(saved).toMatchObject({ ok: true, script: 'blaze', scriptSource: true, image: true, scripts: ['blaze', 'calm'], images: 2 });
    const file = JSON.parse(readFileSync(join(t.dir, 'library', 'scenes', 'show.json'), 'utf8'));
    expect(file.script).toMatchObject({ name: 'blaze', source: SRC });
    expect(file.image).toMatchObject({ w: 4, h: 2, label: 'Sunset' });
    expect(file.scripts).toEqual([{ name: 'calm', source: CALM, params: { speed: 1 } }]);
    expect(Object.keys(file.images)).toEqual(['img-002']);
    expect(file.images['img-002']).toMatchObject({ w: 4, h: 2, label: 'Moon', pixels: Buffer.alloc(24, 5).toString('base64') });

    expect((await t.call('library_push_scene', { name: 'show', lamps: 'Beta' })).results[0]).toMatchObject({ ok: true });
    expect((await t.call('scene_copy', { from: 'Alpha', name: 'show', to: 'Gamma' })).results[0]).toMatchObject({ ok: true });
    expect(b.state.scenes.get('show')).toEqual(landed(b));
    expect(b.state.scenes.get('show')).toEqual(g.state.scenes.get('show'));
    expect([...b.state.effects]).toEqual([...g.state.effects]);
    expect([...b.state.params]).toEqual([...g.state.params]);
    expect([...b.state.images]).toEqual([...g.state.images]);
  });

  it('old library files still load', async () => {
    const t = await harness();
    const b = await t.addFake({ deviceId: 'bbbbbbbbbbbb', name: 'Beta', grid: GRID });
    mkdirSync(join(t.dir, 'library', 'scenes'), { recursive: true });
    writeFileSync(join(t.dir, 'library', 'scenes', 'old.json'), JSON.stringify({ scene: { script: 'blaze' }, script: { name: 'blaze', source: SRC } }));
    expect((await t.call('library_push_scene', { name: 'old', lamps: 'Beta' })).results[0]).toMatchObject({ ok: true });
    expect(b.state.effects.get('blaze')).toBe(SRC);
    expect(b.state.scenes.get('old')).toEqual({ script: 'blaze' });
  });
});
