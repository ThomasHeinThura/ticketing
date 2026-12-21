import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { type Editor, Extension } from "@tiptap/core";
import TaskItem from "@tiptap/extension-task-item";
import { afterEach, describe, expect, it, vi } from "vitest";
import TaskDescription from "./task-description";

const trackedEditors = new Map<Editor, Promise<void>>();

vi.mock("@tiptap/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tiptap/react")>();
  return {
    ...actual,
    useEditor: (...args: Parameters<typeof actual.useEditor>) => {
      const editor = actual.useEditor(...args);
      if (editor && !trackedEditors.has(editor)) {
        let resolveDestroyed!: () => void;
        const destroyed = new Promise<void>((resolve) => {
          resolveDestroyed = resolve;
        });
        trackedEditors.set(editor, destroyed);
        if (editor.isDestroyed) {
          resolveDestroyed();
        } else {
          editor.on("destroy", resolveDestroyed);
        }
      }
      return editor;
    },
  };
});

afterEach(async () => {
  // Tiptap React intentionally defers Editor.destroy after unmount. Keep the
  // JSDOM window alive until each real editor emits its destroy event.
  cleanup();
  await Promise.all(trackedEditors.values());
  trackedEditors.clear();
  mocks.canUpdateTasks = true;
  mocks.translations.editorAriaLabel = null;
  mocks.updateTaskDescription.mockReset();
});

const mocks = vi.hoisted(() => {
  const translations = { editorAriaLabel: null as string | null };
  return {
    t: (key: string) =>
      key === "tasksExtra:detail.editor.ariaLabel" &&
      translations.editorAriaLabel
        ? translations.editorAriaLabel
        : key,
    translations,
    canUpdateTasks: true,
    updateTaskDescription: vi.fn(),
    tasks: new Map<string, { id: string; description: string }>(),
  };
});

// Only the extensions that pull in browser-only machinery are replaced, and
// they are replaced with real (inert) Tiptap extensions rather than plain
// objects, so `useEditor` builds a genuine editor. The editor lifecycle is the
// thing under test here; stubbing it out is what let the previous version of
// this file pass while #1580 was still broken.
function inert(name: string) {
  return Extension.create({ name });
}

vi.mock("./extensions/shiki-code-block", () => ({
  ShikiCodeBlock: inert("shikiCodeBlockStub"),
}));
vi.mock("./extensions/mermaid-block", () => ({
  MermaidBlock: inert("mermaidBlockStub"),
}));
vi.mock("./extensions/embed-block", () => ({
  EmbedBlock: inert("embedBlockStub"),
}));
vi.mock("./extensions/attachment-card", () => ({
  AttachmentCard: inert("attachmentCardStub"),
}));
vi.mock("./extensions/taskdesk-issue-link", () => ({
  TaskDeskIssueLink: inert("taskdeskIssueLinkStub"),
}));
vi.mock("./extensions/task-item-with-checkbox", () => ({
  TaskItemWithCheckbox: TaskItem,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("@/hooks/queries/task/use-get-task", () => ({
  default: (
    taskId: string,
    select?: (task: { id: string; description: string }) => unknown,
  ) => {
    const task = mocks.tasks.get(taskId);
    return { data: task && select ? select(task) : task };
  },
}));
vi.mock("@/hooks/mutations/task/use-update-task-description", () => ({
  useUpdateTaskDescription: () => ({
    mutateAsync: mocks.updateTaskDescription,
  }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canUpdateTasks: () => mocks.canUpdateTasks,
  }),
}));
vi.mock("@/lib/toast", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    loading: vi.fn(),
    dismiss: vi.fn(),
  },
}));
vi.mock("@/lib/upload-task-image", () => ({ uploadTaskImage: vi.fn() }));
vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-query")>();
  return {
    ...actual,
    useQueryClient: () => ({
      getQueryData: (key: readonly unknown[]) =>
        mocks.tasks.get(String(key[1])),
    }),
  };
});
vi.mock("@/lib/shiki-highlighter", () => ({
  getSharedShikiHighlighter: () => new Promise(() => {}),
}));

describe("TaskDescription", () => {
  it("keeps editable and read-only ProseMirror semantics accessible across permission toggles", async () => {
    const ui = () => (
      <TaskDescription
        taskId="semantic-task"
        task={{ description: "semantic description" }}
      />
    );
    const { container, rerender } = render(ui());

    const proseMirror = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(".ProseMirror");
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    expect(proseMirror).toHaveAttribute("role", "textbox");
    expect(proseMirror).toHaveAttribute("aria-multiline", "true");
    expect(proseMirror).toHaveAttribute(
      "aria-label",
      "tasksExtra:detail.editor.ariaLabel",
    );

    mocks.canUpdateTasks = false;
    await act(async () => {
      rerender(ui());
    });
    await waitFor(() =>
      expect(proseMirror).toHaveAttribute("role", "presentation"),
    );
    expect(proseMirror).not.toHaveAttribute("aria-label");
    expect(proseMirror).not.toHaveAttribute("aria-multiline");
    for (const attribute of Array.from(proseMirror.attributes)) {
      expect(attribute.value).not.toBe("undefined");
    }

    mocks.canUpdateTasks = true;
    await act(async () => {
      rerender(ui());
    });
    await waitFor(() => expect(proseMirror).toHaveAttribute("role", "textbox"));
    expect(proseMirror).toHaveAttribute("aria-multiline", "true");
    expect(proseMirror).toHaveAttribute(
      "aria-label",
      "tasksExtra:detail.editor.ariaLabel",
    );
  });

  it("refreshes editability and labels without autosaving non-canonical Markdown", async () => {
    const taskId = "legacy-markdown-attribute-task";
    const task = { id: taskId, description: "* legacy bullet" };
    mocks.tasks.set(taskId, task);
    const ui = () => (
      <TaskDescription
        taskId={taskId}
        task={{ description: task.description }}
      />
    );
    const { container, rerender } = render(ui());

    const proseMirror = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(".ProseMirror");
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    await waitFor(() =>
      expect(container.textContent).toContain("legacy bullet"),
    );
    await act(async () => {
      await new Promise((resolve) => {
        requestAnimationFrame(() => resolve(undefined));
      });
    });
    expect(proseMirror).toHaveAttribute("role", "textbox");
    expect(proseMirror).toHaveAttribute("aria-multiline", "true");
    expect(proseMirror).toHaveAttribute(
      "aria-label",
      "tasksExtra:detail.editor.ariaLabel",
    );
    mocks.updateTaskDescription.mockClear();

    mocks.canUpdateTasks = false;
    await act(async () => {
      rerender(ui());
    });
    await waitFor(() =>
      expect(proseMirror).toHaveAttribute("role", "presentation"),
    );
    expect(proseMirror).not.toHaveAttribute("aria-label");
    expect(proseMirror).not.toHaveAttribute("aria-multiline");

    mocks.canUpdateTasks = true;
    await act(async () => {
      rerender(ui());
    });
    await waitFor(() => expect(proseMirror).toHaveAttribute("role", "textbox"));
    expect(proseMirror).toHaveAttribute("aria-multiline", "true");
    expect(proseMirror).toHaveAttribute(
      "aria-label",
      "tasksExtra:detail.editor.ariaLabel",
    );

    mocks.translations.editorAriaLabel = "Localized description editor";
    await act(async () => {
      rerender(ui());
    });
    await waitFor(() =>
      expect(proseMirror).toHaveAttribute(
        "aria-label",
        "Localized description editor",
      ),
    );
    expect(proseMirror).toHaveAttribute("role", "textbox");
    expect(proseMirror).toHaveAttribute("aria-multiline", "true");

    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(mocks.updateTaskDescription).not.toHaveBeenCalled();
  });

  it("renders the parent description when navigating from a subtask (#1580)", async () => {
    mocks.tasks.set("child-task", {
      id: "child-task",
      description: "child body",
    });
    mocks.tasks.set("parent-task", {
      id: "parent-task",
      description: "parent body",
    });

    const { container, rerender } = render(
      <TaskDescription taskId="child-task" />,
    );

    await waitFor(() => {
      expect(container.textContent).toContain("child body");
    });

    // The "Subtask of X" backlink: the same component instance is handed a
    // different task id. Before #1580 was fixed this destroyed the editor and
    // the hydration effect then read `commands` off the destroyed instance.
    rerender(<TaskDescription taskId="parent-task" />);

    await waitFor(() => {
      expect(container.textContent).toContain("parent body");
    });
    expect(container.textContent).not.toContain("child body");
  });

  it("does not let undo pull the previous task's description back (#1580)", async () => {
    mocks.tasks.set("child-task", {
      id: "child-task",
      description: "child body",
    });
    mocks.tasks.set("parent-task", {
      id: "parent-task",
      description: "parent body",
    });

    const { container, rerender } = render(
      <TaskDescription taskId="child-task" />,
    );
    await waitFor(() => {
      expect(container.textContent).toContain("child body");
    });

    rerender(<TaskDescription taskId="parent-task" />);
    await waitFor(() => {
      expect(container.textContent).toContain("parent body");
    });

    // The editor now survives the task switch, so its undo stack would still
    // hold the previous task's document unless hydration is kept out of the
    // history. Undoing into it would also schedule a save of the child's
    // markdown against the parent's id.
    const editable = container.querySelector<HTMLElement>(
      '[contenteditable="true"]',
    );
    expect(editable).not.toBeNull();
    fireEvent.keyDown(editable as HTMLElement, {
      key: "z",
      code: "KeyZ",
      ctrlKey: true,
    });

    expect(container.textContent).toContain("parent body");
    expect(container.textContent).not.toContain("child body");
  });
});
