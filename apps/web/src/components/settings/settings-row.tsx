import { Label } from "@taskdesk/ui";
import type { ReactNode } from "react";

export function SettingsRow({
  label,
  description,
  children,
  htmlFor,
}: {
  label: string;
  description?: string;
  children: ReactNode;
  htmlFor?: string;
}) {
  return (
    <div className="flex flex-col gap-6 border-b border-border/60 py-4 last:border-b-0 md:flex-row md:items-center md:justify-between">
      <div className="max-w-sm space-y-1">
        <Label htmlFor={htmlFor}>{label}</Label>
        {description ? (
          <p className="text-sm text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <div className="min-w-0 md:max-w-[50%]">{children}</div>
    </div>
  );
}
