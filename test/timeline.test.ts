import { describe, expect, it } from 'vitest';
import { hasTimeline, looks, mentionsTimeline, timelineNote } from '../src/lamp/timeline';

describe('timeline helpers', () => {
  it('hasTimeline: cues, loop or fade', () => {
    expect(hasTimeline({})).toBe(false);
    expect(hasTimeline({ cues: [] })).toBe(false);
    expect(hasTimeline({ cues: [{ at: 1 }] })).toBe(true);
    expect(hasTimeline({ loop: 5 })).toBe(true);
    expect(hasTimeline({ fade: 1 })).toBe(true);
  });

  it('mentionsTimeline: any of the keys, also an empty cues', () => {
    expect(mentionsTimeline({ cues: [] })).toBe(true);
    expect(mentionsTimeline({ loop: 5 })).toBe(true);
    expect(mentionsTimeline({ color: [1, 2, 3] })).toBe(false);
  });

  it('timelineNote says what a write loses', () => {
    const two = { cues: [{ at: 1 }, { at: 2 }] };
    expect(timelineNote(two, { color: [1, 2, 3] })).toBe('removes its timeline (2 cues)');
    expect(timelineNote({ cues: [{ at: 1 }] }, {})).toBe('removes its timeline (1 cue)');
    expect(timelineNote({ loop: 5 }, {})).toBe('removes its timeline (loop of 5 s)');
    expect(timelineNote({ loop: 5, cues: [{ at: 1 }] }, {})).toBe('removes its timeline (1 cue)');
    expect(timelineNote(two, { cues: [{ at: 5 }] })).toBe('replaces its timeline');
    expect(timelineNote({}, { color: [1, 1, 1] })).toBeUndefined();
    expect(timelineNote(null, two)).toBeUndefined();
    expect(timelineNote({ color: [1, 1, 1] }, two)).toBeUndefined();
    expect(timelineNote(two, { color: [9, 9, 9], cues: [{ at: 1 }, { at: 2 }] })).toBeUndefined();
  });

  it('looks: the start look, then each cue; the objects are the document\'s own', () => {
    const doc = { color: [1, 2, 3], cues: [{ at: 10, color: [4, 5, 6] }, { at: 0.5 }] };
    const l = looks(doc);
    expect(l.map((x) => x.where)).toEqual(['start look', 'cue at 10 s', 'cue at 0.5 s']);
    expect(l[0]!.look).toBe(doc);
    expect(l[1]!.look).toBe(doc.cues[0]);
  });
});
