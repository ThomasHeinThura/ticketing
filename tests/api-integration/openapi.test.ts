import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/index";

type Operation = {
  operationId?: string;
  summary?: string;
  responses: Record<string, unknown>;
  security?: unknown[];
  parameters?: Array<{
    name?: string;
    in?: string;
    required?: boolean;
  }>;
  requestBody?: {
    content?: Record<string, { schema?: Record<string, unknown> }>;
  };
};
type Spec = {
  openapi: string;
  info: { title: string; version: string };
  servers: Array<{ url: string }>;
  paths: Record<string, Record<string, Operation>>;
  security?: Array<Record<string, unknown>>;
  components: {
    schemas: Record<string, unknown>;
    securitySchemes: Record<string, { type: string; scheme?: string }>;
  };
};

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"];

function operations(spec: Spec): Array<[string, string, Operation]> {
  const out: Array<[string, string, Operation]> = [];
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (HTTP_METHODS.includes(method)) out.push([method, path, operation]);
    }
  }
  return out;
}

let spec: Spec;

beforeAll(async () => {
  const { app } = createApp();
  const response = await app.request("/api/openapi");
  expect(response.status).toBe(200);
  spec = (await response.json()) as Spec;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("TaskDesk API OpenAPI spec", () => {
  it("serves the document on the configured agent host only", async () => {
    const configuredAgentUrl = process.env.TASKDESK_AGENT_URL;
    const configuredPortalUrl = process.env.TASKDESK_PORTAL_URL;
    if (!configuredAgentUrl || !configuredPortalUrl) {
      throw new Error("The integration host fixtures are not configured.");
    }

    const agentOrigin = new URL(configuredAgentUrl);
    const portalOrigin = new URL(configuredPortalUrl);
    const { app } = createApp();
    const agentResponse = await app.request(
      new URL("/api/openapi", agentOrigin).toString(),
      { headers: { host: agentOrigin.host } },
    );
    const portalResponse = await app.request(
      new URL("/api/openapi", portalOrigin).toString(),
      { headers: { host: portalOrigin.host } },
    );

    expect(agentResponse.status).toBe(200);
    expect(portalResponse.status).toBe(404);
  });

  it("keeps runtime clients on the same origin when no API URL is configured", async () => {
    vi.stubEnv("KANEO_API_URL", undefined);

    const { app } = createApp();
    const response = await app.request("/api/openapi");
    expect(response.status).toBe(200);
    const runtimeSpec = (await response.json()) as Spec;

    expect(runtimeSpec.servers[0]?.url).toBe("/api");
  });

  it("uses the configured API URL when one is explicitly set", async () => {
    vi.stubEnv("KANEO_API_URL", "https://api.customer.example");

    const { app } = createApp();
    const response = await app.request("/api/openapi");
    expect(response.status).toBe(200);
    const runtimeSpec = (await response.json()) as Spec;

    expect(runtimeSpec.servers[0]?.url).toBe(
      "https://api.customer.example/api",
    );
  });

  it("documents the PA-15 challenge binding as one exclusive union", () => {
    const challengeSchema =
      spec.paths["/me/step-up/challenges"]?.post?.requestBody?.content?.[
        "application/json"
      ]?.schema;

    expect(challengeSchema?.oneOf).toHaveLength(35);
    const branches = challengeSchema?.oneOf as Array<{
      properties?: {
        kind?: { enum?: string[] };
        operation?: { enum?: string[] };
      };
    }>;
    const operationBranches = branches.filter(
      (branch) => branch.properties?.kind?.enum?.[0] === "operation",
    );
    expect(operationBranches).toHaveLength(34);
    expect(
      operationBranches
        .map((branch) => branch.properties?.operation?.enum?.[0])
        .sort(),
    ).toEqual(
      [
        "metrics_token_rotate",
        "mfa_reset",
        "instance_admin_grant",
        "instance_admin_suspend",
        "scim_admin_update",
        "oidc_group_mapping_create",
        "oidc_group_mapping_update",
        "scim_token_rotate",
        "scim_token_revoke",
        "identity_connection_create",
        "identity_connection_configure",
        "impersonation_start",
        "secrets_rotate",
        "webhook_create",
        "webhook_update_url",
        "webhook_rotate_secret",
        "workspace_role_create",
        "workspace_role_update",
        "service_key_create",
        "workspace_ownership_transfer",
        "change_freeze_override",
        "organisation_restore",
        "webhook_rotate_all",
        "service_key_reattest",
        "audit_export",
        "auth_local_methods_update",
        "instance_features_update",
        "storage_config_save",
        "storage_config_test",
        "notification_provider_save",
        "mcp_oauth_write_consent",
        "authenticator_enrollment",
        "initial_password_set",
        "identity_link_confirm",
      ].sort(),
    );
    expect(
      branches.filter(
        (branch) => branch.properties?.kind?.enum?.[0] === "pending_action",
      ),
    ).toHaveLength(1);
    expect(challengeSchema).not.toHaveProperty("anyOf");
  });

  it("documents the step-up token header on initial password setup", () => {
    expect(spec.paths["/me/security/password"]?.post?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "x-taskdesk-step-up-token",
          in: "header",
          required: false,
        }),
      ]),
    );
  });

  it("is a valid OpenAPI 3.1 document", () => {
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.info.title).toBe("TaskDesk API");
  });

  it("requires bearer auth globally", () => {
    expect(spec.components.securitySchemes.bearerAuth).toMatchObject({
      type: "http",
      scheme: "bearer",
    });
    expect(spec.security).toContainEqual({ bearerAuth: [] });
  });

  it("documents the routes the clients depend on", () => {
    const keys = new Set(
      operations(spec).map(
        ([method, path]) => `${method.toUpperCase()} ${path}`,
      ),
    );
    for (const op of [
      "GET /config",
      "GET /label/{id}",
      "POST /label",
      "GET /project",
      "GET /task/tasks/{projectId}",
      "POST /work-items/bulk",
      "GET /search",
      "GET /notification",
      "POST /workspace",
    ]) {
      expect(keys.has(op), `missing operation ${op}`).toBe(true);
    }
  });

  it("gives every operation a unique operationId and a summary", () => {
    const ids: string[] = [];
    for (const [method, path, operation] of operations(spec)) {
      expect(
        operation.operationId,
        `${method} ${path} has no operationId`,
      ).toBeTruthy();
      expect(
        operation.summary,
        `${method} ${path} has no summary`,
      ).toBeTruthy();
      ids.push(operation.operationId as string);
    }
    expect(new Set(ids).size, "operationIds must be unique").toBe(ids.length);
  });

  it("names its entity schemas as reusable components", () => {
    expect(Object.keys(spec.components.schemas)).toEqual(
      expect.arrayContaining([
        "Task",
        "Project",
        "Label",
        "Column",
        "Comment",
        "Activity",
        "TimeEntry",
        "Notification",
        "Config",
        "SearchResult",
        "WorkspaceMember",
      ]),
    );
  });

  it("documents a 401 on every operation that requires auth", () => {
    const missing: string[] = [];
    for (const [method, path, operation] of operations(spec)) {
      const isPublic =
        Array.isArray(operation.security) && operation.security.length === 0;
      if (isPublic) continue;
      if (!operation.responses["401"])
        missing.push(`${method.toUpperCase()} ${path}`);
    }
    expect(missing).toEqual([]);
  });
});
