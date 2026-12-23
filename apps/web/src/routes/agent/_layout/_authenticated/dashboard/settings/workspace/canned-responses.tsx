import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Card,
  CardAction,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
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
  useDelayedPending,
} from "@taskdesk/ui";

import { Pencil, Plus, Trash2 } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import CommentEditor, {
  type CommentContentSnapshot,
} from "@/components/activity/comment-editor";
import { NoAccessPage } from "@/components/common/page-states";
import PageTitle from "@/components/page-title";
import {
  isForbiddenError,
  useSettingsAccess,
} from "@/components/settings/settings-access";
import { SettingsAccessPage } from "@/components/settings/settings-access-page";
import { SETTINGS_WIDE_PAGE_CLASS } from "@/components/settings/settings-surface";
import {
  type CannedResponseInput,
  getCannedResponseLibrary,
  removeCannedResponse,
  saveCannedResponse,
} from "@/fetchers/canned-response/manage-canned-responses";
import { useOpenPendingAction } from "@/hooks/use-open-pending-action";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import {
  type CannedResponseSearch,
  parseCannedResponseSearch,
} from "@/lib/routes";
import { toast } from "@/lib/toast";
import { auditEntity } from "@/query-client/audit-invalidation";

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/workspace/canned-responses",
)({
  validateSearch: parseCannedResponseSearch,
  component: CannedResponsesPage,
});
const SettingsHistory = lazy(() =>
  import("@/components/settings/settings-history").then((m) => ({
    default: m.SettingsHistory,
  })),
);
type Snippet = Awaited<ReturnType<typeof getCannedResponseLibrary>>[number];
const EMPTY_DOCUMENT = { type: "doc", content: [{ type: "paragraph" }] };

function CannedResponseEditor({
  snippet,
  workspaceId,
  pending,
  error,
  onSave,
  onClose,
}: {
  snippet?: Snippet;
  workspaceId?: string;
  pending: boolean;
  error: unknown;
  onSave: (input: CannedResponseInput) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(snippet?.name ?? "");
  const [content, setContent] = useState<CommentContentSnapshot>({
    text: "",
    document: snippet?.body ?? EMPTY_DOCUMENT,
  });
  const [visibility, setVisibility] = useState<"public" | "internal">(
    snippet?.visibilityDefault === "public" ? "public" : "internal",
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent
        className="max-w-2xl"
        closeLabel={t("common:actions.close")}
      >
        <DialogHeader>
          <DialogTitle>
            {t(
              snippet
                ? "settings:cannedResponses.edit"
                : "settings:cannedResponses.create",
            )}
          </DialogTitle>
          <DialogDescription>
            {t("settings:cannedResponses.templateHelp", {
              tokens:
                "{{requester.name}}, {{work_item.key}}, {{work_item.due_date}}",
            })}
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() && !pending)
              onSave({
                name: name.trim(),
                body: content.document,
                visibilityDefault: visibility,
              });
          }}
          className="flex min-h-0 flex-col"
        >
          <DialogPanel className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="snippet-name">
                {t("settings:cannedResponses.name")}
              </Label>
              <Input
                id="snippet-name"
                autoFocus
                required
                maxLength={200}
                value={name}
                onChange={(event) => setName(event.target.value)}
                disabled={pending}
              />
            </div>
            <div className="space-y-2">
              <p className="text-sm font-medium">
                {t("settings:cannedResponses.body")}
              </p>
              <CommentEditor
                value={content.text}
                documentValue={content.document}
                onContentChange={setContent}
                disabled={pending}
                showQuickAttachButton={false}
                enableMentions={false}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="snippet-visibility">
                {t("settings:cannedResponses.visibility")}
              </Label>
              <Select
                value={visibility}
                disabled={pending}
                onValueChange={(value) => {
                  if (value === "public" || value === "internal")
                    setVisibility(value);
                }}
              >
                <SelectTrigger id="snippet-visibility">
                  <SelectValue>
                    {visibility === "public"
                      ? t("activity:timeline.public")
                      : t("activity:timeline.internal")}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="internal">
                    {t("activity:timeline.internal")}
                  </SelectItem>
                  <SelectItem value="public">
                    {t("activity:timeline.public")}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
            {snippet && workspaceId ? (
              <Suspense fallback={null}>
                <SettingsHistory
                  target={{
                    kind: "entity",
                    type: "canned_response",
                    id: snippet.id,
                    scope: { kind: "workspace", workspaceId },
                  }}
                />
              </Suspense>
            ) : null}
            {error ? (
              <Alert variant="error">
                <AlertDescription>
                  {error instanceof Error
                    ? error.message
                    : t("settings:cannedResponses.failed")}
                </AlertDescription>
              </Alert>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button
              variant="outline"
              type="button"
              disabled={pending}
              onClick={onClose}
            >
              {t("common:actions.cancel")}
            </Button>
            <SaveButton
              type="submit"
              disabled={!name.trim() && !pending}
              pending={pending}
              success={false}
              savedLabel={t("common:actions.saved")}
              workingLabel={t("common:actions.saving")}
              announceSuccess={false}
            >
              {t("settings:cannedResponses.save")}
            </SaveButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CannedResponsesPage() {
  const access = useSettingsAccess((permission) =>
    permission.canManageWorkspaceSettings(),
  );
  if (access !== "allowed")
    return (
      <SettingsAccessPage
        access={access}
        titleKey="settings:cannedResponses.title"
        descriptionKey="settings:cannedResponses.description"
      />
    );
  return <CannedResponsesPageContent />;
}

function CannedResponsesPageContent() {
  const { t } = useTranslation();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const openPendingAction = useOpenPendingAction();
  const cache = useQueryClient();
  const { workspace, canManageWorkspaceSettings, isCheckingPermissions } =
    useWorkspacePermission();
  const canManage = canManageWorkspaceSettings();
  const library = useQuery({
    queryKey: ["canned-responses", "management", workspace?.id],
    enabled: Boolean(workspace?.id && canManage),
    queryFn: () => getCannedResponseLibrary(workspace?.id ?? ""),
  });
  const open = (next: CannedResponseSearch) => {
    mutation.reset();
    void navigate({ search: next });
  };
  const close = () => open({ q: search.q });
  const mutation = useMutation({
    mutationFn: async (
      input:
        | { kind: "save"; value: CannedResponseInput }
        | { kind: "delete"; id?: string },
    ) => {
      if (!workspace || !canManage)
        throw new Error(t("settings:cannedResponses.forbidden"));
      if (input.kind === "delete") {
        const target = input.id ?? search.id;
        if (!target || target === "new")
          throw new Error(t("settings:cannedResponses.notFound"));
        return removeCannedResponse(target);
      }
      return saveCannedResponse(
        workspace.id,
        input.value,
        search.id === "new" ? undefined : search.id,
      );
    },
    meta: {
      audits: {
        targets: (
          input: { kind: "save" | "delete" },
          result: { id?: unknown; workspaceId?: unknown } | undefined,
        ) =>
          input.kind === "save" &&
          typeof result?.id === "string" &&
          typeof result.workspaceId === "string"
            ? auditEntity("canned_response", result.id, {
                kind: "workspace",
                workspaceId: result.workspaceId,
              })
            : [],
      },
    },
    onSuccess: async (result, input) => {
      if (input.kind === "delete") {
        // Deletion is only requested; the response stays until the requester approves it.
        // The row button requests directly and the approval dialog is the single
        // confirmation; a `?action=delete` link keeps its own confirmation.
        if (search.action === "delete") close();
        await openPendingAction(result as { pendingActionId: string });
        return;
      }
      await cache.invalidateQueries({ queryKey: ["canned-responses"] });
      toast.success(t("common:actions.saved"));
      close();
    },
  });
  const selected = library.data?.find((row) => row.id === search.id);
  const filtered = (library.data ?? []).filter((row) =>
    row.name.toLocaleLowerCase().includes((search.q ?? "").toLocaleLowerCase()),
  );
  const busy =
    !workspace || isCheckingPermissions || (canManage && library.isLoading);
  const placeholderVisible = useDelayedPending(busy, {
    releaseNow: !busy && library.isSuccess && filtered.length === 0,
  });
  if (isForbiddenError(library.error)) return <NoAccessPage />;
  return (
    <>
      <PageTitle title={t("settings:cannedResponses.title")} />
      <div className={SETTINGS_WIDE_PAGE_CLASS}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-xl/7 font-semibold">
              {t("settings:cannedResponses.title")}
            </h1>
            <p className="text-sm/5.5 text-muted-foreground">
              {t("settings:cannedResponses.description")}
            </p>
          </div>
          {canManage && !busy ? (
            <Button
              onClick={() => open({ ...search, id: "new", action: undefined })}
            >
              <Plus aria-hidden="true" />
              {t("settings:cannedResponses.create")}
            </Button>
          ) : null}
        </div>
        {!library.isError && (busy || (placeholderVisible && canManage)) ? (
          <LoadingStatus
            visible={placeholderVisible}
            label={t("common:empty.loading")}
          >
            <Skeleton
              className="h-24 w-full"
              style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
            />
          </LoadingStatus>
        ) : !canManage ? (
          <Alert>
            <AlertDescription>
              {t("settings:cannedResponses.forbidden")}
            </AlertDescription>
          </Alert>
        ) : library.isError ? (
          <Alert variant="error">
            <AlertDescription>
              {t("settings:cannedResponses.loadFailed")}
            </AlertDescription>
            <Button variant="outline" onClick={() => void library.refetch()}>
              {t("common:actions.retry")}
            </Button>
          </Alert>
        ) : (
          <>
            <Input
              aria-label={t("settings:cannedResponses.search")}
              placeholder={t("settings:cannedResponses.search")}
              value={search.q ?? ""}
              onChange={(event) =>
                void navigate({
                  search: { ...search, q: event.target.value || undefined },
                  replace: true,
                })
              }
            />
            {filtered.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>
                    {search.q
                      ? t("settings:cannedResponses.empty")
                      : t("settings:cannedResponses.emptyLibrary")}
                  </EmptyTitle>
                  <EmptyDescription>
                    {search.q
                      ? t("settings:cannedResponses.emptyDescription")
                      : t("settings:cannedResponses.emptyLibraryDescription")}
                  </EmptyDescription>
                </EmptyHeader>
                {search.q ? null : (
                  <EmptyContent>
                    <Button
                      onClick={() =>
                        open({ ...search, id: "new", action: undefined })
                      }
                    >
                      <Plus aria-hidden="true" />
                      {t("settings:cannedResponses.create")}
                    </Button>
                  </EmptyContent>
                )}
              </Empty>
            ) : (
              <div className="flex flex-col gap-2">
                {filtered.map((row) => (
                  <Card key={row.id}>
                    <CardHeader>
                      <CardTitle>{row.name}</CardTitle>
                      <CardDescription>
                        {row.visibilityDefault === "public"
                          ? t("activity:timeline.public")
                          : t("activity:timeline.internal")}
                      </CardDescription>
                      <CardAction>
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={t("settings:cannedResponses.editNamed", {
                            name: row.name,
                          })}
                          onClick={() =>
                            open({ ...search, id: row.id, action: undefined })
                          }
                        >
                          <Pencil />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={t(
                            "settings:cannedResponses.deleteNamed",
                            { name: row.name },
                          )}
                          disabled={mutation.isPending}
                          onClick={() =>
                            mutation.mutate(
                              { kind: "delete", id: row.id },
                              {
                                onError: (cause) => toast.error(cause.message),
                              },
                            )
                          }
                        >
                          <Trash2 />
                        </Button>
                      </CardAction>
                    </CardHeader>
                  </Card>
                ))}
              </div>
            )}
            {search.id && search.id !== "new" && !selected ? (
              <Alert>
                <AlertDescription>
                  {t("settings:cannedResponses.notFound")}
                </AlertDescription>
                <Button variant="outline" onClick={close}>
                  {t("common:actions.close")}
                </Button>
              </Alert>
            ) : null}
            {search.id &&
            search.action !== "delete" &&
            (search.id === "new" || selected) ? (
              <CannedResponseEditor
                key={`${workspace?.id}:${search.id}`}
                snippet={selected}
                workspaceId={workspace?.id}
                pending={mutation.isPending}
                error={mutation.error}
                onSave={(value) => mutation.mutate({ kind: "save", value })}
                onClose={close}
              />
            ) : null}
            {selected && search.action === "delete" ? (
              <AlertDialog
                open
                onOpenChange={(opened) => {
                  if (!opened && !mutation.isPending) close();
                }}
              >
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>
                      {t("settings:cannedResponses.deleteNamed", {
                        name: selected.name,
                      })}
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                      {t("settings:cannedResponses.deleteDescription")}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  {mutation.error ? (
                    <Alert variant="error">
                      <AlertDescription>
                        {mutation.error.message}
                      </AlertDescription>
                    </Alert>
                  ) : null}
                  <AlertDialogFooter>
                    <Button
                      variant="outline"
                      disabled={mutation.isPending}
                      onClick={close}
                    >
                      {t("common:actions.cancel")}
                    </Button>
                    <Button
                      variant="destructive"
                      disabled={mutation.isPending}
                      onClick={() => mutation.mutate({ kind: "delete" })}
                    >
                      {t("common:actions.delete")}
                    </Button>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            ) : null}
          </>
        )}
      </div>
    </>
  );
}
