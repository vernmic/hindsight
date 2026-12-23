import { describe, expect, it } from "vitest";
import { isRecallPaused, resolvePressurePause, sessionPressure } from "./pressure-pause.js";

// Feature register L11: pause at 0.8 of the window (pressure_watch.py SUSPEND_FRACTION), read from
// the engine's last assembled view; fail open.
const fact = (viewTokens: number, tokenBudget: number | null) => () => ({ viewTokens, tokenBudget });

describe("pressure pause", () => {
  it("defaults on at 0.8 and rejects nonsense thresholds", () => {
    expect(resolvePressurePause(undefined)).toEqual({ enabled: true, pauseAtPressure: 0.8 });
    expect(resolvePressurePause({ pauseAtPressure: 1.5 }).pauseAtPressure).toBe(0.8);
    expect(resolvePressurePause({ pauseAtPressure: 0 }).pauseAtPressure).toBe(0.8);
    expect(resolvePressurePause({ pauseAtPressure: 0.65 }).pauseAtPressure).toBe(0.65);
  });

  it("pauses at and above the threshold only", () => {
    expect(isRecallPaused("/r", "k", undefined, fact(799, 1000))).toEqual({ paused: false, pressure: 0.799 });
    expect(isRecallPaused("/r", "k", undefined, fact(800, 1000)).paused).toBe(true);
    expect(isRecallPaused("/r", "k", { pauseAtPressure: 0.5 }, fact(600, 1000)).paused).toBe(true);
    expect(isRecallPaused("/r", "k", { enabled: false }, fact(999, 1000))).toEqual({ paused: false, pressure: null });
  });

  it("fails open: no root, no key, no fact, no budget or a throwing reader", () => {
    expect(sessionPressure(undefined, "k", fact(1, 1))).toBeNull();
    expect(sessionPressure("/r", undefined, fact(1, 1))).toBeNull();
    expect(sessionPressure("/r", "k", () => undefined)).toBeNull();
    expect(sessionPressure("/r", "k", fact(900, null))).toBeNull();
    expect(sessionPressure("/r", "k", fact(900, 0))).toBeNull();
    expect(
      isRecallPaused("/r", "k", undefined, () => {
        throw new Error("x");
      }).paused
    ).toBe(false);
  });
});
