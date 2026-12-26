import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  LoadingStatus,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ApplySlaOpenResult } from "@/fetchers/sla-policy";
import { useApplySlaOpen } from "@/hooks/mutations/sla-policy/use-apply-sla-open";
import { HttpError } from "@/lib/http-error";

const BATCH_LIMIT = 500;
const MAX_BATCHES = 100;

/**
 * `idle`: nothing written yet. `partial`: batches stopped with items still waiting. `failed`: a
 * batch errored; what earlier batches committed stays committed. `scope_changed`: the server
 * refused the batch for good (its key cannot be replayed), so only a new preview can go on.
 */
type Phase =
  | "idle"
  | "running"
  | "done"
  | "partial"
  | "failed"
  | "scope_changed";

/**
 * Starts SLA clocks on open items that have none: a dry run first, then batches of at most 500
 * until the server says there is nothing left. Closing cancels the request in flight.
 */
export function ApplySlaOpenDialog({
  workspaceId,
  onClose,
}: {
  workspaceId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation("slaPolicies");
  const { mutateAsync } = useApplySlaOpen(workspaceId);
  const [preview, setPreview] = useState<ApplySlaOpenResult | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<Phase>("idle");
  const [applied, setApplied] = useState(0);
  const running = useRef<AbortController | null>(null);
  // Kept until its batch succeeds, so a retry replays a batch that committed unseen.
  const batchKey = useRef<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` re-runs a failed preview
  useEffect(() => {
    const controller = new AbortController();
    setPreview(null);
    setPreviewFailed(false);
    mutateAsync({
      input: { workspaceId, dryRun: true, limit: BATCH_LIMIT },
      options: { signal: controller.signal },
    }).then(
      (result) => {
        if (!controller.signal.aborted) setPreview(result);
      },
      () => {
        if (!controller.signal.aborted) setPreviewFailed(true);
      },
    );
    return () => controller.abort();
  }, [mutateAsync, workspaceId, attempt]);

  useEffect(() => () => running.current?.abort(), []);

  async function apply() {
    if (running.current) return;
    const controller = new AbortController();
    running.current = controller;
    setPhase("running");
    let total = applied;
    try {
      for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
        batchKey.current ??= crypto.randomUUID();
        const result = await mutateAsync({
          input: { workspaceId, dryRun: false, limit: BATCH_LIMIT },
          options: {
            idempotencyKey: batchKey.current,
            signal: controller.signal,
          },
        });
        if (controller.signal.aborted) return;
        batchKey.current = null;
        total += result.appliedCount;
        setApplied(total);
        if (!result.hasMore) {
          setPhase("done");
          return;
        }
        // Nothing moved: the next batch would select the same items again.
        if (result.appliedCount === 0) break;
      }
      setPhase("partial");
    } catch (error) {
      if (controller.signal.aborted) return;
      if (
        error instanceof HttpError &&
        error.status === 409 &&
        error.message !== "idempotency_key_in_flight"
      ) {
        batchKey.current = null;
        setPhase("scope_changed");
      } else setPhase("failed");
    } finally {
      running.current = null;
    }
  }

  const loading = !preview && !previewFailed;
  const placeholderVisible = useDelayedPending(loading, {
    releaseNow: !loading,
  });
  // A dry run lists at most one batch; `remainingCount` is what lies beyond it.
  const eligible = preview ? preview.eligibleCount + preview.remainingCount : 0;
  const figures: Array<[string, string]> = preview
    ? [
        [t("apply.eligible"), String(eligible)],
        [
          t("apply.projects"),
          `${preview.projectCount}${preview.remainingCount > 0 ? "+" : ""}`,
        ],
        [t("apply.skipped"), String(preview.skippedNoPolicyCount)],
      ]
    : [];
  const canApply = eligible > 0 && phase !== "done";

  function refreshPreview() {
    batchKey.current = null;
    setApplied(0);
    setPhase("idle");
    setAttempt((value) => value + 1);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent closeLabel={t("common:actions.close")}>
        <DialogHeader>
          <DialogTitle>{t("apply.title")}</DialogTitle>
          <DialogDescription>{t("apply.description")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 px-6 pb-4">
          {previewFailed ? (
            <Alert variant="error">
              <AlertDescription>
                {t("apply.previewError")}
                <Button
                  className="w-fit"
                  variant="outline"
                  onClick={() => setAttempt((value) => value + 1)}
                >
                  {t("list.retry")}
                </Button>
              </AlertDescription>
            </Alert>
          ) : !preview ? (
            <LoadingStatus
              visible={placeholderVisible}
              label={t("apply.checking")}
            >
              <Skeleton
                className="h-16 w-full"
                style={{
                  visibility: placeholderVisible ? "visible" : "hidden",
                }}
              />
            </LoadingStatus>
          ) : (
            <>
              <dl className="grid grid-cols-3 gap-3">
                {figures.map(([label, value]) => (
                  <div
                    key={label}
                    className="flex flex-col-reverse justify-end gap-1"
                  >
                    <dt className="text-muted-foreground text-xs">{label}</dt>
                    <dd className="font-semibold text-2xl tabular-nums">
                      {value}
                    </dd>
                  </div>
                ))}
              </dl>
              {eligible === 0 ? (
                <Alert variant="info">
                  <AlertDescription>{t("apply.none")}</AlertDescription>
                </Alert>
              ) : null}
            </>
          )}
          {/* Always rendered, so screen readers hear the text when it arrives. */}
          <p
            role="status"
            className={
              phase === "running" || phase === "done"
                ? "text-sm tabular-nums"
                : "sr-only"
            }
          >
            {phase === "running"
              ? t("apply.progress", { applied, total: eligible })
              : phase === "done"
                ? t("apply.done", { count: applied })
                : ""}
          </p>
          {phase === "failed" ||
          phase === "partial" ||
          phase === "scope_changed" ? (
            <Alert variant={phase === "failed" ? "error" : "warning"}>
              <AlertDescription>
                {t(
                  phase === "scope_changed"
                    ? "apply.scopeChanged"
                    : `apply.${phase}`,
                  { count: applied },
                )}
              </AlertDescription>
            </Alert>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {canApply ? t("common:actions.cancel") : t("common:actions.close")}
          </Button>
          {phase === "scope_changed" ? (
            <Button onClick={refreshPreview}>
              {t("apply.refreshPreview")}
            </Button>
          ) : canApply ? (
            <Button disabled={phase === "running"} onClick={() => void apply()}>
              {phase === "failed" || phase === "partial"
                ? t("list.retry")
                : t("apply.confirm")}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
