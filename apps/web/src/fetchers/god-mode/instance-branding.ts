import { apiFetch } from "@taskdesk/libs";
import { HttpError } from "@/lib/http-error";
import { getApiUrl } from "../get-api-url";

export type InstanceBrandingResponse = {
  logoUrl: string | null;
  size?: number;
};

export const MAX_INSTANCE_LOGO_BYTES = 512 * 1024;
export const ACCEPTED_INSTANCE_LOGO_TYPES = "image/png,image/jpeg,image/webp";

export async function getPublicBranding(): Promise<{ logoUrl: string | null }> {
  const response = await apiFetch(getApiUrl("public/branding"), {
    cache: "no-store",
  });
  if (!response.ok) return { logoUrl: null };
  return (await response.json()) as { logoUrl: string | null };
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("Could not read file"));
        return;
      }
      const comma = reader.result.indexOf(",");
      resolve(comma >= 0 ? reader.result.slice(comma + 1) : reader.result);
    };
    reader.onerror = () => reject(new Error("Could not read file"));
    reader.readAsDataURL(file);
  });
}

export async function uploadInstanceBrandingLogo(
  file: File,
): Promise<InstanceBrandingResponse> {
  const data = await readFileAsBase64(file);
  const response = await apiFetch(getApiUrl("instance/branding/logo"), {
    method: "PUT",
    credentials: "include",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contentType: file.type,
      data,
    }),
  });
  if (!response.ok) {
    throw new HttpError(response.status, "Failed to upload custom logo");
  }
  return (await response.json()) as InstanceBrandingResponse;
}

export async function deleteInstanceBrandingLogo(): Promise<InstanceBrandingResponse> {
  const response = await apiFetch(getApiUrl("instance/branding/logo"), {
    method: "DELETE",
    credentials: "include",
    cache: "no-store",
  });
  if (!response.ok) {
    throw new HttpError(response.status, "Failed to reset custom logo");
  }
  return (await response.json()) as InstanceBrandingResponse;
}
