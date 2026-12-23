import { useMutation } from "@tanstack/react-query";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Input,
  Label,
  LoadingStatus,
  SaveButton,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useDelayedPending,
} from "@taskdesk/ui";
import { Plus } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { NoAccessPage } from "@/components/common/page-states";
import PageTitle from "@/components/page-title";
import { EntityHistoryButton } from "@/components/settings/entity-history-button";
import {
  isForbiddenError,
  useSettingsAccess,
} from "@/components/settings/settings-access";
import { SettingsAccessPage } from "@/components/settings/settings-access-page";
import { SETTINGS_WIDE_PAGE_CLASS } from "@/components/settings/settings-surface";
import {
  createHourlyRate,
  TimeTrackingDisabledError,
} from "@/fetchers/time-tracking";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import {
  useHourlyRates,
  useTimeEntries,
} from "@/hooks/queries/time-tracking/use-time-tracking";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { formatMinor, parseMinor } from "@/lib/money-minor";
import { isoDay, useServerToday } from "@/lib/server-clock";
import { toast } from "@/lib/toast";
import { auditEntity } from "@/query-client/audit-invalidation";
import { CostTypesSection } from "./cost-types-settings";
import { DateField } from "./date-field";
import { useInvalidateTime, useTimeErrorMessage } from "./time-shared";

const DEFAULT_PROJECT = "__default__";

/**
 * `docs/screens.md` "Workspace — rates" (P5, `TC-8`..`TC-11`): hourly rates by person, optionally
 * by project, effective from a date. Only `time_entry:manage_rates` holders can read this at all.
 */
function RatesSettingsContent() {
  const { t } = useTranslation();
  const invalidate = useInvalidateTime();
  const message = useTimeErrorMessage();
  const { data: workspace, isLoading: workspaceLoading } = useActiveWorkspace();
  const rates = useHourlyRates(workspace?.id);
  const projects = useGetProjects({ workspaceId: workspace?.id ?? "" });
  const [personId, setPersonId] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<string>(DEFAULT_PROJECT);
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("");
  const [effectiveFrom, setEffectiveFrom] = useState("");
  // The default start day is the server's, never the browser clock's: the workspace's date
  // from the timesheet's `needsReview` probe, or the server clock while that is unavailable.
  const serverToday = isoDay(useServerToday());
  const today =
    useTimeEntries(
      workspace?.id ? { workspaceId: workspace.id, needsReview: true } : null,
    ).data?.today ?? serverToday;
  const lastCurrency = rates.data?.data[0]?.currency ?? "";
  const code = (currency || lastCurrency).toUpperCase();
  const minor = /^[A-Z]{3}$/u.test(code) ? parseMinor(amount, code) : null;
  const projectNames = new Map(
    (projects.data ?? []).map((project) => [project.id, project.name]),
  );
  const add = useMutation({
    mutationFn: () =>
      createHourlyRate({
        workspaceId: workspace?.id as string,
        personId: personId as string,
        projectId: projectId === DEFAULT_PROJECT ? null : projectId,
        rateMinor: minor as number,
        currency: code,
        effectiveFrom: effectiveFrom || today,
      }),
    meta: {
      audits: {
        targets: (
          _: unknown,
          rate: { id: string; workspaceId: string; projectId: string | null },
        ) =>
          auditEntity(
            "hourly_rate",
            rate.id,
            rate.projectId
              ? {
                  kind: "project",
                  workspaceId: rate.workspaceId,
                  projectId: rate.projectId,
                }
              : { kind: "workspace", workspaceId: rate.workspaceId },
          ),
      },
    },
    onSuccess: async () => {
      setAmount("");
      toast.success(t("timeTracking:rates.added"));
      await invalidate();
    },
    onError: (error) =>
      toast.error(
        error instanceof Error && error.message.includes("already starts")
          ? t("timeTracking:rates.duplicate")
          : message(error),
      ),
  });
  const people = rates.data?.people ?? [];
  const chosenPerson = people.find((person) => person.personId === personId);
  const loading = workspaceLoading || rates.isLoading;
  const placeholderVisible = useDelayedPending(loading, {
    releaseNow: !loading && rates.isSuccess && rates.data.data.length === 0,
  });
  const canSubmit =
    Boolean(personId) &&
    minor !== null &&
    Boolean(effectiveFrom || today) &&
    !add.isPending;
  if (isForbiddenError(rates.error)) return <NoAccessPage />;
  return (
    <RatesSettingsFrame>
      {!rates.isError && (loading || (placeholderVisible && rates.data)) ? (
        <LoadingStatus
          visible={placeholderVisible}
          label={t("common:empty.loading")}
        >
          <Skeleton
            className="h-32 w-full"
            role="status"
            style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
          />
        </LoadingStatus>
      ) : rates.error instanceof TimeTrackingDisabledError ? (
        <Alert variant="info">
          <AlertTitle>{t("timeTracking:rates.disabledTitle")}</AlertTitle>
          <AlertDescription>
            {t("timeTracking:rates.disabledDescription")}
          </AlertDescription>
        </Alert>
      ) : rates.isError || !rates.data ? (
        <Alert variant="error">
          <AlertTitle>{t("timeTracking:rates.loadError")}</AlertTitle>
        </Alert>
      ) : (
        <>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (canSubmit) add.mutate();
            }}
          >
            <div className="w-48 space-y-1">
              <Label htmlFor="rate-person" className="text-xs">
                {t("timeTracking:fields.person")}
              </Label>
              <Select value={personId} onValueChange={setPersonId}>
                <SelectTrigger id="rate-person">
                  <SelectValue>
                    {chosenPerson?.name ?? t("timeTracking:rates.choosePerson")}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {people.map((person) => (
                    <SelectItem key={person.personId} value={person.personId}>
                      {person.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="w-48 space-y-1">
              <Label htmlFor="rate-project" className="text-xs">
                {t("timeTracking:rates.project")}
              </Label>
              <Select
                value={projectId}
                onValueChange={(value) => value && setProjectId(value)}
              >
                <SelectTrigger id="rate-project">
                  <SelectValue>
                    {projectId === DEFAULT_PROJECT
                      ? t("timeTracking:rates.defaultRate")
                      : (projectNames.get(projectId) ?? projectId)}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_PROJECT}>
                    {t("timeTracking:rates.defaultRate")}
                  </SelectItem>
                  {(projects.data ?? []).map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="w-28 space-y-1">
              <Label htmlFor="rate-amount" className="text-xs">
                {t("timeTracking:rates.amount")}
              </Label>
              <Input
                id="rate-amount"
                inputMode="decimal"
                value={amount}
                aria-invalid={amount !== "" && minor === null}
                disabled={add.isPending}
                onChange={(event) => setAmount(event.target.value)}
              />
            </div>
            <div className="w-24 space-y-1">
              <Label htmlFor="rate-currency" className="text-xs">
                {t("timeTracking:rates.currency")}
              </Label>
              <Input
                id="rate-currency"
                maxLength={3}
                placeholder="EUR"
                value={currency || lastCurrency}
                disabled={add.isPending}
                onChange={(event) =>
                  setCurrency(event.target.value.toUpperCase())
                }
              />
            </div>
            <div className="w-44 space-y-1">
              <Label htmlFor="rate-from" className="text-xs">
                {t("timeTracking:rates.effectiveFrom")}
              </Label>
              <DateField
                id="rate-from"
                label={t("timeTracking:rates.effectiveFrom")}
                value={effectiveFrom || today}
                disabled={add.isPending}
                onChange={setEffectiveFrom}
              />
            </div>
            <SaveButton
              type="submit"
              disabled={!canSubmit && !add.isPending}
              pending={add.isPending}
              success={add.isSuccess}
              savedLabel={t("common:actions.saved")}
              workingLabel={t("common:actions.saving")}
              announceSuccess={false}
            >
              <Plus aria-hidden="true" />
              {t("timeTracking:rates.add")}
            </SaveButton>
          </form>
          <p className="max-w-2xl text-muted-foreground text-xs">
            {t("timeTracking:rates.snapshotNote")}
          </p>
          {rates.data.data.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              {t("timeTracking:rates.empty")}
            </p>
          ) : (
            <Table scrollLabel={t("timeTracking:rates.title")}>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("timeTracking:fields.person")}</TableHead>
                  <TableHead>{t("timeTracking:rates.project")}</TableHead>
                  <TableHead className="text-right">
                    {t("timeTracking:rates.hourly")}
                  </TableHead>
                  <TableHead>{t("timeTracking:rates.effectiveFrom")}</TableHead>
                  <TableHead className="w-10">
                    <span className="sr-only">
                      {t("settings:history.title")}
                    </span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rates.data.data.map((rate) => (
                  <TableRow key={rate.id} data-testid="rate-row">
                    <TableCell>{rate.personName ?? rate.personId}</TableCell>
                    <TableCell>
                      {rate.projectId
                        ? (projectNames.get(rate.projectId) ?? rate.projectId)
                        : t("timeTracking:rates.defaultRate")}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatMinor(rate.rateMinor, rate.currency)}
                    </TableCell>
                    <TableCell className="tabular-nums">
                      {rate.effectiveFrom}
                    </TableCell>
                    <TableCell>
                      {workspace?.id ? (
                        <EntityHistoryButton
                          name={rate.personName ?? rate.personId}
                          target={{
                            kind: "entity",
                            type: "hourly_rate",
                            id: rate.id,
                            scope: rate.projectId
                              ? {
                                  kind: "project",
                                  workspaceId: workspace.id,
                                  projectId: rate.projectId,
                                }
                              : {
                                  kind: "workspace",
                                  workspaceId: workspace.id,
                                },
                          }}
                        />
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          <CostTypesSection workspaceId={workspace?.id ?? ""} />
        </>
      )}
    </RatesSettingsFrame>
  );
}

/** Only `time_entry:manage_rates` holders can read rates; anyone else gets the access notice, no 403s. */
export function RatesSettings() {
  const access = useSettingsAccess((permission) => permission.canManageRates());
  if (access === "allowed") return <RatesSettingsContent />;
  return (
    <SettingsAccessPage
      access={access}
      titleKey="timeTracking:rates.title"
      descriptionKey="timeTracking:rates.description"
    />
  );
}

function RatesSettingsFrame({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  return (
    <>
      <PageTitle title={t("timeTracking:rates.title")} />
      <div className={SETTINGS_WIDE_PAGE_CLASS}>
        <div className="space-y-1">
          <h1 className="font-semibold text-xl/7">
            {t("timeTracking:rates.title")}
          </h1>
          <p className="max-w-2xl text-muted-foreground text-sm">
            {t("timeTracking:rates.description")}
          </p>
        </div>
        {children}
      </div>
    </>
  );
}
