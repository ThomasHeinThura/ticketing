import { useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  DelayedSuspense,
  LoadingStatus,
  Skeleton,
} from "@taskdesk/ui";
import { Layers, Paperclip, TriangleAlert } from "lucide-react";
import {
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  CREATE_TASK_PROPERTY_BUTTON_CLASS,
  CreateTaskBody,
  CreateTaskFooter,
  CreateTaskTitleInput,
} from "@/components/shared/modals/create-task-presentation";
import { TASK_DESCRIPTION_EDITOR_CLASS } from "@/components/task/task-detail-presentation";
import useCreateWorkItem from "@/hooks/mutations/work-item/use-create-work-item";
import { useCustomFields } from "@/hooks/queries/custom-field/use-custom-fields";
import useGetWorkItemTypes from "@/hooks/queries/work-item/use-get-work-item-types";
import { useIntentLifecycle } from "@/hooks/use-intent-lifecycle";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { cn } from "@/lib/cn";
import {
  conditionSatisfied,
  fieldsForType,
  isValueSet,
  missingRequired,
} from "@/lib/custom-field";
import { HttpError } from "@/lib/http-error";
import { getPriorityIcon } from "@/lib/priority";
import { toast } from "@/lib/toast";
import { dayToIso } from "@/lib/work-item-date";
import CreateWorkItemCustomFields from "./create-work-item-custom-fields";
import CreateWorkItemProperties from "./create-work-item-properties";
import CreateWorkItemStagedAttachments from "./create-work-item-staged-attachments";
import CreateWorkItemTemplatePicker from "./create-work-item-template-picker";
import { moveCreatedWorkItemToState } from "./move-created-work-item";
import { PropertyRadioMenu } from "./property-radio-menu";
import { useCreateWorkItemAttachments } from "./use-create-work-item-attachments";
import {
  type CreateWorkItemLabel,
  useCreateWorkItemOptions,
} from "./use-create-work-item-options";

const CommentEditor = lazy(
  () => import("@/components/activity/comment-editor"),
);
// Description box: starts about 6.5rem tall and grows with its content; the
// attach control lives in the property row, so no room is kept for a paperclip.
const CREATE_DESCRIPTION_CLASS = cn(
  TASK_DESCRIPTION_EDITOR_CLASS,
  "[&_.taskdesk-comment-editor-content_.ProseMirror]:min-h-[6.5rem] [&_.taskdesk-comment-editor-content_.ProseMirror]:pb-2",
);
const PRIORITY_OPTIONS = ["low", "medium", "high", "urgent"] as const;
type Priority = (typeof PRIORITY_OPTIONS)[number];
const NO_PRIORITY = "no-priority";
const TITLE_MAX_LENGTH = 500;
export type CreateWorkItemDraftState = {
  dirty: boolean;
  busy: boolean;
  createdKey?: string;
};
export type CreateWorkItemDialogProps = {
  onCancel?: () => void;
  onDraftStateChange?: (state: CreateWorkItemDraftState) => void;
  onClose: () => void;
  projectId: string;
  workspaceId: string | undefined;
  /** Kaneo's per-column "+": the column (project state id) the new item should land in. */
  initialState?: { id: string; name: string };
};
type SubmitError = "forbidden" | "invalid" | "workflow" | "generic";

/** Kaneo's create composition over the canonical persisted create contract. No shadow task. */
export default function CreateWorkItemDialogForm({
  onClose,
  onCancel,
  onDraftStateChange,
  projectId,
  workspaceId,
  initialState,
}: CreateWorkItemDialogProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const titleRef = useRef<HTMLInputElement>(null);
  const [typeId, setTypeId] = useState<string | null>(null);
  const [templateId, setTemplateId] = useState<string | null>(null);
  const [priority, setPriority] = useState<Priority | typeof NO_PRIORITY>(
    NO_PRIORITY,
  );
  const [startDate, setStartDate] = useState<Date | undefined>();
  const [dueDate, setDueDate] = useState<Date | undefined>();
  const [assigneeId, setAssigneeId] = useState("");
  const [requesterId, setRequesterId] = useState("");
  const [labelIds, setLabelIds] = useState<string[]>([]);
  const [createdLabels, setCreatedLabels] = useState<CreateWorkItemLabel[]>([]);
  const [labelBusy, setLabelBusy] = useState(false);
  const [labelDraftDirty, setLabelDraftDirty] = useState(false);
  const [description, setDescription] = useState("");
  const [descriptionDocument, setDescriptionDocument] = useState<unknown>();
  const [customFieldValues, setCustomFieldValues] = useState<
    Record<string, unknown>
  >({});
  const [createMore, setCreateMore] = useState(false);
  const [submitError, setSubmitError] = useState<SubmitError | null>(null);
  const [invalidFieldKeys, setInvalidFieldKeys] = useState<string[]>([]);
  const [revealedFieldKeys, setRevealedFieldKeys] = useState<string[]>([]);
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [createUnconfirmed, setCreateUnconfirmed] = useState(false);
  // The editor owns the file picker; the property row's Attach button calls it.
  const [attachAction, setAttachAction] = useState<(() => void) | null>(null);
  const registerAttach = useCallback(
    (attach: (() => void) | null) => setAttachAction(() => attach),
    [],
  );
  const attachments = useCreateWorkItemAttachments(
    `${workspaceId}:${projectId}`,
  );
  const submission = useRef(false);
  const focusAfterCreate = useRef(false);
  const lifecycle = useIntentLifecycle(`${workspaceId}:${projectId}`, () => {
    setSubmitError(null);
    setCreatedKey(null);
    setCreateUnconfirmed(false);
    setUploadBusy(false);
    setCreatedLabels([]);
    setLabelBusy(false);
    setLabelDraftDirty(false);
  });
  const permission = useWorkspacePermission(workspaceId, projectId);
  const {
    data: types,
    isLoading: isLoadingTypes,
    isError: isTypesError,
    refetch: refetchTypes,
  } = useGetWorkItemTypes({ workspaceId, projectId });
  const selectedType = types?.find((type) => type.id === typeId);
  const canUpdate = permission.canUpdateTasks();
  const canAssign = permission.canAssignTasks();
  const canSetPriority = permission.canSetPriorityTasks();
  const canAttach =
    permission.canCreateAttachments?.() === true &&
    !permission.isCheckingPermissions;
  const catalogueOptions = useCreateWorkItemOptions({
    workspaceId,
    projectId,
    canUpdate,
    canAssign,
  });
  const options = {
    ...catalogueOptions,
    labels: [
      ...new Map(
        [
          ...catalogueOptions.labels,
          ...createdLabels.filter((label) => label.workspaceId === workspaceId),
        ].map((label) => [label.id, label]),
      ).values(),
    ],
  };
  const optionalFieldsValid =
    (!(startDate || dueDate || labelIds.length || requesterId) || canUpdate) &&
    (!assigneeId ||
      ((canAssign || canUpdate) &&
        !options.peopleError &&
        !options.peopleLoading &&
        options.people.some((person) => person.personId === assigneeId))) &&
    (!labelIds.length ||
      (!options.labelsError &&
        !options.labelsLoading &&
        labelIds.every((id) =>
          options.labels.some((label) => label.id === id),
        )));
  // CF-3: only the fields that apply to the chosen type, and (CF-6) only those currently shown.
  const customFieldDefinitions = useCustomFields(workspaceId ?? "");
  const applicableCustomFields = typeId
    ? fieldsForType(customFieldDefinitions.data?.data ?? [], typeId)
    : [];
  const shownCustomFields = applicableCustomFields.filter(
    (field) =>
      conditionSatisfied(field.visibilityCondition, customFieldValues) ||
      (revealedFieldKeys.includes(field.key) &&
        field.visibilityCondition !== null &&
        !Object.hasOwn(customFieldValues, field.visibilityCondition.field_key)),
  );
  const customFieldPayload = Object.fromEntries(
    shownCustomFields
      .filter((field) => Object.hasOwn(customFieldValues, field.key))
      .map((field) => [field.key, customFieldValues[field.key]]),
  );
  const requiredCustomFieldsFilled =
    templateId !== null ||
    missingRequired(applicableCustomFields, customFieldValues).length === 0;
  const { mutateAsync, isPending } = useCreateWorkItem({
    projectId,
    typeId: typeId ?? "",
    title: title.trim(),
    description: description.trim() ? descriptionDocument : undefined,
    priority:
      priority === NO_PRIORITY || !canSetPriority ? undefined : priority,
    startDate: startDate ? dayToIso(startDate, null) : undefined,
    dueDate: dueDate ? dayToIso(dueDate, null) : undefined,
    assigneeId: assigneeId || undefined,
    requesterId: requesterId || undefined,
    labelIds: labelIds.length ? labelIds : undefined,
    templateId: templateId ?? undefined,
    customFields: Object.keys(customFieldPayload).length
      ? customFieldPayload
      : undefined,
  });
  const busy = isPending || labelBusy || uploadBusy;
  const locked = busy || Boolean(createdKey) || createUnconfirmed;
  const dirty =
    !createdKey &&
    Boolean(
      attachments.rows.length ||
        title.trim() ||
        description.trim() ||
        priority !== NO_PRIORITY ||
        startDate ||
        dueDate ||
        assigneeId ||
        requesterId ||
        labelIds.length ||
        Object.values(customFieldValues).some(isValueSet) ||
        labelDraftDirty,
    );
  useEffect(() => {
    onDraftStateChange?.({
      dirty,
      busy,
      ...(createdKey ? { createdKey } : {}),
    });
  }, [dirty, busy, createdKey, onDraftStateChange]);
  useLayoutEffect(() => {
    if (focusAfterCreate.current && !isPending) {
      focusAfterCreate.current = false;
      titleRef.current?.focus();
    }
  });
  const canSubmit =
    title.trim().length > 0 &&
    title.trim().length <= TITLE_MAX_LENGTH &&
    !!selectedType &&
    !isLoadingTypes &&
    !isTypesError &&
    !locked &&
    (!attachments.rows.length || canAttach) &&
    !permission.isCheckingPermissions &&
    permission.canCreateTasks() &&
    requiredCustomFieldsFilled &&
    optionalFieldsValid;
  function resetDraft() {
    attachments.reset();
    setCreatedKey(null);
    setCreateUnconfirmed(false);
    setTitle("");
    setDescription("");
    setDescriptionDocument(undefined);
    setPriority(NO_PRIORITY);
    setStartDate(undefined);
    setDueDate(undefined);
    setAssigneeId("");
    setRequesterId("");
    setLabelIds([]);
    setCustomFieldValues({});
    setRevealedFieldKeys([]);
    setTemplateId(null);
    setCreatedLabels([]);
    setLabelDraftDirty(false);
    setSubmitError(null);
  }
  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (
      submission.current ||
      busy ||
      (createdKey ? attachments.rows.length > 0 && !canAttach : !canSubmit)
    )
      return;
    submission.current = true;
    const intent = lifecycle.capture();
    setSubmitError(null);
    setInvalidFieldKeys([]);
    let confirmedKey = createdKey;
    try {
      if (!confirmedKey) {
        const result = await mutateAsync();
        if (result && typeof result.key === "string" && result.key) {
          confirmedKey = result.key;
          if (lifecycle.isCurrent(intent)) setCreatedKey(confirmedKey);
        } else if (attachments.rows.length) {
          throw new Error("Create result was not confirmed");
        }
        if (confirmedKey && initialState) {
          // The item exists either way; a column it cannot move to is reported, not failed.
          const moved = await moveCreatedWorkItemToState({
            key: confirmedKey,
            currentStateId:
              result && typeof result.stateId === "string"
                ? result.stateId
                : undefined,
            targetStateId: initialState.id,
          }).catch(() => "unavailable" as const);
          if (moved === "unavailable")
            toast.warning(
              t("workItemsExtra:create.notMovedToState", {
                key: confirmedKey,
                state: initialState.name,
              }),
            );
        }
        await queryClient.invalidateQueries({
          queryKey: ["work-items", projectId],
        });
        if (!lifecycle.isCurrent(intent)) return;
      }
      if (confirmedKey) {
        setUploadBusy(true);
        const complete = await attachments.upload(confirmedKey);
        if (!lifecycle.isCurrent(intent)) return;
        await queryClient.invalidateQueries({
          queryKey: ["work-items", "attachments", confirmedKey],
        });
        if (!complete) return;
      }
      if (!lifecycle.isCurrent(intent)) return;
      toast.success(t("workItemsExtra:create.success"));
      if (createMore) {
        focusAfterCreate.current = true;
        resetDraft();
      } else {
        onClose();
      }
    } catch (error) {
      if (!lifecycle.isCurrent(intent)) return;
      if (
        !confirmedKey &&
        (!(error instanceof HttpError) || error.status >= 500)
      )
        setCreateUnconfirmed(true);
      if (
        error instanceof HttpError &&
        error.status === 400 &&
        error.message.startsWith("Custom field values are invalid: ")
      ) {
        const keys = error.message
          .slice("Custom field values are invalid: ".length)
          .split("; ")
          .map(
            (problem) =>
              /^([a-z][a-z0-9_]{0,63}) \([^()]*\)$/.exec(problem)?.[1],
          );
        const knownKeys = applicableCustomFields
          .filter((field) => keys.includes(field.key))
          .map((field) => field.key);
        setInvalidFieldKeys(knownKeys);
        setRevealedFieldKeys((current) => [
          ...new Set([...current, ...knownKeys]),
        ]);
      }
      setSubmitError(
        error instanceof HttpError && error.status === 403
          ? "forbidden"
          : error instanceof HttpError &&
              error.status === 422 &&
              error.message ===
                "The type's published workflow cannot leave this project's default state"
            ? "workflow"
            : error instanceof HttpError &&
                (error.status === 400 || error.status === 422)
              ? "invalid"
              : "generic",
      );
    } finally {
      if (lifecycle.isCurrent(intent)) setUploadBusy(false);
      submission.current = false;
    }
  }
  const priorityLabel =
    priority === NO_PRIORITY
      ? t("workItemsExtra:create.priorityNone")
      : t(`workItems:list.priority.${priority}`);
  return (
    <form
      onSubmit={handleSubmit}
      className="flex flex-col flex-1 min-h-0 space-y-6"
      noValidate
    >
      <CreateTaskBody>
        <CreateTaskTitleInput
          ref={titleRef}
          id="create-work-item-title"
          aria-label={t("workItemsExtra:create.fieldTitle")}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          maxLength={TITLE_MAX_LENGTH}
          placeholder={t("common:modals.createTask.taskTitlePlaceholder")}
          autoFocus
          data-autofocus
          required
          disabled={locked}
          data-testid="create-work-item-title"
        />
        <div>
          <DelayedSuspense
            fallback={(visible) => (
              <LoadingStatus
                visible={visible}
                label={t("common:empty.loading")}
              >
                <Skeleton className="min-h-24 w-full" />
              </LoadingStatus>
            )}
          >
            <CommentEditor
              value={description}
              documentValue={descriptionDocument}
              onContentChange={({ text, document }) => {
                setDescription(text);
                setDescriptionDocument(document);
              }}
              placeholder={t("common:modals.createTask.descriptionPlaceholder")}
              ariaLabel={t("workItemsExtra:create.fieldDescription")}
              uploadSurface="description"
              onFilesSelected={
                canAttach && !locked ? attachments.stage : undefined
              }
              showQuickAttachButton={false}
              onAttachActionChange={registerAttach}
              className={CREATE_DESCRIPTION_CLASS}
              disabled={locked}
            />
          </DelayedSuspense>
        </div>
        <CreateWorkItemStagedAttachments
          rows={attachments.rows}
          onRemove={attachments.remove}
          disabled={locked}
        />
        {createdKey ? (
          <Alert data-testid="create-work-item-partial">
            <AlertTitle>
              {t("workItemsExtra:create.attachments.partial", {
                key: createdKey,
              })}
            </AlertTitle>
            <AlertDescription>
              {t("workItemsExtra:create.attachments.afterCreate")}
            </AlertDescription>
          </Alert>
        ) : null}
        {createUnconfirmed ? (
          <Alert variant="error">
            <AlertDescription>
              {t("workItemsExtra:create.attachments.createUnknown")}
            </AlertDescription>
          </Alert>
        ) : null}
        <CreateWorkItemProperties
          workspaceId={workspaceId}
          projectId={projectId}
          onLabelCreated={(label) => {
            setCreatedLabels((previous) => [
              ...previous.filter((existing) => existing.id !== label.id),
              label,
            ]);
            setLabelIds((previous) =>
              previous.includes(label.id) ? previous : [...previous, label.id],
            );
          }}
          attachControl={
            canAttach && !locked && attachAction ? (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="text-muted-foreground"
                aria-label={t("activity:comment.attachFile")}
                onClick={attachAction}
                data-testid="create-work-item-attach"
              >
                <Paperclip className="size-3.5" />
              </Button>
            ) : null
          }
          onLabelBusyChange={setLabelBusy}
          onLabelDraftChange={setLabelDraftDirty}
          options={options}
          typeControl={
            <>
              <CreateWorkItemTemplatePicker
                workspaceId={workspaceId}
                typeIds={(types ?? []).map((type) => type.id)}
                selectedId={templateId}
                disabled={locked}
                onSelect={(template) => {
                  setTemplateId(template?.id ?? null);
                  setRevealedFieldKeys([]);
                  if (!template) return;
                  // A template belongs to one type; its starting title only fills an empty title.
                  setTypeId(template.typeId);
                  setTitle((current) =>
                    current.trim() ? current : template.title,
                  );
                }}
              />
              <PropertyRadioMenu
                value={typeId ?? ""}
                onValueChange={(next) => {
                  // A template is bound to its type; choosing another type drops it.
                  if (next !== typeId) {
                    setTemplateId(null);
                    setRevealedFieldKeys([]);
                  }
                  setTypeId(next);
                }}
                options={(types ?? []).map((type) => ({
                  value: type.id,
                  label: type.name,
                  content: (
                    <span className="truncate text-sm">{type.name}</span>
                  ),
                }))}
                trigger={
                  <Button
                    type="button"
                    variant="ghost"
                    aria-label={t("workItemsExtra:create.fieldType")}
                    className={cn(
                      CREATE_TASK_PROPERTY_BUTTON_CLASS,
                      selectedType
                        ? "bg-accent/30 text-foreground"
                        : "text-muted-foreground",
                    )}
                    disabled={isLoadingTypes || isTypesError || locked}
                    data-testid="create-work-item-type-trigger"
                  >
                    <Layers className="w-3.5 h-3.5" />
                    <span>
                      {selectedType?.name ??
                        (isLoadingTypes
                          ? t("workItemsExtra:create.typesLoading")
                          : t("workItemsExtra:create.typePlaceholder"))}
                    </span>
                  </Button>
                }
              />
            </>
          }
          priorityControl={
            <PropertyRadioMenu
              value={priority}
              onValueChange={(next) =>
                setPriority(next as Priority | typeof NO_PRIORITY)
              }
              options={[NO_PRIORITY, ...PRIORITY_OPTIONS].map((value) => ({
                value,
                label:
                  value === NO_PRIORITY
                    ? t("workItemsExtra:create.priorityNone")
                    : t(`workItems:list.priority.${value}`),
                content: (
                  <>
                    {getPriorityIcon(value)}
                    <span>
                      {value === NO_PRIORITY
                        ? t("workItemsExtra:create.priorityNone")
                        : t(`workItems:list.priority.${value}`)}
                    </span>
                  </>
                ),
              }))}
              trigger={
                <Button
                  type="button"
                  variant="ghost"
                  aria-label={t("workItemsExtra:create.fieldPriority")}
                  className={cn(
                    CREATE_TASK_PROPERTY_BUTTON_CLASS,
                    priority !== NO_PRIORITY
                      ? "bg-accent/30 text-foreground"
                      : "text-muted-foreground",
                  )}
                  disabled={locked || !canSetPriority}
                  data-testid="create-work-item-priority-trigger"
                >
                  {getPriorityIcon(priority)}
                  <span>{priorityLabel}</span>
                </Button>
              }
            />
          }
          startDate={startDate}
          dueDate={dueDate}
          assigneeId={assigneeId}
          requesterId={requesterId}
          labelIds={labelIds}
          onStartDateChange={setStartDate}
          onDueDateChange={setDueDate}
          onAssigneeChange={setAssigneeId}
          onRequesterChange={setRequesterId}
          onLabelsChange={setLabelIds}
          canUpdate={canUpdate}
          canAssign={canAssign}
          disabled={locked}
        />

        <CreateWorkItemCustomFields
          fields={shownCustomFields}
          values={customFieldValues}
          people={options.people}
          disabled={locked}
          onChange={(key, value) =>
            setCustomFieldValues((current) => ({ ...current, [key]: value }))
          }
        />

        {isTypesError ? (
          <div role="alert" className="flex items-center gap-2">
            <p className="text-sm text-destructive-foreground">
              {t("workItemsExtra:create.typesError")}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => refetchTypes()}
            >
              {t("workItemsExtra:create.typesRetry")}
            </Button>
          </div>
        ) : null}
        {!isLoadingTypes && !isTypesError && types?.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t("workItemsExtra:create.noTypes")}
          </p>
        ) : null}
        {!selectedType &&
        !createdKey &&
        !isLoadingTypes &&
        !isTypesError &&
        (types?.length ?? 0) > 0 ? (
          <p
            className="text-sm text-muted-foreground"
            data-testid="create-work-item-type-hint"
          >
            {t("workItemsExtra:create.typeRequired")}
          </p>
        ) : null}
        {submitError ? (
          <Alert variant="error" data-testid="create-work-item-error">
            <TriangleAlert />
            <AlertTitle>{t("workItemsExtra:create.errorTitle")}</AlertTitle>
            <AlertDescription>
              <p>
                {t(
                  `workItemsExtra:create.error${submitError === "forbidden" ? "Forbidden" : submitError === "invalid" ? "Invalid" : submitError === "workflow" ? "Workflow" : "Generic"}`,
                )}
              </p>
              {invalidFieldKeys.length > 0 ? (
                <p>
                  {applicableCustomFields
                    .filter((field) => invalidFieldKeys.includes(field.key))
                    .map((field) => field.name)
                    .join(", ")}
                </p>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}
      </CreateTaskBody>
      <CreateTaskFooter
        createMore={createMore}
        onCreateMoreChange={setCreateMore}
        createMoreId="create-work-item-create-more"
        createMoreLabel={t("common:modals.createTask.createMore")}
        cancelLabel={t(
          createdKey
            ? "workItemsExtra:create.attachments.createdClose"
            : "workItemsExtra:create.cancel",
        )}
        submitLabel={t(
          uploadBusy
            ? "workItemsExtra:create.attachments.uploading"
            : createdKey
              ? "workItemsExtra:create.attachments.retry"
              : isPending
                ? "workItemsExtra:create.submitting"
                : "workItemsExtra:create.submit",
        )}
        onCancel={onCancel ?? onClose}
        disabled={
          createdKey
            ? busy || (attachments.rows.length > 0 && !canAttach)
            : !canSubmit
        }
        pending={busy}
        submitTestId="create-work-item-submit"
      />
    </form>
  );
}
