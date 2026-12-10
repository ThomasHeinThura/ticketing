import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTINGS_CONTENT_ID } from "@/components/settings/settings-content-id";
import { InstanceSettingsFrame } from "./instance-settings-frame";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { to?: string }) => (
    <a href={to ?? "#"} {...props}>
      {children}
    </a>
  ),
  useLocation: () => ({ pathname: "/god-mode/features" }),
  useNavigate: () => vi.fn(),
}));

vi.mock("react-i18next", async (importOriginal) => {
  const { translate } = await import("@/test/en-translation");
  return {
    ...(await importOriginal<typeof import("react-i18next")>()),
    useTranslation: (namespace?: string) => ({
      t: (key: string, options?: Record<string, unknown>) =>
        translate(
          key.includes(":") || !namespace ? key : `${namespace}:${key}`,
          options,
        ),
    }),
  };
});

describe("InstanceSettingsFrame", () => {
  afterEach(() => {
    cleanup();
  });

  it("keeps the sidebar independently scrollable and makes #settings-content the scroll region", () => {
    const { container } = render(
      <InstanceSettingsFrame>
        <div>Content</div>
      </InstanceSettingsFrame>,
    );

    const aside = container.querySelector("aside");
    expect(aside).not.toBeNull();
    expect(aside).toHaveClass("h-full", "overflow-y-auto");

    const content = document.getElementById(SETTINGS_CONTENT_ID);
    expect(content).not.toBeNull();
    expect(content).toHaveClass(
      "min-h-0",
      "min-w-0",
      "flex-1",
      "overflow-y-auto",
    );
    expect(content).toHaveAttribute("tabindex", "0");
    expect(content).toHaveAttribute("aria-label", "God Mode");
    expect(screen.getByText("Content")).toBeInTheDocument();
  });
});
