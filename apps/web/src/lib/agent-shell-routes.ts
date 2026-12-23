/** Canonical `/agent` shell routing, shared by the runtime shell and the static layout gate. */

export type CanonicalAgentProjectView =
  | "overview"
  | "work"
  | "backlog"
  | "cycles"
  | "modules"
  | "pages"
  | "prerequisites"
  | "team"
  | "documents"
  | "timeline";

const AGENT_HOME_PATH_PATTERN = /^\/agent\/?$/u;
const AGENT_TRIAGE_PATH_PATTERN = /^\/agent\/triage\/?$/u;
const AGENT_WORK_ITEM_PATH_PATTERN = /^\/agent\/work-items\/[^/]+\/?$/u;
const AGENT_PROJECT_CALENDAR_PATH_PATTERN =
  /^\/agent\/projects\/[^/]+\/calendar\/?$/u;
const CANONICAL_AGENT_PROJECT_PATH_PATTERN =
  /^\/agent\/projects\/([^/]+)(?:\/(?:(work|backlog|prerequisites|team|documents|timeline)|(cycles|modules|pages)(?:\/[^/]+)?))?\/?$/u;

export function isAgentHomePath(pathname: string): boolean {
  return AGENT_HOME_PATH_PATTERN.test(pathname);
}

/** Routes that intentionally render their own complete frame instead of WorkspaceLayout. */
export function isAgentShellBypassPath(pathname: string): boolean {
  return (
    pathname.startsWith("/agent/settings") ||
    AGENT_TRIAGE_PATH_PATTERN.test(pathname) ||
    AGENT_WORK_ITEM_PATH_PATTERN.test(pathname) ||
    AGENT_PROJECT_CALENDAR_PATH_PATTERN.test(pathname)
  );
}

/** Parse a pathname that uses the shared canonical project frame. */
export function matchCanonicalAgentProjectPath(pathname: string): {
  projectKey: string;
  view: CanonicalAgentProjectView;
} | null {
  const match = CANONICAL_AGENT_PROJECT_PATH_PATTERN.exec(pathname);
  if (!match) return null;
  return {
    projectKey: match[1] ?? "",
    view: (match[2] ?? match[3] ?? "overview") as CanonicalAgentProjectView,
  };
}

export type AgentShellFrame = "home" | "bypass" | "project" | "workspace";

/** Classify the frame `agent.tsx` gives one `/agent` pathname. */
export function agentShellFrameForPathname(pathname: string): AgentShellFrame {
  if (isAgentHomePath(pathname)) return "home";
  if (isAgentShellBypassPath(pathname)) return "bypass";
  if (matchCanonicalAgentProjectPath(pathname)) return "project";
  return "workspace";
}
