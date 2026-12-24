import { afterEach, describe, expect, it } from 'vitest';
import { LampHttpError } from '../src/lamp/errors';
import { errorText } from '../src/tools/context';
import { makeHarness, type Harness } from './harness';

let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

const STORAGE = "The lamp's storage is full. Delete an effect, scene or image on it, then try again.";
const SCENES = 'The lamp holds as many scenes as it can. Delete a scene on it, then try again.';

describe('a save the lamp has no room for', () => {
  it('names the cause instead of the raw 507', () => {
    expect(errorText(new LampHttpError(507, '{"error":"storage full: delete an effect, scene or image first","code":507}'))).toBe(STORAGE);
    expect(errorText(new LampHttpError(507, 'storage full: delete an effect, scene or image first'))).toBe(STORAGE);
    expect(errorText(new LampHttpError(507, '{"error":"scene limit reached","code":507}'))).toBe(SCENES);
    expect(errorText(new LampHttpError(409, 'image store full'))).toBe('image store full');
  });

  it('scene_copy to a lamp with its most scenes says so', async () => {
    const t = (h = await makeHarness());
    const a = await t.addFake({ deviceId: 'aaaaaaaaaaaa', name: 'Alpha', grid: { w: 4, h: 2 } });
    a.state.scenes.set('evening', { brightness: 90 });
    const b = await t.addFake({ deviceId: 'bbbbbbbbbbbb', name: 'Beta', grid: { w: 4, h: 2 } });
    for (let i = 0; i < 32; i++) b.state.scenes.set(`s${i}`, { brightness: i });
    const r = await t.call('scene_copy', { from: 'Alpha', name: 'evening', to: ['Beta'] });
    expect(r.results[0]).toMatchObject({ lamp: 'Beta', ok: false, reason: SCENES });
  });
});
