import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  type FormSchema,
  getConditionDrivingKeys,
  parseNumberAnswer,
} from "@taskdesk/domain/intake";
import {
  Alert,
  AlertDescription,
  Button,
  Checkbox,
  EmptyState,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  LoadingStatus,
  PageContainer,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Textarea,
  useDelayedPending,
} from "@taskdesk/ui";
import {
  ChevronRight,
  CircleHelp,
  FileText,
  KeyRound,
  Laptop,
  type LucideIcon,
  Paperclip,
  SearchIcon,
  TriangleAlert,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { DateField } from "@/components/common/date-field";
import {
  PortalKbSuggestions,
  usePortalKbDeflection,
} from "@/components/kb/portal/portal-kb-deflection";
import { GENERAL_REQUEST_TYPE_PREFIX } from "@/components/portal/portal-new-ticket-button";
import { PortalPageTitle } from "@/components/portal/portal-page-title";
import {
  completePortalSubmissionAttachment,
  getPortalCatalogue,
  getPortalRequestType,
  presignPortalSubmissionAttachment,
  submitPortalRequest,
} from "@/fetchers/intake";
import { invalidatePortalCaseViews } from "@/hooks/queries/portal/use-portal-cases";
import { HttpError } from "@/lib/http-error";
import { usePortalTranslation } from "@/lib/i18n/portal-translation";
import { TerminologyProvider } from "@/lib/i18n/terminology-provider";
import { missingRequiredIntakeFields } from "@/lib/intake-validation";
import { resolveIntakeVisibility } from "@/lib/intake-visibility";
import { routes } from "@/lib/portal-route-builders";
import {
  parsePortalCatalogueSearch,
  portalProjectSearchMiddlewares,
} from "@/lib/portal-route-search";

type Entry = {
  key: string;
  name: string;
  description: string | null;
  icon: string | null;
  group: string;
  position: number;
  forcePrivate: boolean;
  /** The type names its own project, so the form asks for none. */
  projectBound: boolean;
  /** Otherwise the projects this customer may name, in the type's workspace. */
  projects: Array<{ key: string; name: string }>;
  formSchema: FormSchema;
  version: number;
};

/**
 * A request type's card icon (CP-3). The catalogue's `icon` is free text, so it, the group and
 * the name are matched against a few plain words; anything else gets the generic form icon.
 */
const CATALOGUE_ICONS: ReadonlyArray<[RegExp, LucideIcon]> = [
  [/access|account|login|password|permission/u, KeyRound],
  [/hardware|laptop|device|equipment|computer/u, Laptop],
  [/incident|outage|problem|bug|error|issue/u, TriangleAlert],
  [/change|service|maintenance|install|setup/u, Wrench],
  [/question|help|how|advice|enquiry|inquiry/u, CircleHelp],
];

function catalogueIcon(entry: Pick<Entry, "icon" | "group" | "name">) {
  const words = [entry.icon, entry.group, entry.name]
    .filter(Boolean)
    .join(" ")
    .toLocaleLowerCase();
  return (
    CATALOGUE_ICONS.find(([pattern]) => pattern.test(words))?.[1] ?? FileText
  );
}

export const Route = createFileRoute("/catalogue")({
  validateSearch: parsePortalCatalogueSearch,
  search: { middlewares: portalProjectSearchMiddlewares },
  component: PortalCatalogue,
});

function PortalCatalogue() {
  const { i18n } = useTranslation();
  const { key } = Route.useSearch();
  return (
    <TerminologyProvider
      audience="customer"
      locale={i18n.resolvedLanguage ?? i18n.language}
      portalSelector={key ? { requestTypeKey: key } : undefined}
    >
      <PortalCatalogueContent />
    </TerminologyProvider>
  );
}

function PortalCatalogueContent() {
  const { t } = usePortalTranslation();
  const { q, key, project: scopedProject } = Route.useSearch();
  const { portalUserId } = Route.useRouteContext();
  const navigate = useNavigate({ from: Route.fullPath });
  const catalogue = useQuery({
    queryKey: ["portal", portalUserId, "catalogue", q],
    queryFn: () => getPortalCatalogue(q),
  });
  const filteredEntries = (catalogue.data?.requestTypes ??
    []) as unknown as Entry[];
  const needsSelectionMetadata = Boolean(
    key &&
      catalogue.data &&
      !filteredEntries.some((entry) => entry.key === key),
  );
  const selectionMetadata = useQuery({
    queryKey: ["portal", portalUserId, "catalogue-selection-metadata", key],
    queryFn: () => getPortalCatalogue(),
    enabled: needsSelectionMetadata,
  });
  const selectedType = useQuery({
    queryKey: ["portal", portalUserId, "catalogue", "type", key],
    queryFn: () => getPortalRequestType(key ?? ""),
    enabled: Boolean(key),
    // A missing request type cannot appear on retry.
    retry: (count, error) =>
      !(error instanceof HttpError && error.status === 404) && count < 2,
  });
  const typeNotFound =
    selectedType.error instanceof HttpError &&
    selectedType.error.status === 404;
  const entries = filteredEntries;
  // Opening a card (or going back) unmounts the control that was focused, which
  // would drop focus to <body>: hand it to the new heading instead.
  const focusTarget = useRef<"form" | "list" | null>(null);
  const formHeadingRef = useRef<HTMLHeadingElement>(null);
  const listHeadingRef = useRef<HTMLHeadingElement>(null);
  const metadataEntries = (selectionMetadata.data?.requestTypes ??
    []) as unknown as Entry[];
  const selectedSummary =
    filteredEntries.find((entry) => entry.key === key) ??
    metadataEntries.find((entry) => entry.key === key);
  const selected =
    selectedSummary && selectedType.data
      ? ({
          ...selectedSummary,
          ...selectedType.data,
          formSchema: selectedType.data.formSchema as unknown as FormSchema,
        } satisfies Entry)
      : undefined;
  const primaryError =
    catalogue.isError ||
    (needsSelectionMetadata && selectionMetadata.isError) ||
    (selectedType.isError && !typeNotFound);
  const primaryLoading =
    catalogue.isLoading ||
    (needsSelectionMetadata && selectionMetadata.isLoading) ||
    (Boolean(key) && selectedType.isLoading);
  const placeholderVisible = useDelayedPending(primaryLoading, {
    releaseNow:
      !primaryLoading && !key && catalogue.isSuccess && entries.length === 0,
  });
  const storageKey =
    selected && portalUserId
      ? `taskdesk:intake-draft:${encodeURIComponent(portalUserId)}:${encodeURIComponent(selected.key)}:${selected.version}`
      : null;
  const [storedAnswers, setAnswers] = useState<Record<string, unknown>>({});
  const [answersKey, setAnswersKey] = useState<string | null>(null);
  const answers = answersKey === storageKey ? storedAnswers : {};
  const updateAnswer = (fieldKey: string, value: unknown) => {
    setAnswers((old) => {
      const next = { ...old };
      Object.defineProperty(next, fieldKey, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      return next;
    });
  };
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [visibility, setVisibility] = useState<{
    key: string;
    value: "private" | "organisation";
  } | null>(null);
  const visibilityValue =
    visibility && visibility.key === selected?.key ? visibility.value : null;
  const effectiveVisibility: "private" | "organisation" =
    visibilityValue ??
    (selectionMetadata.data ?? catalogue.data)?.defaultCustomerVisibility ??
    "organisation";
  // A free-form request names the project it belongs to. The form arrives with the projects the
  // server will accept (this customer's, in the type's workspace), so there is no second load to
  // race. The screen's project scope comes first, and one project needs no choice.
  // Only the free-form General type is bound to a project by the customer; every other
  // organisation-level type keeps its organisation-wide reach.
  const isGeneral = Boolean(
    selected?.key.startsWith(GENERAL_REQUEST_TYPE_PREFIX) &&
      !selected.projectBound,
  );
  const reachableProjects = isGeneral ? (selected?.projects ?? []) : [];
  const [projectChoice, setProjectChoice] = useState<{
    key: string;
    value: string;
  } | null>(null);
  const [projectError, setProjectError] = useState(false);
  const scopedReachable = reachableProjects.find(
    (project) => project.key === scopedProject,
  );
  // A screen scope this type cannot file into is never replaced by another project silently.
  // With no reachable project there is nothing to pick, so the scope is ignored.
  const scopeMismatch =
    Boolean(scopedProject) && reachableProjects.length > 0 && !scopedReachable;
  const chosenProject =
    projectChoice && projectChoice.key === selected?.key
      ? projectChoice.value
      : (scopedReachable?.key ??
        (reachableProjects.length === 1 && !scopeMismatch
          ? reachableProjects[0]?.key
          : "") ??
        "");
  const askProject =
    isGeneral && (reachableProjects.length > 1 || scopeMismatch);
  const visibilityPrivateLabel = t("portal:intake.visibilityPrivate", {
    defaultValue: "Only me and invited participants",
  });
  const visibilityOrganisationLabel = t(
    "portal:intake.visibilityOrganisation",
    {
      defaultValue: "People in my organisation",
    },
  );
  // KB-10: articles opened from this form are deflections only if the form is then abandoned.
  const kbDeflection = usePortalKbDeflection(selected?.key);
  const queryClient = useQueryClient();
  // A-08: files chosen for the form's file fields are held in the browser until the request
  // exists, then uploaded to it field by field. A file that fails stays visible on the tracking
  // page, where it can be finished or sent again.
  const [stagedFiles, setStagedFiles] = useState<Record<string, File[]>>({});
  const stagedFor = (key: string) =>
    stagedFiles[`${selected?.key ?? ""}:${key}`] ?? [];
  const setStagedFor = (key: string, files: File[]) =>
    setStagedFiles((current) => ({
      ...current,
      [`${selected?.key ?? ""}:${key}`]: files,
    }));
  // Set once a request was created but some of its files did not arrive. The request exists, so
  // the form is replaced by this outcome: a second submit would create a duplicate request.
  const [uploadFailures, setUploadFailures] = useState<{
    ref: string;
    failed: string[];
  } | null>(null);
  const submit = useMutation({
    mutationFn: async () => {
      const visibleFieldList = (selected?.formSchema.fields ?? []).filter(
        visible,
      );
      const drivingKeys = selected
        ? getConditionDrivingKeys(selected.formSchema)
        : new Set<string>();
      const visibleFormData: Record<string, unknown> = {};
      for (const field of visibleFieldList) {
        if (field.type === "file") continue;
        const hasAns = Object.hasOwn(answers, field.key);
        const val = hasAns ? answers[field.key] : undefined;
        const isBlank =
          val === undefined ||
          val === null ||
          (typeof val === "string" && val.trim() === "");

        if (isBlank) {
          if (
            drivingKeys.has(field.key) &&
            (field.type === "text" ||
              field.type === "textarea" ||
              field.options?.includes(""))
          ) {
            Object.defineProperty(visibleFormData, field.key, {
              value: "",
              writable: true,
              enumerable: true,
              configurable: true,
            });
          }
          continue;
        }

        if (field.type === "number") {
          // The same reading the server and the visibility rules use (RT-5).
          const num = parseNumberAnswer(val);
          if (num !== null) {
            Object.defineProperty(visibleFormData, field.key, {
              value: num,
              writable: true,
              enumerable: true,
              configurable: true,
            });
          }
        } else {
          Object.defineProperty(visibleFormData, field.key, {
            value: val,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
      }
      const created = await submitPortalRequest({
        key: selected?.key ?? "",
        formData: visibleFormData,
        customerVisibility: selected?.forcePrivate
          ? "private"
          : effectiveVisibility,
        ...(isGeneral && chosenProject ? { projectKey: chosenProject } : {}),
      });
      // An auto-accepted request is already being worked on: a form field no longer applies,
      // so its files attach to the request itself.
      const open = created.state === "new" || created.state === "clarifying";
      const failed: string[] = [];
      for (const field of (selected?.formSchema.fields ?? []).filter(
        (candidate) => candidate.type === "file" && visible(candidate),
      ))
        for (const file of stagedFor(field.key)) {
          try {
            const signed = await presignPortalSubmissionAttachment({
              ref: created.ref,
              ...(open ? { fieldKey: field.key } : {}),
              filename: file.name,
              contentType: file.type || "application/octet-stream",
              size: file.size,
            });
            const put = await fetch(signed.uploadUrl, {
              method: "PUT",
              headers: signed.uploadHeaders as Record<string, string>,
              body: file,
            });
            if (!put.ok) throw new Error("upload");
            await completePortalSubmissionAttachment({
              ref: created.ref,
              id: signed.attachmentId,
            });
          } catch {
            failed.push(file.name);
          }
        }
      return { ref: created.ref, failed };
    },
    onSuccess: async (result) => {
      setStagedFiles({});
      kbDeflection.markSubmitted();
      void invalidatePortalCaseViews(queryClient, portalUserId);
      if (storageKey) localStorage.removeItem(storageKey);
      // The request exists either way; a file that did not arrive is named here, with the way on.
      if (result.failed.length > 0) {
        setUploadFailures(result);
        return;
      }
      await navigate({
        to: routes.portalSubmission.path,
        params: { ref: result.ref },
      });
    },
  });
  useEffect(() => {
    setFieldErrors({});
    setProjectError(false);
    setUploadFailures(null);
    setAnswersKey(storageKey);
    if (!storageKey) {
      setAnswers({});
      return;
    }
    try {
      const saved = localStorage.getItem(storageKey);
      const parsed = saved
        ? (JSON.parse(saved) as Record<string, unknown>)
        : {};
      setAnswers(parsed);
    } catch {
      setAnswers({});
    }
  }, [storageKey]);
  useEffect(() => {
    if (storageKey && answersKey === storageKey && Object.keys(answers).length)
      localStorage.setItem(storageKey, JSON.stringify(answers));
  }, [storageKey, answersKey, answers]);
  const formReady = Boolean(selected);
  useEffect(() => {
    if (focusTarget.current === "form" && formReady) {
      focusTarget.current = null;
      formHeadingRef.current?.focus();
    } else if (focusTarget.current === "list" && !key) {
      focusTarget.current = null;
      listHeadingRef.current?.focus();
    }
  }, [formReady, key]);
  const fields = selected?.formSchema.fields ?? [];
  const selectedSchema = selected?.formSchema;
  const fieldVisibility = useMemo(
    () =>
      selectedSchema
        ? resolveIntakeVisibility(selectedSchema, answers)
        : new Map<string, boolean>(),
    [selectedSchema, answers],
  );
  const groups = useMemo(
    () => [...new Set(entries.map((entry) => entry.group))],
    [entries],
  );
  const visible = (field: FormSchema["fields"][number]) =>
    fieldVisibility.get(field.key) ?? true;
  return (
    <PageContainer scroll={false} gutter="responsive" width="4xl">
      <PortalPageTitle
        title={selected?.name ?? t("portal:intake.catalogueTitle")}
      />
      <header>
        <h1
          className="font-semibold text-xl/7 outline-none"
          ref={listHeadingRef}
          tabIndex={-1}
        >
          {t("portal:intake.catalogueTitle")}
        </h1>
        <p className="text-sm/5.5 text-muted-foreground">
          {t("portal:intake.catalogueDescription")}
        </p>
      </header>
      {primaryError && (
        <Alert variant="error">
          <AlertDescription>
            {t("portal:intake.loadError", {
              defaultValue: "Could not load the request catalogue or form.",
            })}
          </AlertDescription>
          {/* One retry for every failed load, so the alert never shows duplicate buttons. */}
          <Button
            variant="outline"
            onClick={() => {
              if (catalogue.isError) void catalogue.refetch();
              if (selectedType.isError) void selectedType.refetch();
              if (needsSelectionMetadata && selectionMetadata.isError)
                void selectionMetadata.refetch();
            }}
          >
            {t("common:actions.retry", { defaultValue: "Retry" })}
          </Button>
        </Alert>
      )}
      {/* The search narrows the list; an open form replaces the list, so it hides with it. */}
      {key ? null : (
        <InputGroup className="w-full">
          <InputGroupAddon>
            <SearchIcon aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            id="catalogue-search"
            type="search"
            value={q ?? ""}
            onChange={(event) =>
              void navigate({
                search: { q: event.target.value || undefined, key },
              })
            }
            placeholder={t("portal:intake.searchPlaceholder", {
              defaultValue: "Search requests",
            })}
            aria-label={t("portal:intake.searchPlaceholder", {
              defaultValue: "Search requests",
            })}
          />
        </InputGroup>
      )}
      {!primaryError && (primaryLoading || placeholderVisible) ? (
        <LoadingStatus
          visible={placeholderVisible}
          label={t("common:empty.loading", { defaultValue: "Loading…" })}
        >
          <Skeleton className="h-32 w-full rounded-xl" />
        </LoadingStatus>
      ) : primaryError ? null : typeNotFound ? (
        <EmptyState
          icon={<FileText />}
          title={t("portal:intake.typeNotFoundTitle", {
            defaultValue: "This form is not available.",
          })}
          description={t("portal:intake.typeNotFoundDescription", {
            defaultValue:
              "The link may be out of date, or you may not have access to it.",
          })}
          action={
            <Button
              variant="outline"
              size="sm"
              onClick={() => void navigate({ search: { q } })}
            >
              {t("portal:intake.backToCatalogue", {
                defaultValue: "Back to catalogue",
              })}
            </Button>
          }
        />
      ) : selected ? (
        <section className="flex flex-col gap-4 rounded-md border p-4">
          <Button
            variant="ghost"
            className="w-fit"
            onClick={() => {
              focusTarget.current = "list";
              void navigate({ search: { q } });
            }}
          >
            ←{" "}
            {t("portal:intake.backToCatalogue", {
              defaultValue: "Back to catalogue",
            })}
          </Button>
          <h2
            className="font-semibold text-xl outline-none"
            ref={formHeadingRef}
            tabIndex={-1}
          >
            {selected.name}
          </h2>
          {selected.description && <p>{selected.description}</p>}
          {uploadFailures ? (
            <Alert variant="error">
              <AlertDescription className="flex flex-col items-start gap-2">
                <span>
                  {t("portal:intake.filesNotAttached", {
                    ref: uploadFailures.ref,
                  })}
                </span>
                <ul className="list-disc ps-4">
                  {uploadFailures.failed.map((name) => (
                    <li key={name}>{name}</li>
                  ))}
                </ul>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void navigate({
                      to: routes.portalSubmission.path,
                      params: { ref: uploadFailures.ref },
                    })
                  }
                >
                  {t("portal:intake.openSentRequest", {
                    ref: uploadFailures.ref,
                  })}
                </Button>
              </AlertDescription>
            </Alert>
          ) : (
            <form
              className="flex flex-col gap-4"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                // The request already exists: never submit it a second time.
                if (uploadFailures || submit.isPending) return;
                const missingRequired = missingRequiredIntakeFields(
                  selected.formSchema,
                  answers,
                  (key) => stagedFor(key).length > 0,
                );
                const invalidNumbers = fields.filter((field) => {
                  if (field.type !== "number" || !visible(field)) return false;
                  const value = answers[field.key];
                  return (
                    value !== undefined &&
                    value !== null &&
                    String(value).trim() !== "" &&
                    parseNumberAnswer(value) === null
                  );
                });
                const projectMissing = askProject && !chosenProject;
                setProjectError(projectMissing);
                if (
                  projectMissing ||
                  missingRequired.length > 0 ||
                  invalidNumbers.length > 0
                ) {
                  const nextErrors: Record<string, string> = Object.fromEntries(
                    missingRequired.map((key) => [
                      key,
                      t("portal:intake.fieldRequired", {
                        defaultValue: "This field is required.",
                      }),
                    ]),
                  );
                  for (const field of invalidNumbers) {
                    Object.defineProperty(nextErrors, field.key, {
                      value: t("portal:intake.invalidNumber"),
                      enumerable: true,
                      configurable: true,
                      writable: true,
                    });
                  }
                  setFieldErrors(nextErrors);
                  // A file field's own input is hidden; its visible Attach button takes focus.
                  const first = missingRequired[0] ?? invalidNumbers[0]?.key;
                  // The picker sits below the fields, so it takes focus only when it is the sole error.
                  if (first === undefined) {
                    document.getElementById("request-project")?.focus();
                    return;
                  }
                  const firstIsFile = selected.formSchema.fields.some(
                    (candidate) =>
                      candidate.key === first && candidate.type === "file",
                  );
                  document
                    .getElementById(
                      firstIsFile
                        ? `request-field-attach-${first}`
                        : `request-field-${first}`,
                    )
                    ?.focus();
                  return;
                }
                setFieldErrors({});
                submit.mutate();
              }}
            >
              {fields.filter(visible).map((field) => {
                const error = Object.hasOwn(fieldErrors, field.key)
                  ? fieldErrors[field.key]
                  : undefined;
                return (
                  <div className="flex flex-col gap-1" key={field.key}>
                    <span>
                      {field.label}
                      {field.required ? " *" : ""}
                    </span>
                    {field.help && (
                      <span className="text-muted-foreground text-sm">
                        {field.help}
                      </span>
                    )}
                    {field.type === "file" ? (
                      <CatalogueFileField
                        fieldKey={field.key}
                        label={field.label}
                        multiple={Boolean(field.multiple)}
                        files={stagedFor(field.key)}
                        disabled={submit.isPending}
                        errorId={
                          error ? `request-field-error-${field.key}` : undefined
                        }
                        onChange={(files) => {
                          setStagedFor(field.key, files);
                          if (files.length > 0)
                            setFieldErrors((old) => {
                              const next = { ...old };
                              delete next[field.key];
                              return next;
                            });
                        }}
                      />
                    ) : field.type === "textarea" ? (
                      <Textarea
                        id={`request-field-${field.key}`}
                        aria-label={field.label}
                        aria-invalid={Boolean(error)}
                        aria-describedby={
                          error ? `request-field-error-${field.key}` : undefined
                        }
                        required={field.required}
                        value={String(answers[field.key] ?? "")}
                        onChange={(event) => {
                          updateAnswer(field.key, event.target.value);
                          setFieldErrors((old) => {
                            const next = { ...old };
                            delete next[field.key];
                            return next;
                          });
                        }}
                      />
                    ) : field.type === "select" || field.type === "combobox" ? (
                      <Select
                        items={(field.options ?? []).map((option) => ({
                          value: option,
                          label: option,
                        }))}
                        value={String(answers[field.key] ?? "") || null}
                        onValueChange={(value) => {
                          updateAnswer(field.key, value ?? "");
                          setFieldErrors((old) => {
                            const next = { ...old };
                            delete next[field.key];
                            return next;
                          });
                        }}
                      >
                        <SelectTrigger
                          id={`request-field-${field.key}`}
                          aria-label={field.label}
                          aria-required={field.required}
                          aria-invalid={Boolean(error)}
                          aria-describedby={
                            error
                              ? `request-field-error-${field.key}`
                              : undefined
                          }
                          onBlur={() => {
                            if (field.required && !answers[field.key]) {
                              setFieldErrors((old) => ({
                                ...old,
                                [field.key]: t("portal:intake.fieldRequired", {
                                  defaultValue: "This field is required.",
                                }),
                              }));
                            }
                          }}
                        >
                          <SelectValue
                            placeholder={t("common:empty.select", {
                              defaultValue: "Choose an option",
                            })}
                          />
                        </SelectTrigger>
                        <SelectContent>
                          {(field.options ?? []).map((option) => (
                            <SelectItem key={option} value={option}>
                              {option}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : field.type === "checkbox" ? (
                      <Checkbox
                        id={`request-field-${field.key}`}
                        aria-label={field.label}
                        aria-invalid={Boolean(error)}
                        aria-describedby={
                          error ? `request-field-error-${field.key}` : undefined
                        }
                        checked={Boolean(answers[field.key])}
                        onCheckedChange={(checked) => {
                          updateAnswer(field.key, checked);
                          setFieldErrors((old) => {
                            const next = { ...old };
                            delete next[field.key];
                            return next;
                          });
                        }}
                      />
                    ) : field.type === "date" ? (
                      <DateField
                        id={`request-field-${field.key}`}
                        label={`${field.label}${field.required ? " *" : ""}`}
                        aria-invalid={Boolean(error)}
                        aria-describedby={
                          error
                            ? `request-field-error-${field.key}`
                            : field.required
                              ? `request-field-required-${field.key}`
                              : undefined
                        }
                        placeholder={t("common:empty.select")}
                        clearLabel={t("common:clearDate")}
                        value={String(answers[field.key] ?? "")}
                        dateEntry={{
                          label: t("common:dateEntry", {
                            label: field.label,
                            defaultValue: "{{label}} (YYYY-MM-DD)",
                          }),
                          invalidLabel: t("common:invalidDate"),
                          saveLabel: t("common:actions.save"),
                        }}
                        onChange={(value) => {
                          updateAnswer(field.key, value);
                          setFieldErrors((old) => {
                            const next = { ...old };
                            delete next[field.key];
                            return next;
                          });
                        }}
                      />
                    ) : (
                      <Input
                        id={`request-field-${field.key}`}
                        aria-label={field.label}
                        aria-invalid={Boolean(error)}
                        aria-describedby={
                          error ? `request-field-error-${field.key}` : undefined
                        }
                        type="text"
                        inputMode={
                          field.type === "number" ? "decimal" : undefined
                        }
                        required={field.required}
                        value={String(answers[field.key] ?? "")}
                        onChange={(event) => {
                          updateAnswer(field.key, event.target.value);
                          setFieldErrors((old) => {
                            const next = { ...old };
                            delete next[field.key];
                            return next;
                          });
                        }}
                      />
                    )}
                    {field.type === "date" && field.required ? (
                      <span
                        className="sr-only"
                        id={`request-field-required-${field.key}`}
                      >
                        {t("portal:intake.fieldRequired", {
                          defaultValue: "This field is required.",
                        })}
                      </span>
                    ) : null}
                    {error && (
                      <p
                        className="text-destructive text-sm"
                        id={`request-field-error-${field.key}`}
                        role="alert"
                      >
                        {error}
                      </p>
                    )}
                    {field.mapsTo?.field === "title" ? (
                      <PortalKbSuggestions
                        query={String(answers[field.key] ?? "")}
                        scope={portalUserId}
                        onOpen={kbDeflection.recordOpened}
                      />
                    ) : null}
                  </div>
                );
              })}
              {askProject && (
                <div className="flex flex-col gap-1">
                  <span>{t("portal:intake.projectLabel")} *</span>
                  <Select
                    items={reachableProjects.map((project) => ({
                      value: project.key,
                      label: project.name,
                    }))}
                    value={chosenProject || null}
                    onValueChange={(value) => {
                      setProjectChoice({
                        key: selected.key,
                        value: value ?? "",
                      });
                      setProjectError(false);
                    }}
                  >
                    <SelectTrigger
                      id="request-project"
                      aria-label={t("portal:intake.projectLabel")}
                      aria-required
                      aria-invalid={projectError}
                      aria-describedby={
                        projectError ? "request-project-error" : undefined
                      }
                    >
                      <SelectValue
                        placeholder={t("portal:intake.projectPlaceholder")}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      {reachableProjects.map((project) => (
                        <SelectItem key={project.key} value={project.key}>
                          {project.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {projectError && (
                    <p
                      className="text-destructive text-sm"
                      id="request-project-error"
                      role="alert"
                    >
                      {t("portal:intake.fieldRequired", {
                        defaultValue: "This field is required.",
                      })}
                    </p>
                  )}
                </div>
              )}
              {!selected.forcePrivate && (
                <label
                  className="flex flex-col gap-1"
                  htmlFor="request-customer-visibility"
                >
                  {t("portal:intake.visibilityLabel", {
                    defaultValue: "Who can see this request?",
                  })}
                  <Select
                    value={effectiveVisibility}
                    onValueChange={(value) =>
                      value &&
                      setVisibility({
                        key: selected.key,
                        value: value as "private" | "organisation",
                      })
                    }
                  >
                    <SelectTrigger id="request-customer-visibility">
                      <SelectValue>
                        {effectiveVisibility === "private"
                          ? visibilityPrivateLabel
                          : visibilityOrganisationLabel}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="private">
                        {visibilityPrivateLabel}
                      </SelectItem>
                      <SelectItem value="organisation">
                        {visibilityOrganisationLabel}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </label>
              )}
              {submit.isError && (
                <Alert variant="error">
                  <AlertDescription>
                    {submit.error instanceof HttpError &&
                    submit.error.status === 429
                      ? t("portal:intake.dailyLimit")
                      : t("portal:intake.submitError", {
                          defaultValue:
                            "The request could not be submitted. Check your answers and try again.",
                        })}
                  </AlertDescription>
                </Alert>
              )}
              <Button type="submit" disabled={submit.isPending}>
                {submit.isPending
                  ? t("common:empty.loading", { defaultValue: "Submitting…" })
                  : t("portal:intake.submit")}
              </Button>
            </form>
          )}
        </section>
      ) : (
        <div className="@container flex flex-col gap-6">
          {entries.length === 0 ? (
            <EmptyState
              icon={<FileText />}
              title={
                q
                  ? t("portal:intake.noMatch", {
                      defaultValue: "No request types match your search.",
                    })
                  : t("portal:intake.emptyCatalogue", {
                      defaultValue:
                        "No request types are available for your organisation.",
                    })
              }
              action={
                q ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void navigate({ search: { key } })}
                  >
                    {t("common:actions.clearAll", {
                      defaultValue: "Clear all",
                    })}
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    render={<Link to={routes.portalRequests.path} />}
                  >
                    {t("portal:navigation.requests", {
                      defaultValue: "My requests",
                    })}
                  </Button>
                )
              }
            />
          ) : (
            groups.map((group) => (
              <section className="flex flex-col gap-2" key={group}>
                <h2 className="font-medium text-lg">{group}</h2>
                <ul className="grid gap-3 @xl:grid-cols-2 @3xl:grid-cols-3">
                  {entries
                    .filter((entry) => entry.group === group)
                    .map((entry) => {
                      const Icon = catalogueIcon(entry);
                      return (
                        <li key={entry.key} className="min-w-0">
                          <Button
                            variant="outline"
                            className="h-full w-full min-w-0 items-start justify-start gap-3 whitespace-normal p-4 text-left sm:h-full"
                            onClick={() => {
                              focusTarget.current = "form";
                              void navigate({ search: { q, key: entry.key } });
                            }}
                          >
                            <span
                              aria-hidden="true"
                              className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
                            >
                              <Icon aria-hidden="true" className="size-4.5" />
                            </span>
                            <span className="flex min-w-0 flex-1 flex-col gap-1">
                              <strong className="block break-words font-medium text-sm">
                                {entry.name}
                              </strong>
                              {entry.description && (
                                <small className="block break-words text-muted-foreground text-sm">
                                  {entry.description}
                                </small>
                              )}
                            </span>
                            <ChevronRight
                              aria-hidden="true"
                              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                            />
                          </Button>
                        </li>
                      );
                    })}
                </ul>
              </section>
            ))
          )}
        </div>
      )}
    </PageContainer>
  );
}

/**
 * A-08: a request form's file field. The files wait in the browser and upload once the request
 * is created; the same Kaneo button and hidden library file input as the tracking page.
 */
function CatalogueFileField({
  fieldKey,
  label,
  multiple,
  files,
  disabled,
  errorId,
  onChange,
}: {
  fieldKey: string;
  label: string;
  multiple: boolean;
  files: File[];
  disabled: boolean;
  /** Set while the field shows a "required" error: the Attach button points at it. */
  errorId?: string;
  onChange: (files: File[]) => void;
}) {
  const { t } = usePortalTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-col items-start gap-2">
      {files.length > 0 ? (
        <ul className="flex w-full flex-col gap-1">
          {files.map((file, index) => (
            <li
              key={`${file.name}:${file.size}:${file.lastModified}`}
              className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border px-3 py-1.5"
            >
              <span className="truncate text-sm">{file.name}</span>
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={disabled}
                aria-label={t("portal:requestPage.removeFile", {
                  name: file.name,
                })}
                onClick={() =>
                  onChange(files.filter((_, position) => position !== index))
                }
              >
                <X aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {multiple || files.length === 0 ? (
        <Button
          id={`request-field-attach-${fieldKey}`}
          variant="outline"
          size="sm"
          disabled={disabled}
          aria-invalid={errorId ? true : undefined}
          aria-describedby={errorId}
          onClick={() => inputRef.current?.click()}
        >
          <Paperclip className="size-4" aria-hidden="true" />
          {t("workItemExtras:detail.attachments.add")}
        </Button>
      ) : null}
      <Input
        ref={inputRef}
        id={`request-field-${fieldKey}`}
        type="file"
        multiple={multiple}
        unstyled
        className="sr-only"
        tabIndex={-1}
        aria-label={label}
        onChange={(event) => {
          const chosen = Array.from(event.target.files ?? []);
          onChange(multiple ? [...files, ...chosen] : chosen.slice(0, 1));
          event.target.value = "";
        }}
      />
    </div>
  );
}
