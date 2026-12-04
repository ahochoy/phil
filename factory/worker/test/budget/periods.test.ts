import { expect, test } from "vitest";
import { isValidTimezone, monthAt, weekAt } from "../../src/budget/periods";

test("UTC week starts Monday 00:00", () => {
  const p = weekAt(Date.parse("2026-12-03T15:00:00Z"), "UTC"); // a Thursday
  expect(p).toEqual({
    start: Date.parse("2026-11-30T00:00:00Z"),
    end: Date.parse("2026-12-07T00:00:00Z"),
    label: "2026-11-30",
  });
});

test("a Monday at 00:00 local is the start of its own week", () => {
  expect(weekAt(Date.parse("2026-11-30T00:00:00Z"), "UTC").start).toBe(Date.parse("2026-11-30T00:00:00Z"));
});

test("the instant before Monday 00:00 still belongs to the previous week", () => {
  expect(weekAt(Date.parse("2026-11-29T23:59:59Z"), "UTC").label).toBe("2026-11-23");
});

test("Los Angeles week and month use local midnight", () => {
  const t = Date.parse("2026-06-01T03:00:00Z"); // Sunday 31 May 20:00 PDT
  expect(weekAt(t, "America/Los_Angeles").label).toBe("2026-05-25");
  expect(monthAt(t, "America/Los_Angeles")).toEqual({
    start: Date.parse("2026-05-01T07:00:00Z"),
    end: Date.parse("2026-06-01T07:00:00Z"),
    label: "2026-05-01",
  });
});

test("a week spanning a DST change ends at local midnight", () => {
  const p = weekAt(Date.parse("2026-11-04T12:00:00Z"), "America/New_York"); // DST ends Sun 1 Nov
  expect(p.start).toBe(Date.parse("2026-11-02T05:00:00Z"));
  expect(p.end).toBe(Date.parse("2026-11-09T05:00:00Z"));
});

test("a week containing the DST change itself has the right local-midnight bounds", () => {
  const p = weekAt(Date.parse("2026-11-01T12:00:00Z"), "America/New_York"); // Sunday, DST just ended
  expect(p.start).toBe(Date.parse("2026-10-26T04:00:00Z")); // Monday, still EDT
  expect(p.end).toBe(Date.parse("2026-11-02T05:00:00Z")); // Monday, now EST
});

test("2026-06-01 is a Monday: in Los Angeles the week and month both start at that exact instant", () => {
  expect(new Date("2026-06-01T12:00:00Z").getUTCDay()).toBe(1);
  const boundary = Date.parse("2026-06-01T07:00:00Z"); // 00:00 PDT
  const w = weekAt(boundary, "America/Los_Angeles");
  const m = monthAt(boundary, "America/Los_Angeles");
  expect(w.start).toBe(boundary);
  expect(m.start).toBe(boundary);
  expect(w.label).toBe("2026-06-01");
  expect(m.label).toBe("2026-06-01");
  expect(w.end).toBe(Date.parse("2026-06-08T07:00:00Z"));
  expect(m.end).toBe(Date.parse("2026-07-01T07:00:00Z"));
  // one millisecond earlier is still the previous week and month
  expect(weekAt(boundary - 1, "America/Los_Angeles").end).toBe(boundary);
  expect(monthAt(boundary - 1, "America/Los_Angeles").end).toBe(boundary);
});

test("month rolls over the year", () => {
  expect(monthAt(Date.parse("2026-12-15T00:00:00Z"), "UTC")).toEqual({
    start: Date.parse("2026-12-01T00:00:00Z"),
    end: Date.parse("2027-01-01T00:00:00Z"),
    label: "2026-12-01",
  });
});

test("isValidTimezone", () => {
  expect(isValidTimezone("Europe/London")).toBe(true);
  expect(isValidTimezone("UTC")).toBe(true);
  expect(isValidTimezone("Mars/Base")).toBe(false);
  expect(isValidTimezone("")).toBe(false);
});
