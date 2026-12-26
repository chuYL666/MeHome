import { describe, expect, it } from 'vitest';
import { roomTabMotionFrame } from './room-tabs-motion';

describe('room tab selection motion', () => {
  const from = { id: 'living', left: 100, top: 8, width: 60, height: 38 };
  const to = { id: 'bedroom', left: 260, top: 8, width: 68, height: 38 };

  it('starts exactly on the old tab and ends on the new tab', () => {
    expect(roomTabMotionFrame(from, to, 0)).toMatchObject({ left: 100, width: 60 });
    expect(roomTabMotionFrame(from, to, 1)).toMatchObject({ left: 260, width: 68 });
  });

  it('stretches while travelling and settles back to the target width', () => {
    const mid = roomTabMotionFrame(from, to, 0.5);
    expect(mid.width).toBeGreaterThan(Math.max(from.width, to.width));
    const near = roomTabMotionFrame(from, to, 0.35);
    expect(near.width).toBeGreaterThan(to.width);
    expect(roomTabMotionFrame(from, to, 1).width).toBe(to.width);
  });
});
