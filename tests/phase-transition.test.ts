import { test } from 'node:test';
import assert from 'node:assert/strict';
import { glideValue, transitionWindow, scheduleGlide } from '../src/audio/PhaseTransition.ts';

test('boundary glides start at the preceding endpoint and resume the original trajectory', () => {
  assert.equal(glideValue(30, 90, 100, 0, 120), 30);
  assert.equal(glideValue(30, 90, 100, 15, 120), 91.25);
  assert.equal(glideValue(30, 90, 100, 120, 120), 100);
  assert.equal(glideValue(undefined, 90, 100, 0, 120), 90);
  assert.equal(glideValue(0, 0.8, 0.5, 0, 120), 0);
  assert.equal(transitionWindow(6), 2);
  let previous = 30;
  for (let t = 0.1; t <= 15; t += 0.1) {
    const value = glideValue(30, 90, 100, t, 120);
    assert.ok(value >= previous && value - previous < 0.7);
    previous = value;
  }
});

test('offline scheduling follows the same transition curve, with no extra time', () => {
  const events: [number, number][] = [];
  const param = {
    setValueAtTime(v: number, t: number) { events.push([t, v]); },
    linearRampToValueAtTime(v: number, t: number) { events.push([t, v]); }
  } as unknown as AudioParam;
  scheduleGlide(param, 30, 90, 100, 60, 120);
  assert.deepEqual(events[0], [60, 30]);
  assert.deepEqual(events.at(-1), [180, 100]);
  for (const [time, value] of events) {
    assert.ok(Math.abs(value - glideValue(30, 90, 100, time - 60, 120)) < 1e-8);
  }
});
