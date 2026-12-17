import { describe, expect, it } from "vitest";
import { HttpError } from "@/lib/http-error";
import {
  projectProblemMessages,
  publishRefusalMessage,
} from "./workflow-validation-dialog";

const t = (key: string, options?: Record<string, unknown>) =>
  `${key}${options?.state ? `:${options.state}` : ""}`;
const states = [{ id: "stc_1", name: "Open" }];

describe("projectProblemMessages (WF-9)", () => {
  it("names the state in known API errors instead of its id", () => {
    expect(
      projectProblemMessages(
        [
          "no default state selected",
          "default state stc_1 is not one of the project's enabled states",
          "state stc_1 has no outbound transition in this workflow",
          "state stc_zz has no outbound transition in this workflow",
        ],
        states,
        t,
      ),
    ).toEqual([
      "settings:workflows.validation.noDefaultState",
      "settings:workflows.validation.defaultNotEnabled:Open",
      "settings:workflows.validation.stateNoOutbound:Open",
      "settings:workflows.validation.stateNoOutbound:settings:workflows.validation.unknownState",
    ]);
  });

  it("maps the strict WF-9 diagnostics to their localized keys", () => {
    expect(
      projectProblemMessages(
        [
          "reachable states would have no usable outbound transition",
          "occupied states no longer resolve to an active project state",
          "the project has no usable default state",
          "new work items cannot leave the project's default state",
          "a usable transition's schedule_transition target is archived in this project",
        ],
        states,
        t,
      ),
    ).toEqual([
      "settings:workflows.validation.reachableStatesNoExit",
      "settings:workflows.validation.occupiedStatesUnavailable",
      "settings:workflows.validation.noUsableDefaultState",
      "settings:workflows.validation.defaultStateNoExit",
      "settings:workflows.validation.scheduledTargetArchived",
    ]);
  });

  it("replaces ids inside any other message", () => {
    expect(projectProblemMessages(["odd stc_1 problem"], states, t)).toEqual([
      "odd Open problem",
    ]);
  });
});

describe("publishRefusalMessage (#1462)", () => {
  it("maps each publish refusal code to its localized copy", () => {
    const cases: Array<[string, string]> = [
      [
        "workflow_version_strands_work_items",
        "settings:workflows.validation.publishStranded",
      ],
      [
        "workflow_version_scheduled_transition",
        "settings:workflows.validation.publishScheduledTransition",
      ],
      [
        "workflow_publish_conflict",
        "settings:workflows.validation.publishConflict",
      ],
      [
        "workflow_state_template_deleted",
        "settings:workflows.validation.publishTemplateDeleted",
      ],
    ];
    for (const [code, key] of cases) {
      expect(publishRefusalMessage(new HttpError(409, code), t)).toBe(key);
    }
  });

  it("falls back to the generic publish failure copy for an unknown 409", () => {
    expect(publishRefusalMessage(new HttpError(409, "something_else"), t)).toBe(
      "settings:workflows.validation.publishFailed",
    );
  });

  it("shows the generic publish failure copy for non-409 and non-HttpError failures", () => {
    expect(
      publishRefusalMessage(
        new HttpError(403, "workflow_version_strands_work_items"),
        t,
      ),
    ).toBe("settings:workflows.validation.publishFailed");
    expect(
      publishRefusalMessage(new Error("workflow_publish_conflict"), t),
    ).toBe("settings:workflows.validation.publishFailed");
    expect(publishRefusalMessage(null, t)).toBeNull();
  });
});
