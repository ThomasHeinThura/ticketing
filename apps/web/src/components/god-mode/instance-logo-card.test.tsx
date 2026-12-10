import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/test/en-translation";
import { InstanceLogoCard } from "./instance-logo-card";

const mocks = vi.hoisted(() => ({
  brandingLogoUrl: null as string | null,
  upload: vi.fn(),
  reset: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: (namespace?: string) => ({
    t: (rawKey: string, options: Record<string, unknown> = {}) =>
      translate(
        namespace && !rawKey.includes(":") ? `${namespace}:${rawKey}` : rawKey,
        options,
      ),
  }),
}));

vi.mock("@/hooks/queries/config/use-get-config", () => ({
  default: () => ({
    data: { brandingLogoUrl: mocks.brandingLogoUrl },
  }),
}));

vi.mock("@/fetchers/god-mode/instance-branding", async (original) => {
  const actual =
    await original<typeof import("@/fetchers/god-mode/instance-branding")>();
  return {
    ...actual,
    uploadInstanceBrandingLogo: mocks.upload,
    deleteInstanceBrandingLogo: mocks.reset,
  };
});

vi.mock("@/lib/toast", () => ({
  toast: {
    success: mocks.toastSuccess,
  },
}));

function renderCard() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <InstanceLogoCard />
    </QueryClientProvider>,
  );
}

describe("InstanceLogoCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.brandingLogoUrl = null;
  });

  afterEach(() => {
    cleanup();
  });

  it("rejects unsupported file types without calling the API", () => {
    renderCard();
    const input = screen.getByLabelText(
      translate("godModeSettings:branding.uploadButton"),
    ) as HTMLInputElement;
    const svgFile = new File(["<svg></svg>"], "logo.svg", {
      type: "image/svg+xml",
    });
    fireEvent.change(input, { target: { files: [svgFile] } });
    expect(
      screen.getByText(translate("godModeSettings:branding.invalidType")),
    ).toBeInTheDocument();
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("uploads a valid PNG and resets when custom logo is active", async () => {
    mocks.upload.mockResolvedValue({
      logoUrl: "/api/public/branding/logo/new-id",
      size: 16,
    });
    mocks.reset.mockResolvedValue({ logoUrl: null });

    const first = renderCard();
    const input = screen.getByLabelText(
      translate("godModeSettings:branding.uploadButton"),
    ) as HTMLInputElement;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], "logo.png", {
      type: "image/png",
    });
    fireEvent.change(input, { target: { files: [pngFile] } });
    await waitFor(() =>
      expect(mocks.upload).toHaveBeenCalledWith(pngFile, expect.anything()),
    );
    first.unmount();

    mocks.brandingLogoUrl = "/api/public/branding/logo/new-id";
    renderCard();
    fireEvent.click(
      screen.getByRole("button", {
        name: translate("godModeSettings:branding.resetButton"),
      }),
    );
    await waitFor(() => expect(mocks.reset).toHaveBeenCalledTimes(1));
  });
});
