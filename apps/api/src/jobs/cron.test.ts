import { describe, expect, it } from "vitest";
import { cronMatches } from "./cron.js";

const at = (iso: string) => new Date(iso);

describe("cronMatches", () => {
  it("matches every-minute wildcards", () => {
    expect(cronMatches("* * * * *", at("2026-06-15T10:30:00Z"))).toBe(true);
  });

  it("matches specific minute and hour", () => {
    expect(cronMatches("30 14 * * *", at("2026-06-15T14:30:00Z"))).toBe(true);
    expect(cronMatches("30 14 * * *", at("2026-06-15T14:31:00Z"))).toBe(false);
    expect(cronMatches("0 9 * * 1", at("2026-06-15T09:00:00Z"))).toBe(true); // Monday
    expect(cronMatches("0 9 * * 1", at("2026-06-16T09:00:00Z"))).toBe(false); // Tuesday
  });

  it("supports step syntax", () => {
    expect(cronMatches("*/15 * * * *", at("2026-06-15T10:45:00Z"))).toBe(true);
    expect(cronMatches("*/15 * * * *", at("2026-06-15T10:47:00Z"))).toBe(false);
  });

  it("supports comma lists", () => {
    expect(cronMatches("0 8,20 * * *", at("2026-06-15T20:00:00Z"))).toBe(true);
    expect(cronMatches("0 8,20 * * *", at("2026-06-15T12:00:00Z"))).toBe(false);
  });

  it("treats 7 as Sunday", () => {
    expect(cronMatches("0 0 * * 7", at("2026-06-14T00:00:00Z"))).toBe(true); // Sunday
    expect(cronMatches("0 0 * * 0", at("2026-06-14T00:00:00Z"))).toBe(true);
  });

  it("rejects malformed expressions", () => {
    expect(() => cronMatches("not a cron", at("2026-06-15T00:00:00Z"))).toThrow();
    expect(() => cronMatches("61 * * * *", at("2026-06-15T00:00:00Z"))).toThrow();
  });
});
