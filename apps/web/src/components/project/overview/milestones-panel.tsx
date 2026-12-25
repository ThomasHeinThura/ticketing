import { useMutation, useQuery } from "@tanstack/react-query";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
  Input,
  Label,
  Menu,
  MenuItem,
  MenuPopup,
  MenuTrigger,
  SaveButton,
  Skeleton,
  Switch,
  useDelayedPending,
} from "@taskdesk/ui";
import {
  CheckCircle2,
  Ellipsis,
  Pencil,
  Plus,
  Target,
  Trash2,
  Undo2,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { DateField } from "@/components/common/date-field";
import {
  createMilestone,
  deleteMilestone,
  listMilestones,
  type Milestone,
  projectOverviewKeys,
  updateMilestone,
} from "@/fetchers/project/overview";
import { useOpenPendingAction } from "@/hooks/use-open-pending-action";
import { useServerToday } from "@/lib/server-clock";
import { toast } from "@/lib/toast";
import {
  formatDate,
  isPastDay,
  Panel,
  useFailureMessage,
  useRefreshOverview,
} from "./overview-shared";

type MilestoneState = "reached" | "current" | "overdue" | "upcoming";

/** Reached; else current (the first not reached, by date) and/or overdue (due day passed). */
export function milestoneStates(
  milestones: readonly Pick<Milestone, "id" | "date" | "reachedAt">[],
  now = new Date(),
): Map<string, MilestoneState> {
  const states = new Map<string, MilestoneState>();
  const sorted = [...milestones].sort(
    (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
  );
  const currentId = sorted.find((milestone) => !milestone.reachedAt)?.id;
  for (const milestone of sorted) {
    if (milestone.reachedAt) states.set(milestone.id, "reached");
    else if (isPastDay(String(milestone.date), now))
      states.set(milestone.id, "overdue");
    else if (milestone.id === currentId) states.set(milestone.id, "current");
    else states.set(milestone.id, "upcoming");
  }
  return states;
}

const STATE_VARIANT = {
  reached: "success",
  current: "info",
  overdue: "error",
  upcoming: "outline",
} as const;

/** The plan's milestones: list, add, edit, mark reached, delete (a pending action). */
export function MilestonesPanel({
  projectId,
  canUpdate,
}: {
  projectId: string;
  canUpdate: boolean;
}) {
  const { t, i18n } = useTranslation("projectOverview");
  const failure = useFailureMessage();
  const refresh = useRefreshOverview(projectId);
  const openPendingAction = useOpenPendingAction();
  const now = useServerToday();
  const [editing, setEditing] = useState<Milestone | "new" | null>(null);
  const query = useQuery({
    queryKey: projectOverviewKeys.milestones(projectId),
    queryFn: () => listMilestones(projectId),
  });
  const toggle = useMutation({
    mutationFn: (milestone: Milestone) =>
      updateMilestone(projectId, milestone.id, {
        reached: !milestone.reachedAt,
      }),
    onSuccess: () => refresh(),
    onError: (error) => toast.error(failure(error)),
  });
  const remove = useMutation({
    mutationFn: (milestone: Milestone) =>
      deleteMilestone(projectId, milestone.id),
    onSuccess: (pending) => openPendingAction(pending),
    onError: (error) => toast.error(failure(error)),
  });

  const placeholderVisible = useDelayedPending(query.isLoading, {
    releaseNow: query.isSuccess && query.data.length === 0,
  });
  const milestones = query.data ?? [];
  const states = milestoneStates(milestones, now);

  return (
    <Panel
      title={t("milestones.title")}
      icon={<Target aria-hidden="true" />}
      testId="project-milestones-panel"
      actions={
        canUpdate ? (
          <Button variant="ghost" size="sm" onClick={() => setEditing("new")}>
            <Plus aria-hidden="true" />
            {t("milestones.add")}
          </Button>
        ) : null
      }
    >
      {!query.isError &&
      (query.isLoading || (placeholderVisible && query.data)) ? (
        <div
          role="status"
          aria-label={t("loading")}
          className="space-y-2"
          style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
        >
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-5 w-2/3" />
        </div>
      ) : query.isError ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-destructive-foreground text-sm">
            {t("milestones.loadFailed")}
          </p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void query.refetch()}
          >
            {t("common.retry")}
          </Button>
        </div>
      ) : milestones.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t("milestones.empty")}</p>
      ) : (
        <ol className="flex flex-col divide-y">
          {[...milestones]
            .sort(
              (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
            )
            .map((milestone) => {
              const state = states.get(milestone.id) ?? "upcoming";
              return (
                <li
                  key={milestone.id}
                  className="flex items-center gap-3 py-2"
                  data-testid="project-milestone-row"
                >
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span
                      className={
                        state === "reached"
                          ? "truncate text-muted-foreground line-through"
                          : "truncate"
                      }
                    >
                      {milestone.name}
                    </span>
                    <span className="text-muted-foreground text-xs">
                      {formatDate(String(milestone.date), i18n.language)}
                    </span>
                  </div>
                  {milestone.customerVisible ? null : (
                    <Badge variant="outline">
                      {t("milestones.hiddenFromCustomer")}
                    </Badge>
                  )}
                  <Badge variant={STATE_VARIANT[state]}>
                    {t(`milestones.state.${state}`)}
                  </Badge>
                  {canUpdate ? (
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-7 text-muted-foreground"
                            aria-label={t("common.actionsFor", {
                              name: milestone.name,
                            })}
                          />
                        }
                      >
                        <Ellipsis className="size-4" />
                      </MenuTrigger>
                      <MenuPopup align="end">
                        <MenuItem onClick={() => toggle.mutate(milestone)}>
                          {milestone.reachedAt ? (
                            <Undo2 className="size-4" />
                          ) : (
                            <CheckCircle2 className="size-4" />
                          )}
                          {milestone.reachedAt
                            ? t("milestones.markNotReached")
                            : t("milestones.markReached")}
                        </MenuItem>
                        <MenuItem onClick={() => setEditing(milestone)}>
                          <Pencil className="size-4" />
                          {t("common.edit")}
                        </MenuItem>
                        <MenuItem
                          variant="destructive"
                          onClick={() => remove.mutate(milestone)}
                        >
                          <Trash2 className="size-4" />
                          {t("common.delete")}
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                  ) : null}
                </li>
              );
            })}
        </ol>
      )}
      {editing ? (
        <MilestoneDialog
          projectId={projectId}
          milestone={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </Panel>
  );
}

function MilestoneDialog({
  projectId,
  milestone,
  onClose,
}: {
  projectId: string;
  milestone: Milestone | null;
  onClose: () => void;
}) {
  const { t } = useTranslation("projectOverview");
  const failure = useFailureMessage();
  const refresh = useRefreshOverview(projectId);
  const [name, setName] = useState(milestone?.name ?? "");
  const [date, setDate] = useState(
    milestone ? String(milestone.date).slice(0, 10) : "",
  );
  const [customerVisible, setCustomerVisible] = useState(
    milestone?.customerVisible ?? false,
  );
  const [problem, setProblem] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: name.trim(),
        date: `${date}T00:00:00.000Z`,
        customerVisible,
      };
      return milestone
        ? updateMilestone(projectId, milestone.id, body)
        : createMilestone(projectId, body);
    },
    onSuccess: async () => {
      await refresh();
      toast.success(t("milestones.saved"));
      onClose();
    },
    onError: (error) => setProblem(failure(error)),
  });
  return (
    <Dialog open onOpenChange={(open) => !open && !save.isPending && onClose()}>
      <DialogContent className="max-w-md" closeLabel={t("common.close")}>
        <DialogHeader>
          <DialogTitle>
            {milestone ? t("milestones.editTitle") : t("milestones.addTitle")}
          </DialogTitle>
          <DialogDescription>{t("milestones.description")}</DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="milestone-name">{t("milestones.name")}</Label>
            <Input
              id="milestone-name"
              value={name}
              maxLength={200}
              autoFocus
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="milestone-date">{t("milestones.date")}</Label>
            <DateField
              id="milestone-date"
              placeholder={t("common.pickDate")}
              label={t("milestones.date")}
              value={date}
              onChange={setDate}
              disabled={save.isPending}
              dateEntry={{
                label: t("common:dateEntry", { label: t("milestones.date") }),
                invalidLabel: t("common:invalidDate"),
                saveLabel: t("common.save"),
              }}
            />
          </div>
          <div className="flex items-start justify-between gap-3">
            <div className="flex flex-col gap-0.5">
              <Label htmlFor="milestone-customer-visible">
                {t("milestones.customerVisible")}
              </Label>
              <p
                id="milestone-customer-visible-hint"
                className="text-muted-foreground text-xs"
              >
                {t("milestones.customerVisibleHint")}
              </p>
            </div>
            <Switch
              id="milestone-customer-visible"
              aria-describedby="milestone-customer-visible-hint"
              checked={customerVisible}
              onCheckedChange={setCustomerVisible}
              disabled={save.isPending}
            />
          </div>
          {problem ? (
            <Alert variant="error">
              <AlertDescription>{problem}</AlertDescription>
            </Alert>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" disabled={save.isPending} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <SaveButton
            disabled={(!name.trim() || !date) && !save.isPending}
            pending={save.isPending}
            success={false}
            savedLabel={t("common:actions.saved")}
            workingLabel={t("common:actions.saving")}
            announceSuccess={false}
            onClick={() => {
              setProblem(null);
              save.mutate();
            }}
          >
            {t("common.save")}
          </SaveButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
