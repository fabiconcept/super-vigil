import { describe, expect, it } from "vitest";
import { scrub, scrubValue, SCRUB_RULES } from "./scrub.js";

describe("scrub", () => {
  it("redacts common secret shapes", () => {
    const input = [
      "api_key: sk-ant-api03-AbCdEfGh123456789",
      "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc",
      "password=hunter2 and SECRET_TOKEN=abcdef123456",
      "postgres://user:dbpass@localhost:5432/db",
      "AKIAIOSFODNN7EXAMPLE",
    ].join("\n");
    const out = scrub(input);
    expect(out).not.toContain("sk-ant-api03-AbCdEfGh123456789");
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("dbpass");
    expect(out).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(out).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(out).not.toContain("abcdef123456");
    expect(out).toContain("[REDACTED");
  });

  it("keeps ordinary text intact", () => {
    const text = "Please summarize the incident report for ticket 42.";
    expect(scrub(text)).toBe(text);
  });

  it("scrubs nested objects", () => {
    const value = { config: { api_key: "sk-live-0123456789abcdef", port: 8080 } };
    const out = scrubValue(value) as typeof value;
    expect(out.config.api_key).toContain("[REDACTED");
    expect(out.config.port).toBe(8080);
  });

  it("has non-empty rule set", () => {
    expect(SCRUB_RULES.length).toBeGreaterThan(0);
  });
});
