# Configuration

This maintained contract registers bootstrap environment names for `check:env` and preserves the runtime configuration scope. Customer settings belong in persisted administration, without rebuilding the shipping image. A listed setting is a requirement, not evidence that its UI or backend is complete; see [status](../status.md).

## Bootstrap environment variables

### Required

| Variable | Purpose |
| --- | --- |
| `TASKDESK_DATABASE_URL` | Serving connection: a non-superuser application role that owns no tables and has only its required DML grants. The inherited connection resolver can derive it from `POSTGRES_*`; production supplies the split application credential. |
| `TASKDESK_ENCRYPTION_KEY` | Plugin-secret encryption key; generate 32 random bytes, encoded as 64 hex characters. Losing it makes stored encrypted secrets unreadable. |
| `TASKDESK_AUTH_SECRET` | Session-signing secret; generate 32 random bytes, encoded as 64 hex characters. Rotation invalidates sessions. |
| `TASKDESK_AGENT_URL` | Public agent origin. |
| `TASKDESK_PORTAL_URL` | Public portal origin on a separate hostname and cookie scope. |

### Optional

| Variable | Default | Purpose |
| --- | --- | --- |
| `VERSION` | `0.0.0-dev` | Build metadata for the sidebar release label. The release workflow supplies the version without a leading v. |
| `GIT_SHA` | `unknown` | Build metadata for the sidebar revision on edge and development builds. Only a full commit hash produces a visible revision. |
| `TASKDESK_MIGRATION_DATABASE_URL` | Application URL fallback for the migration process only | Owner/DDL connection. Set only on `TASKDESK_ROLE=migrate`, never on serving or job processes. Run migrations and role/grant setup before starting the application role. |
| `TASKDESK_PORT` | `5173` | HTTP bind port. |
| `TASKDESK_VALKEY_URL` | unset | Shared coordination connection required by the multiple-replica contract. |
| `TASKDESK_LOCAL_MAILPIT_CAPTURE` | unset | Local Compose capture capability only. Requires exact canonical agent/portal origins `https://ticketing.localhost` and `https://portal.localhost`. Allows the elevated runtime-admin SMTP capture setting to use only fixed `mailpit:1025`, without auth/TLS. Public deployments fail closed even if the flag is set; ordinary SMTP remains public-address checked. Approved by Thomas,26 October. |
| `TASKDESK_ROLE` | `all` | `web`, `jobs`, `all` or `migrate`; migration exits after setup without serving HTTP. |
| `TASKDESK_ENCRYPTION_KEY_PREVIOUS` | unset | Previous key during staged re-encryption. Retain both keys until every encrypted row has moved. |
| `TASKDESK_TRUST_PROXY` | `1` | Exact trusted reverse-proxy hop count; `0` uses the socket address. Measure the deployed topology. Expose the application through the trusted proxy network only. |
| `TASKDESK_BOOTSTRAP_ADMIN_EMAIL` | unset | Headless first-administrator setup. Normal empty-database setup uses the one-time setup page and token. |
| `NODE_ENV` | `production` | Development permits HTTP webhook targets; production must be explicit. |
| `DISABLE_WORKSPACE_CREATION` | unset | Retained name only. Since 12 November 2026 (D-A) workspace creation is always limited to a current instance administrator, read from the database at request time, so this variable no longer widens or narrows anything. |
| `TASKDESK_STORAGE_DRIVER` | `filesystem` | Interim `filesystem` or `s3` bootstrap selection. Invalid values fail startup. Do not switch existing bytes between backends without a migration plan; deletion cannot clean up a backend that is no longer selected. |
| `TASKDESK_STORAGE_FILESYSTEM_ROOT` | `/app/data/attachments` | Writable filesystem-storage root; mount persistent storage for durable bytes. |
| `TASKDESK_POLICY_SHADOW` | `off` | Interim `on`/`off` policy comparison. Records disagreements without changing responses; invalid values fail startup. |
| `TASKDESK_POLICY_ENFORCE` | empty | Exact comma-separated registry source paths. Reject unknown, duplicate, empty or whitespace-padded members; the task source must be last after all other sources. Requires separately verified policy cutover evidence. |
| `TASKDESK_SEED_CONFIRM_DATABASE` | unset | Demo seed (`seed-uat`) only: must equal the connected database name or the seed refuses to run. Never set it on a serving deployment. |

The storage and policy switches are bounded bootstrap compatibility, not permission to add customer-specific environment configuration. Environment names that remain in `scripts/ci/env-baseline.json` are inherited migration debt; that baseline only shrinks.

### Postgres container

| Variable | Purpose |
| --- | --- |
| `POSTGRES_DB` · `POSTGRES_USER` · `POSTGRES_PASSWORD` | Standard PostgreSQL image bootstrap values. They do not authorize serving as the owner or superuser. |

### Test process variables

| Variable | Purpose |
| --- | --- |
| `TZ` | Test-harness timezone override for UTC-date regressions, restored after each test; no application/customer setting. |

### Variables the application does not read

These names configure deployment tooling or an external client. Registering them here does not authorize application reads.

| Variable | Read by | Purpose |
| --- | --- | --- |
| `DOMAIN` | Compose, at file-parse time | Base domain for proxy host rules. |
| `TASKDESK_AGENT_HOST` · `TASKDESK_PORTAL_HOST` · `TASKDESK_FILES_HOST` | Compose, at file-parse time | Explicit proxy hostnames; empty values derive agent/portal/files hosts from the domain. Files applies when the storage profile needs it. |
| `TASKDESK_IMAGE_TAG` · `TASKDESK_IMAGE_DIGEST` | Compose | Shipping image selection and digest-pinned rollback. |
| `TASKDESK_IMAGE` · `TASKDESK_COSIGN_IDENTITY` | Compose, `scripts/deploy.sh` | Fork image repository (default `ghcr.io/thomasheinthura/taskdesk`) and the exact cosign workflow identity that signs it. Deploy refuses an overridden image without its identity. |
| `TASKDESK_REPOSITORY` | `install.sh` | Fork GitHub `owner/repo` for release archives; needs `TASKDESK_COSIGN_IDENTITY` too. |
| `TASKDESK_HSTS_PRELOAD` | Compose, into the Traefik headers middleware | Explicit opt-in to HSTS subdomains/preload commitments. |
| `TASKDESK_LOCAL_HTTP_PORT` · `TASKDESK_LOCAL_HTTPS_PORT` | Compose, `deploy/compose.traefik.yml` (`local` mode only) | Local proxy listener ports, default 80/443; verify availability before starting. |
| `TASKDESK_API_URL` · `TASKDESK_API_KEY` | `@taskdesk/mcp`, on the user's own machine | External MCP client's instance URL and scoped API credential; the API server reads neither name. |
| `TASKDESK_IMPORT_DIR` | `@taskdesk/mcp`, on the user's own machine | Optional. The only directory the import bundle tools read bundle files from; unset means they refuse every path. The API server does not read it. |

### Switching storage drivers

A driver change is a planned migration, not a live configuration flip. Stop application writes and drain or reconcile pending uploads and cleanup intents using the old driver. Stop cleanup jobs, back up the database and source objects, and verify the backups. Copy every remaining attachment and asset object to the destination under the same key; verify the inventory and bytes before changing the driver. If the destination or an object cannot be verified, keep the old driver active and investigate. Switch the configuration only after verification, restart the application, and check existing downloads and use a disposable object to check uploads and deletion on the destination. Keep the source and backups for rollback until the migration is accepted; reconcile any pending cleanup before removing old bytes. The supplied backup script supports filesystem storage only; arrange and verify a separate backup for S3.

## Runtime configuration

| Area | Required persisted configuration |
| --- | --- |
| General | Instance name, locale, timezone, date/number formats, audit retention, `notification_retention_days` (default 90), notification/deleted-item retention, support email, terms/privacy URLs. |
| Branding | Product name, light/dark logos, favicon, accent, login background and footer links. Only the named theme overrides are allowed; validate accent contrast before saving. |
| Authentication | Per-provider type/name, agent/customer/both scope, discovery/endpoints, client ID/encrypted secret, scopes, claim mappings, side/organisation/role JIT mapping, group-to-role mapping, domain restrictions, enabled state and upstream-MFA setting. Instance MFA/password policy, idle/absolute session lifetime and concurrent-session limit. Planned settings do not imply current enforcement; identity claims never grant instance administrator or unrestricted reach. |
| Organisations | Name/key, email domains, internal flag, calendar, default SLA policy, request catalogue, portal access, identity-provider binding and quotas. |
| Storage | `filesystem`, `s3` or `azure-blob`; endpoint/public endpoint, region, bucket, encrypted credentials, path style, maximum file size, maximum files per work item and allowed extensions. Fresh installs use filesystem storage on a durable volume; backend migration must preserve existing bytes. |
| Notifications | SMTP host/port/TLS/encrypted credentials/from/reply-to, webhook defaults, default user preferences and digest cadence. Additional notification providers remain separately tracked features. |
| Features | Existing registered `feature.*` identifiers, enabled state and instance lock; keep the identifier catalogue authoritative rather than inventing flags here. |
| Jobs | Schedule, enabled state, last run and manual trigger for registered jobs. |
| Observability | Per-module log levels and a hash-only metrics bearer token in persisted administration; no new application environment name. Verify actual metrics serving/enforcement separately. |
| Optional AI | Provider, endpoint, encrypted API key, model and permitted features; off by default. |

Feature flags inherit project → workspace → instance → built-in default; an instance feature lock prevents lower-scope override. Other settings use their defined scopes, with the more specific value winning where an override is permitted. Show the effective value's source in the interface.

Encrypt plugin secrets with AES-256-GCM. Reads return a masked value, never the secret; writes accept a replacement or explicit unchanged sentinel. Audit changed keys without values. Rotate incrementally with old and new keys readable until re-encryption finishes, then remove the previous key. A crash must be resumable.

Configuration is backed-up data: `instance_setting`, `instance_branding`, `instance_plugin_config` and `instance_feature_flag` must survive a restore. Configuration export excludes secrets; importing or reproducing a configuration requires re-entering those secrets. These statements define required behavior, not restore or export acceptance evidence.

## Source installer integrity

The maintained source SHA-256 for `install.sh` is `19a67c6fcf089f740933e00933922e465fc7fca0b5f099d9ac6e58ef3e6b0bf0`. Refresh it with an intentional installer change. The installer regression checks the actual source bytes; release archives and deployed images still require their own verified checksums and source identity.


### Staff registration

The instance setting `staff_self_registration_enabled` defaults to false. God Mode controls it through the elevated sign-in methods save; `DISABLE_REGISTRATION=true` forces staff self-registration off regardless of the stored value, while valid staff invitations remain usable. `DISABLE_PASSWORD_REGISTRATION=true` independently disables password registration. Changing the staff self-registration setting requires an enrolled second factor and a fresh TOTP or backup-code proof; other sign-in method changes retain their existing PA-15 rules. The customer portal remains invitation-only.
