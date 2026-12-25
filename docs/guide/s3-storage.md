---
title: S3 storage
nav_order: 7
---

# S3 storage

TaskDesk keeps attachments and inline images on a Docker volume by default. This guide covers the other option: an S3-compatible bucket, either AWS S3 or the SeaweedFS store that ships with the Compose stack.

Read the next section first. The S3 driver is built and tested, but turning it on is not a button in the app. The draft panel in God Mode is optional and does not activate S3. S3 works from environment variables alone.

## What is built and what is not

| Part | State |
| --- | --- |
| Filesystem driver (default) | Built. Needs no setup. |
| S3 driver (upload, download, preview, delete) | Built. Selected by environment variables on every TaskDesk process that serves requests or runs jobs. |
| God Mode, Storage, S3 / SeaweedFS configuration draft | Built, but inactive. You can save and test a draft. Saving or testing it never switches the backend and never moves a file. |
| Switching the active backend from God Mode | Not built. |
| `TASKDESK_STORAGE_DRIVER` and `S3_*` in the shipped Compose files | Not passed through. You add them yourself (see [Turn S3 on](#turn-s3-on)). |
| Moving existing files from the volume to a bucket | Not built. There is no migration command or screen. |
| Bucket CORS setup by `scripts/deploy.sh` | Not built. You apply it yourself. |
| Backup of a bucket by `scripts/backup-maintenance.sh` | Not built. That script refuses S3. Back up the bucket separately. |
| Browser upload and download check inside the draft test | Not built. The draft test never involves a browser. |

The independent check of the one-use verification proofs on S3 save and test is still open on the roadmap. Treat those two actions as the part of this guide that most needs your eyes during UAT.

### Order of work for a fresh UAT install

1. Create the bucket and its CORS rule.
2. Set the environment variables and recreate the container.
3. Run "Run storage probe" in God Mode, Storage.
4. Optional: use the draft panel to try other values.

![God Mode Storage](<../assets/guide/admin-storage-s3.png>)

_Figure 1: God Mode → Storage — (1) Storage header, (2) active storage configuration and probe._

Do all of this before anyone uploads a file.

## Before you start

- A running install, and an instance administrator account. See [Install and deploy](install-and-deploy.md) and [Administration](administration.md).
- Decide where the bucket lives. Use AWS S3, another provider, or the bundled SeaweedFS.
- For SeaweedFS: a third DNS name such as `files.example.com` pointing at the server, and a Traefik that already serves your agent and portal hosts. The files host exists only for this case.
- The public origins of your agent and portal hosts, for example `https://agent.example.com` and `https://portal.example.com`.
- An AWS CLI, or any S3 client, on your own machine. You need it to set bucket CORS.
- A fresh database backup. See [Backup](install-and-deploy.md#backup).
- Your authenticator app or password at hand. Draft actions ask for fresh verification.

If you use a provider other than AWS or SeaweedFS, it must support what the code calls: presigned `PUT` with a signed content length and content type, `HeadObject`, ranged `GetObject`, `CopyObject`, `DeleteObject` and bucket CORS. The draft test also sends a conditional write (`If-None-Match: *`). A provider without conditional writes can fail Test draft while real uploads work.

## How uploads and downloads work

Knowing the paths explains most S3 problems.

- Upload: the browser asks the API for an upload link, then sends the file with a `PUT` straight to the storage endpoint. The link is valid for 300 seconds by default and is signed for the exact size and content type. This is a cross-origin request from the agent or portal page, so the bucket needs CORS.
- Staff download: the API checks access, writes an `attachment.downloaded` audit row and redirects the browser to a five-minute signed link on the storage endpoint.
- Portal download: the customer is redirected to a five-minute link on the portal host. The API rechecks the customer's access on every request and streams the bytes itself. No storage address reaches the customer.
- PDF preview: the API streams the PDF bytes. No storage address is sent.
- Delete: deleting is a pending action you approve under Account, Pending actions. The file leaves the list at once. The object is normally removed the following night by the `attachment-gc` job. Failed deletes are retried after 1, 2, 4, 8, 16 and 30 days, and organisations under an open legal hold are skipped.

A signed link covers the host name. The address in `S3_ENDPOINT` must therefore be the same address the browser can open.

## Settings

The running application reads these variables at process start. They are not stored in the database and are not edited in God Mode. Set them on every TaskDesk process that serves requests or runs jobs (`TASKDESK_ROLE` of `web`, `jobs` or `all`). The shipped Compose stack has one such service, `taskdesk`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `TASKDESK_STORAGE_DRIVER` | `filesystem` | `filesystem` or `s3`. Any other value stops startup. |
| `S3_ENDPOINT` | none, required | Endpoint the API and the browser both use. For AWS, use the regional form, for example `https://s3.eu-west-1.amazonaws.com`. For SeaweedFS behind Traefik, use `https://files.example.com`. |
| `S3_BUCKET` | none, required | Bucket name. |
| `S3_REGION` | `us-east-1` | Signing region. Set it to the bucket's region on AWS. |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | none | Set both or neither. Setting one stops the driver. With neither, the AWS SDK default credential chain is used (instance profile, task role, IRSA, environment). |
| `S3_FORCE_PATH_STYLE` | `true` | `true` sends `endpoint/bucket/key`. Set `false` for AWS virtual-host addressing (`bucket.endpoint`). |
| `S3_KEY_PREFIX` | empty | Prefix added to every object key, so one bucket can hold more than one install. |
| `S3_PRESIGN_TTL_SECONDS` | `300` | Lifetime of an upload link. |
| `S3_MAX_IMAGE_UPLOAD_BYTES` | `10485760` | Size ceiling for inline image uploads. |
| `S3_PUBLIC_BASE_URL` | empty | Read, but the signing code does not use it. Leave it empty. |

The attachment limits are not environment variables. Edit them in God Mode, General (see [Administration](administration.md)) with these labels: "Largest file (bytes)", "Files per work item" and "Allowed file types". The Storage page shows the same three values read-only as "Maximum attachment size", "Maximum attachments per item" and "Allowed extensions". The limits are enforced at upload and again when the upload completes. Files above the limit are deleted.

Two more facts from the code. The endpoint's origin is added to the content security policy automatically, once at startup, so you do not edit CSP. If `TASKDESK_STORAGE_DRIVER` is `s3` but the endpoint or bucket is missing, the God Mode Storage page shows "Configuration incomplete".

## Option A: AWS S3

1. Create a private bucket in the region you want. Keep "Block all public access" on. Leave ACLs off (Bucket owner enforced). Remember the region for `S3_REGION`.
2. Create an IAM user, or a role if TaskDesk runs on AWS. Give it only this, on your bucket:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
         "Resource": "arn:aws:s3:::<your-bucket>/*"
       },
       {
         "Effect": "Allow",
         "Action": "s3:ListBucket",
         "Resource": "arn:aws:s3:::<your-bucket>"
       }
     ]
   }
   ```

   If you set `S3_KEY_PREFIX` on a new install, you can narrow the object resource to `arn:aws:s3:::<your-bucket>/<prefix>*`. Do not narrow it after migrating existing files: those keep their original, unprefixed keys (see below), and a prefix-only policy denies access to them.

   The code uses put, get, head, copy and delete on single objects. It never lists the bucket. Keep `s3:ListBucket` anyway. When an upload completes, TaskDesk copies the file to its final key. Without `ListBucket`, S3 answers 403 instead of 404 for a missing source object. TaskDesk then cannot tell whether the copy happened, treats the outcome as unknown and keeps its record of the attempt. Failed or abandoned uploads then behave worse, not just harder to diagnose.
3. If you use an access key, note the key ID and secret. Never write them in a document or ticket.
4. Apply CORS (below).
5. Set the variables in [Turn S3 on](#turn-s3-on). Use your region's endpoint and set `S3_FORCE_PATH_STYLE=false` if you want virtual-host addressing.
6. Optional: add a lifecycle rule for abandoned uploads. The `attachment-pending-cleanup` job removes pending database rows after an hour. The matching objects are cleaned later by `attachment-gc`.

A role or other temporary credential can only sign links while it is valid. This is general AWS behaviour, not something TaskDesk controls: a presigned link stops working when the credentials that signed it expire, even inside the 300 second window.

An IAM role cannot be used in the God Mode draft form. The draft needs an explicit access key and secret and has no default-chain option. Role-based installs can only use "Run storage probe".

## Option B: bundled SeaweedFS

The Compose stack has an opt-in `seaweedfs` service in the `s3` profile.

1. Create the DNS record for the files host, for example `files.example.com`. Set `TASKDESK_FILES_HOST` in `.env` if you do not want the default `files.<DOMAIN>`.
2. Deploy with the profile:

   ```sh
   scripts/deploy.sh production --profile s3
   ```

   The script generates `deploy/seaweedfs/s3.json` once, with mode 0600. It holds one identity named `taskdesk` with a random secret. The access key ID is the literal `taskdesk`. The identity has the actions Read, Write, List, Tagging and Admin. The script then creates a bucket named `taskdesk` and warns if that step fails.

   The script also prints a hint that says to enter the credentials in God Mode, Storage. Ignore that hint. Doing so only fills the inactive draft. The running application reads only `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` from the container environment.
3. Read the secret from `deploy/seaweedfs/s3.json` on the server. Do not copy it anywhere else.
4. Traefik routes the files host to the service on port 8333 through the production overlay, with the `files-headers` middleware. That middleware is in `deploy/traefik/dynamic/middlewares.yml`, so it must be loaded in your Traefik as for the other hosts. It sets `Content-Disposition: attachment`, a sandbox content security policy and `Cross-Origin-Resource-Policy: same-site` on the files host. This is expected. It matters only if someone opens an object link directly. It does not affect the CORS `PUT`.
5. Apply CORS (below).
6. Use `https://files.example.com` as `S3_ENDPOINT` and `taskdesk` as `S3_BUCKET`, with `S3_FORCE_PATH_STYLE=true`. Do not use `http://seaweedfs:8333` as the active endpoint. The browser cannot open it, and a link signed for that host does not verify at the public name.

Pass `--profile s3` on every later `deploy.sh` run, including `upgrade`, so the service stays in the run.

The local test stack (`deploy/compose.local.yml`) has a files host too, on `files.<DOMAIN>` with `DOMAIN` defaulting to `localhost`. It is for testing only.

## Set bucket CORS

A presigned `PUT` is a cross-origin request from the agent or portal page. The bucket itself must allow both origins. A Traefik middleware does not do this.

Save this as `cors.json`, with your own origins:

```json
{
  "CORSRules": [
    {
      "AllowedOrigins": [
        "https://agent.example.com",
        "https://portal.example.com"
      ],
      "AllowedMethods": ["PUT"],
      "AllowedHeaders": ["*"],
      "ExposeHeaders": ["ETag"],
      "MaxAgeSeconds": 3000
    }
  ]
}
```

Apply and read it back with any S3 client. With the AWS CLI:

```sh
aws s3api put-bucket-cors --bucket <your-bucket> \
  --endpoint-url <S3_ENDPOINT> --cors-configuration file://cors.json
aws s3api get-bucket-cors --bucket <your-bucket> --endpoint-url <S3_ENDPOINT>
```

For AWS S3 you can leave out `--endpoint-url`. For SeaweedFS, set the CLI to use the access key from `deploy/seaweedfs/s3.json` through your own environment, not on the command line. Whether your SeaweedFS version accepts the CORS call is checked by the `get-bucket-cors` read-back, so always run it.

Downloads are redirects, not scripted requests, so they need no CORS rule. If a browser console names CORS for an image thumbnail, add `GET` to `AllowedMethods` and tell the team, because that path should not need it.

Do not make the bucket public. Every read goes through a signed link or the API.

## Try the settings in God Mode

Use the draft to check a bucket before you switch anything. It is optional.

1. Open `/god-mode` on the agent host. Open Storage.
2. The Active backend card shows the Driver and "Configuration source: Bootstrap configuration". On a fresh install it says Filesystem.
3. In "S3 / SeaweedFS configuration draft" (badge: Inactive draft), choose a Connector: External S3 or Bundled SeaweedFS.
4. Fill in the fields:

   | Field | Notes |
   | --- | --- |
   | S3 endpoint (public HTTPS origin) | External only. An `https` origin with a real domain: no path, no credentials, a custom port is allowed. IP addresses, names ending in `.local`, `.internal` or `.localhost`, and names without a dot are refused. |
   | Public base URL (public HTTPS origin) | Same rules. The form requires it, although the running code ignores `S3_PUBLIC_BASE_URL`. Enter the same origin as the endpoint. |
   | Region | Letters, digits and hyphens. |
   | Bucket | 3 to 63 characters, lower case. |
   | Key prefix | Optional. |
   | Use path-style requests | On by default. Bundled SeaweedFS always uses path style, so the switch is locked. |
   | Maximum image upload (bytes) | Default 10485760. |
   | Presigned URL lifetime (seconds) | Default 300. |
   | Access key ID, Secret access key | Choose Keep existing, Replace or Clear. Replace opens "New access key ID" or "New secret access key". |

   The Bundled connector always tests against the internal `seaweedfs` service, not your public files host.

   The External test resolves the endpoint name in DNS and refuses private addresses. A test SeaweedFS host on a private IP can pass "Run storage probe" and still fail the External draft test. The Bundled connector is the only draft path to the internal service.
5. Under "Fresh verification", pick a method (Password, Authenticator code, Backup code, or Organization sign-in) and enter it. The proof is single-use and covers that exact change.
6. Select Test draft. A green result reads "Storage write and read verified". The test writes a small object with a generated name, reads it back and does not delete it. The result says "A diagnostic object may remain in storage." It also says that browser upload and download are not verified.
7. Select Save draft. It asks for a new verification. The page then says "Draft saved". Nothing else changes.

Things to know:

- Changing the connector, endpoint, path-style setting or bucket forces you to enter both credentials again. A stored key only goes to the destination it was saved for.
- Each save and each test needs its own verification.
- Two limits apply to tests. First, each administrator gets one test or probe every 30 seconds. That limit is shared between Test draft and Run storage probe, allows one probe at a time, and lives in one server process. A second test inside 30 seconds, or right after a probe, is refused with "Storage probe is rate limited" and a Retry-After value. Second, no more than five draft tests in any 60 seconds are allowed, counted from audit rows. Because of the 30 second limit you will normally not reach five. Either limit shows "Too many storage tests or changes right now."
- Credentials are stored encrypted with `TASKDESK_ENCRYPTION_KEY` and are never shown again.
- If someone else saved the draft first, you see a conflict and a Reload draft button. Your edits stay on the page.
- Saves and tests are audited. The panel shows the history of the draft.
- The draft is not read by the running storage code. After a save you still have to set the environment variables yourself.

The Active backend card also has "Run storage probe". It tests the backend that is really in use. It needs no extra verification and is rate limited as above. It works only once the card says "Configuration ready". "Provider connectivity is not checked" appears until you run it. A successful probe shows "Storage write and read verified" and a line "Cleanup: not verified (not attempted)". That line is normal, not a failure. The probe leaves a small diagnostic object.

## Turn S3 on

The shipped Compose files do not pass `TASKDESK_STORAGE_DRIVER` or any `S3_*` variable to the `taskdesk` container. The comments in `compose.yml` suggest God Mode does the switch. The code reads environment variables only, so it does not.

For Compose with `scripts/deploy.sh`:

1. Put the secret values in `.env` on the server. Keep the file readable by the deploying user only.

   ```sh
   TASKDESK_S3_ACCESS_KEY=<access key id>
   TASKDESK_S3_SECRET_KEY=<secret access key>
   ```

   These two names are only labels for Compose to substitute. The application does not read them. Skip both lines if you use an IAM role.
2. Copy `deploy/compose.prod.yml` to a new file, for example `deploy/compose.prod-s3.yml`. Any name works. A path ending in `compose.sit.yml` or `compose.uat.yml` also refuses `--no-probe`. Every deploy verifies the image signature with cosign. `--no-verify` was removed; there is no bypass. Install cosign if it is missing.
3. In the copy, add this under the `taskdesk` service (merge it with an existing `environment:` block if there is one):

   ```yaml
   environment:
     TASKDESK_STORAGE_DRIVER: s3
     S3_ENDPOINT: https://files.example.com
     S3_BUCKET: taskdesk
     S3_REGION: us-east-1
     S3_FORCE_PATH_STYLE: "true"
     S3_ACCESS_KEY_ID: ${TASKDESK_S3_ACCESS_KEY}
     S3_SECRET_ACCESS_KEY: ${TASKDESK_S3_SECRET_KEY}
   ```
4. Take the backups first: the database as in [Backup](install-and-deploy.md#backup), and the bucket as in [Back up the bucket](#back-up-the-bucket) below.
5. Deploy with the copy, and keep using it on every run:

   ```sh
   scripts/deploy.sh upgrade --i-have-a-backup --overlay deploy/compose.prod-s3.yml --profile s3
   ```

   `upgrade` normally demands a verified backup under `backups/` less than 24 hours old, made by `scripts/backup.sh`. That script refuses S3, so the check can never pass once the driver is `s3`. `--i-have-a-backup` is your statement that the database and bucket backups exist elsewhere. Drop `--profile s3` if you use AWS and have no SeaweedFS.

   For rollback, give the digest and the signed release tag. `upgrade` prints the exact command when it finishes:

   ```sh
   scripts/deploy.sh rollback <digest> <tag> --overlay deploy/compose.prod-s3.yml [--profile s3]
   ```
6. The container reads the variables only at start, and the content security policy origin is worked out at start too. After any change to an `S3_*` value, rerun the verified `scripts/deploy.sh upgrade` command from step 5 with the same overlay and profile. Do not use raw Compose commands.
7. Your copy no longer follows later changes to `deploy/compose.prod.yml`. After each release, compare the two files.

For Helm, add the same names to `taskdesk.extraEnv` in `values.yaml`. It sits directly under `taskdesk:`, next to `env:`. It is a list of Kubernetes EnvVar entries. Use `valueFrom.secretKeyRef` for the two key values. You can also use `taskdesk.extraEnvFrom` with a `secretRef`. Several pods can share storage this way only when the attachment volume is off or shared. The chart refuses several pods that use a single-writer volume.

After the restart, open God Mode, Storage. The Driver should read "S3-compatible storage" and the configuration should read "Configuration ready". Then run "Run storage probe".

## Switching an existing install from the volume to S3

TaskDesk has no migration for this. The configuration contract describes a manual plan, and it says plainly that a driver change is a planned migration and not a setting flip. What is true in the code today:

- Files already stored on the volume keep their keys in the database. After the switch, TaskDesk looks for those keys in the bucket and does not find them. Old attachments fail to download.
- The cleanup job only works on the backend that is selected. Deleting a file after a switch cannot clean the other backend.
- Nothing copies objects for you. The contract's plan is to copy every object to the bucket under the same key, check the list and the bytes, then switch.

The contract's steps, in order:

1. Stop writes. Let pending uploads finish. Disable the `attachment-gc` job on the God Mode, Jobs page and check that it shows as off before and after the switch. Disabling pauses the whole job, including cleanup of detached inline images. Look at the `attachment-gc` row for what it offers. Do not assume a button exists that the row does not show.
2. Back up the database and the volume. Check both backups.
3. Copy every object from the volume to the bucket under exactly the key stored in the database, with no prefix added. Reads use the stored key as it is; `S3_KEY_PREFIX` only applies to keys created after the switch, so copying old files under a prefixed key makes them unreachable. The volume path inside the container is `/app/data/attachments`, unless `TASKDESK_STORAGE_FILESYSTEM_ROOT` is set. On the host, the data lives in the Compose volume `taskdesk-data`, mounted at `/app/data`. On disk its name carries the Compose project prefix. TaskDesk gives you no script for the copy. If you write one, test it on a copy of the data first.
4. Compare the object count and sizes between the volume and the bucket. If anything does not match, stay on the volume.
5. Set the environment variables and recreate the container.
6. Download an old attachment, then upload and delete a disposable one.
7. Keep the volume and the backups until you accept the result. Re-enable `attachment-gc` only after that.

Going back to the volume is safe only if no new upload went to the bucket after the switch. Files uploaded in between exist only in the bucket.

For a new UAT or v2.0 install with no real files, none of this applies. Set S3 before anyone uploads.

## Back up the bucket

**For v2.0, external S3 needs a paired database and object backup, and a restore drill you have run, before you rely on it.** The shipped backup scripts do not cover this (see below), so set up and test your own procedure first: stop every writer, dump the database with `pg_dump`, copy the bucket as below while still stopped, then restore both into a scratch install and check that attachments open. Until that drill has passed, keep the filesystem driver.

TaskDesk has no backup or restore tooling for S3 yet. `scripts/backup.sh` stops with "storage driver is not filesystem" when `TASKDESK_STORAGE_DRIVER` is `s3`, so no backup is produced. Do not run `scripts/backup-maintenance.sh` on an S3 install: it stops services and writes a maintenance record before `backup.sh` refuses, then tries to release the barrier. If it exits non-zero, check that the services are running and the database is reachable before you go on. `scripts/restore.sh` needs a backup made by `scripts/backup.sh` (it stops with "missing attachments.tar"). These are safety stops, not bugs.

What a correct backup needs, from the [operations contract](https://github.com/ThomasHeinThura/ticketing/blob/main/docs/technical/operations-and-distribution.md#backup-and-restore):

- The database and the objects are copied together under a held maintenance barrier, so no row can point at an object deleted between the two copies. That means no application, job, deployment or other database client writes during the window.
- The object copy keeps history (for example a versioned backup bucket), not one overwritten copy. The target is daily, with 30 days kept, stored in another place.
- A restore goes into a staging database that is promoted only after it succeeds, then objects are restored forward-only to the same point.

Until TaskDesk ships S3 backup tooling, use S3 only where you have built and tested a procedure that meets all three points, or where losing attachments is acceptable (a test or UAT install). For a v2.0 production deployment that needs reliable backups today, keep the default volume driver, which `scripts/backup-maintenance.sh` backs up and `scripts/restore.sh` restores.

Keep `TASKDESK_ENCRYPTION_KEY`, `TASKDESK_AUTH_SECRET` and, during a key rotation, `TASKDESK_ENCRYPTION_KEY_PREVIOUS` somewhere safe in every case. A restore needs them, and they decrypt the saved draft credentials.

## Check it works

Run these on UAT as an instance administrator unless a step says otherwise. Use disposable files.

1. Settings and CORS
   - `get-bucket-cors` returns the agent and portal origins.
   - God Mode, Storage shows Driver "S3-compatible storage" and "Configuration ready".
   - "Run storage probe" shows "Storage write and read verified".
2. Draft panel (optional)
   - Test draft with the right values shows the verified result. Wait 30 seconds between tests.
   - Test draft with a wrong secret fails with a clear message, and nothing is saved.
   - A wrong verification code shows "Fresh verification was unavailable, did not match, or has expired." Nothing changes.
   - Save draft shows "Draft saved". The history lists the save.
   - Changing the bucket name makes both credential fields ask for new values.
3. Upload (agent)
   - Open a work item and attach a small text file, a PNG and a PDF.
   - Each shows in the list. In the browser network panel, the `PUT` goes to your storage host and returns 200.
4. Download (agent)
   - Select the text file. The browser downloads it with its original name and the bytes match.
   - The audit log has an `attachment.downloaded` row.
5. Preview
   - The PNG shows as a thumbnail and opens in the lightbox.
   - The PDF opens in the preview viewer. Office files download with no preview.
6. Delete
   - Delete the text file. Approve it under Account, Pending actions.
   - It leaves the list at once. The object normally leaves the bucket after the next `attachment-gc` run, at 03:30 in the server's time zone. The Jobs page shows "Next scheduled run". If the row has a "Queue run" button and you may use it, you can run it earlier.
   - If the object is still there after one night, do not call it a failure yet. Check the job's run history on the Jobs page first. Failed deletes are retried on a 1, 2, 4, 8, 16, 30 day schedule, and held organisations are skipped.
7. Portal (as a customer)
   - On the portal host, submit a request with an attachment. The upload `PUT` goes to the storage host.
   - As that customer, download the file from the request page. The address in the browser stays on the portal host. The file arrives intact.
   - A second customer from another organisation cannot open the first customer's file link.
   - After an agent makes the file internal or removes it, the old link stops working.
8. Limits
   - A file over "Largest file (bytes)" is refused.
   - A file with a type outside "Allowed file types" is refused.
9. Restart
   - Recreate the `taskdesk` container. The earlier files still download.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| God Mode shows Filesystem after you set the variables | The variables are not in the container. The shipped Compose files do not pass them. Or the container was restarted, not recreated. | Rerun the verified `scripts/deploy.sh` command with the same overlay and profile. Then check God Mode, Storage. To look at the container, use `docker compose -f compose.yml -f <overlay> exec taskdesk env \| grep -E '^(TASKDESK_STORAGE_DRIVER\|S3_(ENDPOINT\|BUCKET\|REGION\|FORCE_PATH_STYLE\|KEY_PREFIX))='`. Never print the whole environment. It holds the database URL and secrets. |
| "Configuration incomplete" | `TASKDESK_STORAGE_DRIVER=s3` but `S3_ENDPOINT` or `S3_BUCKET` is empty. | Set both. Recreate the container. |
| Container exits with "Incomplete S3 credentials" | Only one of `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` is set. | Set both, or remove both to use an IAM role. |
| Startup fails with Unknown TASKDESK_STORAGE_DRIVER | A typo. Only `filesystem` and `s3` work. | Correct the value. |
| Upload fails in the browser with a CORS error | The bucket has no CORS rule, or it lacks your origin, or `PUT` is missing. | Re-apply `cors.json`. Use exact origins, with `https` and no trailing slash. |
| Upload gets 403 and a signature message | `S3_ENDPOINT` is not the address the browser used (for example `http://seaweedfs:8333`), or the link expired, or the server clock is wrong. | Use the public endpoint. Check the clock. Try again. |
| Upload gets 403 on AWS | The key lacks `s3:PutObject`, or the region is wrong. | Fix the policy. Set `S3_REGION` to the bucket's region. |
| Upload works but "complete" fails | The role cannot read or delete the pending object, or lacks `s3:ListBucket` so a missing object looks like an access error. Completion copies the file to its final key and then removes the pending one. | Add `s3:GetObject`, `s3:DeleteObject` and `s3:ListBucket` as in the policy above. |
| Upload to SeaweedFS fails with "bucket not found" | The bucket step in `deploy.sh` printed a warning and did not finish. | Create the bucket named by `S3_BUCKET` with your S3 client, then retry. |
| Download returns 404 for old files after a switch | Existing files were never copied to the bucket. | Follow the switch steps above. Switching back to the volume is safe only if nothing new was uploaded to the bucket. |
| `deploy.sh upgrade` stops with "no verified backup newer than 24 hours" | `backup.sh` refuses S3, so no backup that the check accepts can exist. | Take the database and bucket backups yourself, then add `--i-have-a-backup`. |
| Draft test: "Storage write failed" | Wrong credentials, wrong bucket, or the endpoint is not reachable from the server. | Check each. The server needs outbound access to the endpoint. Private addresses are refused. |
| Draft test is refused as invalid | The endpoint is an IP address, uses `http`, or ends in `.local`, `.internal` or `.localhost`. | Use a public `https` name. |
| Draft test fails with the endpoint on a private IP, but the probe passes | The External draft test resolves DNS and refuses private addresses. | Use the Bundled connector for the internal service, or a public name. |
| Draft test fails but real uploads work | Your provider may not support conditional writes (`If-None-Match: *`), which only the draft test uses. | Rely on "Run storage probe" and the upload checks. |
| Draft test with Bundled SeaweedFS fails | The `seaweedfs` service is not running. | Redeploy with `--profile s3` and check `docker compose ps`. |
| "Storage probe is rate limited" or "Too many storage tests or changes right now" | One test or probe per administrator every 30 seconds, shared by Test draft and Run storage probe. Or more than five draft tests in 60 seconds. | Wait the time the message or Retry-After gives. |
| "Fresh verification was unavailable, did not match, or has expired" | The proof was wrong, old or used once already. | Enter a new code and run the action again. Each save and test needs its own. |
| Conflict, "Reload draft" | Another session saved the draft first. | Select Reload draft, check the values, and save again. |
| "No supported fresh verification method is available" | The account has no usable method. | Enrol an authenticator under Account, Security, then retry. |
| Run storage probe is unavailable | The card does not say "Configuration ready". | Fix the missing variables first. |
| Thumbnails are blank, uploads work | The browser blocked the image, often because the endpoint origin and the signed address differ. | Read the browser console. Fix `S3_ENDPOINT`. If it names CORS, add `GET` and report it. |
| `backup-maintenance.sh` stops with "storage driver is not filesystem" | The backup script only supports the volume. | Back up the bucket separately, as above. |
| `restore.sh` stops with "missing attachments.tar" | The backup was not made by `backup.sh`, which an S3 install cannot run. | TaskDesk has no S3 restore procedure. Use only a procedure you built and tested against the requirements in [Back up the bucket](#back-up-the-bucket). |
| Deleted files stay in the bucket | `attachment-gc` has not run yet, is switched off, failed and is waiting for its retry, or the organisation is under a legal hold. | It runs daily at 03:30. Check God Mode, Jobs and the run history. |
| Several unknown objects named `taskdesk-storage-probe-...` | Each storage probe or draft test leaves one. | They are small. Delete them from the bucket when you like, or add a lifecycle rule on that name. |

## Related guides

- [Install and deploy](install-and-deploy.md)
- [Administration](administration.md)
- [Troubleshooting](troubleshooting.md)
- [Portal guide](portal-guide.md)
