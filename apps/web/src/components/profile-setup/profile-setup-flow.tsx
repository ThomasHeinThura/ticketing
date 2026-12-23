import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  Button,
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  Input,
  motionBezierOut,
  motionDurationMs,
} from "@taskdesk/ui";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { CheckCircle2, User } from "lucide-react";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { z } from "zod/v4";
import { Logo } from "@/components/common/logo";
import PageTitle from "@/components/page-title";
import useAuth from "@/components/providers/auth-provider/hooks/use-auth";
import useUpdateUserProfile from "@/hooks/mutations/use-update-user-profile";
import { toast } from "@/lib/toast";

type ProfileSetupStep = "profile" | "success";

export type ProfileFormValues = {
  name: string;
};

function useFadeTransition() {
  const reduceMotion = useReducedMotion();
  return {
    initial: { opacity: reduceMotion ? 1 : 0, y: reduceMotion ? 0 : 20 },
    animate: { opacity: 1, y: 0 },
    exit: { opacity: reduceMotion ? 1 : 0, y: reduceMotion ? 0 : -20 },
  };
}

export function ProfileSetupFlow() {
  const fadeTransition = useFadeTransition();
  const { t } = useTranslation();
  const [step, setStep] = useState<ProfileSetupStep>("profile");
  const [userName, setUserName] = useState("");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { mutateAsync: updateProfile, isPending } = useUpdateUserProfile();
  const { user } = useAuth();

  const profileSchema = useMemo(
    () =>
      z.object({
        name: z
          .string()
          .min(1, t("auth:profileSetup.validation.nameRequired"))
          .min(2, t("auth:profileSetup.validation.nameShort")),
      }),
    [t],
  );

  const form = useForm<ProfileFormValues>({
    resolver: standardSchemaResolver(profileSchema),
    defaultValues: {
      name: user?.name || "",
    },
  });

  const onSubmit = async (data: ProfileFormValues) => {
    try {
      await updateProfile({
        name: data.name.trim(),
      });

      await queryClient.invalidateQueries({ queryKey: ["session"] });
      setUserName(data.name);
      toast.success(t("auth:profileSetup.toast.updateSuccess"));

      setStep("success");

      setTimeout(() => {
        navigate({
          to: "/dashboard",
          replace: true,
        });
      }, 1500);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("auth:profileSetup.toast.updateFailed"),
      );
    }
  };

  const renderProfileStep = () => (
    <motion.div
      key="profile"
      variants={fadeTransition}
      initial="initial"
      animate="animate"
      exit="exit"
      transition={{
        duration: motionDurationMs("slow") / 1000,
        ease: motionBezierOut(),
      }}
      className="w-full max-w-sm mx-auto"
    >
      <Logo className="mx-auto mb-6 w-full flex items-end justify-center" />

      <div className="bg-card/50 backdrop-blur-xl rounded-xl border border-border/50 p-6 shadow-xl shadow-background/20">
        <div className="text-center mb-6">
          <div className="w-12 h-12 bg-primary/10 rounded-full flex items-center justify-center mx-auto mb-4">
            <User className="h-6 w-6 text-primary" />
          </div>
          <h1 className="text-xl font-semibold text-foreground mb-2">
            {t("auth:profileSetup.completeTitle")}
          </h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("auth:profileSetup.subtitle")}
          </p>
        </div>

        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            <FormField
              control={form.control}
              name="name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-sm font-medium">
                    {t("auth:profileSetup.yourName")}
                  </FormLabel>
                  <FormControl>
                    <Input
                      placeholder={t("auth:profileSetup.namePlaceholder")}
                      autoFocus
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <Button type="submit" disabled={isPending} className="w-full mt-6">
              {isPending
                ? t("auth:profileSetup.saving")
                : t("auth:profileSetup.continue")}
            </Button>
          </form>
        </Form>
      </div>
    </motion.div>
  );

  const renderSuccessStep = () => (
    <motion.div
      key="success"
      variants={fadeTransition}
      initial="initial"
      animate="animate"
      exit="exit"
      transition={{
        duration: motionDurationMs("slow") / 1000,
        ease: motionBezierOut(),
      }}
      className="w-full max-w-sm mx-auto"
    >
      <Logo className="mx-auto mb-6 w-full flex items-end justify-center" />

      <div className="bg-card/50 backdrop-blur-xl rounded-xl border border-border/50 p-6 shadow-xl shadow-background/20">
        <div className="text-center space-y-4">
          <div className="w-12 h-12 bg-success/12 rounded-full flex items-center justify-center mx-auto">
            <CheckCircle2 className="h-6 w-6 text-success-foreground" />
          </div>

          <div className="space-y-2">
            <h1 className="text-xl font-semibold text-foreground">
              {t("auth:profileSetup.welcome", { name: userName })}
            </h1>
            <p className="text-sm/5.5 text-muted-foreground">
              {t("auth:profileSetup.redirecting")}
            </p>
          </div>

          <div className="w-6 h-6 mx-auto">
            <div className="animate-spin rounded-full h-6 w-6 border-2 border-border border-t-foreground" />
          </div>
        </div>
      </div>
    </motion.div>
  );

  return (
    <>
      <PageTitle title={t("auth:profileSetup.pageTitle")} />
      <main
        id="main-content"
        data-scroll-owner="page"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll region must be focusable to scroll by keyboard
        tabIndex={0}
        className="flex h-full min-h-0 w-full flex-col overflow-y-auto bg-background p-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <div className="my-auto w-full">
          <AnimatePresence mode="wait">
            {step === "profile" && renderProfileStep()}
            {step === "success" && renderSuccessStep()}
          </AnimatePresence>
        </div>
      </main>
    </>
  );
}
