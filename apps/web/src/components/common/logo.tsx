import { Link } from "@tanstack/react-router";
import { useState } from "react";
import useGetConfig from "@/hooks/queries/config/use-get-config";

type LogoProps = {
  className?: string;
};

export function Logo({ className = "" }: LogoProps) {
  const { data } = useGetConfig();
  const customLogoUrl = data?.brandingLogoUrl ?? null;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const showCustom = Boolean(customLogoUrl && failedUrl !== customLogoUrl);

  return (
    <Link to="/dashboard" className={`w-auto ${className}`}>
      {showCustom ? (
        <img
          src={customLogoUrl ?? undefined}
          alt="TaskDesk"
          className="h-7 w-auto max-w-[180px] object-contain"
          onError={() => setFailedUrl(customLogoUrl)}
        />
      ) : (
        <>
          <img
            src="/logo-dark.svg"
            alt="TaskDesk"
            className="h-6 w-auto dark:hidden"
          />
          <img
            src="/logo-light.svg"
            alt="TaskDesk"
            className="hidden h-6 w-auto dark:block"
          />
        </>
      )}
    </Link>
  );
}
