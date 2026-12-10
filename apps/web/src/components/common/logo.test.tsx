import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Logo } from "./logo";

const mocks = vi.hoisted(() => ({
  brandingLogoUrl: null as string | null,
}));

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
}));

vi.mock("@/hooks/queries/config/use-get-config", () => ({
  default: () => ({
    data: { brandingLogoUrl: mocks.brandingLogoUrl },
  }),
}));

describe("Logo", () => {
  afterEach(() => {
    cleanup();
    mocks.brandingLogoUrl = null;
  });

  it("renders default light and dark logos when brandingLogoUrl is null", () => {
    const { container } = render(<Logo />);
    const images = Array.from(container.querySelectorAll("img")).map((img) =>
      img.getAttribute("src"),
    );
    expect(images).toEqual(["/logo-dark.svg", "/logo-light.svg"]);
  });

  it("renders custom logo and falls back to default if image fails to load", () => {
    mocks.brandingLogoUrl = "/api/public/branding/logo/abc123";
    const { container } = render(<Logo />);
    const customImg = screen.getByRole("img", { name: "TaskDesk" });
    expect(customImg).toHaveAttribute(
      "src",
      "/api/public/branding/logo/abc123",
    );

    fireEvent.error(customImg);
    const fallbackImages = Array.from(container.querySelectorAll("img")).map(
      (img) => img.getAttribute("src"),
    );
    expect(fallbackImages).toEqual(["/logo-dark.svg", "/logo-light.svg"]);
  });
});
