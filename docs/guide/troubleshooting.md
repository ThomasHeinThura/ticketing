---
title: Troubleshooting
---

# Troubleshooting

Start with the logs and the readiness probe:

```sh
docker compose logs --tail 100 taskdesk
docker compose exec taskdesk node -e "fetch('http://127.0.0.1:5173/api/public/health/ready').then(r => console.log(r.status))"
```

The image has no `curl`, so the probe uses Node. A `200` means the application is ready. In the web app, **God Mode → Health** shows database latency, encryption key rotation status, and event delivery queues:

![God Mode Health](<../assets/guide/troubleshooting-health.png>)

_Figure 1: God Mode → Health — (1) Health heading, (2) overall database, key rotation, and event delivery status._

## The container exits at start

The entrypoint refuses to start when `TASKDESK_DATABASE_URL`, `TASKDESK_ENCRYPTION_KEY`, `TASKDESK_AUTH_SECRET`, `TASKDESK_AGENT_URL` or `TASKDESK_PORTAL_URL` is missing, and when either secret is shorter than 32 characters. The message names the variable. Run `scripts/deploy.sh`, which generates missing secrets, or set them in `.env`.

The application also refuses to run if its database role is privileged, or if `TASKDESK_MIGRATION_DATABASE_URL` is set in its process. Only the one-shot `migrate` service should hold the migration URL, so use the URLs the shipped Compose files build.

## Traefik returns 404

The router rule is built from `DOMAIN`, or from `TASKDESK_AGENT_HOST` and `TASKDESK_PORTAL_HOST`. A wrong value produces a Traefik 404 and never reaches TaskDesk. Check the values in `.env`, the DNS records, and that Traefik runs on the external `proxy` network with a `letsencrypt` resolver.

## deploy.sh stops early

- No `cosign`: install it before deploying. Signature verification has no bypass.
- Signature verification failed: nothing was pulled. Check the tag and digest.
- Application port published: an overlay added a `ports:` entry for the `taskdesk` service. Remove it.
- API never became ready: the script prints the last log lines. Read them first.

## No setup URL in the log

The setup token appears only while no administrator exists, lasts an hour and changes on every restart. Restart the `taskdesk` container and read the log again. For a headless install, set `TASKDESK_BOOTSTRAP_ADMIN_EMAIL` and sign up with that address.

## Portal sign-in fails

The portal is recognised by its exact host and port. If you serve it on a non-default port, `TASKDESK_PORTAL_URL` must include the port. Staff and customers use separate cookies, so signing in on one host never signs you in on the other.

## An account is locked after failed sign-ins

After 10 failed password, authenticator or backup-code attempts in 15 minutes for one email from one network address, sign-in answers "Too many requests" even with the right secret. A second limit allows 100 attempts in 15 minutes for that email across all addresses, and it counts successful sign-ins too. Once either limit is reached, the right password is refused until the window ends.

The lock clears by itself when the 15-minute window ends. There is no unlock button or command, and God Mode, Users, Sign out revokes sessions but does not reset the counters. To recover:

1. Wait 15 minutes. Retrying from the locked address does nothing useful, but it does not count toward the 100-attempt limit either.
2. Sign in once the window has passed. If the cause was a forgotten password, use the password reset link first so the next attempt succeeds.
3. Do not restart for this. The shipped Compose files run Valkey, which holds the counters, so restarting `taskdesk` does not clear them.
4. If the locked person is the only administrator, an administrator who can still sign in can wait it out with them. If none can, run `grant-instance-admin <email>` for another user, as in [Administration](administration.md). It audits as a system action and does not unlock the first account.

A progressive delay in place of the flat window is planned and not built yet.

## Everyone was signed out

Changing `TASKDESK_AUTH_SECRET` invalidates all sessions. A rollback to an older image can also reject sessions from the newer one. Sign in again.

## Integrations stopped working after a restore

The encryption key must match the one in use when the secrets were saved. Restore the original `TASKDESK_ENCRYPTION_KEY`. If the backup was taken while a key rotation was running, also set `TASKDESK_ENCRYPTION_KEY_PREVIOUS` to the older key. If a key is lost, re-enter the secrets for each integration in God Mode.

## A feature is missing from the menu

Most features start off. Ask an instance administrator to turn on the flag in God Mode, Features, and check for a workspace or project override.

## Existing local user sees `account_exists_requires_linking` on Entra sign-in

TaskDesk never auto-links an Entra login onto an existing local account by email. Sign in once with the existing local password or email code, open **Account → Security** (`/dashboard/settings/account/security`), and click **Link** under **Connected sign-in methods**. After confirming the one-time link, future Entra sign-ins work directly and preserve all existing workspace roles. See [Microsoft Entra single sign-on and SCIM](entra-sso.md#linking-an-existing-local-account-already-in-taskdesk-no-sso-yet).

## Empty left sidebar on `/agent` right after Entra sign-in

If a browser lands on `/agent` before an active workspace is selected on the session, the sidebar stays empty until `/` or `/dashboard` activates one. This is fixed in `#1425`: Entra callback sessions set `activeOrganizationId` at sign-in and `/agent` activates the first workspace on load when missing.

## Rollback did not fix an upgrade problem

A rollback swaps the image and does not undo migrations. `scripts/deploy.sh rollback` refuses when the database has newer migrations than the older image. Run it again with `--restore-from <backup>` to restore the backup you took before the upgrade, then start the older image.
