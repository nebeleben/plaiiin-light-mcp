import { afterEach, describe, expect, it } from 'vitest';
import { LampClient } from '../src/lamp/client';
import { lampClock, sharedStart, startScene } from '../src/lamp/start';
import { startFakeLamp, type FakeLamp } from './fakeLamp';

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const f of cleanup.splice(0)) await f(); });

async function setup(opts: Partial<Parameters<typeof startFakeLamp>[0]> = {}) {
  const lamp: FakeLamp = await startFakeLamp({ deviceId: 'aabbccddeeff', name: 'Test', ...opts });
  const client = new LampClient({ host: '127.0.0.1', port: lamp.port, token: lamp.token });
  cleanup.push(() => client.destroy(), () => lamp.close());
  return { lamp, client };
}

const never = () => new Promise<number | null>(() => {});

describe('sharedStart', () => {
  it('adds the time passed and the lead to the first clock', async () => {
    let t = 0;
    const r = await sharedStart([async () => { t = 40; return 1_000_000; }, never], { elapsedMs: () => t, leadMs: 1000 });
    expect(r).toBe(1_001_000);
  });

  it('counts the time between the answer and the read', async () => {
    let t = 0;
    const r = await sharedStart([async () => { t = 10; return 1_000_000; }], { elapsedMs: () => { t += 5; return t; }, leadMs: 1000 });
    // arrived at t=15 (first read), result read at t=20 → +5
    expect(r).toBe(1_001_005);
  });

  it('skips lamps without a clock and failing lamps', async () => {
    const r = await sharedStart([async () => null, async () => { throw new Error('down'); }, async () => 5000], { leadMs: 1000 });
    expect(r).toBe(6000);
  });

  it('gives up when nobody has a clock', async () => {
    const t0 = performance.now();
    expect(await sharedStart([async () => null, async () => null], { timeoutMs: 5000 })).toBeUndefined();
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('gives up after the timeout', async () => {
    expect(await sharedStart([never], { timeoutMs: 20 })).toBeUndefined();
  });

  it('gives up with no probes at all', async () => {
    expect(await sharedStart([])).toBeUndefined();
  });
});

describe('lampClock', () => {
  it('reads now from a synced lamp', async () => {
    const { lamp, client } = await setup();
    lamp.state.ntp = { synced: true, now: 1_798_000_000_000 };
    expect(await lampClock(client)).toBe(1_798_000_000_000);
  });

  it('is null without sync or without a time', async () => {
    const { lamp, client } = await setup();
    expect(await lampClock(client)).toBeNull();
    lamp.state.ntp = { synced: true, now: 0 };
    expect(await lampClock(client)).toBeNull();
  });
});

describe('startScene', () => {
  it('sends no body without options', async () => {
    const { lamp, client } = await setup();
    lamp.state.scenes.set('show', {});
    expect(await startScene(client, 'show', {})).toEqual({ timed: false, clock: false, power: 'kept' });
    expect(lamp.state.activations).toEqual([{ name: 'show' }]);
  });

  it('sends startAt and on', async () => {
    const { lamp, client } = await setup();
    lamp.state.scenes.set('show', {});
    expect(await startScene(client, 'show', { startAt: 7, on: true })).toMatchObject({ power: 'on' });
    expect(lamp.state.activations).toEqual([{ name: 'show', startAt: 7, on: true }]);
  });

  it('does not send on: false', async () => {
    const { lamp, client } = await setup();
    lamp.state.scenes.set('show', {});
    await startScene(client, 'show', { on: false });
    expect(lamp.state.activations).toEqual([{ name: 'show' }]);
  });

  it('switches an older lamp on through /api/power', async () => {
    const { lamp, client } = await setup({ timedScenes: false });
    lamp.state.scenes.set('show', {});
    lamp.state.on = false;
    expect(await startScene(client, 'show', { on: true })).toEqual({});
    expect(lamp.state.on).toBe(true);
    expect(lamp.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/power')).toHaveLength(1);
  });

  it('does not touch power on an older lamp without on', async () => {
    const { lamp, client } = await setup({ timedScenes: false });
    lamp.state.scenes.set('show', {});
    await startScene(client, 'show', {});
    expect(lamp.state.requests.some((r) => r.path === '/api/power')).toBe(false);
  });
});
