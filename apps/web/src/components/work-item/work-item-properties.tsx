import { LoadingStatus } from "@taskdesk/ui";
import {
  dayToIso,
  isDueDateOptionDisabled,
  isoToDay,
  isStartDateOptionDisabled,
} from "@/lib/work-item-date";

export { dayToIso, isoToDay } from "@/lib/work-item-date";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Calendar,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Fieldset,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ShortcutNumber,
  Spinner,
  Textarea,
  useDelayedPending,
} from "@taskdesk/ui";
import {
  CalendarClock,
  CalendarDays,
  Check,
  Contact,
  Copy,
  Plus,
  TriangleAlert,
  X,
} from "lucide-react";
import {
  Fragment,
  memo,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Avatar, AvatarFallback } from "@/components/avatar";
import { ActionTooltip } from "@/components/common/action-tooltip";
import { TaskPropertiesPresentation } from "@/components/task/task-detail-presentation";
import { getWorkItemLabels } from "@/fetchers/work-item/get-work-item-labels";
import useInstanceTimezone from "@/hooks/queries/config/use-instance-timezone";
import { useProjectFeature } from "@/hooks/queries/feature-flag/use-project-pages-feature";
import useGetAssignablePeople from "@/hooks/queries/work-item/use-get-assignable-people";
import useGetRequesterCandidates from "@/hooks/queries/work-item/use-get-requester-candidates";
import useGetWorkItemTransitions from "@/hooks/queries/work-item/use-get-work-item-transitions";
import { useNumberedShortcuts } from "@/hooks/use-numbered-shortcuts";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { cn } from "@/lib/cn";
import { getColumnIcon } from "@/lib/column";
import { formatDateMedium, formatDueDateMedium } from "@/lib/format";
import { getInitials } from "@/lib/get-initials";
import { getPriorityLabel } from "@/lib/i18n/domain";
import { resolveLabelColor } from "@/lib/label-color";
import { getPriorityIcon } from "@/lib/priority";
import { routes } from "@/lib/routes";
import { toast } from "@/lib/toast";
import {
  assigneeDisplayText,
  resolveAssigneeDisplay,
} from "@/lib/work-item-assignee-display";
import {
  isWorkItemAccessLost,
  WorkItemVersionConflictError,
} from "@/lib/work-item-errors";
import { workItemTransitionReasonKey } from "@/lib/work-item-transition-reasons";
import { useUserPreferencesStore } from "@/store/user-preferences";
import type { WorkItemDetailField, WorkItemDetailRow } from "@/types/work-item";
import {
  detailChangeErrorKey,
  startDetailAssigneeChange,
  startDetailStateChange,
  useDetailChangePending,
} from "./detail-instant-change";
import {
  isClosingCategory,
  useOpenChildrenGuard,
} from "./open-children-warning";
import { PropertyRadioMenu } from "./property-radio-menu";
import WorkItemAgileRows from "./work-item-agile-rows";
import WorkItemCustomerVisibility from "./work-item-customer-visibility";
import {
  useHasWorkItemFeedback,
  useWorkItemFeedback,
  WorkItemFeedbackProvider,
} from "./work-item-feedback";
import WorkItemImportOrigin from "./work-item-import-origin";
import WorkItemParentControl from "./work-item-parent-control";
import { propertyTriggerProps } from "./work-item-property-row";
import {
  useRefreshWorkItem,
  useSaveWorkItemFields,
  workItemDetailKey,
} from "./work-item-save";
import UnavailableField from "./work-item-unavailable-field";

/** A v2 state category drawn with kaneo's column icons. */
const CATEGORY_ICON: Record<string, string> = {
  backlog: "planned",
  unstarted: "to-do",
  started: "in-progress",
  completed: "done",
  cancelled: "archived",
};

const PRIORITIES = ["low", "medium", "high", "urgent"] as const;

/** Kaneo's small muted inline message inside a popover or under a field. */
function InlineMessage({ children }: { children: ReactNode }) {
  return (
    <p className="px-2 py-1.5 text-muted-foreground text-xs" role="alert">
      {children}
    </p>
  );
}

/** A property-row failure: 404 → access lost, 409 → the inline conflict alert, else toast. */
function usePropertyFailureHandler(
  item: WorkItemDetailRow,
  onAccessLost: () => void,
) {
  const { t } = useTranslation();
  const refresh = useRefreshWorkItem(item);
  const { reportConflict } = useWorkItemFeedback();
  return (error: unknown) => {
    if (isWorkItemAccessLost(error)) {
      onAccessLost();
      return;
    }
    if (error instanceof WorkItemVersionConflictError) {
      reportConflict();
      void refresh();
      return;
    }
    toast.error(t("workItems:properties.saveFailed"));
    void refresh();
  };
}

/** Saves a property row's change with the item's current version (`If-Match`). */
export function useUpdateWorkItemFields(
  item: WorkItemDetailRow,
  onAccessLost: () => void,
) {
  const { t } = useTranslation();
  const { announce, clearConflict } = useWorkItemFeedback();
  const onError = usePropertyFailureHandler(item, onAccessLost);
  return useSaveWorkItemFields(item, {
    onSuccess: () => {
      clearConflict();
      announce(t("workItems:journey.editSaved"));
    },
    onError,
  });
}

/** A 404 from a query the row reads (transitions, assignable people) means access lost. */
function useAccessLostOnQueryError(error: unknown, onAccessLost: () => void) {
  useEffect(() => {
    if (isWorkItemAccessLost(error)) onAccessLost();
  }, [error, onAccessLost]);
}

/**
 * The API's dates are UTC instants; the calendar edits only the calendar day. The day is
 * the instant's UTC date, shown as a local date (`isoToDay`), and the trigger formats that
 * same day, so the label and the calendar never disagree in a UTC−x zone. A changed day
 * keeps the stored time of day (UTC); a new date lands on UTC midnight.
 */
export function formatWorkItemDay(value: string, timeZone?: string) {
  if (timeZone) return formatDueDateMedium(value, timeZone);
  return formatDateMedium(isoToDay(value) as Date);
}

type ControlProps = {
  item: WorkItemDetailRow;
  compact: boolean;
  onAccessLost: () => void;
};

function sameUnavailableFields(a: readonly string[], b: readonly string[]) {
  return (
    a === b ||
    (a.length === b.length && a.every((field, index) => field === b[index]))
  );
}

function sameControlBase(previous: ControlProps, next: ControlProps) {
  return (
    previous.compact === next.compact &&
    previous.onAccessLost === next.onAccessLost &&
    previous.item.key === next.item.key &&
    previous.item.workspaceId === next.item.workspaceId &&
    previous.item.projectId === next.item.projectId &&
    previous.item.version === next.item.version &&
    sameUnavailableFields(
      previous.item.unavailableFields,
      next.item.unavailableFields,
    )
  );
}

/** A row whose value failed validation: its icon and the "Unavailable" badge, read-only. */
function UnavailableRow({
  compact,
  icon,
  field,
}: {
  compact: boolean;
  icon: ReactNode;
  field: WorkItemDetailField;
}) {
  return (
    <div
      className={cn(
        "flex h-7 items-center gap-1.5 px-1.5",
        !compact && "lg:w-full",
      )}
      data-testid={`work-item-${field}-unavailable`}
    >
      {icon}
      <UnavailableField field={field} />
    </div>
  );
}

function StateControl({ item, compact, onAccessLost }: ControlProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { announce } = useWorkItemFeedback();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [open, setOpen] = useState(false);
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  // The note step needs the chosen offer after the menu has closed.
  const transitions = useGetWorkItemTransitions({
    key: item.key,
    enabled: open || noteFor !== null,
  });
  const placeholderVisible = useDelayedPending(open && transitions.isLoading, {
    releaseNow: transitions.isSuccess && transitions.data.length === 0,
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  useAccessLostOnQueryError(transitions.error, onAccessLost);
  const pending = useDetailChangePending(item.key);
  const offers = transitions.data ?? [];
  const sendOffer = (offer: (typeof offers)[number], note?: string) => {
    const started = startDetailStateChange(
      queryClient,
      item,
      {
        stateId: offer.toStateId,
        toStateTemplateId: offer.toStateTemplateId,
        toStateName: offer.toStateName,
        toStateCategory: offer.toStateCategory ?? item.stateCategory,
        note,
      },
      {
        onSuccess: () =>
          announce(
            t("workItems:journey.transitionDone", { state: offer.toStateName }),
          ),
        onError: (error) => {
          if (isWorkItemAccessLost(error)) {
            if (mounted.current) onAccessLost();
            return;
          }
          toast.error(t(detailChangeErrorKey(error, "state")));
        },
      },
    );
    if (started) {
      announce(t("workItems:journey.saving"));
      setOpen(false);
      setNoteFor(null);
      setNote("");
      setError("");
    }
  };
  const { canTransitionTasks } = useWorkspacePermission(
    item.workspaceId,
    item.projectId,
  );
  const childrenGuard = useOpenChildrenGuard();
  const canMove =
    canTransitionTasks() && !item.unavailableFields.includes("stateName");
  const chooseOffer = (offer: (typeof offers)[number]) => {
    const onlyNote =
      offer.blockedBy.length > 0 &&
      offer.blockedBy.every((reason) => reason.reasonCode === "note.required");
    if (!canMove || pending || (!offer.available && !onlyNote)) return;
    setError("");
    // `RH-10`/`WI-18`: closing a parent that still has open children asks first (and never
    // closes the children). Not asked again for the note step: the move is already chosen.
    const proceed = () => {
      if (offer.notePolicy && offer.notePolicy !== "none") {
        // The note is written in its own popover on the same trigger, so it is reachable
        // whether or not the warning dialog closed the menu.
        setOpen(false);
        setNoteFor(offer.transitionId);
        return;
      }
      sendOffer(offer);
    };
    void childrenGuard.guard({
      key: item.key,
      closing:
        isClosingCategory(offer.toStateCategory) &&
        !isClosingCategory(item.stateCategory),
      proceed,
    });
  };
  useNumberedShortcuts(
    open &&
      !noteFor &&
      canMove &&
      !pending &&
      !transitions.isLoading &&
      !placeholderVisible &&
      !transitions.isError,
    offers.map((offer) => ({
      onSelect: () => chooseOffer(offer),
      disabled:
        !offer.available &&
        !(
          offer.blockedBy.length > 0 &&
          offer.blockedBy.every(
            (reason) => reason.reasonCode === "note.required",
          )
        ),
    })),
  );
  const icon = getColumnIcon(CATEGORY_ICON[item.stateCategory] ?? "to-do");
  if (item.unavailableFields.includes("stateName")) {
    return <UnavailableRow compact={compact} icon={icon} field="stateName" />;
  }
  const trigger = (
    <Button
      ref={triggerRef}
      variant="ghost"
      size="sm"
      {...propertyTriggerProps(canTransitionTasks(), compact)}
      disabled={!canMove}
      aria-disabled={pending || undefined}
      aria-busy={pending || undefined}
      data-testid="work-item-state-control"
    >
      {pending ? <Spinner aria-hidden="true" /> : icon}
      <span className="truncate font-semibold text-xs">{item.stateName}</span>
    </Button>
  );
  if (!canTransitionTasks()) return trigger;
  const noteOffer = offers.find((offer) => offer.transitionId === noteFor);
  return (
    <>
      {/* The moves are menu items (arrow keys, typeahead, Escape, focus back to the
          trigger). A choice closes immediately; both detail controls wait for settlement. */}
      <DropdownMenu
        open={open}
        modal={false}
        onOpenChange={(next) => {
          if (next && pending) return;
          setOpen(next);
          if (!next) setError("");
        }}
      >
        <DropdownMenuTrigger render={trigger} />
        <LoadingStatus
          visible={placeholderVisible}
          label={t("common:empty.loading")}
        >
          {null}
        </LoadingStatus>
        <DropdownMenuContent className="w-64" align="start">
          {error ? <InlineMessage>{error}</InlineMessage> : null}
          {!transitions.isError &&
          (transitions.isLoading || placeholderVisible) ? (
            <p
              aria-hidden="true"
              style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
              className="p-2 text-muted-foreground text-sm"
            >
              {t("common:empty.loading")}
            </p>
          ) : transitions.isError ? (
            <p className="p-2 text-muted-foreground text-sm" role="alert">
              {t("workItems:journey.transitionsError")}
            </p>
          ) : offers.length === 0 ? (
            <p className="p-2 text-muted-foreground text-sm">
              {t("workItems:properties.noTransitions")}
            </p>
          ) : (
            offers.map((offer, index) => {
              // Blocked only for want of a note: runnable once the note is written.
              const onlyNote =
                offer.blockedBy.length > 0 &&
                offer.blockedBy.every(
                  (reason) => reason.reasonCode === "note.required",
                );
              const blocked = !offer.available && !onlyNote;
              const reasons = offer.blockedBy.length
                ? offer.blockedBy.map((reason) =>
                    t(workItemTransitionReasonKey(reason.reasonCode)),
                  )
                : [t("workItems:journey.reasonUnknown")];
              return (
                <DropdownMenuItem
                  key={offer.transitionId}
                  label={offer.toStateName}
                  closeOnClick={false}
                  disabled={blocked || pending}
                  className="h-auto min-h-8 flex-col items-start gap-0 py-1.5"
                  onClick={() => chooseOffer(offer)}
                >
                  <span className="flex w-full items-center gap-2">
                    <span className="text-sm">{offer.toStateName}</span>
                    <ShortcutNumber number={index + 1} />
                  </span>
                  {blocked ? (
                    <span className="text-muted-foreground text-xs">
                      {reasons.join(", ")}
                    </span>
                  ) : null}
                </DropdownMenuItem>
              );
            })
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Popover
        open={Boolean(noteOffer)}
        onOpenChange={(next) => {
          if (next) return;
          setNoteFor(null);
          setNote("");
        }}
      >
        <PopoverContent
          className="w-64 p-0"
          align="start"
          anchor={triggerRef}
          finalFocus={triggerRef}
        >
          {noteOffer ? (
            <form
              className="flex flex-col gap-2 p-2"
              onSubmit={(event) => {
                event.preventDefault();
                sendOffer(noteOffer, note.trim() || undefined);
              }}
            >
              <p className="font-medium text-sm">{noteOffer.toStateName}</p>
              <Textarea
                aria-label={t("workItems:properties.transitionNote")}
                placeholder={t("workItems:properties.transitionNote")}
                value={note}
                maxLength={4000}
                onChange={(event) => setNote(event.target.value)}
              />
              <Button
                type="submit"
                size="sm"
                disabled={
                  pending ||
                  (noteOffer.notePolicy === "required" && !note.trim())
                }
              >
                {t("workItems:properties.move")}
              </Button>
            </form>
          ) : null}
        </PopoverContent>
      </Popover>
      {childrenGuard.dialog}
    </>
  );
}

const PriorityControl = memo(
  function PriorityControl({ item, compact, onAccessLost }: ControlProps) {
    const [open, setOpen] = useState(false);
    const update = useUpdateWorkItemFields(item, onAccessLost);
    const { canUpdateTasks, canSetPriorityTasks } = useWorkspacePermission(
      item.workspaceId,
      item.projectId,
    );
    const current = item.priority ?? "no-priority";
    const dispatching = useRef(false);
    const canEdit =
      canUpdateTasks() &&
      canSetPriorityTasks() &&
      !item.unavailableFields.includes("priority");
    const choosePriority = (priority: (typeof PRIORITIES)[number] | null) => {
      if (
        !canEdit ||
        update.isPending ||
        dispatching.current ||
        priority === item.priority
      )
        return;
      dispatching.current = true;
      update.mutate(
        { priority },
        {
          onSuccess: () => setOpen(false),
          onSettled: () => {
            dispatching.current = false;
          },
        },
      );
    };
    useNumberedShortcuts(
      open && canEdit && !update.isPending,
      [null, ...PRIORITIES].map((priority) => ({
        onSelect: () => choosePriority(priority),
      })),
    );

    if (item.unavailableFields.includes("priority")) {
      return (
        <UnavailableRow
          compact={compact}
          icon={getPriorityIcon("no-priority")}
          field="priority"
        />
      );
    }
    const trigger = (
      <Button
        variant="ghost"
        size="sm"
        {...propertyTriggerProps(
          canUpdateTasks() && canSetPriorityTasks(),
          compact,
        )}
        data-testid="work-item-priority-control"
      >
        {getPriorityIcon(current)}
        <span className="truncate font-semibold text-xs">
          {getPriorityLabel(current)}
        </span>
      </Button>
    );
    // PATCH needs `work_item:update`; a priority in the body also needs
    // `work_item:set_priority` (`rbac.md`).
    if (!canUpdateTasks() || !canSetPriorityTasks()) return trigger;
    return (
      <PropertyRadioMenu
        open={open}
        onOpenChange={setOpen}
        value={current}
        onValueChange={(value) =>
          choosePriority(
            value === "no-priority"
              ? null
              : (value as (typeof PRIORITIES)[number]),
          )
        }
        trigger={trigger}
        options={[null, ...PRIORITIES].map((priority, index) => {
          const value = priority ?? "no-priority";
          return {
            value,
            label: getPriorityLabel(value),
            disabled: update.isPending,
            content: (
              <>
                {getPriorityIcon(value)}
                <span className="text-sm">{getPriorityLabel(value)}</span>
                {current === value ? null : (
                  <ShortcutNumber number={index + 1} />
                )}
              </>
            ),
          };
        })}
      />
    );
  },
  (previous, next) =>
    sameControlBase(previous, next) &&
    previous.item.priority === next.item.priority,
);

function AssigneeControl({ item, compact, onAccessLost }: ControlProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { announce } = useWorkItemFeedback();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [open, setOpen] = useState(false);
  // `AS-3`: taking work already held by someone else needs an explicit second step.
  const [confirmFor, setConfirmFor] = useState<string | null>(null);
  const [error, setError] = useState("");
  // A confirmation was for the holder the screen showed; if the holder moves, it lapses.
  const [seenHolder, setSeenHolder] = useState(item.assigneeId);
  if (seenHolder !== item.assigneeId) {
    setSeenHolder(item.assigneeId);
    setConfirmFor(null);
  }
  const people = useGetAssignablePeople({
    projectId: item.projectId,
    enabled: open,
  });
  const placeholderVisible = useDelayedPending(open && people.isLoading, {
    releaseNow: people.isSuccess && people.data.length === 0,
  });
  useAccessLostOnQueryError(people.error, onAccessLost);
  const pending = useDetailChangePending(item.key);
  const { canUpdateTasks, canAssignTasks } = useWorkspacePermission(
    item.workspaceId,
    item.projectId,
  );
  // `AS-8`: "Jane Smith (inactive)" / "(no longer on this project)".
  const name =
    item.assigneeId === null
      ? null
      : assigneeDisplayText(resolveAssigneeDisplay(item), {
          unassigned: t("workItems:detail.unassigned"),
          inactive: t("workItems:detail.inactiveAssignee"),
          notOnProject: t("workItems:list.assigneeNotOnProject"),
        });
  const canEdit = canUpdateTasks() || canAssignTasks();
  const trigger = (
    <Button
      variant="ghost"
      size="sm"
      {...propertyTriggerProps(canEdit, compact)}
      disabled={!canEdit}
      aria-disabled={pending || undefined}
      aria-busy={pending || undefined}
      data-testid="work-item-assignee-control"
    >
      {pending ? (
        <Spinner aria-hidden="true" />
      ) : name ? (
        <Avatar className="h-[16px] w-[16px]">
          <AvatarFallback className="text-[8px]">
            {getInitials(item.assigneeName ?? name)}
          </AvatarFallback>
        </Avatar>
      ) : null}
      <span
        className={cn(
          "truncate font-semibold text-xs",
          !name && "text-muted-foreground",
        )}
      >
        {name ?? t("workItems:detail.unassigned")}
      </span>
    </Button>
  );
  const list = people.data ?? [];
  // An update-only roster contains only the caller; never offer clearing another holder.
  const canUnassign =
    item.assigneeId !== null &&
    (canAssignTasks() ||
      (canUpdateTasks() &&
        list.some((person) => person.personId === item.assigneeId)));
  const confirmPerson = list.find((person) => person.personId === confirmFor);
  const dispatchAssignment = (
    person: { personId: string; name: string | null } | null,
  ) => {
    if (!canEdit || pending || (person === null && !canUnassign)) return;
    const started = startDetailAssigneeChange(
      queryClient,
      item,
      person,
      item.assigneeId,
      {
        onSuccess: () =>
          announce(
            person === null
              ? t("workItems:journey.unassignDone")
              : t("workItems:journey.assignDone", {
                  name: person.name ?? t("workItems:journey.unnamedPerson"),
                }),
          ),
        onError: (error) => {
          if (isWorkItemAccessLost(error)) {
            if (mounted.current) onAccessLost();
            return;
          }
          toast.error(
            t(
              detailChangeErrorKey(
                error,
                person === null ? "unassign" : "assign",
              ),
            ),
          );
        },
      },
    );
    if (started) {
      announce(t("workItems:journey.saving"));
      setOpen(false);
      setConfirmFor(null);
      setError("");
    }
  };
  const choosePerson = (person: (typeof list)[number] | null) => {
    if (
      !canEdit ||
      pending ||
      person?.personId === item.assigneeId ||
      (person === null && !canUnassign)
    )
      return;
    setError("");
    if (person && item.assigneeId && item.assigneeId !== person.personId) {
      setConfirmFor(person.personId);
      return;
    }
    dispatchAssignment(
      person ? { personId: person.personId, name: person.name ?? null } : null,
    );
  };
  useNumberedShortcuts(
    open &&
      !confirmFor &&
      canEdit &&
      !pending &&
      !people.isLoading &&
      !placeholderVisible &&
      !people.isError,
    [
      { onSelect: () => choosePerson(null), disabled: !canUnassign },
      ...list.slice(0, 8).map((person) => ({
        onSelect: () => choosePerson(person),
        disabled: item.assigneeId === person.personId,
      })),
    ],
  );
  if (!canEdit) return trigger;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next && pending) return;
        setOpen(next);
        if (!next) {
          setConfirmFor(null);
          setError("");
        }
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent className="w-56 p-0" align="start">
        {error ? <InlineMessage>{error}</InlineMessage> : null}
        {confirmPerson ? (
          <div className="flex flex-col gap-2 p-2" role="alert">
            <p className="font-medium text-sm">
              {t("workItems:journey.confirmReassign")}
            </p>
            <p className="text-muted-foreground text-xs">
              {t("workItems:journey.confirmReassignDescription")}
            </p>
            <div className="flex gap-2">
              <Button
                size="sm"
                disabled={pending}
                onClick={() =>
                  dispatchAssignment({
                    personId: confirmPerson.personId,
                    name: confirmPerson.name ?? null,
                  })
                }
              >
                {t("workItems:journey.confirmAssignment")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setConfirmFor(null)}
              >
                {t("workItems:journey.cancel")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="max-h-72 overflow-y-auto">
            {canUnassign ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-8 w-full justify-start gap-2 rounded-none px-2 text-muted-foreground"
                disabled={pending}
                onClick={() => choosePerson(null)}
              >
                {t("workItems:detail.unassigned")}
                {item.assigneeId === null ? (
                  <Check className="ml-auto h-4 w-4" />
                ) : (
                  <ShortcutNumber number={1} />
                )}
              </Button>
            ) : null}
            {!people.isError && (people.isLoading || placeholderVisible) ? (
              <LoadingStatus
                visible={placeholderVisible}
                label={t("common:empty.loading")}
              >
                <p className="p-3 text-muted-foreground text-sm">
                  {t("common:empty.loading")}
                </p>
              </LoadingStatus>
            ) : people.isError && !isWorkItemAccessLost(people.error) ? (
              <p className="p-3 text-muted-foreground text-sm" role="alert">
                {t("workItems:journey.peopleError")}
              </p>
            ) : (
              list.map((person, index) => (
                <Button
                  key={person.personId}
                  variant="ghost"
                  size="sm"
                  className="h-8 w-full justify-start gap-2 rounded-none px-2"
                  disabled={pending || item.assigneeId === person.personId}
                  onClick={() => choosePerson(person)}
                >
                  <Avatar className="h-[16px] w-[16px]">
                    <AvatarFallback className="text-[8px]">
                      {getInitials(person.name ?? "")}
                    </AvatarFallback>
                  </Avatar>
                  <span className="truncate text-sm">
                    {person.name ?? t("workItems:journey.unnamedPerson")}
                  </span>
                  {item.assigneeId === person.personId ? (
                    <Check className="ml-auto h-4 w-4" />
                  ) : index < 8 ? (
                    <ShortcutNumber number={index + 2} />
                  ) : null}
                </Button>
              ))
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * A-03: the customer the request is raised for. Staff with `work_item:update` pick one of the
 * project's organisation's customers (the server refuses anyone else) or clear it; the portal
 * then lists the item as that customer's own request. Kaneo's people-row popover.
 */
const RequesterControl = memo(
  function RequesterControl({ item, compact, onAccessLost }: ControlProps) {
    const { t } = useTranslation();
    const queryClient = useQueryClient();
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState("");
    const update = useUpdateWorkItemFields(item, onAccessLost);
    const { canUpdateTasks } = useWorkspacePermission(
      item.workspaceId,
      item.projectId,
    );
    const canEdit = canUpdateTasks();
    const candidates = useGetRequesterCandidates({
      projectId: item.projectId,
      enabled: open && canEdit,
    });
    const placeholderVisible = useDelayedPending(open && candidates.isLoading, {
      releaseNow: candidates.isSuccess && candidates.data.length === 0,
    });
    useAccessLostOnQueryError(candidates.error, onAccessLost);
    const dispatching = useRef(false);
    const name = item.requesterId
      ? (item.requesterName ?? t("workItems:journey.unnamedPerson"))
      : null;
    const trigger = (
      <Button
        variant="ghost"
        size="sm"
        {...propertyTriggerProps(canEdit, compact)}
        data-testid="work-item-requester-control"
      >
        <Contact className="h-4 w-4 text-muted-foreground" />
        {/* A second person row under Assignee: say which person this is. */}
        <span className="sr-only">
          {t("workItems:properties.requesterValue", {
            name: name ?? t("workItems:properties.noRequester"),
          })}
        </span>
        <span
          aria-hidden="true"
          className={cn(
            "truncate font-semibold text-xs",
            !name && "text-muted-foreground",
          )}
        >
          {name ?? t("workItems:properties.noRequester")}
        </span>
      </Button>
    );
    if (!canEdit)
      return (
        <ActionTooltip label={t("workItems:properties.requester")}>
          {trigger}
        </ActionTooltip>
      );
    const list = Array.isArray(candidates.data) ? candidates.data : [];
    const needle = query.trim().toLowerCase();
    const shown = needle
      ? list.filter((person) =>
          `${person.name ?? ""} ${person.email ?? ""}`
            .toLowerCase()
            .includes(needle),
        )
      : list;
    const label = (person: (typeof list)[number]) =>
      person.name ?? person.email ?? t("workItems:journey.unnamedPerson");
    const choose = (person: (typeof list)[number] | null) => {
      const next = person?.personId ?? null;
      if (update.isPending || dispatching.current || next === item.requesterId)
        return;
      dispatching.current = true;
      update.mutate(
        { requesterId: next },
        {
          onSuccess: () => {
            // The PATCH answers with the raw row; the name shown is the one just picked.
            queryClient.setQueryData<WorkItemDetailRow>(
              workItemDetailKey(item.key),
              (old) =>
                old
                  ? {
                      ...old,
                      requesterId: next,
                      requesterName: person ? label(person) : null,
                    }
                  : old,
            );
            setOpen(false);
            setQuery("");
          },
          onSettled: () => {
            dispatching.current = false;
          },
        },
      );
    };
    return (
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setQuery("");
        }}
      >
        <ActionTooltip label={t("workItems:properties.requester")}>
          <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        </ActionTooltip>
        <PopoverContent className="w-64 p-0" align="start">
          <div className="border-b border-border p-1">
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("workItems:properties.requesterSearch")}
              aria-label={t("workItems:properties.requesterSearch")}
              className="h-8 text-sm"
            />
          </div>
          <div className="max-h-72 overflow-y-auto">
            <Button
              variant="ghost"
              size="sm"
              className="h-8 w-full justify-start gap-2 rounded-none px-2 text-muted-foreground"
              disabled={update.isPending || item.requesterId === null}
              onClick={() => choose(null)}
            >
              {t("workItems:properties.noRequester")}
              {item.requesterId === null ? (
                <Check className="ml-auto h-4 w-4" />
              ) : null}
            </Button>
            {!candidates.isError &&
            (candidates.isLoading || placeholderVisible) ? (
              <LoadingStatus
                visible={placeholderVisible}
                label={t("common:empty.loading")}
              >
                <p className="p-3 text-muted-foreground text-sm">
                  {t("common:empty.loading")}
                </p>
              </LoadingStatus>
            ) : candidates.isError &&
              !isWorkItemAccessLost(candidates.error) ? (
              <p className="p-3 text-muted-foreground text-sm" role="alert">
                {t("workItems:properties.requesterError")}
              </p>
            ) : list.length === 0 ? (
              <InlineMessage>
                {t("workItems:properties.noCustomers")}
              </InlineMessage>
            ) : shown.length === 0 ? (
              <InlineMessage>
                {t("workItems:properties.noRequesterMatch")}
              </InlineMessage>
            ) : (
              shown.map((person) => (
                <Button
                  key={person.personId}
                  variant="ghost"
                  size="sm"
                  className="h-auto min-h-8 w-full justify-start gap-2 rounded-none px-2 py-1"
                  disabled={
                    update.isPending || item.requesterId === person.personId
                  }
                  onClick={() => choose(person)}
                >
                  <Avatar className="h-[16px] w-[16px]">
                    <AvatarFallback className="text-[8px]">
                      {getInitials(label(person))}
                    </AvatarFallback>
                  </Avatar>
                  <span className="flex min-w-0 flex-col items-start">
                    <span className="truncate text-sm">{label(person)}</span>
                    {person.name && person.email ? (
                      <span className="truncate text-muted-foreground text-xs">
                        {person.email}
                      </span>
                    ) : null}
                  </span>
                  {item.requesterId === person.personId ? (
                    <Check className="ml-auto h-4 w-4" />
                  ) : null}
                </Button>
              ))
            )}
          </div>
        </PopoverContent>
      </Popover>
    );
  },
  (previous, next) =>
    sameControlBase(previous, next) &&
    previous.item.requesterId === next.item.requesterId &&
    previous.item.requesterName === next.item.requesterName,
);

/** CP-16: share the item with the customer organisation (needs `work_item:update`). */
const CustomerVisibilityControl = memo(
  function CustomerVisibilityControl({
    item,
    compact,
    onAccessLost,
  }: ControlProps) {
    const update = useUpdateWorkItemFields(item, onAccessLost);
    const { canUpdateTasks } = useWorkspacePermission(
      item.workspaceId,
      item.projectId,
    );
    const portalEnabled = useProjectFeature(
      item.projectId,
      "feature.customer_portal",
    );
    return (
      <WorkItemCustomerVisibility
        workItem={item}
        canEdit={canUpdateTasks()}
        portalEnabled={portalEnabled}
        pending={update.isPending}
        compact={compact}
        onChange={(customerVisibility) => update.mutate({ customerVisibility })}
      />
    );
  },
  (previous, next) =>
    sameControlBase(previous, next) &&
    previous.item.customerVisibility === next.item.customerVisibility &&
    previous.item.requesterId === next.item.requesterId &&
    previous.item.archivedAt === next.item.archivedAt &&
    previous.item.deletedAt === next.item.deletedAt,
);

const DateControl = memo(
  function DateControl({
    item,
    compact,
    onAccessLost,
    field,
  }: ControlProps & { field: "startDate" | "dueDate" }) {
    const timeZone = useInstanceTimezone();
    const fieldTimeZone = field === "dueDate" ? timeZone : undefined;
    const { t } = useTranslation();
    const [open, setOpen] = useState(false);
    const weekStartsOn = useUserPreferencesStore((state) => state.weekStartsOn);
    const update = useUpdateWorkItemFields(item, onAccessLost);
    const { canUpdateTasks } = useWorkspacePermission(
      item.workspaceId,
      item.projectId,
    );
    const value = item[field];
    const Icon = field === "startDate" ? CalendarDays : CalendarClock;
    const icon = <Icon className="h-4 w-4 text-muted-foreground" />;
    if (item.unavailableFields.includes(field)) {
      return <UnavailableRow compact={compact} icon={icon} field={field} />;
    }
    const emptyLabel =
      field === "startDate"
        ? t("workItems:properties.noStartDate")
        : t("workItemExtras:detail.noDueDate");
    const trigger = (
      <Button
        variant="ghost"
        size="sm"
        {...propertyTriggerProps(canUpdateTasks(), compact)}
        data-testid={`work-item-${field}-control`}
      >
        {icon}
        <span
          className={cn(
            "truncate font-semibold text-xs",
            !value && "text-muted-foreground",
          )}
        >
          {value ? formatWorkItemDay(value, fieldTimeZone) : emptyLabel}
        </span>
      </Button>
    );
    if (!canUpdateTasks()) return trigger;
    const save = (day: Date | undefined) =>
      update.mutate(
        { [field]: dayToIso(day, value, fieldTimeZone) },
        { onSuccess: () => setOpen(false) },
      );
    const bound =
      field === "dueDate" && item.startDate
        ? (day: Date) =>
            isDueDateOptionDisabled(day, item.startDate, value, timeZone)
        : field === "startDate" && item.dueDate
          ? (day: Date) => isStartDateOptionDisabled(day, value, item.dueDate)
          : undefined;
    return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        <PopoverContent className="p-0" align="start">
          <Calendar
            mode="single"
            required
            selected={isoToDay(value, fieldTimeZone)}
            onSelect={save}
            disabled={bound}
            className="w-full bg-popover"
            weekStartsOn={weekStartsOn}
          />
          {value ? (
            <div className="border-border border-t pt-2">
              <Button
                variant="ghost"
                size="sm"
                className="w-full justify-start gap-2 text-muted-foreground hover:text-foreground"
                onClick={() => save(undefined)}
              >
                <X className="h-4 w-4" />
                {t("workItems:properties.clearDate")}
              </Button>
            </div>
          ) : null}
        </PopoverContent>
      </Popover>
    );
  },
  (previous, next) =>
    previous.field === next.field &&
    sameControlBase(previous, next) &&
    previous.item.startDate === next.item.startDate &&
    previous.item.dueDate === next.item.dueDate,
);

/** A save answered 409: the field was reset to the server's value; this says so and offers
 * to load the latest of everything else. */
const ConflictNotice = memo(
  function ConflictNotice({ item }: { item: WorkItemDetailRow }) {
    const { t } = useTranslation();
    const queryClient = useQueryClient();
    const { conflict, clearConflict } = useWorkItemFeedback();
    if (!conflict) return null;
    return (
      <div className="px-2 pt-2 lg:px-3">
        <Alert variant="warning" data-testid="work-item-conflict">
          <TriangleAlert />
          <AlertDescription>
            <p className="text-xs">{t("workItems:properties.conflict")}</p>
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                clearConflict();
                void queryClient.invalidateQueries({
                  queryKey: workItemDetailKey(item.key),
                });
              }}
            >
              {t("workItems:properties.reloadLatest")}
            </Button>
          </AlertDescription>
        </Alert>
      </div>
    );
  },
  (previous, next) => previous.item.key === next.item.key,
);

const LabelsControl = memo(
  function LabelsControl({
    item,
    onAccessLost,
  }: {
    item: WorkItemDetailRow;
    compact: boolean;
    onAccessLost: () => void;
  }) {
    const { t } = useTranslation();
    const [search, setSearch] = useState("");
    const { canUpdateTasks } = useWorkspacePermission(
      item.workspaceId,
      item.projectId,
    );
    const query = useQuery({
      queryKey: [
        "labels",
        item.workspaceId,
        "work-items",
        item.key,
        item.version,
      ],
      queryFn: () => getWorkItemLabels(item.key),
    });
    const save = useUpdateWorkItemFields(item, onAccessLost);
    useAccessLostOnQueryError(query.error, onAccessLost);
    const labels = query.data ?? [];
    const selected = labels.filter((label) => label.assigned);
    const title = t("tasksExtra:properties.labels");
    const unavailable =
      query.isPending || query.isFetching || query.isError || save.isPending;
    return (
      <Popover>
        <PopoverTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="h-auto min-h-5 flex-wrap justify-start gap-1.5 px-0 py-0 font-normal"
              aria-label={
                selected.length > 0
                  ? `${title}: ${selected.map((label) => label.name).join(" ")}`
                  : title
              }
              disabled={!canUpdateTasks() || unavailable}
            />
          }
        >
          {selected.map((label) => (
            <Fragment key={label.id}>
              <Badge
                variant="outline"
                className="flex items-center gap-1 px-1.5 py-0.5 text-[10px]"
              >
                <span
                  className="size-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: resolveLabelColor(label.color) }}
                />
                <span className="max-w-[60px] truncate">{label.name}</span>
              </Badge>
              {/* A space between badges keeps their text apart for the accessible-name check. */}{" "}
            </Fragment>
          ))}
          <Plus className="size-3" />
        </PopoverTrigger>
        <PopoverContent className="w-64 p-1" align="start">
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t("tasksExtra:popover.labels.searchPlaceholder")}
            aria-label={t("tasksExtra:popover.labels.searchPlaceholder")}
          />
          <div className="max-h-64 overflow-y-auto py-1">
            {labels
              .filter((label) =>
                label.name
                  .toLocaleLowerCase()
                  .includes(search.toLocaleLowerCase()),
              )
              .map((label) => (
                <Button
                  key={label.id}
                  role="checkbox"
                  aria-checked={label.assigned}
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start gap-2"
                  disabled={unavailable}
                  onClick={() =>
                    save.mutate({
                      labelIds: label.assigned
                        ? selected
                            .filter((current) => current.id !== label.id)
                            .map((current) => current.id)
                        : [...selected.map((current) => current.id), label.id],
                    })
                  }
                >
                  <span
                    className="size-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: resolveLabelColor(label.color) }}
                  />
                  <span className="truncate">{label.name}</span>
                  <span className="ml-auto text-xs text-muted-foreground">
                    {t(
                      label.projectId
                        ? "settings:projectLabels.projectScope"
                        : "settings:projectLabels.workspaceScope",
                    )}
                  </span>
                  {label.assigned ? <Check className="ml-auto size-3" /> : null}
                </Button>
              ))}
            {!labels.some((label) =>
              label.name
                .toLocaleLowerCase()
                .includes(search.toLocaleLowerCase()),
            ) ? (
              <p className="px-2 py-1.5 text-xs text-muted-foreground">
                {t("tasksExtra:popover.labels.empty")}
              </p>
            ) : null}
          </div>
        </PopoverContent>
        {query.isError ? (
          <div role="alert" className="text-xs">
            <span>{t("tasksExtra:popover.labels.updateError")}</span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void query.refetch()}
            >
              {t("common:actions.retry")}
            </Button>
          </div>
        ) : null}
      </Popover>
    );
  },
  (previous, next) => sameControlBase(previous, next),
);

type WorkItemPropertiesProps = {
  item: WorkItemDetailRow;
  compact?: boolean;
  readOnly?: boolean;
  onAccessLost: () => void;
  /** v2 panels (SLA, approvals, metadata) under the property rows. */
  children?: ReactNode;
};

/**
 * Kaneo's task "Properties" panel (`task-properties-sidebar.tsx`), fed by the v2 work
 * item: state moves through the workflow's transitions, priority/dates save with the item
 * version, assignment goes through the assignable list. Each control is read-only without
 * the capability, as kaneo's are, and a field that failed validation is read-only with
 * its "Unavailable" badge. `compact` is kaneo's horizontal strip (side pane).
 */
export default function WorkItemProperties(props: WorkItemPropertiesProps) {
  // The page provides the feedback shared with the title and description; standalone,
  // the panel keeps its own.
  if (!useHasWorkItemFeedback()) {
    return (
      <WorkItemFeedbackProvider>
        <WorkItemPropertiesPanel {...props} />
      </WorkItemFeedbackProvider>
    );
  }
  return <WorkItemPropertiesPanel {...props} />;
}

function WorkItemPropertiesPanel({
  item,
  compact = false,
  readOnly = false,
  onAccessLost,
  children,
}: WorkItemPropertiesProps) {
  const { t } = useTranslation();
  const controlProps = { item, compact, onAccessLost };
  const copyLink = () => {
    const url = new URL(
      routes.workItemDetail.build({ key: item.key }),
      window.location.origin,
    ).toString();
    void navigator.clipboard
      ?.writeText(url)
      .then(() => toast.success(t("workItems:properties.linkCopied")));
  };
  return (
    <div
      className={cn("flex w-full flex-col gap-2", !compact && "min-h-full")}
      data-testid="work-item-properties"
      data-read-only={readOnly || undefined}
    >
      <TaskPropertiesPresentation>
        {!compact ? (
          <div className="hidden items-center justify-between px-3 py-2 lg:flex">
            <p className="flex-1 font-medium text-foreground text-sm">
              {t("workItems:properties.title")}
            </p>
            <Button
              variant="outline"
              size="sm"
              className="text-foreground"
              aria-label={t("workItems:properties.copyLink")}
              onClick={copyLink}
            >
              <Copy className="size-4" />
            </Button>
          </div>
        ) : null}
        <ConflictNotice item={item} />
        <div
          className={cn(
            "flex w-full flex-row-reverse gap-2 border-b border-border",
            !compact && "lg:flex-col lg:gap-0 lg:border-b-0",
          )}
        >
          <div className={cn("flex px-3 py-2", !compact && "lg:hidden")}>
            <Button
              variant="outline"
              size="sm"
              className="text-foreground"
              aria-label={t("workItems:properties.copyLink")}
              onClick={copyLink}
            >
              <Copy className="size-4" />
            </Button>
          </div>
          <Fieldset
            disabled={readOnly}
            data-testid="work-item-property-controls"
            className={cn(
              // `min-w-0`: a fieldset's UA min-inline-size is min-content, which pushed the
              // strip off the left edge beside the copy-link button at phone width.
              "flex w-full min-w-0 max-w-none flex-row flex-wrap items-center gap-1 p-2",
              !compact &&
                "lg:flex-col lg:items-stretch lg:gap-2 lg:px-3 lg:py-3",
            )}
          >
            <StateControl
              key={`StateControl:${item.workspaceId}:${item.projectId}:${item.key}`}
              {...controlProps}
            />
            <PriorityControl
              key={`PriorityControl:${item.workspaceId}:${item.projectId}:${item.key}`}
              {...controlProps}
            />
            <AssigneeControl
              key={`AssigneeControl:${item.workspaceId}:${item.projectId}:${item.key}`}
              {...controlProps}
            />
            <RequesterControl
              key={`RequesterControl:${item.workspaceId}:${item.projectId}:${item.key}`}
              {...controlProps}
            />
            <CustomerVisibilityControl
              key={`CustomerVisibilityControl:${item.workspaceId}:${item.projectId}:${item.key}`}
              {...controlProps}
            />
            <DateControl {...controlProps} field="startDate" />
            <DateControl {...controlProps} field="dueDate" />
            <WorkItemAgileRows item={item} compact={compact} />
          </Fieldset>
        </div>
        <Fieldset
          disabled={readOnly}
          className="flex max-w-none flex-col gap-3 p-2 px-3"
          data-testid="work-item-labels-group"
        >
          <div className="flex flex-col gap-1">
            <span className="px-2 text-xs font-medium text-foreground">
              {t("tasksExtra:properties.labels")}
            </span>
            <div className="flex flex-wrap items-center gap-1.5 px-2">
              <LabelsControl {...controlProps} />
            </div>
          </div>
        </Fieldset>
        <Fieldset disabled={readOnly} className="max-w-none gap-0 px-3">
          <WorkItemParentControl {...controlProps} />
        </Fieldset>
        <WorkItemImportOrigin item={item} />
        {children ? (
          <div className="flex flex-col gap-1 px-3 py-2">{children}</div>
        ) : null}
      </TaskPropertiesPresentation>
    </div>
  );
}
