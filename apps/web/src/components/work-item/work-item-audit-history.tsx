import {
  Alert,
  AlertDescription,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  LoadingStatus,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useDelayedPending,
} from "@taskdesk/ui";
import { ChevronDown, History } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import useGetWorkItemApprovals from "@/hooks/queries/approval/use-get-work-item-approvals";
import useGetProjectStates from "@/hooks/queries/project/use-get-project-states";
import {
  useGetWorkItemAuditHistory,
  useGetWorkItemReconstruction,
} from "@/hooks/queries/work-item/use-get-work-item-audit-history";
import { useGetActiveWorkspaceUsers } from "@/hooks/queries/workspace-users/use-get-active-workspace-users";
import {
  auditActionLabel,
  auditFieldLabel,
  auditStateChange,
  auditValueLabel,
} from "@/lib/audit-history-format";
import { formatDateTime } from "@/lib/format";

/**
 * AU-8/AU-9: the work item's audit rows, with a "state then" reconstruction replayed from the
 * activity journal as of any row's instant. Loaded only once the disclosure is opened.
 */
function WorkItemAuditHistory({
  workItemKey,
  workspaceId,
  projectId,
}: {
  workItemKey: string;
  /** Names for the recorded person ids; without it people show as unavailable. */
  workspaceId?: string;
  /** Names for the recorded state ids (the project's canonical states). */
  projectId?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<string | null>(null);
  const history = useGetWorkItemAuditHistory(workItemKey, open);
  const snapshot = useGetWorkItemReconstruction(workItemKey, at);
  const historyPlaceholder = useDelayedPending(open && history.isLoading, {
    releaseNow: history.isSuccess && history.data.rows.length === 0,
  });
  const snapshotPlaceholder = useDelayedPending(
    Boolean(at) && snapshot.isLoading,
    {
      releaseNow:
        snapshot.isSuccess &&
        Object.keys(snapshot.data?.snapshot?.fields ?? {}).length === 0,
    },
  );
  const fields = Object.entries(snapshot.data?.snapshot?.fields ?? {});
  const states = useGetProjectStates(projectId, open, {
    includeArchived: true,
  });
  const people = useGetActiveWorkspaceUsers(workspaceId ?? "", open);
  const approvals = useGetWorkItemApprovals({
    key: workItemKey,
    enabled: open,
  });
  const lookups = useMemo(
    () => ({
      states: new Map(
        (states.data ?? []).map((state) => [state.id, state.name] as const),
      ),
      people: new Map(
        (people.data?.members ?? []).map(
          (member) =>
            [
              member.userId,
              member.user.name || member.user.email || member.userId,
            ] as const,
        ),
      ),
      unknown: t("workItemExtras:detail.unavailable"),
      empty: t("workItemsExtra:auditHistory.emptyValue", {
        defaultValue: "(empty)",
      }),
      none: t("workItemsExtra:auditHistory.noValue", { defaultValue: "None" }),
      unassigned: t("workItemsExtra:auditHistory.unassigned", {
        defaultValue: "Unassigned",
      }),
      priority: (value: string) =>
        t(`tasks:priority.${value}`, { defaultValue: value }),
    }),
    [states.data, people.data, t],
  );

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        render={
          <Button variant="ghost" size="sm" className="gap-2">
            <History className="size-4" />
            {t("workItemsExtra:auditHistory.title", {
              defaultValue: "Audit history",
            })}
            <ChevronDown className="size-4" />
          </Button>
        }
      />
      <CollapsibleContent>
        <div className="mt-2 flex flex-col gap-3">
          {!history.isError && (history.isLoading || historyPlaceholder) && (
            <LoadingStatus
              visible={historyPlaceholder}
              label={t("common:empty.loading")}
            >
              <Skeleton
                className="h-16 w-full"
                style={{
                  visibility: historyPlaceholder ? "visible" : "hidden",
                }}
              />
            </LoadingStatus>
          )}
          {history.isError && (
            <Alert variant="error">
              <AlertDescription>
                {t("workItemsExtra:auditHistory.error", {
                  defaultValue: "The audit history could not be loaded.",
                })}
              </AlertDescription>
            </Alert>
          )}
          {!historyPlaceholder &&
            history.data &&
            history.data.rows.length === 0 && (
              <p className="text-muted-foreground text-sm">
                {t("workItemsExtra:auditHistory.empty", {
                  defaultValue: "No audited changes for this work item.",
                })}
              </p>
            )}
          {!historyPlaceholder &&
            history.data &&
            history.data.rows.length > 0 && (
              <Table scrollLabel={t("workItemsExtra:auditHistory.title")}>
                <TableHeader>
                  <TableRow>
                    <TableHead>
                      {t("workItemsExtra:auditHistory.when", {
                        defaultValue: "When",
                      })}
                    </TableHead>
                    <TableHead>
                      {t("workItemsExtra:auditHistory.action", {
                        defaultValue: "Action",
                      })}
                    </TableHead>
                    <TableHead>
                      <span className="sr-only">
                        {t("workItemsExtra:auditHistory.stateThen", {
                          defaultValue: "State then",
                        })}
                      </span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {history.data.rows.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell>{formatDateTime(row.createdAt)}</TableCell>
                      <TableCell>
                        {auditActionLabel(row.action, t)}
                        {row.entityType === "approval" && (
                          <span className="block text-xs">
                            {row.actorType === "person"
                              ? people.data?.members.find(
                                  (member) => member.personId === row.actorId,
                                )?.user.name ||
                                approvals.data?.approvals
                                  .filter(
                                    (approval) => approval.id === row.entityId,
                                  )
                                  .flatMap((approval) => [
                                    approval.requester,
                                    approval.approver,
                                  ])
                                  .find((person) => person.id === row.actorId)
                                  ?.displayName ||
                                t("common:people.unknown")
                              : t("common:people.unknown")}
                            {row.after &&
                              typeof row.after === "object" &&
                              "state" in row.after &&
                              typeof row.after.state === "string" &&
                              ` · ${t(`workItemExtras:detail.approvals.state.${row.after.state}`, { defaultValue: row.after.state.charAt(0).toUpperCase() + row.after.state.slice(1) })}`}
                          </span>
                        )}
                        {auditStateChange(row.before, row.after, lookups) && (
                          <span className="block text-muted-foreground text-xs">
                            {auditStateChange(row.before, row.after, lookups)}
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setAt(row.createdAt)}
                        >
                          {t("workItemsExtra:auditHistory.stateThen", {
                            defaultValue: "State then",
                          })}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          {at && (
            <div className="flex flex-col gap-2">
              <p className="font-medium text-sm">
                {t("workItemsExtra:auditHistory.stateAt", {
                  defaultValue: "Recorded values as of {{when}}",
                  when: formatDateTime(at),
                })}
              </p>
              {!snapshot.isError &&
                (snapshot.isLoading || snapshotPlaceholder) && (
                  <LoadingStatus
                    visible={snapshotPlaceholder}
                    label={t("common:empty.loading")}
                  >
                    <Skeleton
                      className="h-12 w-full"
                      style={{
                        visibility: snapshotPlaceholder ? "visible" : "hidden",
                      }}
                    />
                  </LoadingStatus>
                )}
              {snapshot.isError && (
                <Alert variant="error">
                  <AlertDescription>
                    {t("workItemsExtra:auditHistory.reconstructError", {
                      defaultValue: "This state could not be reconstructed.",
                    })}
                  </AlertDescription>
                </Alert>
              )}
              {!snapshotPlaceholder && snapshot.data && fields.length === 0 && (
                <p className="text-muted-foreground text-sm">
                  {t("workItemsExtra:auditHistory.noFields", {
                    defaultValue: "No field values were recorded by then.",
                  })}
                </p>
              )}
              {!snapshotPlaceholder && fields.length > 0 && (
                <Table scrollLabel={t("workItemsExtra:auditHistory.title")}>
                  <TableHeader className="sr-only">
                    <TableRow>
                      <TableHead>
                        {t("workItemsExtra:auditHistory.fieldColumn", {
                          defaultValue: "Field",
                        })}
                      </TableHead>
                      <TableHead>
                        {t("workItemsExtra:auditHistory.valueColumn", {
                          defaultValue: "Value",
                        })}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {fields.map(([field, value]) => (
                      <TableRow key={field}>
                        <TableCell className="font-medium">
                          {auditFieldLabel(field, t)}
                        </TableCell>
                        <TableCell>
                          {auditValueLabel(field, value, lookups)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </div>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export default memo(WorkItemAuditHistory);
