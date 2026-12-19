import { describe, expect, it } from "vitest";
import { budgetStatus, categoryAllowed } from "./budget.js";

const base = { monthly_limit_usd: 100, split: {}, alert_percents: [50, 80] };

describe("budgetStatus", () => {
  it("reports percent and alerts hit", () => {
    const s = budgetStatus(60, base);
    expect(s.percent).toBe(60);
    expect(s.alerts_hit).toEqual([50]);
    expect(s.over_limit).toBe(false);
    expect(s.blocked_categories).toEqual([]);
  });

  it("blocks code and background at 100%", () => {
    const s = budgetStatus(110, base);
    expect(s.over_limit).toBe(true);
    expect(s.alerts_hit).toContain(50);
    expect(s.alerts_hit).toContain(80);
    expect(s.blocked_categories).toContain("code");
    expect(s.blocked_categories).toContain("background");
  });

  it("never blocks chat or incident", () => {
    const s = budgetStatus(500, base);
    expect(categoryAllowed("chat", s)).toBe(true);
    expect(categoryAllowed("incident", s)).toBe(true);
    expect(categoryAllowed("code", s)).toBe(false);
    expect(categoryAllowed("background", s)).toBe(false);
  });
});
