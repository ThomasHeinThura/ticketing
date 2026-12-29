---
title: Install and deploy
---

# Install and deploy

TaskDesk ships as one container image. The Compose stack adds PostgreSQL and Valkey, and an optional SeaweedFS object store. `scripts/deploy.sh` starts it, checks the image signature and probes the API before it reports success.

## What you need

- Linux or macOS with Docker, the Compose plugin and `docker buildx`.
- `cosign`, to verify the signed image.
- A user who is in the `docker` group, or sudo. With sudo, run `sudo -E scripts/deploy.sh production` so `.env` values reach the script.
- Two DNS names that point at the server, for example `ticket.example.com` for staff and `portal.example.com` for customers. Add `files.example.com` if you use the S3 profile.
- A Traefik v3 proxy that already runs on the host. The production overlay `deploy/compose.prod.yml` joins an existing external Docker network named `proxy` and adds routing labels. It does not start a proxy. Your Traefik needs a `websecure` entrypoint, a certificate resolver named `letsencrypt`, and the middlewares in `deploy/traefik/dynamic/middlewares.yml` loaded through its file provider.

If the host has no Traefik yet, see [A host with no Traefik](#a-host-with-no-traefik).

The application port is never published. Only the proxy network reaches it, and `scripts/deploy.sh` stops if it finds a published port.

## Quick start

From a release archive or a checkout of a release tag:

```sh
cp deploy/.env.example .env
```

Edit `.env` and set at least:

| Variable | Meaning |
| --- | --- |
| `DOMAIN` | Base domain. The agent host is `ticket.<DOMAIN>` and the portal host is `portal.<DOMAIN>` unless you override them. |
| `TASKDESK_AGENT_URL` | Public origin of the agent host, for example `https://ticket.example.com`. |
| `TASKDESK_PORTAL_URL` | Public origin of the portal host. It must differ from the agent origin. |
| `TASKDESK_AGENT_HOST`, `TASKDESK_PORTAL_HOST`, `TASKDESK_FILES_HOST` | Optional hostname overrides for Traefik routing. |

Then run:

```sh
scripts/deploy.sh production
```

The script generates any missing secret and never replaces one that already has a value. It then verifies the image signature, pulls the images, runs migrations, starts the application, probes `/api/public/health/ready` and prints the URLs. Add `--profile s3` to start the bundled SeaweedFS object store.

![God Mode Health check](<../assets/guide/troubleshooting-health.png>)

_Figure 1: God Mode → Health — (1) Health page, (2) overall database, encryption key rotation, and event delivery status._

On a first start the log prints a one-time setup URL. Open it to create the first administrator. See [Administration](administration.md).

`install.sh` at the repository root wraps the same steps. It resolves the latest stable GitHub release (pass `--version <tag>` to pick a pre-release), verifies the cosign bundles and checksum, unpacks into `~/taskdesk` (or `--dir`) and runs `scripts/deploy.sh`. Use `./install.sh --env production --domain example.com --dry-run` to see what it would do.

Docker Compose is the supported deployment for v2.0. For Kubernetes, `charts/taskdesk` holds a Helm chart for the same image, but Helm is experimental: it has no backup or restore path (the scripts below work on the Compose stack only) and its optional bundled PostgreSQL is version 16 (`postgresql.image.tag` in `values.yaml`). Do not use it for data you cannot lose.

## Environment variables

The application reads five required variables and a few optional ones. Everything else, such as storage, email, identity providers and branding, is set in God Mode and stored in the database.

| Variable | Notes |
| --- | --- |
| `TASKDESK_ENCRYPTION_KEY` | 64 hex characters, from `openssl rand -hex 32`. It decrypts stored integration secrets. If you lose it, every configured integration must be set up again. Keep a copy outside the server. |
| `TASKDESK_AUTH_SECRET` | 64 hex characters. It signs sessions. Changing it signs everyone out. |
| `TASKDESK_AGENT_URL`, `TASKDESK_PORTAL_URL` | The two public origins. |
| `TASKDESK_DATABASE_URL` | Composed for you in the shipped stack from `TASKDESK_APP_DB_PASSWORD`. Setting it in `.env` has no effect there. A database outside the stack needs your own Compose overlay that sets this variable and `TASKDESK_MIGRATION_DATABASE_URL`, and your own backup procedure. |
| `TASKDESK_ROLE` | `all` (default), `web` or `jobs`. Selects which parts run in the process. |
| `TASKDESK_VALKEY_URL` | Needed for more than one replica. The stack points it at the bundled Valkey. |
| `TASKDESK_TRUST_PROXY` | Number of trusted proxy hops, not a boolean. The production overlay sets `1`. |
| `TASKDESK_BOOTSTRAP_ADMIN_EMAIL` | For headless installs: signing up with exactly this address creates the first administrator. |
| `TASKDESK_ENCRYPTION_KEY_PREVIOUS` | Set only while rotating the encryption key. |
| `TASKDESK_IMAGE_TAG`, `TASKDESK_IMAGE_DIGEST` | The image Compose pulls. `scripts/deploy.sh` maintains them. |
| `TASKDESK_HSTS_PRELOAD` | Empty for off, `1` for `includeSubDomains; preload`. Any other value is rejected. |
| `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `TASKDESK_APP_DB_PASSWORD` | Database container settings. The deploy script generates the passwords. |

`deploy/.env.example` documents each one.

## HTTPS and the proxy

Traefik terminates TLS with the `letsencrypt` resolver and applies the security-header, compression and rate-limit middlewares to both hosts. A wrong `DOMAIN` produces a 404 from Traefik, not an application error. If more than one proxy sits in front of TaskDesk, set `TASKDESK_TRUST_PROXY` to the real number of hops, because the client address is read from `X-Forwarded-For` at that hop.

## A host with no Traefik

`deploy/compose.traefik.yml` is the proxy for local testing only. For a real host, create the `proxy` network and run a minimal Traefik v3 beside TaskDesk. Replace the email, and copy `deploy/traefik/dynamic/middlewares.yml` to `./dynamic/` first.

```sh
docker network create proxy
```

```yaml
# traefik/compose.yml
services:
  traefik:
    image: traefik:v3.6
    restart: unless-stopped
    command:
      - --providers.docker=true
      - --providers.docker.exposedbydefault=false
      - --providers.docker.network=proxy
      - --providers.file.directory=/etc/traefik/dynamic
      - --entrypoints.web.address=:80
      - --entrypoints.web.http.redirections.entrypoint.to=websecure
      - --entrypoints.web.http.redirections.entrypoint.scheme=https
      - --entrypoints.websecure.address=:443
      - --certificatesresolvers.letsencrypt.acme.email=admin@example.com
      - --certificatesresolvers.letsencrypt.acme.storage=/letsencrypt/acme.json
      - --certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=web
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - ./dynamic:/etc/traefik/dynamic:ro
      - ./letsencrypt:/letsencrypt
    networks: [proxy]

networks:
  proxy:
    external: true
```

Start it with `docker compose up -d`, then run the TaskDesk deploy. This setup does not watch `dynamic/` for changes, so restart Traefik after you edit anything there.

## Verify the signed image

Each release image is signed with cosign from the project's release workflow. `scripts/deploy.sh` verifies the image signature before every deployment target and refuses to pull an image that fails. `install.sh` verifies the release archive and checksum signatures before extraction. To check an image by hand:

```sh
cosign verify \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity <workflow identity> \
  --annotations tag=<release tag> \
  <image>@sha256:<digest>
```

Copy the workflow identity from `COSIGN_IDENTITY` in `scripts/deploy.sh`, and the image name from `compose.yml`. Every install and deploy verifies signatures. `--skip-verify` and `--no-verify` were removed; there is no bypass. Install cosign on any host that does not have it.

## Upgrade

1. Take a backup (below) and note the running image digest.
2. Run `scripts/deploy.sh upgrade <tag-or-digest>`. Without an argument it re-resolves the tag in `.env`.
3. The script verifies the signature, pulls, runs migrations, replaces the container and probes the API. Expect a short outage, because a single-replica Compose stack replaces the container in place.
4. If `deploy/traefik/dynamic/middlewares.yml` changed in the new release, copy it to your Traefik file-provider directory and restart Traefik. The file provider does not watch for changes.
5. On environment-only SMTP installs (no saved God Mode email configuration), confirm `SMTP_FROM` uses bare or `Name <address>` syntax and trigger a real system email (such as a password reset) after upgrading, because God Mode's "Send test email" uses the form's from address rather than raw `SMTP_FROM` and pre-upgrade Nodemailer 10 accepts malformed values; see [email-and-ses.md](email-and-ses.md#optional-initial-server-configuration).

`upgrade` refuses to start unless it finds a backup of this deployment from the last 24 hours whose files match their `SHA256SUMS`. A backup taken with `scripts/backup-maintenance.sh` qualifies. If your backup lives somewhere else, pass `--i-have-a-backup`.

The script prints the exact rollback command when it finishes. To go back:

```sh
scripts/deploy.sh rollback sha256:<digest> <release tag>
```

A rollback changes the image only. It does not undo migrations. Before it changes anything, `rollback` compares the newest migration applied to the database with the newest migration in the older image (the same timestamp rule the migrator uses) and refuses if the database is ahead, or if either cannot be read. To roll back across a schema change, name a backup made by `scripts/backup-maintenance.sh`. The script first checks that the backup's own migration ledger is not ahead of the older image, then restores it (database and attachments, through `scripts/restore.sh`) and only then starts the older image:

```sh
scripts/deploy.sh rollback sha256:<digest> <release tag> --target production --restore-from <backup id or directory>
```

Changes made after that backup are lost. `--restore-from` needs `--target`, not `--overlay`. A relative backup directory is resolved against the directory you run the command from. During `upgrade`, the script also prints a warning that lists any `DROP TABLE`, `DROP COLUMN`, `ALTER COLUMN ... TYPE`, `TRUNCATE` or `DELETE` without `WHERE` found in the migrations the new image will apply. That scan is best effort: it reads each statement as plain text, so it can miss a `DELETE` inside a `WITH` clause or a quoted column name that contains a space.

## Backup

```sh
scripts/backup-maintenance.sh --project-name taskdesk --backup <id>
```

The wrapper stops the stack's long-running services, checks that PostgreSQL has no clients, runs `scripts/backup.sh`, then restarts what was running. Plan for downtime. The backup is written to `backups/<id>`, or under `TASKDESK_BACKUP_ROOT` if you set it, and holds:

- a PostgreSQL custom-format dump, checked with `pg_restore --list`;
- an archive of the attachment data volume;
- a `SHA256SUMS` file.

Use `--output-dir <dir>` instead of `--backup` to choose a new target directory. The script refuses to run when attachments use S3 storage or an unknown driver, so back up object storage separately. It does not copy `.env`. Store `TASKDESK_ENCRYPTION_KEY` and `TASKDESK_AUTH_SECRET` somewhere safe, because a restore needs them. If a key rotation is running, store `TASKDESK_ENCRYPTION_KEY_PREVIOUS` as well, and keep it until every backup taken during the rotation has expired.

## Restore

```sh
scripts/restore.sh --backup <id-or-dir> --mode production --confirm
```

The script verifies checksums first, stops the application, restores the database into a staging database and swaps it in, restores the attachment volume, then starts `migrate` and `taskdesk` and probes readiness. `--confirm` is required because the restore overwrites the live database and attachments. `--mode` is required; use `--mode production` on a production host. The restore starts the image set in `.env` (or one named with `--image-tag` and `--image-digest`), and always verifies its signature before anything changes, even when the image is already on the host. When `TASKDESK_IMAGE_TAG` is omitted, it defaults to `v2.2.0` to match `compose.yml` and `scripts/deploy.sh`. `--project-name <name>` selects another Compose project.
