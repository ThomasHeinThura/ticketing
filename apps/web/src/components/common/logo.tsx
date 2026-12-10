import { QueryClientContext } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useContext, useState } from "react";
import useGetConfig from "@/hooks/queries/config/use-get-config";

type LogoProps = {
  className?: string;
};

function DefaultLogoMarks() {
  return (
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
  );
}

function ConfiguredLogo({ className = "" }: LogoProps) {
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
        <DefaultLogoMarks />
      )}
    </Link>
  );
}

export function Logo({ className = "" }: LogoProps) {
  const queryClient = useContext(QueryClientContext);
  if (!queryClient) {
    return (
      <Link to="/dashboard" className={`w-auto ${className}`}>
        <DefaultLogoMarks />
      </Link>
    );
  }
  return <ConfiguredLogo className={className} />;
}
