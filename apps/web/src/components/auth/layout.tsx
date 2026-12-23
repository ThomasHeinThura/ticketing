import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@taskdesk/ui";
import { Logo } from "../common/logo";

type AuthLayoutProps = {
  children: React.ReactNode;
  title: string;
  subtitle?: string;
};

export function AuthLayout({ children, title, subtitle }: AuthLayoutProps) {
  return (
    <main
      className="h-svh w-full overflow-y-auto bg-background flex flex-col items-center px-4 py-6 sm:py-10"
      data-scroll-owner="page"
    >
      <div className="w-full max-w-sm space-y-4 my-auto">
        <Logo className="mx-auto flex w-full items-end justify-center" />

        <Card>
          <CardHeader className="pb-3">
            <CardTitle
              render={(props) => <h1 {...props} />}
              className="text-lg tracking-normal"
            >
              {title}
            </CardTitle>
            {subtitle ? <CardDescription>{subtitle}</CardDescription> : null}
          </CardHeader>
          <CardContent className="pt-0">{children}</CardContent>
        </Card>
      </div>
    </main>
  );
}
