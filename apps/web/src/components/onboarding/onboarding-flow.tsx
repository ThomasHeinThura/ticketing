import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { isIanaTimeZone } from "@taskdesk/domain";
import {
  Button,
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  Input,
  Label,
  motionBezierOut,
  motionDurationMs,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@taskdesk/ui";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { CheckCircle2 } from "lucide-react";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { Trans, useTranslation } from "react-i18next";
import { z } from "zod/v4";
import { Logo } from "@/components/common/logo";
import { ErrorDisplay } from "@/components/errors/error-display";
import { NoWorkspaceEmpty } from "@/components/onboarding/no-workspace-empty";
import PageTitle from "@/components/page-title";
import useAuth from "@/components/providers/auth-provider/hooks/use-auth";
import { WorkspaceOwnerPicker } from "@/components/workspace/workspace-owner-picker";
import {
  getInstanceSettings,
  patchInstanceSettings,
} from "@/fetchers/god-mode/instance-settings";
import activateWorkspace from "@/fetchers/workspace/activate-workspace";
import type { HistoryTarget } from "@/hooks/queries/settings/use-settings-history";
import useCreateWorkspace from "@/hooks/queries/workspace/use-create-workspace";
import useGetWorkspaces from "@/hooks/queries/workspace/use-get-workspaces";
import useCanCreateWorkspace from "@/hooks/use-can-create-workspace";
import { HttpError } from "@/lib/http-error";
import { routes } from "@/lib/routes";
import { timezoneOptions } from "@/lib/timezone-options";
import { toast } from "@/lib/toast";

type OnboardingStep = "workspace" | "success";

export type WorkspaceFormValues = {
  name: string;
  description?: string;
};

function useFadeTransition() {
  const reduceMotion = useReducedMotion();
  return {
    initial: { opacity: reduceMotion ? 1 : 0, y: reduceMotion ? 0 : 20 },
    animate: { opacity: 1, y: 0 },
    exit: { opacity: reduceMotion ? 1 : 0, y: reduceMotion ? 0 : -20 },
  };
}

export function OnboardingFlow() {
  const fadeTransition = useFadeTransition();
  const { t } = useTranslation();
  const [step, setStep] = useState<OnboardingStep>("workspace");
  const [createdWorkspaceName, setCreatedWorkspaceName] = useState("");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { mutateAsync: createWorkspace, isPending } = useCreateWorkspace();
  const { user, isLoading } = useAuth();
  const {
    data: workspaces,
    isLoading: workspacesLoading,
    isFetching: workspacesFetching,
    error: workspacesError,
    refetch,
  } = useGetWorkspaces(true);
  // Only an instance administrator creates a workspace (owner decision D-A, 12 Nov 2026).
  const canCreateWorkspace = useCanCreateWorkspace();
  const [ownerUserId, setOwnerUserId] = useState<string | null>(null);
  const [pickedTimeZone, setTimeZone] = useState<string | null>(null);
  const [browserTimeZone] = useState(() => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone && isIanaTimeZone(zone) ? zone : "UTC";
  });
  const instanceSettings = useQuery({
    queryKey: ["instance", "settings"],
    queryFn: getInstanceSettings,
    enabled: canCreateWorkspace,
  });
  // A zone already saved in God Mode wins over the browser's until the administrator picks one.
  const savedTimeZone = instanceSettings.data?.settings.timezone;
  const timeZone =
    pickedTimeZone ??
    (savedTimeZone && savedTimeZone !== "UTC"
      ? savedTimeZone
      : browserTimeZone);
  const { mutateAsync: updateInstanceSettings } = useMutation({
    meta: {
      audits: {
        targets: (): HistoryTarget[] => [
          {
            kind: "entity",
            type: "instance",
            id: "singleton",
            scope: { kind: "instance" },
          },
        ],
      },
    },
    mutationFn: (input: Parameters<typeof patchInstanceSettings>[0]) =>
      patchInstanceSettings(input),
  });
  const [saving, setSaving] = useState(false);

  const workspaceSchema = useMemo(
    () =>
      z.object({
        name: z
          .string()
          .min(1, t("auth:onboarding.validation.workspaceNameRequired")),
        description: z.string().optional(),
      }),
    [t],
  );

  const form = useForm<WorkspaceFormValues>({
    resolver: standardSchemaResolver(workspaceSchema),
    defaultValues: {
      name: "",
      description: "",
    },
  });

  const onSubmit = async (data: WorkspaceFormValues) => {
    if (!ownerUserId || !instanceSettings.data || saving) return;
    setSaving(true);
    try {
      if (
        !instanceSettings.data.hasWorkspaces &&
        timeZone !== instanceSettings.data.settings.timezone
      ) {
        try {
          await updateInstanceSettings({
            expectedUpdatedAt: instanceSettings.data.updatedAt,
            changes: { timezone: timeZone },
          });
        } catch (error) {
          if (error instanceof HttpError && error.status === 409) {
            await instanceSettings.refetch();
            toast.error(t("godModeSettings:conflict"));
            return;
          }
          throw error;
        }
        await queryClient.invalidateQueries({
          queryKey: ["instance", "settings"],
        });
        await queryClient.invalidateQueries({ queryKey: ["config"] });
      }
      const workspace = await createWorkspace({
        name: data.name.trim(),
        description: data.description?.trim() || "",
        ownerUserId,
      });

      await queryClient.invalidateQueries({ queryKey: ["workspaces"] });
      // The administrator is a member only if they named themselves. Handed to someone else,
      // the workspace is not theirs to open: leave them in God Mode rather than activating it.
      if (ownerUserId !== user?.id) {
        toast.success(t("workspace:create.successHandedOver"));
        navigate({ to: routes.godModeHealth.path, replace: true });
        return;
      }
      // S8a: native replacement for authClient.organization.setActive().
      await activateWorkspace(workspace.id);
      setCreatedWorkspaceName(data.name);
      toast.success(t("auth:onboarding.toast.workspaceCreated"));

      setStep("success");

      setTimeout(() => {
        navigate({ to: "/agent", replace: true });
      }, 1500);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("auth:onboarding.toast.createFailed"),
      );
    } finally {
      setSaving(false);
    }
  };

  const renderWorkspaceStep = () => (
    <motion.div
      key="workspace"
      variants={fadeTransition}
      initial="initial"
      animate="animate"
      exit="exit"
      transition={{
        duration: motionDurationMs("slow") / 1000,
        ease: motionBezierOut(),
      }}
      className="w-full max-w-sm mx-auto"
    >
      <Logo className="mx-auto mb-6 w-full flex items-end justify-center" />

      <div className="rounded-xl border border-border bg-card p-6 shadow-sm">
        <div className="text-center mb-6">
          <h1 className="text-xl font-semibold text-foreground mb-2">
            {t("auth:onboarding.createWorkspaceTitle")}
          </h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("auth:onboarding.createWorkspaceSubtitle")}
          </p>
        </div>

        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-3">
            <div className="space-y-3">
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className="text-sm font-medium">
                      {t("auth:onboarding.workspaceName")}
                    </FormLabel>
                    <FormControl>
                      <Input
                        placeholder={t(
                          "auth:onboarding.workspaceNamePlaceholder",
                        )}
                        autoFocus
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="description"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className="text-sm font-medium text-muted-foreground">
                      {t("auth:onboarding.descriptionOptional")}
                    </FormLabel>
                    <FormControl>
                      <Input
                        placeholder={t(
                          "auth:onboarding.descriptionPlaceholder",
                        )}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              {instanceSettings.data &&
                !instanceSettings.data.hasWorkspaces && (
                  <div className="space-y-1.5">
                    <Label htmlFor="onboarding-timezone">
                      {t("godModeSettings:fields.timezone.label")}
                    </Label>
                    <Select
                      value={timeZone}
                      onValueChange={(value) => value && setTimeZone(value)}
                      disabled={saving}
                    >
                      <SelectTrigger id="onboarding-timezone">
                        <SelectValue>{timeZone}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {timezoneOptions(timeZone).map((zone) => (
                          <SelectItem key={zone} value={zone}>
                            {zone}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              <div className="space-y-1.5">
                <p className="text-sm font-medium">
                  {t("workspace:create.ownerLabel")}
                </p>
                <WorkspaceOwnerPicker
                  value={ownerUserId}
                  onChange={setOwnerUserId}
                  disabled={isPending}
                />
                <p className="text-muted-foreground text-sm">
                  {t("workspace:create.ownerHelp")}
                </p>
              </div>
            </div>

            <Button
              type="submit"
              disabled={
                isPending || saving || !ownerUserId || !instanceSettings.data
              }
              className="w-full mt-4"
            >
              {isPending
                ? t("auth:onboarding.creating")
                : t("auth:onboarding.createWorkspace")}
            </Button>

            <Button
              type="button"
              variant="ghost"
              className="w-full"
              onClick={() => {
                void navigate({ to: routes.godModeHealth.path });
              }}
            >
              {t("navigation:sidebar.godMode")}
            </Button>
          </form>
        </Form>
      </div>
    </motion.div>
  );

  const renderSuccessStep = () => (
    <motion.div
      key="success"
      variants={fadeTransition}
      initial="initial"
      animate="animate"
      exit="exit"
      transition={{
        duration: motionDurationMs("slow") / 1000,
        ease: motionBezierOut(),
      }}
      className="w-full max-w-sm mx-auto"
    >
      <Logo className="mx-auto mb-6 w-full flex items-end justify-center" />

      <div className="rounded-xl border border-border bg-card p-6 shadow-sm">
        <div className="text-center space-y-4">
          <div className="w-12 h-12 bg-success/12 rounded-full flex items-center justify-center mx-auto">
            <CheckCircle2 className="h-6 w-6 text-success-foreground" />
          </div>

          <div className="space-y-2">
            <h1 className="text-xl font-semibold text-foreground">
              {t("auth:onboarding.workspaceCreatedTitle")}
            </h1>
            <p className="text-sm/5.5 text-muted-foreground">
              <Trans
                i18nKey="auth:onboarding.redirectingToWorkspace"
                values={{ name: createdWorkspaceName }}
                components={{ name: <strong /> }}
              />
            </p>
          </div>

          <div className="w-6 h-6 mx-auto">
            <div className="animate-spin rounded-full h-6 w-6 border-2 border-border border-t-foreground" />
          </div>
        </div>
      </div>
    </motion.div>
  );

  return (
    <>
      <PageTitle title={t("auth:onboarding.workspacePageTitle")} />
      <main
        id="main-content"
        data-scroll-owner="page"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll region must be focusable to scroll by keyboard
        tabIndex={0}
        className="flex h-full min-h-0 w-full flex-col overflow-y-auto bg-background p-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <div className="my-auto w-full">
          {isLoading ? null : canCreateWorkspace &&
            instanceSettings.isPending ? null : canCreateWorkspace &&
            instanceSettings.error ? (
            <ErrorDisplay
              error={instanceSettings.error}
              onRetry={() => void instanceSettings.refetch()}
            />
          ) : canCreateWorkspace ? (
            <AnimatePresence mode="wait">
              {step === "workspace" && renderWorkspaceStep()}
              {step === "success" && renderSuccessStep()}
            </AnimatePresence>
          ) : workspacesLoading ||
            workspacesFetching ? null : workspacesError ? (
            <ErrorDisplay
              error={workspacesError}
              onRetry={() => void refetch()}
            />
          ) : workspaces?.length ? (
            <Navigate to="/agent" replace />
          ) : (
            <NoWorkspaceEmpty />
          )}
        </div>
      </main>
    </>
  );
}
