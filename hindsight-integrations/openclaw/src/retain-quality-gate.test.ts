import { describe, expect, it } from "vitest";
import { classifyTurn, qualityGateSkipReason } from "./retain-quality-gate.js";

describe("retain quality gate", () => {
  it("skips short chitchat and memory-meta noise", () => {
    expect(qualityGateSkipReason("[role: user]\nthanks!\n[role: assistant]\nyou're welcome")).toBe(
      "short chitchat"
    );
    expect(qualityGateSkipReason("[role: user]\nplease remember this\n[role: assistant]\nok")).toBe(
      "memory-meta noise"
    );
  });

  it("skips pure tool-call exchanges with no user message", () => {
    expect(qualityGateSkipReason("[role: tool]\n{...}\n[role: assistant]\ndone")).toBe("pure tool calls");
  });

  it("retains substantive turns", () => {
    const t =
      "[role: user]\nThe gateway restart fails because the config file has an invalid plugin entry; fix it.\n" +
      "[role: assistant]\nI removed the stale key and the gateway now starts.";
    expect(qualityGateSkipReason(t)).toBe("");
    expect(classifyTurn(t).topics).toContain("infrastructure");
  });

  it("keeps short thanks that carry a topic, and chitchat at the 200 character limit", () => {
    expect(qualityGateSkipReason("[role: user]\nthanks, the gateway is up")).toBe("");
    const padded = "[role: user]\nthanks ".padEnd(200, ".");
    expect(qualityGateSkipReason(padded)).toBe("");
    expect(qualityGateSkipReason(padded.slice(0, 199))).toBe("short chitchat");
  });

  it("skips short procedural lines unless they record a decision", () => {
    expect(qualityGateSkipReason("Assistant changed the colour")).toBe("procedural noise");
    expect(qualityGateSkipReason("Assistant changed the colour; Vern decided on blue")).toBe("");
    expect(qualityGateSkipReason("Assistant changed the colour".padEnd(500, "."))).toBe("");
  });

  it("keeps tool work that follows a user message, and accepts an empty transcript", () => {
    expect(
      qualityGateSkipReason("[role: tool]\n{...}\n[role: user]\nwhy?\n[role: assistant]\ndone")
    ).toBe("");
    expect(qualityGateSkipReason("")).toBe("");
  });
});
