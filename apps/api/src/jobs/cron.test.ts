import { describe, expect, it } from "vitest";
import { cronMatches, wallClock } from "./cron.js";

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

describe("wallClock (T3.1 timezone-aware schedules)", () => {
  it("shifts the wall-clock time into the target zone", () => {
    // 12:00 UTC = 07:00 in New York (EST, UTC-5 in December).
    const wall = wallClock(at("2026-12-19T12:00:00Z"), "America/New_York");
    expect(wall.getUTCHours()).toBe(7);
    expect(wall.getUTCDate()).toBe(19);
  });

  it("rolls the date across midnight boundaries", () => {
    // 02:00 UTC = 18:00 previous day in Los Angeles (PST, UTC-8).
    const wall = wallClock(at("2026-12-19T02:00:00Z"), "America/Los_Angeles");
    expect(wall.getUTCHours()).toBe(18);
    expect(wall.getUTCDate()).toBe(18);
  });

  it("makes the 7:00 daily-report cron fire at 7:00 owner time", () => {
    const cron = "0 7 * * *";
    // 12:00 UTC = 07:00 New York → matches; 11:59 UTC = 06:59 → no.
    expect(cronMatches(cron, wallClock(at("2026-12-19T12:00:00Z"), "America/New_York"))).toBe(true);
    expect(cronMatches(cron, wallClock(at("2026-12-19T11:59:00Z"), "America/New_York"))).toBe(false);
    // Same instant does not match 7:00 UTC.
    expect(cronMatches(cron, wallClock(at("2026-12-19T12:00:00Z"), "UTC"))).toBe(false);
  });

  it("falls back to UTC for unknown timezones", () => {
    const wall = wallClock(at("2026-12-19T12:00:00Z"), "Not/AZone");
    expect(wall.getUTCHours()).toBe(12);
  });
});
