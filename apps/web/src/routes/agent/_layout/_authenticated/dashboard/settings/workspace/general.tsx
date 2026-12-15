import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { createFileRoute } from "@tanstack/react-router";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
} from "@taskdesk/ui";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { NoAccessPage } from "@/components/common/page-states";
import {
  FailureAlert,
  StepUpFields,
} from "@/components/god-mode/step-up-fields";
import PageTitle from "@/components/page-title";
import useAuth from "@/components/providers/auth-provider/hooks/use-auth";
import {
  isForbiddenError,
  useCapabilityCheckFailed,
} from "@/components/settings/settings-access";
import { SettingsAccessPage } from "@/components/settings/settings-access-page";
import { WorkspaceProjectDefaultsPanel } from "@/components/settings/workspace-project-defaults-panel";
import useDeleteWorkspace from "@/hooks/mutations/workspace/use-delete-workspace";
import useTransferWorkspaceOwnership from "@/hooks/mutations/workspace/use-transfer-workspace-ownership";
import useUpdateWorkspace from "@/hooks/mutations/workspace/use-update-workspace";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import useGetFullWorkspace from "@/hooks/queries/workspace/use-get-full-workspace";
import { useOpenPendingAction } from "@/hooks/use-open-pending-action";
import { useStepUpAction } from "@/hooks/use-step-up-action";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { toast } from "@/lib/toast";

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/workspace/general",
)({
  component: RouteComponent,
});

type WorkspaceFormValues = {
  name: string;
  description?: string;
};

const SettingsHistory = lazy(() =>
  import("@/components/settings/settings-history").then((m) => ({
    default: m.SettingsHistory,
  })),
);

type NormalizedWorkspaceValues = {
  name: string;
  description: string;
};

function normalizeWorkspaceValues(
  data: WorkspaceFormValues,
): NormalizedWorkspaceValues {
  return {
    name: data.name.trim(),
    description: (data.description ?? "").trim(),
  };
}

// S3 (issue #6, retrofit plan §3): `workspace` here now comes from the
// native GET /api/workspace list (apps/api/src/workspace/response.ts's
// workspaceSummarySchema), where `description` is always a plain column --
// there is no metadata-fallback case left to handle (that was a better-auth
// `additionalFields` quirk on the plugin's own return shape).
function getWorkspaceDescription(
  workspace: { description?: string | null } | null | undefined,
): string {
  return workspace?.description ?? "";
}

function RouteComponent() {
  const { data: workspace } = useActiveWorkspace();
  return (
    <WorkspaceGeneral
      key={workspace?.id ?? "no-workspace"}
      workspace={workspace}
    />
  );
}

function WorkspaceGeneral({
  workspace,
}: {
  workspace: ReturnType<typeof useActiveWorkspace>["data"];
}) {
  const { t } = useTranslation();
  const workspaceSchema = useMemo(
    () =>
      z.object({
        name: z
          .string()
          .min(1, t("settings:workspaceGeneral.validation.nameRequired"))
          .min(2, t("settings:workspaceGeneral.validation.nameShort")),
        description: z.string().optional(),
      }),
    [t],
  );

  const activeRef = useRef(true);
  const debounceTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const isSavingRef = useRef(false);
  const queuedSaveRef = useRef<WorkspaceFormValues | null>(null);
  const lastSavedRef = useRef<NormalizedWorkspaceValues | null>(null);
  const [isTransferModalOpen, setIsTransferModalOpen] = useState(false);
  const [selectedNewOwnerId, setSelectedNewOwnerId] = useState<string>("");

  const { user: currentUser } = useAuth();
  const { data: fullWorkspace, error: workspaceError } = useGetFullWorkspace({
    workspaceId: workspace?.id,
  });
  const { mutateAsync: updateWorkspace } = useUpdateWorkspace();
  const openPendingAction = useOpenPendingAction();
  const { mutateAsync: deleteWorkspace, isPending: isDeleting } =
    useDeleteWorkspace();
  const deleteWorkspaceButtonRef = useRef<HTMLButtonElement>(null);
  const { mutateAsync: transferOwnership, isPending: isTransferring } =
    useTransferWorkspaceOwnership();
  // Ownership transfer is elevated: it spends a fresh, single-use verification bound to this
  // workspace and this new owner.
  const transferStepUp = useStepUpAction();
  const {
    canManageWorkspace,
    canDeleteWorkspace,
    isOwner,
    isCheckingPermissions,
  } = useWorkspacePermission();
  const checkFailed = useCapabilityCheckFailed(
    isCheckingPermissions ? workspace?.id : undefined,
  );
  const canEdit = canManageWorkspace();
  const canDelete = canDeleteWorkspace();
  const workspaceDescription = getWorkspaceDescription(workspace);

  // Ownership transfer is owner-only. Eligible recipients are any current
  // member who isn't the owner themselves.
  //
  // S5 (issue #6, retrofit plan §3) shipped the atomic native
  // transfer-ownership route (apps/api/src/workspace/controllers/
  // transfer-workspace-ownership.ts), keyed by user id, so this no longer
  // needs to be force-disabled. `isOwner` is a client-side convenience only
  // -- the route's own `requireWorkspaceCapability("workspace:transfer_ownership")`
  // middleware and the controller's own re-read of the caller's role are the
  // real authority gate.
  const canTransferOwnership = isOwner;
  const members = fullWorkspace?.members ?? [];
  const currentOwnerMember = members.find((m) => m.role === "owner");
  const eligibleNewOwners = members.filter(
    (m) => m.role !== "owner" && m.id !== currentUser?.id,
  );
  const selectedMember = eligibleNewOwners.find(
    (m) => m.id === selectedNewOwnerId,
  );

  const workspaceForm = useForm<WorkspaceFormValues>({
    resolver: standardSchemaResolver(workspaceSchema),
    mode: "onChange",
    defaultValues: {
      name: workspace?.name || "",
      description: workspaceDescription,
    },
  });

  const { getValues, reset } = workspaceForm;
  useEffect(() => {
    if (!workspace) return;

    const nextValues = {
      name: workspace.name || "",
      description: workspaceDescription,
    };
    const current = normalizeWorkspaceValues(getValues());
    const previous = lastSavedRef.current;
    if (
      !previous ||
      (current.name === previous.name &&
        current.description === previous.description)
    ) {
      reset(nextValues);
    }
    lastSavedRef.current = normalizeWorkspaceValues(nextValues);
  }, [workspace, workspaceDescription, getValues, reset]);

  const saveWorkspace = useCallback(
    async (data: WorkspaceFormValues) => {
      if (!activeRef.current || !workspace?.id) return;

      if (isSavingRef.current) {
        queuedSaveRef.current = data;
        return;
      }

      const normalizedData = normalizeWorkspaceValues(data);
      const nameChanged = lastSavedRef.current?.name !== normalizedData.name;
      const descriptionChanged =
        lastSavedRef.current?.description !== normalizedData.description;
      const hasChanges = nameChanged || descriptionChanged;

      if (!hasChanges) return;

      isSavingRef.current = true;

      try {
        const updatePayload: {
          workspaceId: string;
          name?: string;
          description?: string;
        } = {
          workspaceId: workspace.id,
        };

        if (nameChanged) {
          updatePayload.name = normalizedData.name;
        }

        if (descriptionChanged) {
          updatePayload.description = normalizedData.description;
        }

        // useUpdateWorkspace's own onSuccess invalidates ["workspaces"] and
        // ["workspace", "full", workspaceId] -- the keys `use-active-workspace`
        // and this page's own `use-get-full-workspace` read -- before this
        // await resolves, so the sidebar and this form don't show the
        // previous name after a rename. See that hook for why (it used to
        // live here, invalidating the dead ["active-organization"] key).
        await updateWorkspace(updatePayload);
        if (!activeRef.current) return;

        const current = normalizeWorkspaceValues(workspaceForm.getValues());
        if (
          current.name === normalizedData.name &&
          current.description === normalizedData.description
        ) {
          workspaceForm.reset(normalizedData, { keepDirty: false });
        }
        lastSavedRef.current = normalizedData;

        toast.success(t("settings:workspaceGeneral.toastUpdated"));
      } catch (error) {
        if (!activeRef.current) return;
        toast.error(
          error instanceof Error
            ? error.message
            : t("settings:workspaceGeneral.toastUpdateError"),
        );
      } finally {
        if (activeRef.current) {
          isSavingRef.current = false;
          if (queuedSaveRef.current) {
            const queuedData = queuedSaveRef.current;
            queuedSaveRef.current = null;
            await saveWorkspace(queuedData);
          }
        }
      }
    },
    [workspace, updateWorkspace, workspaceForm, t],
  );

  const handleTransferOwnership = useCallback(async () => {
    // Defense-in-depth: the trigger button and confirm action are both
    // already disabled by !canTransferOwnership (see its declaration above),
    // but refuse here too in case this is ever wired up without that guard.
    if (
      !canTransferOwnership ||
      !workspace?.id ||
      !currentOwnerMember ||
      !selectedMember
    )
      return;

    try {
      const outcome = await transferStepUp.run(
        {
          operation: "workspace_ownership_transfer",
          workspaceId: workspace.id,
          newOwnerUserId: selectedMember.id,
        },
        (token) =>
          transferOwnership({
            workspaceId: workspace.id,
            newOwnerUserId: selectedMember.id,
            stepUpToken: token,
          }),
        { writeErrors: "rethrow" },
      );
      // A failed verification is reported inside the dialog; nothing was changed.
      if (!outcome.ok) return;
      toast.success(
        t("settings:workspaceGeneral.transferOwnership.toastSuccess", {
          defaultValue: "Ownership transferred",
        }),
      );
      setIsTransferModalOpen(false);
      setSelectedNewOwnerId("");
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("settings:workspaceGeneral.transferOwnership.toastError", {
              defaultValue: "Failed to transfer ownership",
            }),
      );
    }
  }, [
    canTransferOwnership,
    workspace?.id,
    currentOwnerMember,
    selectedMember,
    transferOwnership,
    transferStepUp,
    t,
  ]);

  const handleDeleteWorkspace = useCallback(async () => {
    if (!workspace?.id) return;
    const deleteTrigger = deleteWorkspaceButtonRef.current;
    const finalFocus = () =>
      deleteTrigger?.isConnected ? deleteTrigger : false;

    try {
      // The in-place approval dialog is the single confirmation (PA-3). Deletion is
      // only requested: the workspace stays (and the user stays in
      // it) until the requester approves the pending action.
      const pendingAction = await deleteWorkspace({
        workspaceId: workspace.id,
      });
      await openPendingAction({ ...pendingAction, finalFocus });
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("settings:workspaceGeneral.toastDeleteError"),
      );
    }
  }, [workspace?.id, deleteWorkspace, openPendingAction, t]);

  const debouncedSave = useCallback(
    (data: WorkspaceFormValues) => {
      if (debounceTimeoutRef.current) {
        clearTimeout(debounceTimeoutRef.current);
      }

      debounceTimeoutRef.current = setTimeout(() => {
        void workspaceForm.trigger().then((valid) => {
          if (valid && activeRef.current) void saveWorkspace(data);
        });
      }, 1000);
    },
    [saveWorkspace, workspaceForm],
  );

  useEffect(() => {
    if (!canEdit) return;
    const subscription = workspaceForm.watch(() => {
      debouncedSave(workspaceForm.getValues());
    });

    return () => subscription.unsubscribe();
  }, [workspaceForm, debouncedSave, canEdit]);

  useLayoutEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
      if (debounceTimeoutRef.current) clearTimeout(debounceTimeoutRef.current);
    };
  }, []);

  if (isForbiddenError(workspaceError)) {
    if (checkFailed || isCheckingPermissions)
      return (
        <SettingsAccessPage
          access={checkFailed ? "error" : "checking"}
          titleKey="settings:workspaceGeneral.title"
          descriptionKey="settings:workspaceGeneral.subtitle"
          pageTitleKey="settings:workspaceGeneral.pageTitle"
        />
      );
    return <NoAccessPage />;
  }
  return (
    <>
      <PageTitle title={t("settings:workspaceGeneral.pageTitle")} />
      <div className="w-full max-w-[960px] space-y-6">
        <div className="space-y-1.5">
          <h1 className="text-xl/7 font-semibold tracking-tight">
            {t("settings:workspaceGeneral.title")}
          </h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("settings:workspaceGeneral.subtitle")}
          </p>
        </div>

        <div className="space-y-6">
          <div className="space-y-1">
            <h2 className="text-base/6 font-semibold tracking-tight">
              {t("settings:workspaceGeneral.workspaceInfoTitle")}
            </h2>
            <p className="text-xs/4.5 text-muted-foreground">
              {t("settings:workspaceGeneral.workspaceInfoSubtitle")}
            </p>
          </div>

          {workspace?.id ? (
            <Suspense fallback={null}>
              <SettingsHistory
                target={{
                  kind: "entity",
                  type: "workspace",
                  id: workspace.id,
                  scope: { kind: "workspace", workspaceId: workspace.id },
                }}
              />
            </Suspense>
          ) : null}
          <div className="space-y-4 border border-border rounded-md p-4 bg-sidebar">
            <Form {...workspaceForm}>
              <form className="space-y-4">
                <FormField
                  control={workspaceForm.control}
                  name="name"
                  render={({ field }) => (
                    <FormItem>
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                        <div className="space-y-0.5">
                          {canEdit ? (
                            <FormLabel className="text-sm font-medium">
                              {t("settings:workspaceGeneral.nameLabel")}
                            </FormLabel>
                          ) : (
                            <p className="text-sm font-medium">
                              {t("settings:workspaceGeneral.nameLabel")}
                            </p>
                          )}
                          <p className="text-xs text-muted-foreground">
                            {t("settings:workspaceGeneral.nameHint")}
                          </p>
                        </div>
                        {canEdit ? (
                          <FormControl>
                            <Input
                              className="w-full sm:w-64"
                              placeholder={t(
                                "settings:workspaceGeneral.namePlaceholder",
                              )}
                              {...field}
                            />
                          </FormControl>
                        ) : (
                          <p>{field.value}</p>
                        )}
                      </div>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <Separator />

                <FormField
                  control={workspaceForm.control}
                  name="description"
                  render={({ field }) => (
                    <FormItem>
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                        <div className="space-y-0.5">
                          {canEdit ? (
                            <FormLabel className="text-sm font-medium">
                              {t("settings:workspaceGeneral.descriptionLabel")}
                            </FormLabel>
                          ) : (
                            <p className="text-sm font-medium">
                              {t("settings:workspaceGeneral.descriptionLabel")}
                            </p>
                          )}
                          <p className="text-xs text-muted-foreground">
                            {t("settings:workspaceGeneral.descriptionHint")}
                          </p>
                        </div>
                        {canEdit ? (
                          <FormControl>
                            <Input
                              className="w-full sm:w-64"
                              placeholder={t(
                                "settings:workspaceGeneral.descriptionPlaceholder",
                              )}
                              {...field}
                            />
                          </FormControl>
                        ) : (
                          <p>{field.value}</p>
                        )}
                      </div>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </form>
            </Form>
          </div>
        </div>

        {workspace?.id ? (
          <WorkspaceProjectDefaultsPanel workspaceId={workspace.id} />
        ) : null}

        {isOwner ? (
          <div className="space-y-6">
            <div className="space-y-1">
              <h2 className="text-md font-medium">
                {t("settings:workspaceGeneral.transferOwnership.title", {
                  defaultValue: "Transfer ownership",
                })}
              </h2>
              <p className="text-xs text-muted-foreground">
                {t("settings:workspaceGeneral.transferOwnership.subtitle", {
                  defaultValue:
                    "Hand this workspace over to another member. You'll be demoted to admin and lose owner-only abilities.",
                })}
              </p>
            </div>

            <div className="space-y-4 border border-border rounded-md p-4 bg-sidebar">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <div className="space-y-0.5 min-w-0">
                  <Label
                    htmlFor="workspace-new-owner"
                    className="text-sm font-medium leading-5 sm:leading-5"
                  >
                    {t(
                      "settings:workspaceGeneral.transferOwnership.pickerLabel",
                      { defaultValue: "New owner" },
                    )}
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    {eligibleNewOwners.length === 0
                      ? t(
                          "settings:workspaceGeneral.transferOwnership.noEligibleMembers",
                          {
                            defaultValue:
                              "Invite at least one other member before you can transfer ownership.",
                          },
                        )
                      : t(
                          "settings:workspaceGeneral.transferOwnership.pickerHint",
                          {
                            defaultValue:
                              "They become the sole owner of this workspace.",
                          },
                        )}
                  </p>
                </div>
                <div className="flex w-full items-center gap-2 sm:w-auto">
                  <Select
                    value={selectedNewOwnerId}
                    onValueChange={(value) => {
                      if (typeof value === "string") {
                        setSelectedNewOwnerId(value);
                      }
                    }}
                    disabled={eligibleNewOwners.length === 0}
                  >
                    <SelectTrigger
                      id="workspace-new-owner"
                      size="sm"
                      className="w-full sm:w-56"
                    >
                      <SelectValue
                        placeholder={t(
                          "settings:workspaceGeneral.transferOwnership.pickerPlaceholder",
                          { defaultValue: "Select a member" },
                        )}
                      >
                        {selectedMember
                          ? selectedMember.name || selectedMember.email
                          : null}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {eligibleNewOwners.map((m) => (
                        <SelectItem key={m.id} value={m.id}>
                          {m.name} ({m.email})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    variant="outline"
                    size="sm"
                    type="button"
                    disabled={
                      !canTransferOwnership ||
                      !selectedNewOwnerId ||
                      isTransferring
                    }
                    onClick={() => setIsTransferModalOpen(true)}
                  >
                    {t("settings:workspaceGeneral.transferOwnership.button", {
                      defaultValue: "Transfer",
                    })}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {canDelete && (
          <div className="space-y-6">
            <div className="space-y-1">
              <h2 className="text-md font-medium">
                {t("settings:workspaceGeneral.dangerZone")}
              </h2>
              <p className="text-xs text-muted-foreground">
                {t("settings:workspaceGeneral.dangerZoneSubtitle")}
              </p>
            </div>

            <div className="space-y-4 border border-border rounded-md p-4 bg-sidebar">
              <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <div className="space-y-0.5">
                  <p className="text-sm font-medium">
                    {t("settings:workspaceGeneral.deleteWorkspace")}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t("settings:workspaceGeneral.deleteWorkspaceDescription")}
                  </p>
                </div>
                <Button
                  ref={deleteWorkspaceButtonRef}
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:text-destructive transition-colors"
                  type="button"
                  disabled={isDeleting}
                  onClick={() => void handleDeleteWorkspace()}
                >
                  {isDeleting
                    ? t("common:actions.deleting")
                    : t("settings:workspaceGeneral.deleteWorkspace")}
                </Button>
              </div>
            </div>
          </div>
        )}

        <AlertDialog
          open={isTransferModalOpen}
          onOpenChange={(open) => {
            setIsTransferModalOpen(open);
            if (!open) transferStepUp.clearFailure();
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t("settings:workspaceGeneral.transferOwnership.dialogTitle", {
                  defaultValue: "Transfer ownership?",
                })}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t(
                  "settings:workspaceGeneral.transferOwnership.dialogDescription",
                  {
                    defaultValue:
                      "{{name}} will become the sole owner of {{workspace}}. You'll keep admin access but lose owner-only abilities like deleting the workspace or transferring it again.",
                    name: selectedMember?.name || selectedMember?.email || "",
                    workspace: workspace?.name ?? "",
                  },
                )}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="space-y-3 px-6">
              <StepUpFields
                action={transferStepUp}
                idPrefix="transfer-ownership"
              />
              <FailureAlert
                failure={transferStepUp.failure}
                title={t(
                  "settings:workspaceGeneral.transferOwnership.stepUpFailedTitle",
                )}
              />
            </div>
            <AlertDialogFooter>
              <AlertDialogClose
                render={
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={isTransferring}
                  />
                }
              >
                {t("common:actions.cancel")}
              </AlertDialogClose>
              {/* Not an AlertDialogClose: the dialog must stay open if the verification fails;
                  the handler closes it once the transfer succeeded. */}
              <Button
                size="sm"
                disabled={
                  !canTransferOwnership ||
                  isTransferring ||
                  transferStepUp.busy ||
                  !transferStepUp.canRun
                }
                onClick={() => void handleTransferOwnership()}
              >
                {isTransferring || transferStepUp.busy
                  ? t(
                      "settings:workspaceGeneral.transferOwnership.transferring",
                      { defaultValue: "Transferring…" },
                    )
                  : t("settings:workspaceGeneral.transferOwnership.confirm", {
                      defaultValue: "Transfer ownership",
                    })}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </>
  );
}
