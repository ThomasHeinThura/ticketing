import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@taskdesk/ui";
import { useTranslation } from "react-i18next";
import type { WorkflowValidation } from "@/fetchers/workflow";
import { HttpError } from "@/lib/http-error";
import type { Translate } from "@/lib/i18n/translate";
import { routes } from "@/lib/routes";
import type { NamedOption } from "./workflow-add-transition-dialog";

/** Every stranded key across the adopting projects, once each, in a stable order. */
export function stuckWorkItemKeys(report: WorkflowValidation): string[] {
  return [
    ...new Set(report.projects.flatMap((project) => project.stuckWorkItemKeys)),
  ].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

const PUBLISH_ERROR_KEYS: Record<string, string> = {
  workflow_version_strands_work_items:
    "settings:workflows.validation.publishStranded",
  workflow_version_scheduled_transition:
    "settings:workflows.validation.publishScheduledTransition",
  workflow_publish_conflict: "settings:workflows.validation.publishConflict",
  workflow_state_template_deleted:
    "settings:workflows.validation.publishTemplateDeleted",
};

/** The localized reason a publish attempt failed (`#1462`); `null` only when there is no error to show. */
export function publishRefusalMessage(
  error: unknown,
  t: Translate,
): string | null {
  if (!error) return null;
  if (error instanceof HttpError && error.status === 409) {
    const key = PUBLISH_ERROR_KEYS[error.message];
    if (key) return t(key);
  }
  return t("settings:workflows.validation.publishFailed");
}

const DEFAULT_MISSING = "no default state selected";
const DEFAULT_NOT_ENABLED =
  /^default state (\S+) is not one of the project's enabled states$/;
const NO_OUTBOUND = /^state (\S+) has no outbound transition in this workflow$/;
const STRICT_PROBLEM_KEYS: Record<string, string> = {
  "reachable states would have no usable outbound transition":
    "settings:workflows.validation.reachableStatesNoExit",
  "occupied states no longer resolve to an active project state":
    "settings:workflows.validation.occupiedStatesUnavailable",
  "the project has no usable default state":
    "settings:workflows.validation.noUsableDefaultState",
  "new work items cannot leave the project's default state":
    "settings:workflows.validation.defaultStateNoExit",
  "a usable transition's schedule_transition target is archived in this project":
    "settings:workflows.validation.scheduledTargetArchived",
};

/**
 * One adopting project's problems as sentences. The API's English strings embed state ids;
 * the known ones become translated sentences naming the state, and any other string has its
 * ids replaced by state names, so no raw id reaches the screen.
 */
export function projectProblemMessages(
  errors: string[],
  states: NamedOption[],
  t: Translate,
): string[] {
  const nameOf = (id: string) =>
    states.find((state) => state.id === id)?.name ??
    t("settings:workflows.validation.unknownState");
  return errors.map((error) => {
    if (error === DEFAULT_MISSING)
      return t("settings:workflows.validation.noDefaultState");
    const notEnabled = DEFAULT_NOT_ENABLED.exec(error);
    if (notEnabled)
      return t("settings:workflows.validation.defaultNotEnabled", {
        state: nameOf(notEnabled[1]),
      });
    const noOutbound = NO_OUTBOUND.exec(error);
    if (noOutbound)
      return t("settings:workflows.validation.stateNoOutbound", {
        state: nameOf(noOutbound[1]),
      });
    const strictKey = STRICT_PROBLEM_KEYS[error];
    if (strictKey) return t(strictKey);
    return states.reduce(
      (text, state) => text.split(state.id).join(state.name),
      error,
    );
  });
}

function Problems({
  title,
  ids,
  states,
}: {
  title: string;
  ids: string[];
  states: NamedOption[];
}) {
  if (ids.length === 0) return null;
  return (
    <div className="space-y-1">
      <p className="font-medium text-sm">{title}</p>
      <div className="flex flex-wrap gap-1">
        {ids.map((id) => (
          <Badge key={id} variant="outline">
            {states.find((state) => state.id === id)?.name ?? id}
          </Badge>
        ))}
      </div>
    </div>
  );
}

/**
 * `WF-9`: the validation report for a draft, including the work items a publish would
 * strand, each linking to the item. Publishing from here is allowed even when the report
 * lists problems, but the button says so: in-flight items are never migrated.
 */
export function WorkflowValidationDialog({
  open,
  onOpenChange,
  versionNumber,
  report,
  states,
  roles,
  projects,
  canPublish,
  publishing,
  onPublish,
  publishError,
  refreshError,
  refreshingPreview,
  onRefreshPreview,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  versionNumber: number;
  report: WorkflowValidation | undefined;
  states: NamedOption[];
  roles: NamedOption[];
  /** The workspace's projects, to show a name rather than the project's id. */
  projects: NamedOption[];
  canPublish: boolean;
  publishing: boolean;
  onPublish: () => void;
  /** A refused publish attempt (`#1462`) — shown inside the open dialog. */
  publishError?: unknown;
  /** A failed Re-check for the report already open in this dialog. */
  refreshError?: unknown;
  refreshingPreview?: boolean;
  onRefreshPreview?: () => void;
}) {
  const { t } = useTranslation();
  const stuck = report ? stuckWorkItemKeys(report) : [];
  const refusal = publishRefusalMessage(publishError, t);
  const projectName = (projectId: string) =>
    projects.find((project) => project.id === projectId)?.name ??
    t("settings:workflows.validation.unknownProject");
  const problemProjects = report
    ? report.projects.filter((project) => project.errors.length > 0)
    : [];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={t("common:actions.close")}
        className="max-h-[85vh] overflow-y-auto sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle>
            {t("settings:workflows.validation.title", {
              number: versionNumber,
            })}
          </DialogTitle>
          <DialogDescription>
            {t("settings:workflows.validation.description")}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 px-6" data-testid="workflow-validation">
          {refusal ? (
            <Alert variant="error" role="alert">
              <AlertDescription>{refusal}</AlertDescription>
            </Alert>
          ) : null}
          {refreshError ? (
            <Alert variant="error" role="alert">
              <AlertDescription>
                {t("settings:workflows.errorDescription")}
              </AlertDescription>
            </Alert>
          ) : null}
          {report ? (
            <Alert variant="info">
              <AlertDescription>
                {t("settings:workflows.validation.impact", {
                  people: report.affected.people,
                  workItems: report.affected.workItems,
                  projects: report.affected.projects,
                })}
              </AlertDescription>
            </Alert>
          ) : null}
          {report?.valid ? (
            <Alert variant="success">
              <AlertTitle>
                {t("settings:workflows.validation.valid")}
              </AlertTitle>
            </Alert>
          ) : report ? (
            <Alert variant="warning">
              <AlertTitle>
                {t("settings:workflows.validation.invalid")}
              </AlertTitle>
              <AlertDescription>
                {t("settings:workflows.validation.publishNote")}
              </AlertDescription>
            </Alert>
          ) : null}
          {report ? (
            <>
              <Problems
                title={t("settings:workflows.validation.unreachable")}
                ids={report.unreachableStateTemplateIds}
                states={states}
              />
              <Problems
                title={t("settings:workflows.validation.noOutbound")}
                ids={report.noOutboundStateTemplateIds}
                states={states}
              />
              <Problems
                title={t("settings:workflows.validation.roles")}
                ids={report.rolesWithNoLegalTransition}
                states={roles}
              />
              {problemProjects.map((project) => (
                <div key={project.projectId} className="space-y-1">
                  <p className="font-medium text-sm">
                    {projectName(project.projectId)}
                    {project.deleted ? (
                      <Badge variant="secondary" className="ml-2">
                        {t("workspace:projects.deletedBadge")}
                      </Badge>
                    ) : null}
                  </p>
                  <ul className="list-disc space-y-1 pl-5 text-sm">
                    {projectProblemMessages(project.errors, states, t).map(
                      (message) => (
                        <li key={message}>{message}</li>
                      ),
                    )}
                  </ul>
                </div>
              ))}
              {stuck.length > 0 ? (
                <div className="space-y-2">
                  <p className="font-medium text-sm">
                    {t("settings:workflows.validation.stuckTitle", {
                      count: stuck.length,
                    })}
                  </p>
                  <p className="text-muted-foreground text-sm">
                    {t("settings:workflows.validation.stuckDescription")}
                  </p>
                  <Table
                    scrollLabel={t("settings:workflows.validation.stuckTitle", {
                      count: stuck.length,
                    })}
                    aria-label={t("settings:workflows.validation.stuckTitle", {
                      count: stuck.length,
                    })}
                  >
                    <TableHeader>
                      <TableRow>
                        <TableHead>
                          {t("settings:workflows.validation.workItem")}
                        </TableHead>
                        <TableHead>
                          {t("settings:workflows.validation.project")}
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {report.projects.flatMap((project) =>
                        project.stuckWorkItemKeys.map((key) => (
                          <TableRow key={`${project.projectId}:${key}`}>
                            <TableCell>
                              <Button
                                variant="link"
                                size="sm"
                                className="h-auto p-0 font-mono"
                                render={
                                  <Link
                                    to={routes.workItemDetail.path}
                                    params={{ key }}
                                  />
                                }
                              >
                                {key}
                              </Button>
                            </TableCell>
                            <TableCell className="text-muted-foreground text-sm">
                              {projectName(project.projectId)}
                            </TableCell>
                          </TableRow>
                        )),
                      )}
                    </TableBody>
                  </Table>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("common:actions.close")}
          </Button>
          {onRefreshPreview ? (
            <Button
              variant="outline"
              disabled={refreshingPreview || publishing}
              onClick={onRefreshPreview}
            >
              {t("settings:workflows.validation.recheck")}
            </Button>
          ) : null}
          {canPublish ? (
            <Button
              variant={report?.valid ? "default" : "destructive"}
              disabled={!report || publishing || refreshingPreview}
              onClick={onPublish}
            >
              {report?.valid
                ? t("settings:workflows.validation.publish", {
                    number: versionNumber,
                  })
                : t("settings:workflows.validation.publishAnyway", {
                    number: versionNumber,
                  })}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
