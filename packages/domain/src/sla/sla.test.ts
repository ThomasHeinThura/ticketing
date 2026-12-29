/**
 * SLA computation tests — the suite `sla.md` § Testing calls "the most important
 * test suite in the product".
 *
 * All instants are constructed as explicit UTC dates; no test reads a clock. The
 * 8×5 calendar is Europe/London Mon–Fri 09:00–17:00; the 24×7 calendar is UTC
 * with full-day windows every weekday.
 */

import { describe, expect, it, vi } from "vitest";
import type { ServiceCalendar } from "../calendar/types.js";
import {
  computeMetricState,
  computeSlaState,
  coveredMinutesMinusPauses,
  dueAtFor,
  matchGoal,
} from "./sla.js";
import type { SlaPause, SlaPolicy, SlaWorkItemFacts } from "./types.js";

// ---------------------------------------------------------------------------
// Fixtures.
// ---------------------------------------------------------------------------

/** Mon–Fri 09:00–17:00 Europe/London, no holidays. */
const CALENDAR_8X5: ServiceCalendar = {
  timezone: "Europe/London",
  windows: {
    mon: [{ from: 540, to: 1020 }],
    tue: [{ from: 540, to: 1020 }],
    wed: [{ from: 540, to: 1020 }],
    thu: [{ from: 540, to: 1020 }],
    fri: [{ from: 540, to: 1020 }],
  },
  holidays: [],
};

/** 24×7: every weekday fully covered, UTC. */
const CALENDAR_24X7: ServiceCalendar = {
  timezone: "UTC",
  windows: {
    sun: [{ from: 0, to: 1440 }],
    mon: [{ from: 0, to: 1440 }],
    tue: [{ from: 0, to: 1440 }],
    wed: [{ from: 0, to: 1440 }],
    thu: [{ from: 0, to: 1440 }],
    fri: [{ from: 0, to: 1440 }],
    sat: [{ from: 0, to: 1440 }],
  },
  holidays: [],
};

function policy(
  calendar: ServiceCalendar,
  targetMinutes: number,
  overrides: Partial<SlaPolicy> = {},
): SlaPolicy {
  return {
    calendar,
    atRiskThresholdPct: 75,
    goals: [
      {
        metric: "resolution",
        workItemTypeId: null,
        priority: null,
        targetMinutes,
      },
      {
        metric: "first_response",
        workItemTypeId: null,
        priority: null,
        targetMinutes: 60,
      },
    ],
    ...overrides,
  };
}

function facts(overrides: Partial<SlaWorkItemFacts> = {}): SlaWorkItemFacts {
  return {
    startedAt: new Date("2026-09-14T09:00:00Z"), // a Monday 09:00 UTC
    firstResponseAt: null,
    resolvedAt: null,
    pauses: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// matchGoal — specificity and filtering.
// ---------------------------------------------------------------------------

describe("matchGoal", () => {
  it("returns null when no goal matches the metric", () => {
    const p = policy(CALENDAR_8X5, 240, { goals: [] });
    expect(matchGoal(p, "resolution", null, null)).toBeNull();
  });

  it("prefers an exact type+priority match over wildcards", () => {
    const p = policy(CALENDAR_8X5, 240, {
      goals: [
        {
          metric: "resolution",
          workItemTypeId: null,
          priority: null,
          targetMinutes: 480,
        },
        {
          metric: "resolution",
          workItemTypeId: "t1",
          priority: "P1",
          targetMinutes: 60,
        },
      ],
    });
    const goal = matchGoal(p, "resolution", "t1", "P1");
    expect(goal?.targetMinutes).toBe(60);
  });

  it("prefers an exact type match over an exact priority match", () => {
    const p = policy(CALENDAR_8X5, 240, {
      goals: [
        {
          metric: "resolution",
          workItemTypeId: null,
          priority: "P1",
          targetMinutes: 120,
        },
        {
          metric: "resolution",
          workItemTypeId: "t1",
          priority: null,
          targetMinutes: 90,
        },
      ],
    });
    expect(matchGoal(p, "resolution", "t1", "P1")?.targetMinutes).toBe(90);
  });

  it("excludes goals whose type or priority does not match", () => {
    const p = policy(CALENDAR_8X5, 240, {
      goals: [
        {
          metric: "resolution",
          workItemTypeId: "t1",
          priority: null,
          targetMinutes: 60,
        },
      ],
    });
    expect(matchGoal(p, "resolution", "t2", null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// coveredMinutesMinusPauses — SLA-12.
// ---------------------------------------------------------------------------

describe("coveredMinutesMinusPauses", () => {
  it("SLA-5: counts covered minutes inside one 8×5 day", () => {
    const p = policy(CALENDAR_8X5, 480);
    const from = new Date("2026-09-14T09:00:00Z"); // Mon 09:00 UTC = 10:00 BST
    const to = new Date("2026-09-14T13:00:00Z"); // Mon 13:00 UTC = 14:00 BST
    // 4 wall hours, all inside the 09:00–17:00 local window.
    expect(coveredMinutesMinusPauses(p, from, to, [])).toBe(240);
  });

  it("subtracts a pause's covered minutes only (SLA-12)", () => {
    const p = policy(CALENDAR_8X5, 480);
    const from = new Date("2026-09-14T09:00:00Z");
    const to = new Date("2026-09-14T13:00:00Z");
    const pauses: SlaPause[] = [
      {
        metric: "resolution",
        startedAt: new Date("2026-09-14T10:00:00Z"),
        endedAt: new Date("2026-09-14T11:00:00Z"),
        reason: "waiting_customer",
      },
    ];
    expect(coveredMinutesMinusPauses(p, from, to, pauses)).toBe(180);
  });

  it("a pause spanning a weekend subtracts only covered minutes", () => {
    const p = policy(CALENDAR_8X5, 480);
    // Friday 16:00 UTC → Monday 09:00 UTC, pause over the whole weekend.
    const from = new Date("2026-09-18T16:00:00Z"); // Fri
    const to = new Date("2026-09-21T09:00:00Z"); // Mon
    const pauses: SlaPause[] = [
      {
        metric: "resolution",
        startedAt: new Date("2026-09-18T16:00:00Z"),
        endedAt: new Date("2026-09-21T09:00:00Z"),
        reason: "waiting_customer",
      },
    ];
    // Friday 16:00 UTC = 17:00 BST — the window ends at 17:00 local, so zero
    // covered minutes before the weekend; the weekend itself is uncovered.
    expect(coveredMinutesMinusPauses(p, from, to, pauses)).toBe(0);
  });

  it("an open pause runs to `to`", () => {
    const p = policy(CALENDAR_8X5, 480);
    const from = new Date("2026-09-14T09:00:00Z");
    const to = new Date("2026-09-14T13:00:00Z");
    const pauses: SlaPause[] = [
      {
        metric: "resolution",
        startedAt: new Date("2026-09-14T10:00:00Z"),
        endedAt: null,
        reason: "waiting_customer",
      },
    ];
    expect(coveredMinutesMinusPauses(p, from, to, pauses)).toBe(60);
  });

  it("overlapping pauses never double-subtract", () => {
    const p = policy(CALENDAR_8X5, 480);
    const from = new Date("2026-09-14T09:00:00Z");
    const to = new Date("2026-09-14T13:00:00Z");
    const pauses: SlaPause[] = [
      {
        metric: "resolution",
        startedAt: new Date("2026-09-14T10:00:00Z"),
        endedAt: new Date("2026-09-14T12:00:00Z"),
        reason: "manual",
      },
      {
        metric: "resolution",
        startedAt: new Date("2026-09-14T11:00:00Z"),
        endedAt: new Date("2026-09-14T12:30:00Z"),
        reason: "waiting_customer",
      },
    ];
    // Union of pauses is 10:00–12:30 = 150 covered minutes; 240 − 150 = 90.
    expect(coveredMinutesMinusPauses(p, from, to, pauses)).toBe(90);
  });
});

// ---------------------------------------------------------------------------
// dueAtFor — SLA-4, SLA-5, SLA-6, and the outside-cover edge case.
// ---------------------------------------------------------------------------

describe("dueAtFor", () => {
  it("24×7: covered time equals wall-clock time (SLA-6)", () => {
    const p = policy(CALENDAR_24X7, 240);
    const from = new Date("2026-09-14T09:00:00Z");
    expect(dueAtFor(p, from, 240, [])?.getTime()).toBe(
      new Date("2026-09-14T13:00:00Z").getTime(),
    );
  });

  it("SLA-4 / SLA-5: 8×5 raised Friday late afternoon is due Monday (the spec's own example)", () => {
    const p = policy(CALENDAR_8X5, 240); // 4-hour target
    // Friday 2026-09-18 16:00 UTC = 17:00 BST — the window's final minute.
    const from = new Date("2026-09-18T16:00:00Z");
    // Monday's 09:00–17:00 BST window = 08:00–16:00 UTC; 4 covered hours from
    // its 09:00 BST open → due 13:00 BST = 12:00 UTC Monday 2026-09-21.
    expect(dueAtFor(p, from, 240, [])?.getTime()).toBe(
      new Date("2026-09-21T12:00:00Z").getTime(),
    );
  });

  it("created outside covered hours: the clock starts at the next window opening", () => {
    const p = policy(CALENDAR_8X5, 60);
    // Saturday — no cover until Monday 09:00 local (08:00 UTC in September BST).
    const from = new Date("2026-09-19T12:00:00Z");
    expect(dueAtFor(p, from, 60, [])?.getTime()).toBe(
      new Date("2026-09-21T09:00:00Z").getTime(),
    );
  });

  it("SLA-4: a closed pause defers the due instant past its end", () => {
    const p = policy(CALENDAR_8X5, 120);
    const from = new Date("2026-09-14T09:00:00Z"); // Mon 10:00 BST
    const pauses: SlaPause[] = [
      {
        metric: "resolution",
        startedAt: new Date("2026-09-14T10:00:00Z"),
        endedAt: new Date("2026-09-14T11:00:00Z"),
        reason: "waiting_customer",
      },
    ];
    // 2 covered hours from 10:00 BST with 1 hour paused → 13:00 BST = 12:00 UTC.
    expect(dueAtFor(p, from, 120, pauses)?.getTime()).toBe(
      new Date("2026-09-14T12:00:00Z").getTime(),
    );
  });

  it("SLA-5: counts covered time in the calendar timezone and skips a holiday", () => {
    const calendar: ServiceCalendar = {
      ...CALENDAR_8X5,
      holidays: [{ date: "2026-09-14" }], // Monday
    };
    const p = policy(calendar, 60);
    const from = new Date("2026-09-14T09:00:00Z"); // Monday 10:00 BST, a holiday
    // Tuesday opens at 09:00 Europe/London (BST) = 08:00 UTC, so 60 covered minutes end
    // at 09:00 UTC. A UTC reading of the window would give 10:00 UTC instead.
    expect(dueAtFor(p, from, 60, [])?.getTime()).toBe(
      new Date("2026-09-15T09:00:00Z").getTime(),
    );
  });

  it("an open pause means no due instant yet", () => {
    const p = policy(CALENDAR_8X5, 120);
    const from = new Date("2026-09-14T09:00:00Z");
    const pauses: SlaPause[] = [
      {
        metric: "resolution",
        startedAt: new Date("2026-09-14T10:00:00Z"),
        endedAt: null,
        reason: "waiting_customer",
      },
    ];
    expect(dueAtFor(p, from, 120, pauses)).toBeNull();
  });

  it("an open pause already active at the evaluation start freezes the clock", () => {
    const p = policy(CALENDAR_8X5, 60);
    const from = new Date("2026-09-14T09:00:00Z"); // Monday 10:00 BST
    const pauses: SlaPause[] = [
      {
        metric: "resolution",
        startedAt: new Date("2026-09-14T08:30:00Z"), // Monday 09:30 BST
        endedAt: null,
        reason: "waiting_customer",
      },
    ];

    expect(dueAtFor(p, from, 60, pauses)).toBeNull();
  });

  it("a zero target preserves the requested start even during an open pause", () => {
    const p = policy(CALENDAR_8X5, 0);
    const from = new Date("2026-09-14T09:00:00Z");
    const pauses: SlaPause[] = [
      {
        metric: "resolution",
        startedAt: new Date("2026-09-14T08:30:00Z"),
        endedAt: null,
        reason: "waiting_customer",
      },
    ];

    expect(dueAtFor(p, from, 0, pauses)).toBe(from);
  });

  it("a closed pause starting after hours and spanning the next opening defers due time", () => {
    const p = policy(CALENDAR_8X5, 60);
    const from = new Date("2026-09-18T17:00:00Z"); // Friday 18:00 BST
    const pauses: SlaPause[] = [
      {
        metric: "resolution",
        startedAt: new Date("2026-09-18T18:00:00Z"), // Friday 19:00 BST
        endedAt: new Date("2026-09-21T09:00:00Z"), // Monday 10:00 BST
        reason: "waiting_customer",
      },
    ];

    expect(dueAtFor(p, from, 60, pauses)?.getTime()).toBe(
      new Date("2026-09-21T10:00:00Z").getTime(), // Monday 11:00 BST
    );
  });

  it("an open pause starting after hours freezes the next covered window", () => {
    const p = policy(CALENDAR_8X5, 60);
    const from = new Date("2026-09-18T17:00:00Z"); // Friday 18:00 BST
    const pauses: SlaPause[] = [
      {
        metric: "resolution",
        startedAt: new Date("2026-09-18T18:00:00Z"), // Friday 19:00 BST
        endedAt: null,
        reason: "waiting_customer",
      },
    ];

    expect(dueAtFor(p, from, 60, pauses)).toBeNull();
  });

  it("a pause starting exactly at the next opening defers that opening", () => {
    const p = policy(CALENDAR_8X5, 60);
    const from = new Date("2026-09-18T17:00:00Z"); // Friday 18:00 BST
    const pauses: SlaPause[] = [
      {
        metric: "resolution",
        startedAt: new Date("2026-09-21T08:00:00Z"), // Monday 09:00 BST
        endedAt: new Date("2026-09-21T09:00:00Z"), // Monday 10:00 BST
        reason: "waiting_customer",
      },
    ];

    expect(dueAtFor(p, from, 60, pauses)?.getTime()).toBe(
      new Date("2026-09-21T10:00:00Z").getTime(), // Monday 11:00 BST
    );
  });

  it("a zero-cover calendar never opens", () => {
    const p = policy({ timezone: "UTC", windows: {}, holidays: [] }, 60);
    expect(dueAtFor(p, new Date("2026-09-14T09:00:00Z"), 60, [])).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// computeMetricState — the six states, boundaries to the minute.
// ---------------------------------------------------------------------------

describe("computeMetricState", () => {
  it("no matching goal yields none (SLA-2)", () => {
    const p = policy(CALENDAR_8X5, 240, { goals: [] });
    const s = computeMetricState(
      p,
      facts(),
      "resolution",
      new Date("2026-09-14T10:00:00Z"),
    );
    expect(s.state).toBe("none");
    expect(s.targetMinutes).toBeNull();
    expect(s.dueAt).toBeNull();
  });

  it("ok under the at-risk threshold", () => {
    const p = policy(CALENDAR_8X5, 240);
    // 60 of 240 covered minutes = 25%.
    const s = computeMetricState(
      p,
      facts(),
      "resolution",
      new Date("2026-09-14T10:00:00Z"),
    );
    expect(s.state).toBe("ok");
    expect(s.consumedMinutes).toBe(60);
  });

  it("at_risk at exactly the threshold (75%)", () => {
    const p = policy(CALENDAR_8X5, 240);
    // 180 of 240 = 75% — the boundary, to the minute.
    const s = computeMetricState(
      p,
      facts(),
      "resolution",
      new Date("2026-09-14T12:00:00Z"),
    );
    expect(s.state).toBe("at_risk");
  });

  it("at_risk at exactly 100% consumed, not breached (the review's fix)", () => {
    // sla.md § States: at_risk is 75%-100% consumed, INCLUSIVE of the 100%
    // boundary; breached is strictly over 100%. An independent review found the
    // original `consumedPct >= 100` comparison put exactly-100% into breached,
    // contradicting this. Fixed to `> 100`; this pins the boundary to the minute.
    const p = policy(CALENDAR_8X5, 240);
    const s = computeMetricState(
      p,
      facts(),
      "resolution",
      new Date("2026-09-14T13:00:00Z"), // 240 of 240 covered minutes -- exactly 100%
    );
    expect(s.consumedPct).toBe(100);
    expect(s.state).toBe("at_risk");
  });

  it("breached past 100%", () => {
    const p = policy(CALENDAR_8X5, 240);
    const s = computeMetricState(
      p,
      facts(),
      "resolution",
      new Date("2026-09-14T14:00:00Z"), // 300 of 240 covered minutes
    );
    expect(s.state).toBe("breached");
  });

  it("met when resolved within target (SLA-8)", () => {
    const p = policy(CALENDAR_8X5, 240);
    const s = computeMetricState(
      p,
      facts({ resolvedAt: new Date("2026-09-14T12:00:00Z") }),
      "resolution",
      new Date("2026-09-15T09:00:00Z"),
    );
    expect(s.state).toBe("met");
  });

  it("missed when resolved after target", () => {
    const p = policy(CALENDAR_8X5, 240);
    const s = computeMetricState(
      p,
      facts({ resolvedAt: new Date("2026-09-14T14:00:00Z") }),
      "resolution",
      new Date("2026-09-15T09:00:00Z"),
    );
    expect(s.state).toBe("missed");
  });

  it("first_response stops at first_response_at (SLA-7)", () => {
    const p = policy(CALENDAR_8X5, 240);
    const s = computeMetricState(
      p,
      facts({ firstResponseAt: new Date("2026-09-14T09:30:00Z") }),
      "first_response",
      new Date("2026-09-15T09:00:00Z"),
    );
    expect(s.state).toBe("met");
    expect(s.consumedMinutes).toBe(30);
  });

  it("a stop before the clock started is no outcome (prospective activation)", () => {
    const p = policy(CALENDAR_8X5, 240);
    const answeredBeforeStart = facts({
      firstResponseAt: new Date("2026-09-14T08:00:00Z"),
    });
    const first = computeMetricState(
      p,
      answeredBeforeStart,
      "first_response",
      new Date("2026-09-15T09:00:00Z"),
    );
    expect(first).toMatchObject({
      state: "none",
      dueAt: null,
      targetMinutes: null,
      consumedMinutes: 0,
    });
    const resolution = computeMetricState(
      p,
      answeredBeforeStart,
      "resolution",
      new Date("2026-09-14T10:00:00Z"),
    );
    expect(resolution.state).toBe("ok");
    // A stop exactly at the start is still a (zero-minute) met outcome.
    expect(
      computeMetricState(
        p,
        facts({ firstResponseAt: new Date("2026-09-14T09:00:00Z") }),
        "first_response",
        new Date("2026-09-15T09:00:00Z"),
      ).state,
    ).toBe("met");
  });

  it("a configurable at-risk threshold is honoured (the review's fix)", () => {
    const p = policy(CALENDAR_8X5, 240, { atRiskThresholdPct: 50 });
    // 120 of 240 = 50% — at_risk under the raised threshold, ok at the default.
    const s = computeMetricState(
      p,
      facts(),
      "resolution",
      new Date("2026-09-14T11:00:00Z"),
    );
    expect(s.state).toBe("at_risk");
  });

  it("an open pause freezes the state and defers dueAt (SLA-13)", () => {
    const p = policy(CALENDAR_8X5, 240);
    const pauses: SlaPause[] = [
      {
        metric: "resolution",
        startedAt: new Date("2026-09-14T10:00:00Z"),
        endedAt: null,
        reason: "waiting_customer",
      },
    ];
    const s = computeMetricState(
      p,
      facts({ pauses }),
      "resolution",
      new Date("2026-09-18T16:00:00Z"), // days later — consumed must not advance
    );
    expect(s.consumedMinutes).toBe(60); // frozen at the pause's start
    expect(s.dueAt).toBeNull();
    expect(s.state).toBe("ok");
  });

  it("a holiday inside the range is not covered", () => {
    const cal: ServiceCalendar = {
      ...CALENDAR_8X5,
      holidays: [{ date: "2026-09-15", name: "Test holiday" }], // Tuesday
    };
    const p = policy(cal, 480);
    // Monday 2026-09-14 09:00 UTC = 10:00 BST → Monday contributes
    // 10:00–17:00 BST = 420; Tuesday is a holiday → 0; Wednesday 09:00 UTC
    // = 10:00 BST → its 09:00–17:00 window contributes 60 by now.
    // 420 + 0 + 60 = 480; without the holiday Tuesday would add 480 more.
    const s = computeMetricState(
      p,
      facts(),
      "resolution",
      new Date("2026-09-16T09:00:00Z"),
    );
    expect(s.consumedMinutes).toBe(480);
  });
});

// ---------------------------------------------------------------------------
// computeSlaState — both metrics.
// ---------------------------------------------------------------------------

describe("computeSlaState", () => {
  it("returns both metrics", () => {
    const p = policy(CALENDAR_8X5, 240);
    const states = computeSlaState(
      p,
      facts(),
      new Date("2026-09-14T10:00:00Z"),
    );
    expect(states.map((s) => s.metric)).toEqual([
      "first_response",
      "resolution",
    ]);
  });

  it("reopen after completion resumes rather than restarts (SLA-9)", () => {
    const p = policy(CALENDAR_8X5, 240);
    // Resolved, then reopened — resolvedAt cleared. Consumed continues from the
    // pre-resolution total, not from 0.
    const s = computeMetricState(
      p,
      facts({ resolvedAt: null }), // reopened: the row's resolvedAt was cleared
      "resolution",
      new Date("2026-09-15T10:00:00Z"), // Tuesday 10:00 UTC = 11:00 BST
    );
    // Monday 10:00–17:00 BST = 420 min; Tuesday's 09:00–17:00 BST window has
    // run 09:00–11:00 BST by now = 120 min → 540 total.
    expect(s.consumedMinutes).toBe(540);
  });
});

describe("resolved pause continuity (SLA-9, SLA-11)", () => {
  const p = policy(CALENDAR_24X7, 100);
  const at = (minutes: number) =>
    new Date(Date.UTC(2026, 8, 14, 9) + minutes * 60_000);
  const resolved = (
    metric: SlaPause["metric"],
    from: number,
    to: number | null,
  ): SlaPause => ({
    metric,
    startedAt: at(from),
    endedAt: to === null ? null : at(to),
    reason: "resolved",
  });
  const resolution = (overrides: Partial<SlaWorkItemFacts>, now: number) =>
    computeMetricState(p, facts(overrides), "resolution", at(now));
  const firstResponse = (overrides: Partial<SlaWorkItemFacts>, now: number) =>
    computeMetricState(p, facts(overrides), "first_response", at(now));

  it.each([
    ["met", 40, 100],
    ["missed", 130, 100],
  ] as const)(
    "a %s item keeps its due instant while the resolved pause is open",
    (state, resolvedAfter, due) => {
      for (const pauseStart of [resolvedAfter, resolvedAfter + 1 / 60_000]) {
        const s = resolution(
          {
            resolvedAt: at(resolvedAfter),
            pauses: [resolved("resolution", pauseStart, null)],
          },
          5000,
        );
        expect(s.state).toBe(state);
        expect(s.consumedMinutes).toBe(resolvedAfter);
        expect(s.dueAt).toEqual(at(due));
      }
    },
  );

  it("a pause starting at the stop instant consumes and defers nothing", () => {
    const pauses = [resolved("resolution", 30, null)];
    expect(coveredMinutesMinusPauses(p, at(0), at(30), pauses)).toBe(30);
    expect(resolution({ resolvedAt: at(30), pauses }, 500).dueAt).toEqual(
      at(100),
    );
  });

  it("one reopen excludes the completed interval instead of restarting", () => {
    const s = resolution({ pauses: [resolved("resolution", 40, 1040)] }, 1050);
    expect(s.consumedMinutes).toBe(50);
    expect(s.state).toBe("ok");
    expect(s.dueAt).toEqual(at(1100));
  });

  it("several cycles exclude every closed interval, open and resolved again", () => {
    const cycles = [
      resolved("resolution", 20, 220),
      resolved("resolution", 250, 550),
    ];
    const open = resolution({ pauses: cycles }, 580);
    expect(open.consumedMinutes).toBe(80);
    expect(open.state).toBe("at_risk");
    expect(open.dueAt).toEqual(at(600));
    const again = resolution(
      {
        resolvedAt: at(590),
        pauses: [...cycles, resolved("resolution", 590, null)],
      },
      9000,
    );
    expect(again.state).toBe("met");
    expect(again.consumedMinutes).toBe(90);
    expect(again.dueAt).toEqual(at(600));
  });

  it("first_response with a response already made stays stopped across a reopen", () => {
    const overrides = {
      firstResponseAt: at(10),
      pauses: [resolved("first_response", 40, 400)],
    };
    const s = firstResponse(overrides, 500);
    expect(s.state).toBe("met");
    expect(s.consumedMinutes).toBe(10);
    expect(s.dueAt).toEqual(at(60));
  });

  it("first_response with no response yet resumes and excludes the completed interval", () => {
    const completed = firstResponse(
      {
        resolvedAt: at(30),
        pauses: [resolved("first_response", 30, null)],
      },
      900,
    );
    expect(completed.consumedMinutes).toBe(30);
    expect(completed.dueAt).toBeNull();
    const reopened = firstResponse(
      { pauses: [resolved("first_response", 30, 530)] },
      540,
    );
    expect(reopened.consumedMinutes).toBe(40);
    expect(reopened.dueAt).toEqual(at(560));
  });

  it("a first response posted on a completed item still reports a due instant", () => {
    const s = firstResponse(
      {
        firstResponseAt: at(200),
        resolvedAt: at(30),
        pauses: [resolved("first_response", 30, null)],
      },
      900,
    );
    expect(s.state).toBe("met");
    expect(s.consumedMinutes).toBe(30);
    expect(s.dueAt).toEqual(at(230));
  });

  it.each(["resolved", "waiting_customer"] as const)(
    "keeps an already reached deadline during an open %s pause",
    (reason) => {
      for (const [start, expected] of [
        [30, null],
        [70, at(60)],
      ] as const) {
        const pause = { ...resolved("first_response", start, null), reason };
        const result = firstResponse({ pauses: [pause] }, 200);
        expect(result.dueAt).toEqual(expected);
      }
    },
  );

  it("preserves a late first response deadline after reopening", () => {
    const firstResponsePolicy = policy(CALENDAR_24X7, 100, {
      goals: [
        {
          metric: "first_response",
          workItemTypeId: null,
          priority: null,
          targetMinutes: 100,
        },
      ],
    });
    for (const end of [null, 5000]) {
      const result = computeMetricState(
        firstResponsePolicy,
        facts({
          firstResponseAt: at(200),
          pauses: [resolved("first_response", 30, end)],
        }),
        "first_response",
        at(5000),
      );
      expect(result.dueAt).toEqual(at(270));
    }
  });

  it("preserves a late response deadline across multiple completed cycles", () => {
    const prior = [
      resolved("first_response", 20, 100),
      resolved("first_response", 110, 140),
    ];
    for (const pauses of [
      [...prior, resolved("first_response", 150, null)],
      [...prior, resolved("first_response", 150, 400)],
      [
        ...prior,
        resolved("first_response", 150, 400),
        resolved("first_response", 500, null),
      ],
    ]) {
      expect(
        firstResponse({ firstResponseAt: at(200), pauses }, 600).dueAt,
      ).toEqual(at(220));
    }
  });
});

// sla.md § Testing demands "12×5" alongside 8×5 and 24×7 — added with the scan slice.
describe("12×5 calendar (Mon–Fri 08:00–20:00 Europe/London)", () => {
  const CALENDAR_12X5: ServiceCalendar = {
    timezone: "Europe/London",
    windows: {
      mon: [{ from: 480, to: 1200 }],
      tue: [{ from: 480, to: 1200 }],
      wed: [{ from: 480, to: 1200 }],
      thu: [{ from: 480, to: 1200 }],
      fri: [{ from: 480, to: 1200 }],
    },
    holidays: [],
  };

  it("inside the window: 90 covered minutes from 07:30Z lands at 09:00Z", () => {
    const p = policy(CALENDAR_12X5, 120);
    const from = new Date("2026-09-21T07:30:00Z"); // Mon, local 08:30 BST
    expect(dueAtFor(p, from, 90, [])?.getTime()).toBe(
      new Date("2026-09-21T09:00:00Z").getTime(),
    );
  });

  it("weekend raise: starts at Monday's 08:00 local opening", () => {
    const p = policy(CALENDAR_12X5, 60);
    const from = new Date("2026-09-26T12:00:00Z"); // Saturday
    expect(dueAtFor(p, from, 60, [])?.getTime()).toBe(
      new Date("2026-09-28T08:00:00Z").getTime(), // Mon 07:00Z + 60 covered min
    );
  });
});

describe("calendar work is memoized per zone-day", () => {
  it("repeats a list page's SLA computation without any further Intl calls", () => {
    // A list page computes every row with the same calendar; the zone-day offsets are
    // computed once and reused, so a warm computation never formats a date again.
    const policy: SlaPolicy = {
      calendar: {
        ...CALENDAR_8X5,
        timezone: "Asia/Bangkok",
        holidays: [{ date: "2026-10-23" }],
      },
      atRiskThresholdPct: 75,
      goals: [
        {
          metric: "first_response",
          workItemTypeId: null,
          priority: null,
          targetMinutes: 240,
        },
        {
          metric: "resolution",
          workItemTypeId: null,
          priority: null,
          targetMinutes: 2400,
        },
      ],
    };
    const facts: SlaWorkItemFacts = {
      startedAt: new Date("2026-09-14T03:15:00Z"),
      firstResponseAt: null,
      resolvedAt: null,
      pauses: [
        {
          metric: "resolution",
          startedAt: new Date("2026-09-20T03:00:00Z"),
          endedAt: new Date("2026-09-22T05:00:00Z"),
          reason: "waiting_customer",
        },
      ],
    };
    const now = new Date("2026-11-03T10:00:00Z");
    const first = computeSlaState(policy, facts, now);
    const formatToParts = vi.spyOn(
      Intl.DateTimeFormat.prototype,
      "formatToParts",
    );
    try {
      expect(computeSlaState(policy, facts, now)).toEqual(first);
      expect(formatToParts).not.toHaveBeenCalled();
    } finally {
      formatToParts.mockRestore();
    }
  });
});

describe("exact-target arithmetic across touching pauses", () => {
  const min = 60_000;
  const edge = 120 * min + 45;
  const start = Date.parse("2026-12-26T00:00:00Z");
  const at = (ms: number) => new Date(start + ms);
  const pause = (
    from: Date,
    to: Date | null,
    reason: SlaPause["reason"] = "waiting_customer",
  ): SlaPause => ({
    metric: "resolution",
    startedAt: from,
    endedAt: to,
    reason,
  });
  const measure = (
    pauses: SlaPause[],
    now: Date,
    overrides: Partial<SlaWorkItemFacts> = {},
    p: SlaPolicy = policy(CALENDAR_24X7, 60),
  ) => {
    const { state, consumedMinutes, dueAt } = computeMetricState(
      p,
      facts({ startedAt: at(0), pauses, ...overrides }),
      "resolution",
      now,
    );
    return { state, consumedMinutes, dueAt };
  };
  const exact = { state: "at_risk", consumedMinutes: 60, dueAt: at(60 * min) };

  it("judges one pause and the same pause split in two identically", () => {
    const now = at(240 * min + 7);
    for (const pauses of [
      [pause(at(60 * min), null)],
      [pause(at(60 * min), at(edge)), pause(at(edge), null)],
      [pause(at(60 * min), at(edge), "resolved"), pause(at(edge), null)],
      // Overlapping rows count once.
      [pause(at(60 * min), at(edge)), pause(at(90 * min), null, "resolved")],
    ]) {
      expect(measure(pauses, now)).toEqual(exact);
    }
  });

  it("stays met at exactly the target behind two touching pauses", () => {
    const stop = at(240 * min + 7);
    const pauses = [
      pause(at(60 * min), at(edge)),
      pause(at(edge), stop, "resolved"),
    ];
    expect(measure(pauses, stop, { resolvedAt: stop })).toEqual({
      ...exact,
      state: "met",
    });
  });

  it("holds across a DST change on an 8x5 calendar", () => {
    const startedAt = new Date("2026-10-23T08:00:00Z"); // Fri 09:00 BST
    const from = new Date("2026-10-23T10:00:00Z");
    const boundary = new Date("2026-10-26T10:00:00.045Z"); // Mon, GMT
    const now = new Date("2026-10-28T12:00:00.007Z");
    const p = policy(CALENDAR_8X5, 120);
    const one = measure([pause(from, null)], now, { startedAt }, p);
    expect(one).toEqual({
      state: "at_risk",
      consumedMinutes: 120,
      dueAt: from,
    });
    expect(
      measure(
        [pause(from, boundary, "resolved"), pause(boundary, null)],
        now,
        { startedAt },
        p,
      ),
    ).toEqual(one);
  });

  it("is at risk at exactly a threshold that percentage rounding undershoots", () => {
    const p = policy(CALENDAR_24X7, 100, { atRiskThresholdPct: 57 });
    expect(measure([], at(57 * min), {}, p).state).toBe("at_risk");
    expect(measure([], at(57 * min - 1), {}, p).state).toBe("ok");
  });
});
