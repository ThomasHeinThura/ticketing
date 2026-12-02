import { cleanup, render, screen } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CalendarMetadata } from "@/hooks/use-service-calendar-editor";
import { ServiceCalendarEditorView } from "./service-calendar-editor-view";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children?: React.ReactNode; to?: string }) => (
    <a href={to}>{children}</a>
  ),
}));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/components/settings/settings-access-page", () => ({
  SettingsAccessPage: () => <h1>settings-access</h1>,
}));
vi.mock("@/components/common/page-states", () => ({
  NoAccessPage: () => <h1>no-access</h1>,
}));

afterEach(cleanup);

function Wrapper({
  loading = false,
  isCalendarError = false,
  isNew = false,
}: {
  loading?: boolean;
  isCalendarError?: boolean;
  isNew?: boolean;
}) {
  const form = useForm<CalendarMetadata>({
    defaultValues: { key: "", name: "", timezone: "UTC" },
  });
  return (
    <ServiceCalendarEditorView
      isNew={isNew}
      year={2026}
      form={form}
      onYearChange={vi.fn()}
      state={
        {
          calendar: undefined,
          loading,
          isCalendarError,
          calendarError: null,
          refetchCalendar: vi.fn(),
          saving: false,
          canManageCalendars: true,
          isCheckingPermissions: false,
          capabilityCheckFailed: false,
        } as never
      }
    />
  );
}

describe("ServiceCalendarEditorView headings", () => {
  it("exposes one h1 while loading", () => {
    render(<Wrapper loading />);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "editor.pageTitle",
    );
  });

  it("exposes one h1 when an existing calendar fails to load or is missing", () => {
    const errorView = render(<Wrapper isCalendarError />);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "editor.pageTitle",
    );
    expect(screen.getAllByText("editor.loadErrorTitle")).toHaveLength(1);
    errorView.unmount();

    render(<Wrapper />);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "editor.pageTitle",
    );
    expect(screen.getAllByText("editor.loadErrorTitle")).toHaveLength(1);
  });
});
