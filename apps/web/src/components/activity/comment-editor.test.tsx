import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "workspace-test" } }),
}));

vi.mock(
  "@/hooks/queries/workspace-users/use-get-active-workspace-users",
  () => ({
    useGetActiveWorkspaceUsers: () => ({ data: { members: [] } }),
  }),
);

vi.mock("@/hooks/use-shiki-highlighter-for-code", () => ({
  useShikiHighlighterForCode: () => null,
}));

import CommentEditor from "@/components/activity/comment-editor";

const documentWithText = (text: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

afterEach(async () => {
  cleanup();
  // Tiptap React defers disposal by one millisecond to survive StrictMode remounts.
  // Complete that disposal while this file's jsdom window still exists.
  await new Promise((resolve) => setTimeout(resolve, 1));
});

describe("CommentEditor lifecycle", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("hydrates and replaces native documents through StrictMode disposal while preserving Markdown-only callers", async () => {
    const onChange = vi.fn();
    const firstDocument = documentWithText("native initial body");
    const { rerender, unmount } = render(
      <StrictMode>
        <CommentEditor
          readOnly
          value="legacy fallback"
          documentValue={firstDocument}
          onChange={onChange}
        />
      </StrictMode>,
    );

    await waitFor(() =>
      expect(screen.getByText("native initial body")).toBeInTheDocument(),
    );

    await act(async () => {
      rerender(
        <StrictMode>
          <CommentEditor
            readOnly
            value="legacy fallback"
            documentValue={documentWithText("native updated body")}
            onChange={onChange}
            placeholder="Changed placeholder to recreate editor options"
          />
        </StrictMode>,
      );
    });

    await waitFor(() =>
      expect(screen.getByText("native updated body")).toBeInTheDocument(),
    );

    await act(async () => {
      rerender(
        <StrictMode>
          <CommentEditor readOnly value="**legacy Markdown still renders**" />
        </StrictMode>,
      );
    });

    await waitFor(() =>
      expect(
        screen.getByText("legacy Markdown still renders"),
      ).toBeInTheDocument(),
    );

    unmount();
  });

  it("CA-11a: keeps legacy Markdown editable and emits text with its matching Tiptap document", async () => {
    const onContentChange = vi.fn();
    const { container } = render(
      <CommentEditor
        value="**workflow transition note**"
        onContentChange={onContentChange}
        showQuickAttachButton={false}
      />,
    );

    const editor = await waitFor(() => {
      const editable = container.querySelector<HTMLElement>(
        '.ProseMirror[contenteditable="true"]',
      );
      expect(editable).not.toBeNull();
      return editable as HTMLElement;
    });
    expect(editor).toHaveAttribute("contenteditable", "true");
    expect(screen.getByText("workflow transition note")).toBeInTheDocument();
    await waitFor(() =>
      expect(onContentChange).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "**workflow transition note**",
          document: expect.objectContaining({ type: "doc" }),
        }),
      ),
    );
    expect(
      JSON.stringify(onContentChange.mock.calls.at(-1)?.[0]?.document),
    ).toContain("workflow transition note");

    editor.querySelector("p")?.append(" updated");
    fireEvent.input(editor, {
      inputType: "insertText",
      data: " updated",
    });
    await waitFor(() =>
      expect(onContentChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          text: expect.stringContaining("updated"),
          document: expect.objectContaining({ type: "doc" }),
        }),
      ),
    );
    expect(
      JSON.stringify(onContentChange.mock.calls.at(-1)?.[0]?.document),
    ).toContain("updated");
  });

  it("refreshes accessibility and prose attributes without emitting content updates", async () => {
    const onChange = vi.fn();
    const onDocumentChange = vi.fn();
    const onContentChange = vi.fn();
    type EditorProps = {
      ariaLabel: string;
      proseClassName: string;
      disabled: boolean;
      readOnly: boolean;
    };
    const initialProps: EditorProps = {
      ariaLabel: "Comment composer",
      proseClassName: "custom-prose-a",
      disabled: false,
      readOnly: false,
    };
    const ui = (props: EditorProps) => (
      <CommentEditor
        value="attribute refresh body"
        ariaLabel={props.ariaLabel}
        proseClassName={props.proseClassName}
        disabled={props.disabled}
        readOnly={props.readOnly}
        onChange={onChange}
        onDocumentChange={onDocumentChange}
        onContentChange={onContentChange}
        showQuickAttachButton={false}
      />
    );
    const { container, rerender, unmount } = render(ui(initialProps));

    const proseMirror = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(".ProseMirror");
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    await waitFor(() => expect(proseMirror).toHaveAttribute("role", "textbox"));
    onChange.mockClear();
    onDocumentChange.mockClear();
    onContentChange.mockClear();
    const expectNoContentCallbacks = () => {
      expect(onChange).not.toHaveBeenCalled();
      expect(onDocumentChange).not.toHaveBeenCalled();
      expect(onContentChange).not.toHaveBeenCalled();
    };

    await act(async () => {
      rerender(ui({ ...initialProps, ariaLabel: "Renamed composer" }));
    });
    await waitFor(() =>
      expect(proseMirror).toHaveAttribute("aria-label", "Renamed composer"),
    );
    expect(proseMirror).toHaveAttribute("role", "textbox");
    expect(proseMirror).toHaveAttribute("aria-multiline", "true");
    expect(proseMirror).not.toHaveAttribute("aria-disabled");
    expectNoContentCallbacks();

    await act(async () => {
      rerender(
        ui({
          ...initialProps,
          ariaLabel: "Renamed composer",
          proseClassName: "custom-prose-b",
        }),
      );
    });
    await waitFor(() => expect(proseMirror).toHaveClass("custom-prose-b"));
    expect(proseMirror).not.toHaveClass("custom-prose-a");
    expect(proseMirror).toHaveAttribute("role", "textbox");
    expect(proseMirror).toHaveAttribute("aria-multiline", "true");
    expect(proseMirror).toHaveAttribute("aria-label", "Renamed composer");
    expectNoContentCallbacks();

    const labelledProps = {
      ...initialProps,
      ariaLabel: "Renamed composer",
      proseClassName: "custom-prose-b",
    };
    await act(async () => {
      rerender(ui({ ...labelledProps, disabled: true }));
    });
    await waitFor(() =>
      expect(proseMirror).toHaveAttribute("aria-disabled", "true"),
    );
    expect(proseMirror).toHaveAttribute("contenteditable", "false");
    expect(proseMirror).toHaveAttribute("role", "textbox");
    expect(proseMirror).toHaveAttribute("aria-multiline", "true");
    expect(proseMirror).toHaveAttribute("aria-label", "Renamed composer");
    expectNoContentCallbacks();

    await act(async () => {
      rerender(ui(labelledProps));
    });
    await waitFor(() =>
      expect(proseMirror).not.toHaveAttribute("aria-disabled"),
    );
    expect(proseMirror).toHaveAttribute("contenteditable", "true");
    expect(proseMirror).toHaveAttribute("role", "textbox");
    expectNoContentCallbacks();

    await act(async () => {
      rerender(ui({ ...labelledProps, readOnly: true }));
    });
    await waitFor(() =>
      expect(proseMirror).toHaveAttribute("role", "presentation"),
    );
    expect(proseMirror).not.toHaveAttribute("aria-label");
    expect(proseMirror).not.toHaveAttribute("aria-multiline");
    expect(proseMirror).not.toHaveAttribute("aria-disabled");
    expect(proseMirror).toHaveClass("taskdesk-comment-editor-prose-readonly");
    expectNoContentCallbacks();

    await act(async () => {
      rerender(ui(labelledProps));
    });
    await waitFor(() => expect(proseMirror).toHaveAttribute("role", "textbox"));
    expect(proseMirror).toHaveAttribute("aria-multiline", "true");
    expect(proseMirror).toHaveAttribute("aria-label", "Renamed composer");
    expect(proseMirror).toHaveClass("custom-prose-b");
    expect(proseMirror).not.toHaveClass(
      "taskdesk-comment-editor-prose-readonly",
    );
    expectNoContentCallbacks();
    unmount();
  });

  it("keeps editable and read-only ProseMirror semantics accessible across readOnly toggles", async () => {
    const ui = (readOnly: boolean) => (
      <CommentEditor
        value="semantic body"
        readOnly={readOnly}
        ariaLabel="Comment composer"
        showQuickAttachButton={false}
      />
    );
    const { container, rerender, unmount } = render(ui(false));

    const proseMirror = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(".ProseMirror");
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    expect(proseMirror).toHaveAttribute("role", "textbox");
    expect(proseMirror).toHaveAttribute("aria-multiline", "true");
    expect(proseMirror).toHaveAttribute("aria-label", "Comment composer");

    rerender(ui(true));
    await waitFor(() =>
      expect(proseMirror).toHaveAttribute("role", "presentation"),
    );
    expect(proseMirror).not.toHaveAttribute("aria-label");
    expect(proseMirror).not.toHaveAttribute("aria-multiline");
    for (const attribute of Array.from(proseMirror.attributes)) {
      expect(attribute.value).not.toBe("undefined");
    }

    rerender(ui(false));
    await waitFor(() => expect(proseMirror).toHaveAttribute("role", "textbox"));
    expect(proseMirror).toHaveAttribute("aria-multiline", "true");
    expect(proseMirror).toHaveAttribute("aria-label", "Comment composer");
    unmount();
  });

  it("keeps the programmatic file picker out of the tab order and the accessibility tree", async () => {
    const { container, unmount } = render(
      <CommentEditor value="" showQuickAttachButton={false} />,
    );
    await waitFor(() =>
      expect(
        container.querySelector('.ProseMirror[contenteditable="true"]'),
      ).not.toBeNull(),
    );
    const picker =
      container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(picker).not.toBeNull();
    expect(picker).toHaveAttribute("tabindex", "-1");
    expect(picker).toHaveAttribute("aria-hidden", "true");
    unmount();
  });

  describe("mention suggestion candidate lifecycle (real Tiptap)", () => {
    const person = {
      id: "user-comments-recipient",
      label: "Comments Mention Recipient",
    };
    type EditorHandle = { commands: { insertContent: (v: string) => boolean } };
    const getEditor = (container: HTMLElement): EditorHandle => {
      const dom = container.querySelector<
        HTMLElement & { editor?: EditorHandle }
      >('.ProseMirror[contenteditable="true"]');
      expect(dom?.editor).toBeDefined();
      return dom?.editor as EditorHandle;
    };
    afterEach(() => {
      for (const el of document.body.querySelectorAll(
        ".taskdesk-mention-popup",
      )) {
        el.remove();
      }
    });
    const mentionButton = () =>
      document.body.querySelector<HTMLElement>(".taskdesk-mention-list button");
    const renderEditor = (members: (typeof person)[]) => (
      <CommentEditor
        value=""
        showQuickAttachButton={false}
        mentionMembers={members}
      />
    );

    it("control: shows the candidate when candidates exist before typing", async () => {
      const { container, unmount } = render(renderEditor([person]));
      const editor = await waitFor(() => getEditor(container));
      await act(async () => {
        editor.commands.insertContent("@Com");
      });
      await waitFor(() => expect(mentionButton()).not.toBeNull());
      expect(
        within(document.body).getByRole("button", {
          name: person.label,
        }),
      ).toBeInTheDocument();
      unmount();
    });

    it("re-evaluates an active @query when candidates arrive or change", async () => {
      const { container, rerender, unmount } = render(renderEditor([]));
      const editor = await waitFor(() => getEditor(container));
      await act(async () => {
        editor.commands.insertContent("@Com");
      });
      await waitFor(() =>
        expect(
          document.body.querySelector(".taskdesk-mention-popup"),
        ).not.toBeNull(),
      );
      expect(mentionButton()).toBeNull();

      await act(async () => {
        rerender(renderEditor([person]));
      });
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: person.label }),
        ).toBeInTheDocument(),
      );

      // Visibility change: the candidate set shrinks while still active.
      await act(async () => {
        rerender(renderEditor([]));
      });
      await waitFor(() => expect(mentionButton()).toBeNull());
      unmount();
    });

    const people = [
      { id: "u1", label: "Comments One" },
      { id: "u2", label: "Comments Two" },
      { id: "u3", label: "Comments Three" },
    ];

    it("keeps the highlighted row across an equal-content rerender and mentions that person", async () => {
      const onContentChange = vi.fn();
      const ui = (members: typeof people) => (
        <CommentEditor
          value=""
          showQuickAttachButton={false}
          mentionMembers={members}
          onContentChange={onContentChange}
        />
      );
      const { container, rerender, unmount } = render(ui([...people]));
      const editor = await waitFor(() => getEditor(container));
      await act(async () => {
        editor.commands.insertContent("@Comments");
      });
      await waitFor(() => expect(mentionButton()).not.toBeNull());
      const active = () =>
        document.body.querySelector(".taskdesk-mention-item.is-active")
          ?.textContent;
      expect(active()).toContain("Comments One");

      const pm = container.querySelector<HTMLElement>(".ProseMirror");
      await act(async () => {
        fireEvent.keyDown(pm as HTMLElement, { key: "ArrowDown" });
      });
      await waitFor(() => expect(active()).toContain("Comments Two"));

      // New array identity, equal content.
      await act(async () => {
        rerender(ui(people.map((p) => ({ ...p }))));
      });
      expect(active()).toContain("Comments Two");

      await act(async () => {
        fireEvent.keyDown(pm as HTMLElement, { key: "Enter" });
      });
      await waitFor(() => {
        const last = onContentChange.mock.calls.at(-1)?.[0] as {
          document: { content?: unknown };
        };
        expect(JSON.stringify(last.document)).toContain('"id":"u2"');
      });
      const finalDoc = JSON.stringify(
        (
          onContentChange.mock.calls.at(-1)?.[0] as
            | { document: unknown }
            | undefined
        )?.document,
      );
      expect(finalDoc).not.toContain('"id":"u1"');
      unmount();
    });

    it("drops candidates from the old set when the set is swapped", async () => {
      const { container, rerender, unmount } = render(renderEditor([person]));
      const editor = await waitFor(() => getEditor(container));
      await act(async () => {
        editor.commands.insertContent("@Comments");
      });
      await waitFor(() => expect(mentionButton()).not.toBeNull());

      const other = { id: "u-other", label: "Comments Other Person" };
      await act(async () => {
        rerender(renderEditor([other]));
      });
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: other.label }),
        ).toBeInTheDocument(),
      );
      expect(screen.queryByRole("button", { name: person.label })).toBeNull();
      expect(
        document.body.querySelectorAll(".taskdesk-mention-list button"),
      ).toHaveLength(1);
      unmount();
    });
  });
});

it("uses the original attachment picker to stage every file without a task or legacy draft", async () => {
  const selected = vi.fn();
  const ensureTaskId = vi.fn();
  const { container } = render(
    <CommentEditor
      value=""
      onFilesSelected={selected}
      ensureTaskId={ensureTaskId}
    />,
  );
  const input = container.querySelector(
    'input[type="file"]',
  ) as HTMLInputElement;
  const files = [new File(["a"], "a.txt"), new File(["b"], "b.txt")];
  fireEvent.change(input, { target: { files } });
  expect(selected).toHaveBeenCalledWith(files);
  expect(ensureTaskId).not.toHaveBeenCalled();
});
it("stages every pasted/dropped file through the real editor without uploading", async () => {
  const selected = vi.fn();
  const { container } = render(
    <CommentEditor value="" onFilesSelected={selected} />,
  );
  const host = container.querySelector(
    '[contenteditable="true"]',
  ) as HTMLElement;
  const files = [new File(["a"], "a.txt"), new File(["b"], "b.txt")];
  fireEvent.paste(host, { clipboardData: { files, getData: () => "" } });
  expect(selected).toHaveBeenCalledWith(files);
  selected.mockClear();
  fireEvent.drop(host, {
    dataTransfer: { files, items: files.map(() => ({ kind: "file" })) },
    clientX: 0,
    clientY: 0,
  });
  expect(selected).toHaveBeenCalledWith(files);
});
