import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createdAnnouncementReceiptMatches,
  revalidateCreateAnnouncementReplay,
  revalidateUpdateAnnouncementReplay,
  updatedAnnouncementReceiptMatches,
} from "../../../apps/api/src/announcement/replay";
import {
  getAnnouncement,
  validateCreateAnnouncementTargets,
} from "../../../apps/api/src/announcement/repository";
import {
  createdCannedResponseReceiptMatches,
  revalidateUpdateCannedResponseReplay,
  updatedCannedResponseReceiptMatches,
} from "../../../apps/api/src/canned-response/replay";
import { listCannedResponsesForManagement } from "../../../apps/api/src/canned-response/repository";
import {
  createdColumnReceiptMatches,
  reorderedColumnsReceiptMatches,
  revalidateReorderColumnsReplay,
} from "../../../apps/api/src/column/replay";
import { listProjectColumnsOrdered } from "../../../apps/api/src/column/repository";
import {
  createdFieldReceiptMatches,
  createdSectionReceiptMatches,
  revalidateReorderCustomFieldsReplay,
  revalidateUpdateCustomFieldReplay,
  updatedFieldReceiptMatches,
} from "../../../apps/api/src/custom-field/replay";
import {
  getField,
  listFields,
  listSections,
} from "../../../apps/api/src/custom-field/repository";
import { workspaceWriteAccess } from "../../../apps/api/src/customer-organisation/reach.repository";
import {
  createdOrganisationReceiptMatches,
  patchedOrganisationReceiptMatches,
  revalidateCreateCustomerOrganisationReplay,
  revalidatePatchCustomerOrganisationReplay,
} from "../../../apps/api/src/customer-organisation/replay";
import { readOrganisationManagerSettings } from "../../../apps/api/src/customer-organisation/settings.repository";
import { readReachedOrganisationProfiles } from "../../../apps/api/src/customer-organisation/workspace.repository";
import { getActiveStaffPerson } from "../../../apps/api/src/instance/users/repository";
import { listProjectLabels } from "../../../apps/api/src/label/project-repository";
import {
  attachedLabelReceiptMatches,
  createdLabelReceiptMatches,
  projectLabelReceiptMatches,
  revalidateAttachLabelReplay,
  revalidateCreateProjectLabelReplay,
  updatedLabelReceiptMatches,
} from "../../../apps/api/src/label/replay";
import { findLabelById } from "../../../apps/api/src/label/repository";
import { resolveRequestIdentity } from "../../../apps/api/src/permissions/resolve-request-identity";
import {
  getDashboard,
  listWidgets,
} from "../../../apps/api/src/report/dashboard.repository";
import { holds, identityOf } from "../../../apps/api/src/report/http";
import {
  checkWidgets,
  detail,
  visibleWidgets,
} from "../../../apps/api/src/report/index";
import {
  createdDashboardReceiptMatches,
  revalidateCreateDashboardReplay,
  revalidateUpdateDashboardReplay,
  updatedDashboardReceiptMatches,
} from "../../../apps/api/src/report/replay";
import {
  createdCalendarReceiptMatches,
  revalidateImportServiceCalendarHolidaysReplay,
  revalidateServiceCalendarHolidayPresetReplay,
  revalidateUpdateServiceCalendarReplay,
  updatedCalendarReceiptMatches,
} from "../../../apps/api/src/service-calendar/replay";
import { getCalendar } from "../../../apps/api/src/service-calendar/repository";
import { requireServiceCatalogue } from "../../../apps/api/src/service-management/common";
import {
  createdPolicyReceiptMatches,
  revalidateUpdateSlaPolicyReplay,
  updatedPolicyReceiptMatches,
} from "../../../apps/api/src/sla-policy/replay";
import { getPolicy } from "../../../apps/api/src/sla-policy/repository";
import {
  createdTeamReceiptMatches,
  revalidateAddTeamMemberReplay,
  revalidateCreateTeamReplay,
  updatedTeamReceiptMatches,
} from "../../../apps/api/src/team/replay";
import {
  findTeamMemberCandidate,
  getTeam,
  listMembers,
} from "../../../apps/api/src/team/repository";
import { getProjectWorkspaceId } from "../../../apps/api/src/utils/assert-assignable-user";
import { resolveCallerIdentity } from "../../../apps/api/src/utils/has-project-reach";
import { listReachOf } from "../../../apps/api/src/utils/reach-filtered-list";
import {
  findReplayWorkspaceStateTemplate,
  readReplayWorkspaceProjectSettings,
} from "../../../apps/api/src/workspace/project-settings.repository";
import {
  createdStateTemplateReceiptMatches,
  revalidateCreateWorkspaceStateTemplateReplay,
  revalidateDeleteWorkspaceStateTemplateReplay,
  updatedStateTemplateReceiptMatches,
  updatedWorkspaceProjectSettingsReceiptMatches,
} from "../../../apps/api/src/workspace/project-settings-replay";
import {
  generateHolidayPreset,
  HOLIDAY_PRESET_DATASET_VERSION,
  listHolidayPresets,
} from "../../../packages/domain/src/service-management/holiday-presets";

vi.mock("../../../apps/api/src/custom-field/repository", () => ({
  getField: vi.fn(),
  getSection: vi.fn(),
  listFields: vi.fn(),
  listSections: vi.fn(),
}));
vi.mock("../../../apps/api/src/report/dashboard.repository", () => ({
  getDashboard: vi.fn(),
  listWidgets: vi.fn(),
}));
vi.mock("../../../apps/api/src/report/http", () => ({
  identityOf: vi.fn(),
  holds: vi.fn(),
}));
vi.mock("../../../apps/api/src/report/index", () => ({
  checkWidgets: vi.fn(async () => {}),
  detail: vi.fn(),
  visibleWidgets: vi.fn(
    async (
      _c: unknown,
      _workspaceId: string,
      _personId: string,
      widgets: unknown,
    ) => widgets,
  ),
  default: {},
}));
vi.mock("../../../apps/api/src/customer-organisation/reach.repository", () => ({
  workspaceWriteAccess: vi.fn(),
}));
vi.mock("../../../apps/api/src/instance/users/repository", () => ({
  getActiveStaffPerson: vi.fn(),
}));
vi.mock(
  "../../../apps/api/src/customer-organisation/workspace.repository",
  () => ({
    readReachedOrganisationProfiles: vi.fn(),
  }),
);
vi.mock(
  "../../../apps/api/src/customer-organisation/settings.repository",
  () => ({
    readOrganisationManagerSettings: vi.fn(async () => ({
      mayCreate: true,
      cap: 10,
    })),
  }),
);
vi.mock("../../../apps/api/src/announcement/repository", () => ({
  getAnnouncement: vi.fn(),
  validateCreateAnnouncementTargets: vi.fn(async () => {}),
}));
vi.mock("../../../apps/api/src/service-management/common", () => ({
  requireServiceCatalogue: vi.fn(),
}));
vi.mock("../../../apps/api/src/utils/reach-filtered-list", () => ({
  listReachOf: vi.fn(),
}));
vi.mock("../../../apps/api/src/canned-response/repository", () => ({
  listCannedResponsesForManagement: vi.fn(),
}));
vi.mock("../../../apps/api/src/utils/has-project-reach", () => ({
  resolveCallerIdentity: vi.fn(),
}));
vi.mock("../../../apps/api/src/utils/assert-assignable-user", () => ({
  getProjectWorkspaceId: vi.fn(),
}));
vi.mock("../../../apps/api/src/column/repository", () => ({
  findColumnById: vi.fn(),
  listProjectColumnsOrdered: vi.fn(),
}));
vi.mock("../../../apps/api/src/label/repository", () => ({
  findLabelById: vi.fn(),
}));
vi.mock("../../../apps/api/src/label/project-repository", () => ({
  listProjectLabels: vi.fn(),
}));
vi.mock("../../../apps/api/src/permissions/resolve-request-identity", () => ({
  resolveRequestIdentity: vi.fn(),
}));
vi.mock("../../../apps/api/src/service-calendar/repository", () => ({
  getCalendar: vi.fn(),
}));
vi.mock("../../../apps/api/src/sla-policy/repository", () => ({
  getPolicy: vi.fn(),
}));
vi.mock("../../../apps/api/src/team/repository", () => ({
  findTeamMemberCandidate: vi.fn(),
  getTeam: vi.fn(),
  listMembers: vi.fn(),
}));
vi.mock("../../../apps/api/src/workspace/project-settings.repository", () => ({
  findReplayWorkspaceStateTemplate: vi.fn(),
  readReplayWorkspaceProjectSettings: vi.fn(),
}));

type ContextInput = {
  body?: unknown;
  malformedBody?: boolean;
  receipt?: unknown;
  receiptRaw?: string;
  params?: Record<string, string>;
  variables?: Record<string, unknown>;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  status?: number;
};

function replayContext(input: ContextInput): Context {
  const response = new Response(
    input.receiptRaw ?? JSON.stringify(input.receipt),
    {
      status: input.status ?? 200,
      headers: {
        "content-type": "application/json",
        "idempotent-replayed": "true",
      },
    },
  );
  return {
    res: response,
    req: {
      json: vi.fn(async () => {
        if (input.malformedBody) throw new SyntaxError("Unexpected token");
        return input.body ?? {};
      }),
      param: vi.fn((key: string) => input.params?.[key]),
      header: vi.fn(
        (key: string) =>
          input.headers?.[key.toLowerCase()] ??
          (key.toLowerCase() === "content-type"
            ? "application/json"
            : undefined),
      ),
      query: vi.fn((key?: string) =>
        key === undefined ? (input.query ?? {}) : input.query?.[key],
      ),
      url: "https://api.test/replay",
    },
    get: vi.fn((key: string) => input.variables?.[key]),
    header(name: string, value?: string) {
      if (value === undefined) response.headers.delete(name);
      else response.headers.set(name, value);
    },
  } as unknown as Context;
}

type Mutable<T> = T extends readonly (infer Item)[]
  ? Mutable<Item>[]
  : T extends object
    ? { -readonly [Key in keyof T]: Mutable<T[Key]> }
    : T;

function mutable<T>(value: T): Mutable<T> {
  return value as Mutable<T>;
}

const at = "2026-01-02T03:04:05.000Z";
const date = new Date(at);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Batch B2A receipt binding", () => {
  it("binds announcement create and update receipts", () => {
    const announcement = mutable({
      id: "ann-1",
      workspaceId: "ws-1",
      title: "Maintenance",
      body: "Saturday",
      severity: "maintenance",
      audience: "projects",
      organisations: [],
      projects: [{ id: "project-1", name: "Support" }],
      startsAt: at,
      endsAt: null,
      publishedAt: null,
      version: 1,
      createdAt: at,
      updatedAt: at,
      reachesAudience: true,
    } as const);
    const createInput = mutable({
      workspaceId: "ws-1",
      title: "Maintenance",
      body: "Saturday",
      severity: "maintenance",
      audience: "projects",
      organisationIds: [],
      projectIds: ["project-1"],
      startsAt: date,
    }) as unknown as Parameters<typeof createdAnnouncementReceiptMatches>[0];
    expect(createdAnnouncementReceiptMatches(createInput, announcement)).toBe(
      true,
    );
    expect(
      createdAnnouncementReceiptMatches(createInput, {
        ...announcement,
        projects: [],
      }),
    ).toBe(false);

    const updateInput = mutable({
      version: 1,
      projectIds: ["project-1"],
    }) as Parameters<typeof updatedAnnouncementReceiptMatches>[0];
    expect(
      updatedAnnouncementReceiptMatches(
        updateInput,
        { ...announcement, version: 2 },
        "ann-1",
        "ws-1",
      ),
    ).toBe(true);
    expect(
      updatedAnnouncementReceiptMatches(
        updateInput,
        { ...announcement, version: 1 },
        "ann-1",
        "ws-1",
      ),
    ).toBe(false);
    expect(
      updatedAnnouncementReceiptMatches(
        updateInput,
        { ...announcement, version: 2, projects: [] },
        "ann-1",
        "ws-1",
      ),
    ).toBe(false);
  });

  it("binds canned-response and column receipts", () => {
    const canned = mutable({
      id: "cr-1",
      workspaceId: "ws-1",
      name: "Thanks",
      body: { type: "doc" },
      visibilityDefault: "internal",
      createdBy: "user-1",
      createdAt: at,
      updatedAt: at,
    } as const);
    const createCanned = mutable({
      workspaceId: "ws-1",
      name: "Thanks",
      body: { type: "doc" },
    }) as Parameters<typeof createdCannedResponseReceiptMatches>[0];
    expect(
      createdCannedResponseReceiptMatches(createCanned, canned, "user-1"),
    ).toBe(true);
    expect(
      updatedCannedResponseReceiptMatches(
        { body: { type: "doc" } },
        canned,
        "cr-1",
        "ws-1",
      ),
    ).toBe(true);
    expect(
      updatedCannedResponseReceiptMatches(
        { body: { type: "doc" } },
        { ...canned, body: { type: "changed" } },
        "cr-1",
        "ws-1",
      ),
    ).toBe(false);

    const column = mutable({
      id: "col-1",
      projectId: "project-1",
      name: "Done",
      slug: "done",
      position: 2,
      icon: null,
      color: null,
      isFinal: true,
      createdAt: at,
      updatedAt: at,
    } as const);
    expect(
      createdColumnReceiptMatches(
        { name: "Done", isFinal: true } as Parameters<
          typeof createdColumnReceiptMatches
        >[0],
        column,
        "project-1",
      ),
    ).toBe(true);
    expect(
      reorderedColumnsReceiptMatches(
        { columns: [{ id: "col-1", position: 2 }] },
        [column],
        "project-1",
      ),
    ).toBe(true);
    expect(
      reorderedColumnsReceiptMatches(
        { columns: [{ id: "col-1", position: 2 }] },
        [{ ...column, position: 1 }],
        "project-1",
      ),
    ).toBe(false);
  });

  it("binds custom-field create/update/section receipts", () => {
    const field = mutable({
      id: "field-1",
      workspaceId: "ws-1",
      sectionId: "section-1",
      entityType: "work_item",
      key: "severity",
      name: "Severity",
      format: "select",
      options: [{ key: "high", label: "High" }],
      defaultValue: null,
      helpText: null,
      customerVisible: false,
      visibilityCondition: null,
      position: 0,
      deletedAt: null,
      createdAt: at,
      updatedAt: at,
      visibility: [{ workItemTypeId: "type-1", visible: true, required: true }],
    } as const);
    const createInput = mutable({
      workspaceId: "ws-1",
      sectionId: "section-1",
      key: "severity",
      name: "Severity",
      format: "select",
      options: [{ key: "high", label: "High" }],
      visibility: [{ workItemTypeId: "type-1", visible: true, required: true }],
    }) as unknown as Parameters<typeof createdFieldReceiptMatches>[0];
    expect(createdFieldReceiptMatches(createInput, field)).toBe(true);
    expect(
      createdFieldReceiptMatches(createInput, {
        ...field,
        visibility: [
          { workItemTypeId: "type-1", visible: true, required: false },
        ],
      }),
    ).toBe(false);
    expect(
      updatedFieldReceiptMatches(
        { name: "Severity" },
        field,
        "field-1",
        "ws-1",
      ),
    ).toBe(true);
    expect(
      createdSectionReceiptMatches(
        { workspaceId: "ws-1", name: "Details" },
        {
          id: "section-1",
          workspaceId: "ws-1",
          name: "Details",
          position: 0,
          createdAt: at,
          updatedAt: at,
        },
      ),
    ).toBe(true);
  });

  it("binds customer-organisation and team receipts", () => {
    const organisation = mutable({
      id: "org-1",
      key: "acme",
      name: "Acme",
      active: true,
      portalAccess: false,
      defaultCustomerVisibility: "private",
      profileEtag: "etag-1",
    } as const);
    expect(
      createdOrganisationReceiptMatches(
        { name: "Acme", key: "acme", defaultCustomerVisibility: "private" },
        organisation,
      ),
    ).toBe(true);
    expect(
      patchedOrganisationReceiptMatches(
        { key: "acme", expectedProfileEtag: "before" },
        organisation,
        "org-1",
      ),
    ).toBe(true);
    expect(
      patchedOrganisationReceiptMatches(
        { key: "acme", expectedProfileEtag: "before" },
        { ...organisation, key: "other" },
        "org-1",
      ),
    ).toBe(false);

    const team = mutable({
      id: "team-1",
      workspaceId: "ws-1",
      name: "Support",
      isCab: false,
      capacityDaysPerWeek: 4.5,
      memberCount: 0,
      createdAt: at,
    } as const);
    expect(
      createdTeamReceiptMatches(
        { workspaceId: "ws-1", name: "Support", capacityDaysPerWeek: 4.5 },
        team,
      ),
    ).toBe(true);
    expect(
      updatedTeamReceiptMatches(
        { capacityDaysPerWeek: 4.5 },
        team,
        "team-1",
        "ws-1",
      ),
    ).toBe(true);
    expect(
      updatedTeamReceiptMatches(
        { capacityDaysPerWeek: 4.5 },
        { ...team, capacityDaysPerWeek: 4 },
        "team-1",
        "ws-1",
      ),
    ).toBe(false);
  });

  it("binds dashboard, service-calendar, and SLA-policy receipts", () => {
    const widget = mutable({
      id: "widget-1",
      reportKey: "resolution-time",
      savedViewId: null,
      chartType: "bar",
      filters: {},
      x: 0,
      y: 0,
      w: 6,
      h: 4,
    } as const);
    const dashboard = mutable({
      id: "dash-1",
      workspaceId: "ws-1",
      ownerId: "person-1",
      name: "Operations",
      scope: "personal",
      isDefault: false,
      version: 4,
      canEdit: true,
      widgetCount: 1,
      createdAt: at,
      updatedAt: at,
      widgets: [widget],
    } as const);
    const inputWidget = {
      id: "widget-1",
      reportKey: "resolution-time",
      chartType: "bar" as const,
      filters: {},
      x: 0,
      y: 0,
      w: 6,
      h: 4,
    };
    expect(
      updatedDashboardReceiptMatches(
        { version: 3, widgets: [inputWidget] },
        dashboard,
        "dash-1",
      ),
    ).toBe(true);
    expect(
      updatedDashboardReceiptMatches(
        { version: 3, widgets: [{ ...inputWidget, id: "stale-widget" }] },
        dashboard,
        "dash-1",
      ),
    ).toBe(true);
    expect(
      updatedDashboardReceiptMatches(
        { version: 3 },
        { ...dashboard, version: 3 },
        "dash-1",
      ),
    ).toBe(false);
    expect(
      createdDashboardReceiptMatches(
        {
          workspaceId: "ws-1",
          name: "Operations",
          scope: "personal",
          widgets: [],
        },
        { ...dashboard, version: 1, widgetCount: 0, widgets: [] },
        "person-1",
      ),
    ).toBe(true);

    const calendar = mutable({
      id: "cal-1",
      workspaceId: "ws-1",
      key: "support-hours",
      name: "Support hours",
      timezone: "UTC",
      windows: {},
      holidays: [],
      version: 1,
      createdAt: at,
      updatedAt: at,
    } as const);
    expect(
      createdCalendarReceiptMatches(
        {
          workspaceId: "ws-1",
          name: "Support hours",
          key: "support-hours",
          timezone: "UTC",
          windows: {},
          holidays: [],
        },
        calendar,
      ),
    ).toBe(true);
    expect(
      updatedCalendarReceiptMatches(
        { timezone: "UTC" },
        { ...calendar, affectedWorkItemCount: 0 },
        "cal-1",
      ),
    ).toBe(true);
    expect(
      updatedCalendarReceiptMatches(
        { timezone: "UTC" },
        { ...calendar, timezone: "Europe/London", affectedWorkItemCount: 0 },
        "cal-1",
      ),
    ).toBe(false);

    const goal = mutable({
      metric: "resolution",
      workItemTypeId: "type-1",
      priority: "high",
      targetMinutes: 480,
    } as const);
    const version = mutable({
      id: "version-1",
      number: 1,
      calendarId: "cal-1",
      atRiskThresholdPct: 75,
      effectiveFrom: null,
      goals: [goal],
    });
    const policy = mutable({
      id: "policy-1",
      workspaceId: "ws-1",
      key: "standard",
      name: "Standard",
      description: null,
      version: 1,
      createdAt: at,
      updatedAt: at,
      activeVersion: null,
      draftVersion: version,
    } as const);
    expect(
      createdPolicyReceiptMatches(
        {
          name: "Standard",
          key: "standard",
          calendarId: "cal-1",
          atRiskThresholdPct: 75,
          goals: [goal],
        },
        policy,
        "ws-1",
      ),
    ).toBe(true);
    expect(
      updatedPolicyReceiptMatches(
        { goals: [goal] },
        policy,
        "policy-1",
        "ws-1",
      ),
    ).toBe(true);
    expect(
      updatedPolicyReceiptMatches(
        { goals: [goal] },
        { ...policy, draftVersion: { ...version, goals: [] } },
        "policy-1",
        "ws-1",
      ),
    ).toBe(false);
  });

  it("binds label and workspace project-settings receipts", () => {
    const label = mutable({
      id: "label-1",
      name: "Urgent",
      key: "urgent",
      color: "red",
      createdAt: at,
      updatedAt: at,
      taskId: null,
      workspaceId: "ws-1",
      projectId: null,
    } as const);
    expect(
      createdLabelReceiptMatches(
        { name: "Urgent", color: "red", workspaceId: "ws-1", key: "urgent" },
        label,
      ),
    ).toBe(true);
    expect(
      createdLabelReceiptMatches(
        { name: "Urgent", color: "red", workspaceId: "ws-1", key: "urgent" },
        { ...label, color: "blue" },
      ),
    ).toBe(true);
    expect(
      attachedLabelReceiptMatches(
        { taskId: "task-1" },
        { ...label, taskId: "task-1" },
        "label-1",
        { ...label, taskId: "task-1" },
      ),
    ).toBe(true);
    expect(
      attachedLabelReceiptMatches(
        { taskId: "task-1" },
        { ...label, taskId: "task-1" },
        "label-2",
      ),
    ).toBe(false);
    expect(
      attachedLabelReceiptMatches(
        { taskId: "task-1" },
        {
          ...label,
          id: "task-label-1",
          key: null,
          taskId: "task-1",
        },
        "label-1",
        label,
      ),
    ).toBe(true);
    expect(
      updatedLabelReceiptMatches(
        { name: "Urgent", color: "red" },
        label,
        "label-1",
      ),
    ).toBe(true);
    expect(
      projectLabelReceiptMatches(
        { name: "Urgent", color: "red" },
        { ...label, projectId: "project-1" },
        "project-1",
        "label-1",
      ),
    ).toBe(true);
    expect(
      projectLabelReceiptMatches(
        { name: "Urgent", color: "red" },
        { ...label, projectId: "project-2" },
        "project-1",
        "label-1",
      ),
    ).toBe(false);

    const settings = mutable({
      workspaceId: "ws-1",
      defaultSlaPolicyId: "policy-1",
      defaultServiceCalendarId: null,
      enabledStateTemplateIds: ["state-1"],
      version: 4,
    } as const);
    expect(
      updatedWorkspaceProjectSettingsReceiptMatches(
        { expectedVersion: 3, defaultSlaPolicyId: "policy-1" },
        settings,
        "ws-1",
      ),
    ).toBe(true);
    expect(
      updatedWorkspaceProjectSettingsReceiptMatches(
        { expectedVersion: 3, defaultSlaPolicyId: "policy-1" },
        { ...settings, version: 6 },
        "ws-1",
      ),
    ).toBe(false);

    const template = mutable({
      id: "state-1",
      key: "triage",
      name: "Triage",
      group: "unstarted",
      enabled: true,
    } as const);
    expect(
      createdStateTemplateReceiptMatches(
        {
          expectedVersion: 3,
          key: "triage",
          name: "Triage",
          group: "unstarted",
        },
        template,
      ),
    ).toBe(true);
    expect(
      updatedStateTemplateReceiptMatches(
        { expectedVersion: 3, enabled: true },
        template,
        "state-1",
      ),
    ).toBe(true);
    expect(
      updatedStateTemplateReceiptMatches(
        { expectedVersion: 3, enabled: true },
        { ...template, enabled: false },
        "state-1",
      ),
    ).toBe(false);
  });
});

describe("Batch B2A live replay revalidation", () => {
  const fieldReceipt = mutable({
    id: "field-1",
    workspaceId: "ws-1",
    sectionId: "section-1",
    entityType: "work_item",
    key: "severity",
    name: "Severity",
    format: "select",
    options: [],
    defaultValue: null,
    helpText: null,
    customerVisible: false,
    visibilityCondition: null,
    position: 0,
    deletedAt: null,
    createdAt: at,
    updatedAt: at,
    visibility: [],
  } as const);
  const liveField = mutable({
    ...fieldReceipt,
    createdAt: date,
    updatedAt: date,
    deletedAt: null,
  });

  function fieldContext(receipt: unknown = fieldReceipt) {
    return replayContext({
      body: { name: "Severity" },
      receipt,
      params: { id: "field-1" },
      variables: { workspaceId: "ws-1" },
    });
  }

  it("accepts a custom-field replay when the live reachable row still matches exactly", async () => {
    vi.mocked(getField).mockResolvedValue(liveField as never);
    const context = fieldContext();

    await revalidateUpdateCustomFieldReplay(context, async () => {});

    expect(getField).toHaveBeenCalledWith("field-1", "ws-1");
    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("fails closed with 409 and strips the marker when the live custom field drifted", async () => {
    vi.mocked(getField).mockResolvedValue({
      ...liveField,
      name: "Changed",
    } as never);
    const context = fieldContext();

    await expect(
      revalidateUpdateCustomFieldReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "custom_field_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("denies a custom-field replay when the live row is no longer visible", async () => {
    vi.mocked(getField).mockResolvedValue(undefined as never);
    const context = fieldContext();

    await expect(
      revalidateUpdateCustomFieldReplay(context, async () => {}),
    ).rejects.toMatchObject({ status: 404 });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("accepts a custom-field reorder only while the live active field set is exact", async () => {
    vi.mocked(listFields).mockResolvedValue([liveField] as never);
    vi.mocked(listSections).mockResolvedValue([{ id: "section-1" }] as never);
    const input = {
      workspaceId: "ws-1",
      sections: [{ sectionId: "section-1", fieldIds: ["field-1"] }],
    };
    const context = replayContext({ body: input, receipt: { ok: true } });

    await revalidateReorderCustomFieldsReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");

    vi.mocked(listFields).mockResolvedValue([
      liveField,
      { ...liveField, id: "field-2", position: 1 },
    ] as never);
    const drifted = replayContext({ body: input, receipt: { ok: true } });
    await expect(
      revalidateReorderCustomFieldsReplay(drifted, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "custom_field_replay_result_unavailable",
    });
    expect(drifted.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("rechecks live customer-organisation write access before accepting a replay", async () => {
    const organisation = mutable({
      id: "org-1",
      key: "acme",
      name: "Acme",
      active: true,
      portalAccess: false,
      defaultCustomerVisibility: "private",
      profileEtag: "etag-2",
    } as const);
    vi.mocked(readReachedOrganisationProfiles).mockResolvedValue([
      organisation,
    ] as never);
    vi.mocked(getActiveStaffPerson).mockResolvedValue([
      { id: "person-1" },
    ] as never);
    vi.mocked(workspaceWriteAccess).mockResolvedValue("shared" as never);
    const context = replayContext({
      body: { name: "Acme", expectedProfileEtag: "etag-1" },
      receipt: { data: organisation },
      params: { workspaceId: "ws-1", id: "org-1" },
    });

    await expect(
      revalidatePatchCustomerOrganisationReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 403,
      message: "managed_by_instance_admin",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);

    vi.mocked(workspaceWriteAccess).mockResolvedValue("ok" as never);
    const accepted = replayContext({
      body: { name: "Acme", expectedProfileEtag: "etag-1" },
      receipt: { data: organisation },
      params: { workspaceId: "ws-1", id: "org-1" },
    });
    await revalidatePatchCustomerOrganisationReplay(accepted, async () => {});
    expect(accepted.res.headers.get("idempotent-replayed")).toBe("true");

    vi.mocked(getActiveStaffPerson).mockResolvedValue([] as never);
    vi.mocked(workspaceWriteAccess).mockResolvedValue("ok" as never);
    const inactive = replayContext({
      body: { name: "Acme", expectedProfileEtag: "etag-1" },
      receipt: { data: organisation },
      params: { workspaceId: "ws-1", id: "org-1" },
    });
    await expect(
      revalidatePatchCustomerOrganisationReplay(inactive, async () => {}),
    ).rejects.toMatchObject({ status: 403, message: "Forbidden" });
    expect(inactive.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("recomputes the live dashboard detail and rejects a visibility-dependent receipt mismatch", async () => {
    const dashboardReceipt = mutable({
      id: "dash-1",
      workspaceId: "ws-1",
      ownerId: "person-1",
      name: "Operations",
      scope: "personal",
      isDefault: false,
      version: 4,
      canEdit: true,
      widgetCount: 1,
      createdAt: at,
      updatedAt: at,
      widgets: [
        {
          id: "widget-1",
          reportKey: "resolution-time",
          savedViewId: null,
          chartType: "bar",
          filters: {},
          x: 0,
          y: 0,
          w: 6,
          h: 4,
        },
      ],
    } as const);
    vi.mocked(identityOf).mockResolvedValue({ personId: "person-1" } as never);
    vi.mocked(holds).mockResolvedValue(true as never);
    vi.mocked(getDashboard).mockResolvedValue({
      id: "dash-1",
      ownerId: "person-1",
      scope: "personal",
      workspaceId: "ws-1",
    } as never);
    vi.mocked(listWidgets).mockResolvedValue([] as never);
    vi.mocked(detail).mockResolvedValue({
      ...dashboardReceipt,
      canEdit: false,
    } as never);
    const context = replayContext({
      body: { version: 3, name: "Operations" },
      receipt: dashboardReceipt,
      params: { id: "dash-1" },
      variables: { workspaceId: "ws-1" },
    });

    await expect(
      revalidateUpdateDashboardReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "dashboard_replay_result_unavailable",
    });
    expect(detail).toHaveBeenCalledOnce();
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("accepts a dashboard replay when the recomputed live detail is identical", async () => {
    const dashboardReceipt = mutable({
      id: "dash-1",
      workspaceId: "ws-1",
      ownerId: "person-1",
      name: "Operations",
      scope: "personal",
      isDefault: false,
      version: 4,
      canEdit: true,
      widgetCount: 0,
      createdAt: at,
      updatedAt: at,
      widgets: [],
    } as const);
    vi.mocked(identityOf).mockResolvedValue({ personId: "person-1" } as never);
    vi.mocked(holds).mockResolvedValue(true as never);
    vi.mocked(getDashboard).mockResolvedValue({
      id: "dash-1",
      ownerId: "person-1",
      scope: "personal",
      workspaceId: "ws-1",
    } as never);
    vi.mocked(listWidgets).mockResolvedValue([] as never);
    vi.mocked(detail).mockResolvedValue({ ...dashboardReceipt } as never);
    const context = replayContext({
      body: { version: 3, name: "Operations" },
      receipt: dashboardReceipt,
      params: { id: "dash-1" },
      variables: { workspaceId: "ws-1" },
    });

    await revalidateUpdateDashboardReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });
});

describe("Batch B2A middleware coverage across remaining modules", () => {
  const announcement = mutable({
    id: "ann-1",
    workspaceId: "ws-1",
    title: "Maintenance",
    body: "Saturday",
    severity: "maintenance",
    audience: "projects",
    organisations: [],
    projects: [{ id: "project-1", name: "Support" }],
    startsAt: at,
    endsAt: null,
    publishedAt: null,
    version: 2,
    createdAt: at,
    updatedAt: at,
    reachesAudience: true,
  } as const);

  function announcementContext(receipt: unknown = announcement) {
    return replayContext({
      body: { version: 1, title: "Maintenance" },
      receipt,
      params: { id: "ann-1" },
      variables: { workspaceId: "ws-1", userId: "user-1" },
    });
  }

  function mockAnnouncementReach() {
    vi.mocked(listReachOf).mockReturnValue({
      reachableProjectIds: vi.fn(async () => []),
    } as never);
  }

  it("accepts an announcement replay when the live row still matches exactly", async () => {
    mockAnnouncementReach();
    vi.mocked(requireServiceCatalogue).mockResolvedValue(undefined as never);
    vi.mocked(getAnnouncement).mockResolvedValue({ ...announcement } as never);
    const context = announcementContext();

    await revalidateUpdateAnnouncementReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("fails closed when reachesAudience flips on the live announcement", async () => {
    mockAnnouncementReach();
    vi.mocked(requireServiceCatalogue).mockResolvedValue(undefined as never);
    vi.mocked(getAnnouncement).mockResolvedValue({
      ...announcement,
      reachesAudience: false,
    } as never);
    const context = announcementContext();

    await expect(
      revalidateUpdateAnnouncementReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "announcement_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("propagates the catalogue-off denial and strips the replay marker", async () => {
    mockAnnouncementReach();
    vi.mocked(requireServiceCatalogue).mockRejectedValueOnce(
      new HTTPException(409, { message: "feature_disabled" }),
    );
    const context = announcementContext();

    await expect(
      revalidateUpdateAnnouncementReplay(context, async () => {}),
    ).rejects.toMatchObject({ status: 409, message: "feature_disabled" });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  const cannedResponse = mutable({
    id: "cr-1",
    workspaceId: "ws-1",
    name: "Greeting",
    body: { text: "Hello" },
    visibilityDefault: "internal",
    createdBy: "user-1",
    createdAt: at,
    updatedAt: at,
  } as const);
  const liveCannedResponse = {
    ...cannedResponse,
    createdAt: date,
    updatedAt: date,
  };

  function cannedResponseContext(receipt: unknown = cannedResponse) {
    return replayContext({
      body: { name: "Greeting" },
      receipt,
      params: { id: "cr-1" },
      variables: { workspaceId: "ws-1", userId: "user-1" },
    });
  }

  it("accepts a canned-response replay while the live row matches", async () => {
    vi.mocked(resolveCallerIdentity).mockResolvedValue({ id: "x" } as never);
    vi.mocked(listCannedResponsesForManagement).mockResolvedValue([
      liveCannedResponse,
    ] as never);
    const context = cannedResponseContext();

    await revalidateUpdateCannedResponseReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("fails closed when the live canned-response timestamp drifted", async () => {
    vi.mocked(resolveCallerIdentity).mockResolvedValue({ id: "x" } as never);
    vi.mocked(listCannedResponsesForManagement).mockResolvedValue([
      {
        ...liveCannedResponse,
        updatedAt: new Date("2026-02-01T00:00:00.000Z"),
      },
    ] as never);
    const context = cannedResponseContext();

    await expect(
      revalidateUpdateCannedResponseReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "canned_response_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("returns 404 for an empty column reorder on a soft-deleted project", async () => {
    vi.mocked(getProjectWorkspaceId).mockRejectedValue(
      new HTTPException(404, { message: "Project not found" }),
    );
    vi.mocked(resolveCallerIdentity).mockResolvedValue({ id: "x" } as never);
    vi.mocked(listProjectColumnsOrdered).mockResolvedValue([] as never);
    const context = replayContext({
      body: { columns: [] },
      receipt: [],
      params: { projectId: "project-1" },
    });

    await expect(
      revalidateReorderColumnsReplay(context, async () => {}),
    ).rejects.toMatchObject({ status: 404, message: "Project not found" });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
    expect(listProjectColumnsOrdered).not.toHaveBeenCalled();
  });

  it("accepts an empty column reorder while the project is live", async () => {
    vi.mocked(getProjectWorkspaceId).mockResolvedValue("ws-1" as never);
    vi.mocked(resolveCallerIdentity).mockResolvedValue({ id: "x" } as never);
    vi.mocked(listProjectColumnsOrdered).mockResolvedValue([] as never);
    const context = replayContext({
      body: { columns: [] },
      receipt: [],
      params: { projectId: "project-1" },
    });

    await revalidateReorderColumnsReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  const labelRow = {
    id: "label-1",
    name: "Urgent",
    key: "urgent",
    color: "red",
    createdAt: date,
    updatedAt: date,
    taskId: null,
    workspaceId: "ws-1",
    projectId: null,
  };
  const copiedLabelRow = {
    ...labelRow,
    id: "copy-1",
    key: null,
    taskId: "task-1",
  };
  const copiedLabelReceipt = mutable({
    id: "copy-1",
    name: "Urgent",
    key: null,
    color: "red",
    createdAt: at,
    updatedAt: at,
    taskId: "task-1",
    workspaceId: "ws-1",
    projectId: null,
  } as const);

  function mockLabelRows(sourceName = "Urgent") {
    vi.mocked(resolveRequestIdentity).mockResolvedValue({ id: "x" } as never);
    vi.mocked(findLabelById).mockImplementation((async (
      _identity: unknown,
      id: string,
    ) => {
      if (id === "label-1") return { ...labelRow, name: sourceName };
      if (id === "copy-1") return copiedLabelRow;
      return undefined;
    }) as never);
  }

  function attachContext() {
    return replayContext({
      body: { taskId: "task-1" },
      receipt: copiedLabelReceipt,
      params: { id: "label-1" },
    });
  }

  it("accepts a label attach replay for a catalogue copy that still matches", async () => {
    mockLabelRows();
    const context = attachContext();

    await revalidateAttachLabelReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("fails closed when the attach source label drifted from the copied receipt", async () => {
    mockLabelRows("Renamed");
    const context = attachContext();

    await expect(
      revalidateAttachLabelReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "label_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  const calendar = mutable({
    id: "cal-1",
    workspaceId: "ws-1",
    key: "support-hours",
    name: "Support hours",
    timezone: "UTC",
    windows: {},
    holidays: [],
    version: 2,
    createdAt: at,
    updatedAt: at,
  } as const);
  const liveCalendar = { ...calendar, createdAt: date, updatedAt: date };
  const importedHolidays = [
    { date: "2026-12-24", name: "Christmas Eve" },
    { date: "2026-12-25", name: "Christmas Day" },
  ];
  const importCalendar = { ...calendar, holidays: importedHolidays };
  const liveImportCalendar = {
    ...liveCalendar,
    holidays: importedHolidays,
  };
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//TaskDesk//Test//EN",
    "BEGIN:VEVENT",
    "UID:one@example.test",
    "DTSTAMP:20261003T120000Z",
    "DTSTART;VALUE=DATE:20261224",
    "SUMMARY:Christmas Eve",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:two@example.test",
    "DTSTAMP:20261003T120000Z",
    "DTSTART;VALUE=DATE:20261225",
    "SUMMARY:Christmas Day",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  function importContext(importedCount: number, duplicateCount: number) {
    return replayContext({
      body: { ics },
      receipt: {
        calendar: importCalendar,
        importedCount,
        duplicateCount,
        affectedWorkItemCount: 0,
      },
      params: { id: "cal-1" },
      variables: { workspaceId: "ws-1" },
    });
  }

  it("accepts a holiday import replay when imported and duplicate counts cover the file", async () => {
    vi.mocked(getCalendar).mockResolvedValue(liveImportCalendar as never);
    const context = importContext(1, 1);

    await revalidateImportServiceCalendarHolidaysReplay(
      context,
      async () => {},
    );

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("fails closed when the import counts no longer cover the parsed file", async () => {
    vi.mocked(getCalendar).mockResolvedValue(liveImportCalendar as never);
    const context = importContext(1, 0);

    await expect(
      revalidateImportServiceCalendarHolidaysReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "service_calendar_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  const goal = mutable({
    metric: "resolution",
    workItemTypeId: "type-1",
    priority: "high",
    targetMinutes: 480,
  } as const);
  const draftVersion = mutable({
    id: "version-1",
    number: 1,
    calendarId: "cal-1",
    atRiskThresholdPct: 75,
    effectiveFrom: null,
    goals: [goal],
  });
  const policy = mutable({
    id: "policy-1",
    workspaceId: "ws-1",
    key: "standard",
    name: "Standard",
    description: null,
    version: 2,
    createdAt: at,
    updatedAt: at,
    activeVersion: null,
    draftVersion,
  } as const);
  const livePolicy = {
    ...policy,
    createdAt: date,
    updatedAt: date,
    draftVersion: { ...draftVersion, goals: [goal] },
  };

  function policyContext(body: unknown) {
    return replayContext({
      body,
      receipt: policy,
      params: { id: "policy-1" },
      variables: { workspaceId: "ws-1" },
    });
  }

  it("accepts an sla-policy replay while the live policy matches", async () => {
    vi.mocked(getPolicy).mockResolvedValue(livePolicy as never);
    const context = policyContext({ goals: [goal] });

    await revalidateUpdateSlaPolicyReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("translates a 422 from goal revalidation into a fail-closed 409", async () => {
    vi.mocked(getPolicy).mockResolvedValue(livePolicy as never);
    const context = policyContext({ goals: [goal, goal] });

    await expect(
      revalidateUpdateSlaPolicyReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "sla_policy_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("fails closed when an added team member is no longer active", async () => {
    vi.mocked(listMembers).mockResolvedValue([
      {
        personId: "person-1",
        isLead: false,
        allocationPct: null,
        active: false,
      },
    ] as never);
    vi.mocked(findTeamMemberCandidate).mockResolvedValue({
      person: {
        id: "person-1",
        side: "staff",
        active: true,
        userId: "user-1",
      },
      isWorkspaceMember: true,
    } as never);
    const context = replayContext({
      body: { personId: "person-1", isLead: false },
      receipt: { ok: true },
      params: { id: "team-1" },
      variables: { workspaceId: "ws-1" },
    });

    await expect(
      revalidateAddTeamMemberReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "team_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("accepts a team member add replay while the member is live and active", async () => {
    vi.mocked(listMembers).mockResolvedValue([
      {
        personId: "person-1",
        isLead: false,
        allocationPct: null,
        active: true,
      },
    ] as never);
    vi.mocked(findTeamMemberCandidate).mockResolvedValue({
      person: {
        id: "person-1",
        side: "staff",
        active: true,
        userId: "user-1",
      },
      isWorkspaceMember: true,
    } as never);
    const context = replayContext({
      body: { personId: "person-1", isLead: false },
      receipt: { ok: true },
      params: { id: "team-1" },
      variables: { workspaceId: "ws-1" },
    });

    await revalidateAddTeamMemberReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });
});

describe("Batch B2A status-201 replay validation", () => {
  const organisation = mutable({
    id: "org-1",
    key: "acme",
    name: "Acme",
    active: true,
    portalAccess: false,
    defaultCustomerVisibility: "private",
    profileEtag: "etag-1",
  } as const);

  function createOrganisationContext(receipt: unknown = organisation) {
    return replayContext({
      body: {
        name: "Acme",
        key: "acme",
        defaultCustomerVisibility: "private",
      },
      receipt: { data: receipt },
      params: { workspaceId: "ws-1" },
      status: 201,
    });
  }

  function mockOrganisationLive() {
    vi.mocked(readReachedOrganisationProfiles).mockResolvedValue([
      organisation,
    ] as never);
    vi.mocked(getActiveStaffPerson).mockResolvedValue([
      { id: "person-1" },
    ] as never);
    vi.mocked(workspaceWriteAccess).mockResolvedValue("ok" as never);
  }

  it("validates a 201 customer-organisation create replay", async () => {
    mockOrganisationLive();
    const context = createOrganisationContext();

    await revalidateCreateCustomerOrganisationReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("fails closed on a 201 replay when the created organisation drifted", async () => {
    mockOrganisationLive();
    const context = createOrganisationContext({
      ...organisation,
      profileEtag: "etag-2",
    });

    await expect(
      revalidateCreateCustomerOrganisationReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "customer_organisation_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("validates a 201 dashboard create replay", async () => {
    const dashboardReceipt = mutable({
      id: "dash-1",
      workspaceId: "ws-1",
      ownerId: "person-1",
      name: "Operations",
      scope: "personal",
      isDefault: false,
      version: 1,
      canEdit: true,
      widgetCount: 0,
      createdAt: at,
      updatedAt: at,
      widgets: [],
    } as const);
    vi.mocked(identityOf).mockResolvedValue({ personId: "person-1" } as never);
    vi.mocked(holds).mockResolvedValue(true as never);
    vi.mocked(getDashboard).mockResolvedValue({
      id: "dash-1",
      ownerId: "person-1",
      scope: "personal",
      workspaceId: "ws-1",
    } as never);
    vi.mocked(listWidgets).mockResolvedValue([] as never);
    vi.mocked(detail).mockResolvedValue({ ...dashboardReceipt } as never);
    const context = replayContext({
      body: { workspaceId: "ws-1", name: "Operations", scope: "personal" },
      receipt: dashboardReceipt,
      status: 201,
    });

    await revalidateCreateDashboardReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  const template = mutable({
    id: "state-1",
    key: "triage",
    name: "Triage",
    group: "unstarted",
    enabled: true,
  } as const);

  it("validates a 201 state-template create replay", async () => {
    vi.mocked(findReplayWorkspaceStateTemplate).mockResolvedValue({
      ...template,
      deletedAt: null,
    } as never);
    const context = replayContext({
      body: {
        expectedVersion: 3,
        key: "triage",
        name: "Triage",
        group: "unstarted",
      },
      receipt: template,
      params: { workspaceId: "ws-1" },
      status: 201,
    });

    await revalidateCreateWorkspaceStateTemplateReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });
});

describe("Batch B2A malformed and drifted replay inputs", () => {
  const team = mutable({
    id: "team-1",
    workspaceId: "ws-1",
    name: "Platform",
    isCab: false,
    capacityDaysPerWeek: null,
    memberCount: 0,
    createdAt: at,
  } as const);

  function teamCreateContext(
    overrides: Partial<{
      body: unknown;
      malformedBody: boolean;
      receipt: unknown;
      receiptRaw: string;
    }> = {},
  ) {
    return replayContext({
      body: { workspaceId: "ws-1", name: "Platform" },
      receipt: team,
      ...overrides,
    });
  }

  it("fails closed when the replayed request body is malformed JSON", async () => {
    const context = teamCreateContext({ malformedBody: true });

    await expect(
      revalidateCreateTeamReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "team_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("fails closed when the parked receipt is not valid JSON", async () => {
    const context = teamCreateContext({ receiptRaw: "{not json" });

    await expect(
      revalidateCreateTeamReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "team_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("fails closed when the parked receipt carries extra keys", async () => {
    const context = teamCreateContext({
      receipt: { ...team, unexpected: true },
    });

    await expect(
      revalidateCreateTeamReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "team_replay_result_unavailable",
    });
    expect(getTeam).not.toHaveBeenCalled();
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("accepts a well-formed create replay and rechecks the live team row", async () => {
    vi.mocked(getTeam).mockResolvedValue({
      ...team,
      createdAt: date,
    } as never);
    const context = teamCreateContext();

    await revalidateCreateTeamReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });
});

describe("Batch B2A state-template delete drift", () => {
  const deleteReceipt = { deleted: true as const, id: "state-1", version: 4 };

  function deleteContext() {
    return replayContext({
      receipt: deleteReceipt,
      params: { workspaceId: "ws-1", stateTemplateId: "state-1" },
      query: { expectedVersion: "3" },
    });
  }

  function mockDeleteLive(
    settingsVersion: number,
    deletedAt: string | null | Date,
  ) {
    vi.mocked(readReplayWorkspaceProjectSettings).mockResolvedValue({
      workspaceId: "ws-1",
      defaultSlaPolicyId: null,
      defaultServiceCalendarId: null,
      enabledStateTemplateIds: [],
      version: settingsVersion,
    } as never);
    vi.mocked(findReplayWorkspaceStateTemplate).mockResolvedValue({
      id: "state-1",
      key: "triage",
      name: "Triage",
      group: "unstarted",
      enabled: false,
      deletedAt,
    } as never);
  }

  it("accepts a state-template delete replay while the deletion still holds", async () => {
    mockDeleteLive(4, date);
    const context = deleteContext();

    await revalidateDeleteWorkspaceStateTemplateReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("fails closed when the template row is no longer deleted", async () => {
    mockDeleteLive(4, null);
    const context = deleteContext();

    await expect(
      revalidateDeleteWorkspaceStateTemplateReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "workspace_project_settings_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("fails closed when the settings version moved past the replayed delete", async () => {
    mockDeleteLive(5, date);
    const context = deleteContext();

    await expect(
      revalidateDeleteWorkspaceStateTemplateReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "workspace_project_settings_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });
});

describe("Batch B2A round-two hardening regressions", () => {
  const serializedAnnouncement = mutable({
    id: "ann-1",
    workspaceId: "ws-1",
    title: "Maintenance",
    body: "Saturday",
    severity: "maintenance",
    audience: "projects",
    organisations: [],
    projects: [{ id: "project-1", name: "Support" }],
    startsAt: at,
    endsAt: null,
    publishedAt: null,
    version: 1,
    createdAt: at,
    updatedAt: at,
    reachesAudience: true,
  } as const);

  it("M3 uses live target reach for an announcement create replay", async () => {
    vi.mocked(listReachOf).mockReturnValue({
      reachableProjectIds: vi.fn(
        async (
          _workspaceIds: string[],
          options?: { includeDeleted?: boolean },
        ) => (options?.includeDeleted ? ["project-1"] : []),
      ),
    } as never);
    vi.mocked(validateCreateAnnouncementTargets).mockImplementationOnce(
      async (input, reach) => {
        expect(reach.any).toEqual(["project-1"]);
        expect(reach.live).toEqual([]);
        if (input.projectIds.some((id) => !reach.live.includes(id)))
          throw new HTTPException(422, { message: "unknown_project_target" });
      },
    );
    const context = replayContext({
      body: {
        workspaceId: "ws-1",
        title: "Maintenance",
        body: "Saturday",
        severity: "maintenance",
        audience: "projects",
        organisationIds: [],
        projectIds: ["project-1"],
        startsAt: at,
      },
      receipt: serializedAnnouncement,
    });

    await expect(
      revalidateCreateAnnouncementReplay(context, async () => {}),
    ).rejects.toMatchObject({ status: 422, message: "unknown_project_target" });
    expect(validateCreateAnnouncementTargets).toHaveBeenCalledOnce();
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("R3 returns feature_disabled before target eligibility on an announcement create replay", async () => {
    vi.mocked(requireServiceCatalogue).mockRejectedValueOnce(
      new HTTPException(409, { message: "feature_disabled" }),
    );
    vi.mocked(listReachOf).mockReturnValue({
      reachableProjectIds: vi.fn(async () => []),
    } as never);
    vi.mocked(validateCreateAnnouncementTargets).mockRejectedValueOnce(
      new HTTPException(422, { message: "unknown_project_target" }),
    );
    try {
      const context = replayContext({
        body: {
          workspaceId: "ws-1",
          title: "Maintenance",
          body: "Saturday",
          severity: "maintenance",
          audience: "projects",
          organisationIds: [],
          projectIds: ["project-1"],
          startsAt: at,
        },
        receipt: serializedAnnouncement,
      });

      await expect(
        revalidateCreateAnnouncementReplay(context, async () => {}),
      ).rejects.toMatchObject({ status: 409, message: "feature_disabled" });
      expect(validateCreateAnnouncementTargets).not.toHaveBeenCalled();
      expect(context.res.headers.has("idempotent-replayed")).toBe(false);
    } finally {
      vi.mocked(validateCreateAnnouncementTargets).mockReset();
    }
  });

  it("L1 rejects a nested announcement target carrying an unknown key", async () => {
    const context = replayContext({
      body: { version: 1, title: "Maintenance" },
      receipt: {
        ...serializedAnnouncement,
        version: 2,
        projects: [{ id: "project-1", name: "Support", unexpected: true }],
      },
      params: { id: "ann-1" },
      variables: { workspaceId: "ws-1" },
    });

    await expect(
      revalidateUpdateAnnouncementReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "announcement_replay_result_unavailable",
    });
    expect(getAnnouncement).not.toHaveBeenCalled();
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  const legacyLabelReceipt = mutable({
    id: "copy-1",
    name: "Urgent",
    key: null,
    color: "red",
    createdAt: at,
    updatedAt: at,
    taskId: "task-1",
    workspaceId: "ws-1",
    projectId: null,
  } as const);

  function labelRowFixture(overrides: Record<string, unknown> = {}) {
    return {
      id: "label-1",
      name: "Urgent",
      key: "urgent",
      color: "blue",
      createdAt: date,
      updatedAt: date,
      taskId: null,
      workspaceId: "ws-1",
      projectId: null,
      ...overrides,
    };
  }

  it("M2 allows a resolve-existing project catalogue create with a different stored color", () => {
    const receipt = {
      ...legacyLabelReceipt,
      id: "project-label-1",
      taskId: null,
      projectId: "project-1",
      color: "blue",
    };
    expect(
      projectLabelReceiptMatches(
        { name: "Urgent", color: "red" },
        receipt,
        "project-1",
      ),
    ).toBe(true);
  });

  it("M2 accepts a project catalogue create replay for a resolve-existing color", async () => {
    const receipt = {
      ...legacyLabelReceipt,
      id: "project-label-1",
      taskId: null,
      projectId: "project-1",
      color: "blue",
    };
    vi.mocked(resolveRequestIdentity).mockResolvedValue({ id: "x" } as never);
    vi.mocked(listProjectLabels).mockResolvedValue([
      labelRowFixture({
        id: "project-label-1",
        key: null,
        color: "blue",
        projectId: "project-1",
      }),
    ] as never);
    const context = replayContext({
      body: { name: "Urgent", color: "red" },
      receipt,
      params: { projectId: "project-1" },
    });

    await revalidateCreateProjectLabelReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("M2 accepts an attach copy when the resolved task label kept its existing color", async () => {
    vi.mocked(resolveRequestIdentity).mockResolvedValue({ id: "x" } as never);
    vi.mocked(findLabelById).mockImplementation((async (
      _identity: unknown,
      id: string,
    ) => {
      if (id === "label-1") return labelRowFixture({ color: "blue" });
      if (id === "copy-1")
        return labelRowFixture({
          id: "copy-1",
          key: null,
          color: "red",
          taskId: "task-1",
        });
      return undefined;
    }) as never);
    const context = replayContext({
      body: { taskId: "task-1" },
      receipt: legacyLabelReceipt,
      params: { id: "label-1" },
    });

    await revalidateAttachLabelReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("M2 returns 404 when the attach source row is missing", async () => {
    vi.mocked(resolveRequestIdentity).mockResolvedValue({ id: "x" } as never);
    vi.mocked(findLabelById).mockResolvedValue(undefined as never);
    const context = replayContext({
      body: { taskId: "task-1" },
      receipt: legacyLabelReceipt,
      params: { id: "label-1" },
    });

    await expect(
      revalidateAttachLabelReplay(context, async () => {}),
    ).rejects.toMatchObject({ status: 404, message: "Label not found" });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("M4 rechecks the organisation-create switch and returns its 403 denial", async () => {
    vi.mocked(getActiveStaffPerson).mockResolvedValue([
      { id: "person-1" },
    ] as never);
    vi.mocked(readOrganisationManagerSettings).mockResolvedValueOnce({
      mayCreate: false,
      cap: 10,
    } as never);
    const context = replayContext({
      body: {
        name: "Acme",
        key: "acme",
        defaultCustomerVisibility: "private",
      },
      receipt: {
        data: {
          id: "org-1",
          key: "acme",
          name: "Acme",
          active: true,
          portalAccess: false,
          defaultCustomerVisibility: "private",
          profileEtag: "etag-1",
        },
      },
      params: { workspaceId: "ws-1" },
      status: 201,
    });

    await expect(
      revalidateCreateCustomerOrganisationReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 403,
      message: "workspace_organisation_create_disabled",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  const dashboardWidgetInput = {
    savedViewId: "view-1",
    chartType: "bar" as const,
    filters: {},
    x: 0,
    y: 0,
    w: 6,
    h: 4,
  };
  const dashboardWidgetReceipt = {
    id: "widget-1",
    reportKey: null,
    savedViewId: "view-1",
    chartType: "bar" as const,
    filters: {},
    x: 0,
    y: 0,
    w: 6,
    h: 4,
  };

  function dashboardReceipt(
    version: number,
    widgets = [dashboardWidgetReceipt],
  ) {
    return mutable({
      id: "dash-1",
      workspaceId: "ws-1",
      ownerId: "person-1",
      name: "Operations",
      scope: "personal",
      isDefault: false,
      version,
      canEdit: true,
      widgetCount: widgets.length,
      createdAt: at,
      updatedAt: at,
      widgets,
    } as const);
  }

  function mockDashboardIdentity() {
    vi.mocked(identityOf).mockResolvedValue({ personId: "person-1" } as never);
    vi.mocked(holds).mockResolvedValue(true as never);
  }

  it("M5 fails a dashboard create replay when the saved view is no longer a chart", async () => {
    mockDashboardIdentity();
    vi.mocked(checkWidgets).mockRejectedValueOnce(
      new HTTPException(422, { message: "saved_view_not_chart" }),
    );
    const context = replayContext({
      body: {
        workspaceId: "ws-1",
        name: "Operations",
        scope: "personal",
        widgets: [dashboardWidgetInput],
      },
      receipt: dashboardReceipt(1),
      status: 201,
    });

    await expect(
      revalidateCreateDashboardReplay(context, async () => {}),
    ).rejects.toMatchObject({ status: 422, message: "saved_view_not_chart" });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("M5 fails a dashboard layout replay when the saved view is no longer a chart", async () => {
    mockDashboardIdentity();
    vi.mocked(getDashboard).mockResolvedValue({
      id: "dash-1",
      ownerId: "person-1",
      scope: "personal",
      workspaceId: "ws-1",
    } as never);
    vi.mocked(listWidgets).mockResolvedValue([] as never);
    vi.mocked(checkWidgets).mockRejectedValueOnce(
      new HTTPException(422, { message: "saved_view_not_chart" }),
    );
    const context = replayContext({
      body: { version: 3, widgets: [dashboardWidgetInput] },
      receipt: dashboardReceipt(4),
      params: { id: "dash-1" },
      variables: { workspaceId: "ws-1" },
    });

    await expect(
      revalidateUpdateDashboardReplay(context, async () => {}),
    ).rejects.toMatchObject({ status: 422, message: "saved_view_not_chart" });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("L3 preserves the primary 403 dashboard edit denial", async () => {
    mockDashboardIdentity();
    vi.mocked(getDashboard).mockResolvedValue({
      id: "dash-1",
      ownerId: "person-2",
      scope: "personal",
      workspaceId: "ws-1",
    } as never);
    const context = replayContext({
      body: { version: 3, name: "Operations" },
      receipt: dashboardReceipt(4, []),
      params: { id: "dash-1" },
      variables: { workspaceId: "ws-1" },
    });

    await expect(
      revalidateUpdateDashboardReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 403,
      message: "Insufficient permissions",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("L3 preserves the primary 404 when a current dashboard widget is invisible", async () => {
    mockDashboardIdentity();
    vi.mocked(getDashboard).mockResolvedValue({
      id: "dash-1",
      ownerId: "person-1",
      scope: "personal",
      workspaceId: "ws-1",
    } as never);
    vi.mocked(listWidgets).mockResolvedValue([dashboardWidgetReceipt] as never);
    vi.mocked(visibleWidgets).mockResolvedValueOnce([] as never);
    const context = replayContext({
      body: { version: 3, name: "Operations" },
      receipt: dashboardReceipt(4, []),
      params: { id: "dash-1" },
      variables: { workspaceId: "ws-1" },
    });

    await expect(
      revalidateUpdateDashboardReplay(context, async () => {}),
    ).rejects.toMatchObject({ status: 404, message: "Dashboard not found" });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  const calendarBase = {
    id: "cal-1",
    workspaceId: "ws-1",
    key: "support-hours",
    name: "Support hours",
    timezone: "UTC",
    windows: {},
    version: 2,
  };
  const serializedCalendarBase = {
    ...calendarBase,
    holidays: [],
    createdAt: at,
    updatedAt: at,
  };

  function liveCalendarRow(holidays: unknown[], version = 2) {
    return {
      ...calendarBase,
      holidays,
      version,
      createdAt: date,
      updatedAt: date,
    } as never;
  }

  it("R3 rejects an unknown nested window key on a calendar update receipt", async () => {
    const windows = { mon: [{ from: 540, to: 1020 }] };
    vi.mocked(getCalendar).mockResolvedValue({
      ...calendarBase,
      windows,
      holidays: [],
      version: 3,
      createdAt: date,
      updatedAt: date,
    } as never);
    const context = replayContext({
      body: { windows },
      receipt: {
        ...serializedCalendarBase,
        windows: { mon: [{ from: 540, to: 1020, unexpected: true }] },
        version: 3,
        affectedWorkItemCount: 0,
      },
      params: { id: "cal-1" },
      variables: { workspaceId: "ws-1" },
    });

    await expect(
      revalidateUpdateServiceCalendarReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "service_calendar_replay_result_unavailable",
    });
    expect(getCalendar).not.toHaveBeenCalled();
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  function presetFacts() {
    const proposed = generateHolidayPreset("US", 2026);
    const preset = listHolidayPresets().find((entry) => entry.country === "US");
    if (!proposed || !preset) throw new Error("missing US preset fixture");
    return { proposed, preset };
  }

  function presetReceiptFixture(options: {
    preview: boolean;
    existing?: (date: string) => boolean;
    importedCount?: number;
    duplicateCount?: number;
    affectedWorkItemCount?: number;
    calendar?: unknown;
  }) {
    const { proposed, preset } = presetFacts();
    const existing = options.existing ?? (() => false);
    return {
      datasetVersion: HOLIDAY_PRESET_DATASET_VERSION,
      country: "US",
      year: 2026,
      notIncluded: preset.notIncluded,
      holidays: proposed.map((holiday) => ({
        date: holiday.date,
        name: holiday.name ?? "",
        existing: existing(holiday.date),
      })),
      applied: !options.preview,
      importedCount: options.importedCount ?? 0,
      duplicateCount: options.duplicateCount ?? 0,
      affectedWorkItemCount: options.affectedWorkItemCount ?? 0,
      calendar: options.calendar ?? null,
    };
  }

  function presetContext(
    receipt: unknown,
    preview: boolean,
    headers?: Record<string, string>,
  ) {
    return replayContext({
      body: { country: "US", year: 2026, preview },
      receipt,
      params: { id: "cal-1" },
      variables: { workspaceId: "ws-1" },
      headers,
    });
  }

  it("M6 accepts a holiday preset preview while live calendar facts are unchanged", async () => {
    vi.mocked(getCalendar).mockResolvedValue(liveCalendarRow([]));
    const context = presetContext(
      presetReceiptFixture({ preview: true }),
      true,
    );

    await revalidateServiceCalendarHolidayPresetReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("M6 rejects a preset preview when a dated holiday fact changed", async () => {
    const { proposed } = presetFacts();
    const first = proposed[0];
    if (!first) throw new Error("empty preset fixture");
    vi.mocked(getCalendar).mockResolvedValue(
      liveCalendarRow([{ date: first.date, name: first.name }]),
    );
    const context = presetContext(
      presetReceiptFixture({ preview: true }),
      true,
    );

    await expect(
      revalidateServiceCalendarHolidayPresetReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "service_calendar_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("M6 rejects a preset preview when an annually recurring holiday fact changed", async () => {
    const { proposed } = presetFacts();
    const first = proposed[0];
    if (!first) throw new Error("empty preset fixture");
    const [, month, day] = first.date.split("-").map(Number);
    vi.mocked(getCalendar).mockResolvedValue(
      liveCalendarRow([
        { recurs: "annually", month, day, name: "Recurring cover" },
      ]),
    );
    const context = presetContext(
      presetReceiptFixture({ preview: true }),
      true,
    );

    await expect(
      revalidateServiceCalendarHolidayPresetReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "service_calendar_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("R3 accepts a preset apply retry when a concurrent add made one existing false holiday duplicate", async () => {
    const { proposed } = presetFacts();
    const postCalendar = {
      ...serializedCalendarBase,
      holidays: proposed,
      version: 3,
    };
    vi.mocked(getCalendar).mockResolvedValue(liveCalendarRow(proposed, 3));
    const receipt = presetReceiptFixture({
      preview: false,
      importedCount: proposed.length - 1,
      duplicateCount: 1,
      calendar: postCalendar,
    });
    const context = presetContext(receipt, false);

    await revalidateServiceCalendarHolidayPresetReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("R3 accepts a preset apply retry when a concurrent removal made one existing true holiday import", async () => {
    const { proposed } = presetFacts();
    const postCalendar = {
      ...serializedCalendarBase,
      holidays: proposed,
      version: 3,
    };
    vi.mocked(getCalendar).mockResolvedValue(liveCalendarRow(proposed, 3));
    const receipt = presetReceiptFixture({
      preview: false,
      existing: () => true,
      importedCount: 1,
      duplicateCount: proposed.length - 1,
      calendar: postCalendar,
    });
    const context = presetContext(receipt, false);

    await revalidateServiceCalendarHolidayPresetReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("R3 rejects a preset apply when a proposed holiday identity is missing live", async () => {
    const { proposed } = presetFacts();
    const retained = proposed.slice(1);
    const postCalendar = {
      ...serializedCalendarBase,
      holidays: retained,
      version: 3,
    };
    vi.mocked(getCalendar).mockResolvedValue(liveCalendarRow(retained, 3));
    const receipt = presetReceiptFixture({
      preview: false,
      importedCount: 1,
      duplicateCount: proposed.length - 1,
      calendar: postCalendar,
    });
    const context = presetContext(receipt, false);

    await expect(
      revalidateServiceCalendarHolidayPresetReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "service_calendar_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("R3 rejects a preset apply when import and duplicate counts do not cover the proposal", async () => {
    const { proposed } = presetFacts();
    const postCalendar = {
      ...serializedCalendarBase,
      holidays: proposed,
      version: 3,
    };
    vi.mocked(getCalendar).mockResolvedValue(liveCalendarRow(proposed, 3));
    const receipt = presetReceiptFixture({
      preview: false,
      importedCount: proposed.length,
      duplicateCount: 1,
      calendar: postCalendar,
    });
    const context = presetContext(receipt, false);

    await expect(
      revalidateServiceCalendarHolidayPresetReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "service_calendar_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("R3 rejects a preset apply with work-item impact when nothing was imported", async () => {
    const { proposed } = presetFacts();
    const postCalendar = {
      ...serializedCalendarBase,
      holidays: proposed,
      version: 2,
    };
    vi.mocked(getCalendar).mockResolvedValue(liveCalendarRow(proposed, 2));
    const receipt = presetReceiptFixture({
      preview: false,
      importedCount: 0,
      duplicateCount: proposed.length,
      affectedWorkItemCount: 1,
      calendar: postCalendar,
    });
    const context = presetContext(receipt, false);

    await expect(
      revalidateServiceCalendarHolidayPresetReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "service_calendar_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("R3 rejects a preset apply when the receipt version does not match If-Match", async () => {
    const { proposed } = presetFacts();
    const postCalendar = {
      ...serializedCalendarBase,
      holidays: proposed,
      version: 3,
    };
    vi.mocked(getCalendar).mockResolvedValue(liveCalendarRow(proposed, 3));
    const receipt = presetReceiptFixture({
      preview: false,
      importedCount: proposed.length,
      duplicateCount: 0,
      calendar: postCalendar,
    });
    const context = presetContext(receipt, false, { "if-match": '"1"' });

    await expect(
      revalidateServiceCalendarHolidayPresetReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "service_calendar_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  const oneHolidayIcs = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//TaskDesk//Test//EN",
    "BEGIN:VEVENT",
    "UID:one@example.test",
    "DTSTAMP:20261003T120000Z",
    "DTSTART;VALUE=DATE:20261224",
    "SUMMARY:Christmas Eve",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  function holidayImportContext(
    receiptOverrides: Record<string, unknown>,
    calendarHolidays: unknown[] = [],
  ) {
    const receiptCalendar = {
      ...serializedCalendarBase,
      holidays: calendarHolidays,
    };
    return replayContext({
      body: { ics: oneHolidayIcs },
      receipt: {
        calendar: receiptCalendar,
        importedCount: 1,
        duplicateCount: 0,
        affectedWorkItemCount: 0,
        ...receiptOverrides,
      },
      params: { id: "cal-1" },
      variables: { workspaceId: "ws-1" },
    });
  }

  it("M7 rejects an import replay when an imported identity is missing live", async () => {
    vi.mocked(getCalendar).mockResolvedValue(liveCalendarRow([]));
    const context = holidayImportContext({});

    await expect(
      revalidateImportServiceCalendarHolidaysReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "service_calendar_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("M7 rejects impossible import work-item effects when nothing was imported", async () => {
    const holidays = [{ date: "2026-12-24", name: "Christmas Eve" }];
    vi.mocked(getCalendar).mockResolvedValue(liveCalendarRow(holidays));
    const context = holidayImportContext(
      {
        importedCount: 0,
        duplicateCount: 1,
        affectedWorkItemCount: 2,
      },
      holidays,
    );

    await expect(
      revalidateImportServiceCalendarHolidaysReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "service_calendar_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("M8 rejects a field reorder naming a deleted empty section", async () => {
    vi.mocked(listFields).mockResolvedValue([] as never);
    vi.mocked(listSections).mockResolvedValue([] as never);
    const context = replayContext({
      body: {
        workspaceId: "ws-1",
        sections: [{ sectionId: "deleted-empty-section", fieldIds: [] }],
      },
      receipt: { ok: true },
    });

    await expect(
      revalidateReorderCustomFieldsReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "custom_field_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("M9 rejects a member add when the person left the workspace", async () => {
    vi.mocked(listMembers).mockResolvedValue([
      {
        personId: "person-1",
        isLead: false,
        allocationPct: null,
        active: true,
      },
    ] as never);
    vi.mocked(findTeamMemberCandidate).mockResolvedValue({
      person: {
        id: "person-1",
        side: "staff",
        active: true,
        userId: "user-1",
      },
      isWorkspaceMember: false,
    } as never);
    const context = replayContext({
      body: { personId: "person-1", isLead: false },
      receipt: { ok: true },
      params: { id: "team-1" },
      variables: { workspaceId: "ws-1" },
    });

    await expect(
      revalidateAddTeamMemberReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 400,
      message: "The person is not a member of this workspace",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("L4 rejects a column reorder receipt whose positions descend", () => {
    const column = (
      id: string,
      position: number,
    ): Parameters<typeof reorderedColumnsReceiptMatches>[1][number] => ({
      id,
      projectId: "project-1",
      name: id,
      slug: id,
      position,
      icon: null,
      color: null,
      isFinal: false,
      createdAt: at,
      updatedAt: at,
    });

    expect(
      reorderedColumnsReceiptMatches(
        {
          columns: [
            { id: "first", position: 2 },
            { id: "second", position: 1 },
          ],
        },
        [column("first", 2), column("second", 1)],
        "project-1",
      ),
    ).toBe(false);
  });

  it("L2 rejects a 200 parked response on a 201 route", async () => {
    const context = replayContext({
      body: {
        expectedVersion: 3,
        key: "triage",
        name: "Triage",
        group: "unstarted",
      },
      receipt: {},
      params: { workspaceId: "ws-1" },
      status: 200,
    });

    await expect(
      revalidateCreateWorkspaceStateTemplateReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "workspace_project_settings_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("L2 rejects a 201 parked response on a 200 route", async () => {
    const context = replayContext({
      body: { workspaceId: "ws-1", name: "Platform" },
      receipt: {},
      status: 201,
    });

    await expect(
      revalidateCreateTeamReplay(context, async () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "team_replay_result_unavailable",
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("L2 leaves a 202 pending-action replay untouched", async () => {
    const context = replayContext({
      body: { workspaceId: "ws-1", name: "Platform" },
      receiptRaw: "not json",
      status: 202,
    });

    await revalidateCreateTeamReplay(context, async () => {});

    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
    expect(getTeam).not.toHaveBeenCalled();
  });
});
