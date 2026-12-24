type TaskLabel = {
  id: string;
  name: string;
  color: string;
};

type TaskExternalLink = {
  id: string;
  taskId: string;
  resourceType: string;
  externalId: string;
  url: string;
  title: string | null;
  metadata: Record<string, unknown> | null;
};

type Task = {
  id: string;
  title: string;
  number: number | null;
  description: string | null;
  status: string;
  stateCategory?: "open" | "completed" | "cancelled";
  priority: string | null;
  startDate: string | null;
  dueDate: string | null;
  position: number | null;
  createdAt: string;
  version: number;
  updatedAt?: string;
  userId: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  assigneeImage?: string | null;
  projectId: string;
  columnId?: string | null;
  /** P5: the module the work item belongs to, when it has one (timeline grouping). */
  moduleId?: string | null;
  labels?: TaskLabel[];
  /** Canonical rich-text checklist projection; null means unavailable. */
  taskItemStats?: { total: number; completed: number } | null;
  externalLinks?: TaskExternalLink[];
};

export default Task;
