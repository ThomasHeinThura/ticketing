import { useLocation } from "@tanstack/react-router";
import {
  Badge,
  Card,
  CardDescription,
  CardHeader,
  CardPanel,
  CardTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
} from "@taskdesk/ui";
import { type ReactNode, type Ref, useEffect, useRef } from "react";
import { formatPortalDateTime } from "@/components/portal/portal-format";
import { usePortalTranslation } from "@/lib/i18n/portal-translation";

/** One public message, already resolved to display text by the page (author label, reason text). */
export type ConversationEntry = {
  id: string;
  author: string;
  createdAt: string;
  body: string;
};

/** One fact in the right rail. Pages decide what is shown: never an assignee or internal field. */
export type RailFact = { key: string; label: string; value: ReactNode };

/**
 * The shared portal conversation layout (header, main column, facts rail), the portal's own
 * counterpart of the agent ticket view. It holds layout and the public thread only; the pages keep
 * their own data, reply pipeline and actions and pass them in. It imports nothing from the agent
 * work-item components. The rail follows the thread in the DOM, so it sits under it on mobile.
 */
export function RequestConversation({
  header,
  notices,
  actions,
  description,
  thread,
  files,
  canReply,
  composer,
  rail,
  locale,
}: {
  header: {
    title: string;
    ref: string;
    subtitle?: string | null;
    headingRef?: Ref<HTMLHeadingElement>;
  };
  notices?: ReactNode;
  /** Submission actions (escalate, reopen, withdraw) in the header's action bar. */
  actions?: ReactNode;
  description?: ReactNode;
  thread: ConversationEntry[];
  files?: ReactNode;
  /** Only the requester may reply: the composer is never rendered otherwise. */
  canReply: boolean;
  composer?: ReactNode;
  rail: RailFact[];
  locale: string | undefined;
}) {
  const { t } = usePortalTranslation("portal");
  const location = useLocation();
  const handledHash = useRef<string | null>(null);

  // A notification link can carry `#comment-<id>`: bring that message into view once per hash, so a
  // re-render with a rebuilt thread array never pulls focus back from a later reply.
  useEffect(() => {
    const raw = location.hash || window.location.hash;
    const hash = raw.startsWith("#") ? raw : `#${raw}`;
    const match = /^#comment-([A-Za-z0-9_-]{1,128})$/u.exec(hash);
    if (!match) {
      handledHash.current = null;
      return;
    }
    if (handledHash.current === hash) return;
    if (!thread.some((entry) => entry.id === match[1])) return;
    const target = document.getElementById(`comment-${match[1]}`);
    if (!target) return;
    handledHash.current = hash;
    target.scrollIntoView?.({ block: "center" });
    target.focus({ preventScroll: true });
  }, [location.hash, thread]);

  return (
    <>
      <header className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h1
              ref={header.headingRef}
              tabIndex={header.headingRef ? -1 : undefined}
              className="break-words rounded-md font-semibold text-xl/7 focus-visible:outline-2 focus-visible:outline-ring"
            >
              {header.title}
            </h1>
            <Badge variant="outline" className="font-mono">
              {header.ref}
            </Badge>
          </div>
          {header.subtitle ? (
            <p className="text-muted-foreground text-sm">{header.subtitle}</p>
          ) : null}
        </div>
        {actions ? (
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        ) : null}
      </header>
      {notices}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem] lg:items-start">
        <div className="flex min-w-0 flex-col gap-4">
          {description}
          <section
            className="flex flex-col gap-3"
            aria-labelledby="request-thread"
          >
            <h2 id="request-thread" className="font-medium">
              {t("intake.conversation")}
            </h2>
            {thread.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyDescription>
                    {t("request.conversationEmpty")}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <ol className="flex flex-col gap-3">
                {thread.map((entry) => (
                  <li
                    key={entry.id}
                    id={`comment-${entry.id}`}
                    tabIndex={-1}
                    className="scroll-m-4 rounded-md focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <Card>
                      <CardHeader>
                        <CardDescription>
                          {entry.author} ·{" "}
                          <time dateTime={entry.createdAt}>
                            {formatPortalDateTime(entry.createdAt, locale)}
                          </time>
                        </CardDescription>
                      </CardHeader>
                      <CardPanel>
                        <p className="whitespace-pre-wrap break-words">
                          {entry.body}
                        </p>
                      </CardPanel>
                    </Card>
                  </li>
                ))}
              </ol>
            )}
          </section>
          {files}
          {canReply ? composer : null}
        </div>
        <aside
          aria-label={t("request.details")}
          className="min-w-0 lg:sticky lg:top-16 lg:self-start"
        >
          <Card>
            <CardHeader>
              <CardTitle render={(props) => <h2 {...props} />}>
                {t("request.details")}
              </CardTitle>
            </CardHeader>
            <CardPanel>
              <dl className="flex flex-col gap-4">
                {rail.map((fact) => (
                  <div className="flex flex-col gap-1" key={fact.key}>
                    <dt>
                      <CardDescription>{fact.label}</CardDescription>
                    </dt>
                    <dd className="break-words text-sm">{fact.value}</dd>
                  </div>
                ))}
              </dl>
            </CardPanel>
          </Card>
        </aside>
      </div>
    </>
  );
}
