import { afterAll, describe, expect, it } from "vitest";

const hasDb = Boolean(process.env.DATABASE_URL);
const dbDescribe = hasDb ? describe : describe.skip;

import { closePool } from "../db.js";
import { gatherReport, renderReport, mdToHtml, type ReportData } from "./report.js";

const FR24_SECTIONS = [
  "## Platform health and incidents",
  "## Changes made",
  "## Pending approvals",
  "## Reminders",
  "## Overdue tests or failed tasks",
  "## New defects",
  "## Team activity highlights",
  "## AI spend against budget",
  "## Recommended actions",
];

function sampleData(period: "daily" | "weekly"): ReportData {
  return {
    period,
    timezone: "America/New_York",
    windowStart: new Date("2026-12-19T05:00:00Z"),
    now: new Date("2026-12-19T14:00:00Z"),
    incidents: {
      open: 2,
      newCount: 1,
      recent: [{ title: "Checkout 500 spike", severity: "critical", status: "open" }],
    },
    changes: { jobsDone: 12, approvalsExecuted: 3, actions: 47 },
    approvals: { pending: 2, items: [{ title: "Delete contact", risk: "High" }] },
    reminders: {
      dueInWindow: 4,
      overdue: 1,
      items: [{ text: "Call vendor", due: "Sat 19 Dec 09:00", status: "delivered" }],
    },
    failedJobs: 1,
    activity: { threadsTouched: 6, top: [{ title: "Invoices", kind: "personal" }] },
    budget: { spent: 42.5, limit: 100, percent: 43, over: false },
  };
}

describe("renderReport covers every FR-24 section (T3.4)", () => {
  it("renders all nine sections for the daily report", () => {
    const md = renderReport(sampleData("daily"));
    for (const section of FR24_SECTIONS) expect(md).toContain(section);
    expect(md).toContain("Daily report");
    // Concrete numbers survive rendering.
    expect(md).toContain("$42.50 / $100.00 (43%)");
    expect(md).toContain("Checkout 500 spike");
    expect(md).toContain("Review 2 pending approval(s).");
  });

  it("renders the weekly summary with a 7-day window label", () => {
    const md = renderReport(sampleData("weekly"));
    for (const section of FR24_SECTIONS) expect(md).toContain(section);
    expect(md).toContain("Weekly summary");
  });

  it("recommends nothing-urgent when everything is clean", () => {
    const clean = sampleData("daily");
    clean.incidents = { open: 0, newCount: 0, recent: [] };
    clean.approvals = { pending: 0, items: [] };
    clean.reminders = { dueInWindow: 0, overdue: 0, items: [] };
    clean.failedJobs = 0;
    clean.budget = { spent: 1, limit: 100, percent: 1, over: false };
    expect(renderReport(clean)).toContain("Nothing urgent — all clear.");
  });

  it("converts markdown to safe HTML", () => {
    const html = mdToHtml("# Title\n## Section\n- item <script>");
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<h3>Section</h3>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });
});

dbDescribe("gatherReport against the database (T3.4)", () => {
  afterAll(async () => {
    await closePool();
  });

  it("gathers a daily report with every FR-24 field", async () => {
    const data = await gatherReport("daily");
    expect(data.period).toBe("daily");
    expect(typeof data.incidents.open).toBe("number");
    expect(typeof data.incidents.newCount).toBe("number");
    expect(typeof data.changes.jobsDone).toBe("number");
    expect(typeof data.changes.actions).toBe("number");
    expect(typeof data.approvals.pending).toBe("number");
    expect(typeof data.reminders.overdue).toBe("number");
    expect(typeof data.failedJobs).toBe("number");
    expect(typeof data.budget.percent).toBe("number");
    expect(Array.isArray(data.incidents.recent)).toBe(true);
    // The window starts at local midnight, never in the future.
    expect(data.windowStart.getTime()).toBeLessThanOrEqual(data.now.getTime());

    // And it renders end to end.
    const md = renderReport(data);
    for (const section of FR24_SECTIONS) expect(md).toContain(section);
  });

  it("gathers a weekly report over a 7-day window", async () => {
    const now = new Date();
    const data = await gatherReport("weekly", { now });
    expect(data.windowStart.getTime()).toBeLessThanOrEqual(now.getTime());
    expect(now.getTime() - data.windowStart.getTime()).toBeGreaterThanOrEqual(
      6.9 * 24 * 3600_000,
    );
  });
});
