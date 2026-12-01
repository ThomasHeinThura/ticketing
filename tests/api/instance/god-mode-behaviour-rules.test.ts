import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { projectSupportedPlugins } from "../../../apps/api/src/instance/plugins/catalog";
import { smtpConfigurationSchema } from "../../../apps/api/src/notification-provider/schema";
import { classifySmtpTestFailure } from "../../../apps/api/src/notification-provider/test-result";
import { pendingActionApprovalContracts } from "../../../apps/api/src/pending-action/approval-contract";
import { registeredDeletionTargets } from "../../../apps/api/src/pending-action/deletion-targets";
import { requiredConfirmation } from "../../../apps/api/src/pending-action/payload";
import { SmtpAttemptError } from "../../../packages/email/dist/smtp-runtime";

const openapi = JSON.parse(
  readFileSync(
    new URL("../../api-contract/openapi.json", import.meta.url),
    "utf8",
  ),
) as { paths: Record<string, Record<string, unknown>> };

describe("God Mode behaviour rules (GM-4, GM-5, GM-6)", () => {
  it("GM-4: a wrong password and an unreachable host are different categories, so the administrator can tell them apart", () => {
    const wrongPassword = classifySmtpTestFailure(
      new SmtpAttemptError("failed", false, "authentication", {
        code: 535,
        command: "AUTH PLAIN",
        text: "5.7.8 Authentication Credentials Invalid",
      }),
    );
    const unreachable = classifySmtpTestFailure(
      new SmtpAttemptError("failed", false, "connection"),
    );
    expect(wrongPassword).toMatchObject({
      category: "authentication",
      smtpCode: 535,
    });
    expect(unreachable).toMatchObject({
      category: "connection",
      smtpCode: null,
    });
    expect(wrongPassword.category).not.toBe(unreachable.category);
    // Anything unrecognised stays a bounded generic failure rather than a guess.
    expect(classifySmtpTestFailure(new Error("boom")).category).toBe("failed");
  });

  it("GM-5: the plugin catalog is fixed, nothing registers a plugin at runtime, and the SMTP form is generated from its Zod schema", () => {
    const plugins = projectSupportedPlugins({
      id: null,
      version: 0,
      source: "unconfigured",
      enabled: false,
      config: null,
      localMailpitCaptureAvailable: false,
      passwordConfigured: false,
      passwordPreview: null,
      testStatus: {
        state: "never",
        testedAt: null,
        smtpCode: null,
        category: null,
      },
      sesRegions: [],
    } as Parameters<typeof projectSupportedPlugins>[0]);
    expect(plugins.map((plugin) => plugin.id)).toEqual([
      "notify.email",
      "storage.s3",
      "identity.sso",
      "observability.telemetry",
    ]);
    // Only the SMTP plugin is form-generated; storage, identity and observability keep their own screens.
    expect(plugins.map((plugin) => plugin.settingsForm.available)).toEqual([
      true,
      false,
      false,
      false,
    ]);

    const email = plugins[0]?.settingsForm;
    if (!email?.available) throw new Error("SMTP form unavailable");
    expect(
      email.fields
        .map((field) => field.key)
        .filter((key) => key.startsWith("config.")),
    ).toEqual(
      Object.keys(smtpConfigurationSchema.shape).map((key) => `config.${key}`),
    );

    // The only write on the plugins resource is the secrets rotation; there is no register/create route.
    const writes = Object.entries(openapi.paths)
      .filter(([path]) => path.startsWith("/instance/plugins"))
      .flatMap(([path, methods]) =>
        Object.keys(methods)
          .filter((method) => method !== "get")
          .map((method) => `${method.toUpperCase()} ${path}`),
      );
    expect(writes).toEqual(["POST /instance/plugins/rotate-secrets"]);
  });

  it("GM-6: the server picks typed exact name plus step-up for every God Mode destructive target, whatever the client sends", () => {
    for (const targetType of ["organisation", "identity_connection"]) {
      expect(
        requiredConfirmation({ action: "delete", targetType, targetCount: 1 }),
        targetType,
      ).toBe("typed_name_step_up");
      expect(
        registeredDeletionTargets().find(
          (target) => target.targetType === targetType,
        ),
        targetType,
      ).toMatchObject({
        confirmation: "typed_name_step_up",
        sessionOnly: true,
      });
      expect(
        pendingActionApprovalContracts.find(
          (contract) =>
            contract.action === "delete" && contract.targetType === targetType,
        ),
        targetType,
      ).toMatchObject({ confirmationRequired: "typed_name_step_up" });
    }
    // Hard purge of any target is typed name + step-up, including the organisation purge.
    for (const targetType of ["organisation", "project", "work_item"]) {
      expect(
        requiredConfirmation({ action: "purge", targetType, targetCount: 1 }),
        `purge ${targetType}`,
      ).toBe("typed_name_step_up");
      expect(
        pendingActionApprovalContracts.find(
          (contract) =>
            contract.action === "purge" && contract.targetType === targetType,
        ),
        `purge ${targetType}`,
      ).toMatchObject({ confirmationRequired: "typed_name_step_up" });
    }
    // Auth-plugin targets (`auth.*`) can never fall back to a click.
    expect(
      requiredConfirmation({
        action: "delete",
        targetType: "auth.oidc",
        targetCount: 1,
      }),
    ).toBe("typed_name_step_up");
  });
});
