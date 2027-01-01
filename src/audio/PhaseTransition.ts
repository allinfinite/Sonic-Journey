/** A short, continuous glide at section boundaries; no change to phase timing. */
export const PHASE_TRANSITION_SECONDS = 15;

export function transitionWindow(durationSeconds: number): number {
  return Math.max(0, Math.min(PHASE_TRANSITION_SECONDS, durationSeconds / 3));
}

/** Cosine ease-in/out prevents an abrupt rate change at either end. */
export function transitionWeight(elapsedSeconds: number, durationSeconds: number): number {
  const window = transitionWindow(durationSeconds);
  if (window <= 0 || elapsedSeconds >= window) return 1;
  const t = Math.max(0, elapsedSeconds) / window;
  return (1 - Math.cos(Math.PI * t)) / 2;
}

export function glideValue(
  previousEnd: number | undefined,
  start: number,
  end: number,
  elapsedSeconds: number,
  durationSeconds: number
): number {
  const progress = durationSeconds > 0 ? Math.max(0, Math.min(1, elapsedSeconds / durationSeconds)) : 1;
  const target = start + (end - start) * progress;
  if (previousEnd === undefined) return target;
  const weight = transitionWeight(elapsedSeconds, durationSeconds);
  return previousEnd + (target - previousEnd) * weight;
}

/** Schedule the same glide as live playback without overlap or shortening. */
export function scheduleGlide(
  param: AudioParam,
  previousEnd: number | undefined,
  start: number,
  end: number,
  time: number,
  durationSeconds: number
): void {
  if (durationSeconds <= 0) return;
  param.setValueAtTime(previousEnd ?? start, time);
  if (previousEnd !== undefined) {
    const window = transitionWindow(durationSeconds);
    const steps = Math.max(1, Math.ceil(window * 4));
    for (let i = 1; i <= steps; i++) {
      const offset = window * i / steps;
      param.linearRampToValueAtTime(glideValue(previousEnd, start, end, offset, durationSeconds), time + offset);
    }
  }
  param.linearRampToValueAtTime(end, time + durationSeconds);
}
