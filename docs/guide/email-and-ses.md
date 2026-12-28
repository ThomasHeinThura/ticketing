---
title: Email and Amazon SES
nav_order: 6
---

# Email and Amazon SES

TaskDesk sends email through one outbound provider that an instance administrator sets up in God Mode. This guide uses Amazon SES as the worked example. Any other SMTP relay works the same way with the Custom SMTP choice. Back to [Administration](administration.md).

## What TaskDesk sends

Only these messages are sent by the code today:

| Message | When it is sent |
| --- | --- |
| Staff invitation | You invite someone under Settings, Members. The mail goes out as part of the request. |
| Customer invitation | You invite someone under Settings, Customer invitations. The mail is queued and sent by a background job. |
| Password recovery | A person asks for a reset on the staff or customer sign-in page. The link lasts one hour and works once. |
| Magic link | A person signs in with Magic link. |
| Email code | A person signs in with Email code (a one-time code). |
| Notifications | Work item events for people who have email turned on: comments, mentions, assignments, status changes, due dates, overdue items, time entries and team notifications from automation rules. Each person's preferences decide what they get. |
| Digests | Comment and team notifications can be set to an hourly or daily digest instead of immediate mail. |
| Report export ready | A requester gets mail when a large report export finishes. It can be switched off per person. |
| Security notices | A person gets a notice when an administrator ends a view of their account or resets their two-factor setup. These are best effort. If the mail fails, the action itself still goes ahead, so do not rely on the notice as proof. |

Not sent: marketing mail, mail from outside TaskDesk, and any message type not in this table. Users also get an in-app inbox that works without email.

Quiet hours pause external mail for a person. Service-level breaches and approval expiries are always delivered. Direct mentions are sent immediately and never join a digest.

Each person sets their own notification mail, digest choice and quiet hours under Account, Notifications. An administrator cannot switch notification mail on for other people from God Mode.

## Where email is configured

Open God Mode on the agent host, then Notifications (the page is at `/god-mode/notifications`). The page is titled "Notification delivery" and the card is "Email provider". Only instance administrators can open it. A banner at the top says where the current settings come from:

![God Mode Notification delivery](<../assets/guide/email-god-mode-delivery.png>)

_Figure 1: God Mode → Notification delivery — (1) Email provider configuration card (Custom SMTP or Amazon SES)._

- "Using saved instance configuration." The settings below are stored in the database. This is the normal state.
- "Using initial server configuration. Saving here creates instance configuration." The server found SMTP values in its environment and no saved settings yet.
- "No email provider is configured."

Once you save here, the saved settings win. The environment values are never used again, even if the saved settings are disabled or unreadable.

### Optional: initial server configuration

For a first start with no God Mode setup, the server reads these environment variables as a fallback.

- `SMTP_HOST` and `SMTP_FROM` are both required. `SMTP_FROM` must be a bare address (`no-reply@example.com`) or standard RFC 5322 display-name form (`TaskDesk <no-reply@example.com>`). Reversed forms such as `<no-reply@example.com> TaskDesk` and literal quotes such as `"no-reply@example.com"` fail on send with `EENVELOPE` in Nodemailer 11 even when a connection-only check succeeds. On environment-only installs, trigger a real system email (such as a password reset) after upgrading to Nodemailer 11 — God Mode's "Send test email" uses the form's from address rather than raw `SMTP_FROM`, and pre-upgrade Nodemailer 10 accepts malformed values.
- `SMTP_USER` and `SMTP_PASSWORD` are used only when both are set. If you set only one, it is ignored and the connection is unauthenticated.
- `SMTP_REQUIRE_TLS` and `SMTP_IGNORE_TLS` are on only when the value is exactly `true`.
- `SMTP_SECURE` is on unless the value is `false`.
- `SMTP_PORT` is optional. When it is unset, the port is 465 if `SMTP_SECURE` is on and 587 otherwise.

Use God Mode instead. It encrypts the password in the database, tests the connection and records an audit entry.

## Before you start

- You are an instance administrator on the agent host, with two-factor ready if you enrolled it.
- The agent and portal origins are set (`TASKDESK_AGENT_URL`, `TASKDESK_PORTAL_URL`). Links in mail are built from them.
- `TASKDESK_ENCRYPTION_KEY` and `TASKDESK_AUTH_SECRET` are set and backed up. TaskDesk encrypts the saved SMTP password with `TASKDESK_ENCRYPTION_KEY`. Lose the key and the saved password cannot be read.
- You own a domain you can add DNS records to, for example `example.com`.
- You have an AWS account and permission to use Amazon SES and IAM.
- The TaskDesk server can reach the internet on port 587. TaskDesk refuses to connect to private or internal addresses, so an SMTP relay on a private network cannot be used. This rule has no override.
- Decide a sender address, for example `no-reply@example.com`.

## Set up Amazon SES

Screen names in the AWS console change over time. The steps are the same.

1. In the AWS console, pick the region you will use. Write it down. SMTP credentials are tied to one region.
2. Open Amazon SES, Identities, Create identity. Choose Domain and enter `example.com`.
3. Turn on Easy DKIM. SES shows three CNAME records. Add them to your DNS.
4. Wait until the identity shows as verified. DNS can take from minutes to a day.
5. Add an SPF record for the domain if you have none, for example a TXT record `v=spf1 include:amazonses.com ~all`. For tighter alignment, set a custom MAIL FROM domain in the identity and add the MX and TXT records SES lists.
6. Add a DMARC TXT record at `_dmarc.example.com`, for example `v=DMARC1; p=none; rua=mailto:dmarc@example.com`. Start with `p=none`, read the reports, then tighten it.
7. New SES accounts start in the sandbox. The sandbox only delivers to verified addresses and has low sending limits. In SES, open Account dashboard and request production access. For testing in the sandbox, verify your own test address as an identity too.
8. Open SES, SMTP settings, Create SMTP credentials. This creates an IAM user and shows an SMTP user name and an SMTP password once. Copy both now.

TaskDesk uses SES through its SMTP interface only. It does not take an AWS access key, a secret key or an IAM role. The SES SMTP user name and password are not your AWS access key. Do not paste an access key where the SMTP password goes.

TaskDesk does not read bounce or complaint reports. Watch bounces and complaints in the SES console. TaskDesk does not suppress addresses that bounce.

## Configure TaskDesk for SES

1. Open God Mode, Notifications.
2. Under "Send email through", choose "Amazon SES".
3. Under "AWS region", choose your region. The host `email-smtp.<region>.amazonaws.com` is filled in. Host, port 587 and STARTTLS are fixed and shown read-only.
4. Enter "SES SMTP user name" and "SES SMTP password".
5. Enter "From address". It must be a verified SES identity, either this address or its domain. Optionally enter "Reply-to address (optional)".
6. Turn on "Enable email delivery".
7. Select "Save configuration". Confirm with fresh verification. The prompt shows the methods you can use, such as your password, an authenticator code or a backup code. Saving mail settings always asks, because mail carries sign-in and invitation links.

A banner, "New Amazon SES accounts start in the sandbox", shows while SES is selected. You can dismiss it. It is a reminder and not a check of your account.

Regions available in the picker are only those where SES publishes an SMTP endpoint: us-east-1, us-east-2, us-west-1, us-west-2, ap-south-1, ap-northeast-1, ap-northeast-2, ap-northeast-3, ap-southeast-1, ap-southeast-2, ca-central-1, eu-central-1, eu-north-1, eu-west-1, eu-west-2, eu-west-3, sa-east-1, us-gov-east-1 and us-gov-west-1. If your region is missing, SES has no SMTP endpoint there. Use another region.

Changing the provider, for example from Custom SMTP to Amazon SES, does not reuse the old password. Enter a new one.

## Use another SMTP server

1. Under "Send email through", choose "Custom SMTP".
2. Fill "SMTP host", "Port", "From address", and optionally "Username (optional)" and "Password".
3. Keep "Require TLS before authentication" on and use port 587 for STARTTLS. Turn on "Use TLS from connection start" only for a server that expects implicit TLS, usually port 465.
4. Turn on "Enable email delivery", save and verify as above.

Leave the password blank on later saves to keep the saved one. Saved passwords are never shown again. "Remove the saved password" clears it.

The server certificate is checked against the host name you enter, with TLS 1.2 as the minimum. A relay with a self-signed certificate fails with "secure connection could not be verified".

The setting "Capture email in local Mailpit inbox (local Compose only)" appears only on a local test stack started with `TASKDESK_LOCAL_MAILPIT_CAPTURE`. Public deployments never show it.

## Send a test email

1. On the same page, find "Send the test email to". It starts with your own address.
2. Select "Send test email". It uses the values in the form, saved or not, and saves nothing.
3. A success reads "Test email accepted by the mail server. Check the inbox of the address above."
4. A failure reads "The test email was not sent", with a cause and the server's SMTP reply code.

The result is stored and shown under the title ("Verified", "Failed", "Never tested", or "Not tested since change") only when you tested the saved settings. Saving changed settings resets it to "Not tested since change".

Limits to know. Testing is limited to 5 per administrator per minute. When you changed the host, port, TLS settings, region or user name, you must type the password again to test. For authenticated connections the server's free text is left out of the message, and only the code and a category are shown.

## What happens with no email configured

TaskDesk keeps working. Nothing is lost, and these are the effects:

- Invitations. The invite screens say "Email is not set up, so invitations will not be emailed. Copy the invitation link and send it yourself." Use "Copy link". Staff results say "Email sent" or "Email not sent — copy the link and send it yourself". Customer results say "Email queued — you can also copy the link and send it yourself" or "No email provider is set up — copy the link and send it yourself". For customers, "queued" only means a provider exists. It does not confirm delivery.
- Copying a link needs the `member:invite` capability (and organisation reach for customers), a browser session on the agent host, and a pending, unexpired invitation. API keys and MCP keys cannot copy links. Resending a customer invitation makes the earlier link stop working.
- Invitation limits. God Mode, General, card "Invitation limits", holds "Invitation lifetime (hours)" (1 to 720) and the customer invitation limits: "Customer invitation creation window (minutes)", "Maximum customer invitations per inviter", "Maximum customer invitations per organisation" and "Customer invitation resend cooldown (seconds)". If a resend or a new invitation is refused during UAT, check these before you suspect mail.
- Password recovery. The page answers the same way whether or not mail can be sent, so the person gets nothing. Use an administrator reset path instead.
- Magic link and Email code. People cannot receive their link or code. God Mode, Authentication, Sign-in methods warns about this. Staff password sign-in is always on and cannot be turned off, so staff are never locked out.
- Notifications and digests. People still see the in-app inbox. No mail is sent.

If the server sets `DISABLE_EMAIL_OTP_SIGN_IN=true`, Email code stays off on both portals whatever you set in the screen.

### Customer invitation delivery

The customer invitation job runs once a minute. It sends at most five queued invitations per run, with three attempts each. The queued message is kept encrypted for at most 15 minutes and then erased. An invitation that was not delivered in that time is never sent. Use "Copy link" or resend it. If TaskDesk crashes after the mail server accepted a message, the customer can get the invitation twice. The link still works only once.

## Rate limits on sign-in mail

These apply per recipient address, whoever asks, and are counted in the database so they hold across replicas:

| Mail | Limit |
| --- | --- |
| Password recovery | 3 per hour per address, and 5 per hour per source address |
| Magic link | 3 per hour per address |
| Email code | 3 per hour per address |

Each of the three has its own count. Over the limit, TaskDesk skips the mail and still returns the normal success answer, so the page does not reveal whether an account exists. A person who hits the limit simply gets no new mail until the hour passes. Separately, all `/api/auth/*` paths share a general limit of 100 requests per 10 seconds per source IP address. Reading your own session (`get-session`) is exempt.

## Check it works

1. God Mode, Notifications shows "Using saved instance configuration." and a "Verified" status after the test.
2. Send a test email to an address in your own mailbox. In the SES sandbox the address must be a verified identity.
3. In the received message, open the headers and confirm DKIM and SPF pass. Confirm the From address is yours.
4. Invite a test staff member under Settings, Members. The result card reads "Email sent". The invitee receives the mail and the link opens the agent host.
5. On the staff sign-in page, use "Forgot password?" for a test account. The mail arrives with a link on the right host. The link works once.
6. Open the SES console, Account dashboard. The send count rose and the bounce and complaint rates are near zero.
7. If the first test fails with a 535 reply, the credentials were made in a different region from the one you picked. Create new SMTP credentials in the chosen region.

## UAT test checklist for mail

- [ ] On a clean instance with SMTP values in the environment, the banner reads "Using initial server configuration. Saving here creates instance configuration." After you save, it reads "Using saved instance configuration."
- [ ] Choose "Amazon SES", pick a region and see the host fill in read-only.
- [ ] Save asks for fresh verification, and a wrong password is refused with nothing changed.
- [ ] "Send test email" to a verified address succeeds and the status line shows "Verified".
- [ ] Change the region, do not save. The status line does not claim "Verified" for the new values.
- [ ] A wrong SMTP password gives the SES authentication message.
- [ ] A From address that is not verified gives the SES message about verified identities.
- [ ] Staff invitation: "Email sent", mail received, link accepted, and "Copy link" also works.
- [ ] Customer invitation: "Email queued", mail received within a few minutes, accepted on the portal host.
- [ ] Password recovery on both the staff and the portal sign-in page, link used once, second use refused.
- [ ] Magic link and Email code arrive when enabled. A fourth request in one hour sends nothing and shows no error.
- [ ] Mention a user in a comment. Immediate mail arrives. A comment set to digest arrives later in the digest.
- [ ] Turn off "Enable email delivery", save, and confirm the invite screens show the no-email notice and "Copy link" still works.
- [ ] Turn delivery back on and confirm a fresh test succeeds.

## Troubleshooting

Amazon SES messages (provider set to "Amazon SES"):

| Symptom | Cause | Fix |
| --- | --- | --- |
| "Amazon SES rejected the SMTP credentials (535). Use the SES SMTP user name and password from the SES console, not your AWS access key." | You used an AWS access key, or the SMTP credentials belong to another region | Create SMTP credentials in SES, SMTP settings, in the same region you chose, and paste them again |
| "Amazon SES refused the message (554)..." | From address is not a verified identity, or the account is in the sandbox and the recipient is unverified | Verify the domain or address in SES. Verify the recipient, or request production access |
| "Amazon SES requires a STARTTLS connection (530)..." | "Require TLS before authentication" was switched off | Keep it on and use port 587 |
| "Amazon SES is throttling this account (454)..." | SES sending rate reached | Wait and retry. Check SES quotas |

Custom SMTP messages, and messages for both providers:

| Symptom | Cause | Fix |
| --- | --- | --- |
| "Wrong SMTP credentials: the server rejected the user name or password." | Wrong user name or password | Enter them again |
| "The server did not accept the sender or the recipient." | From address or recipient refused by the relay | Check the From address is allowed on that relay |
| "The server requires a STARTTLS connection. Keep “Require TLS before authentication” on and use port 587." | Require TLS switched off, or wrong port | Keep "Require TLS before authentication" on and use port 587 |
| "The host could not be reached. Check the host, the port and network access." | Wrong host, port blocked, or the host resolves to a private address. A private address is refused with no override and shows this same message | Check the host and that outbound 587 is open. TaskDesk cannot use private addresses |
| "The secure connection could not be verified. Check the certificate and the TLS settings." | Certificate or TLS setting does not match the host, or the certificate is self-signed | Use the server's real DNS name and a valid certificate |
| "The server did not answer in time." | The server is slow or blocked | Check the network path and retry |
| "Enter the SMTP password again to test changed connection settings" | You changed the destination without a new password | Type the password, or save cleared credentials first |
| "Too many connection tests. Wait before trying again." | More than 5 tests in a minute | Wait a minute |
| "The configuration changed. Reload this page before saving again." | Another administrator saved first | Reload, review, save again |

The short status labels you may see in the status line are: "wrong SMTP credentials", "sender or recipient not accepted", "throttled", "temporary server problem", "message refused", "server unreachable", "secure connection could not be verified", "timed out" and "send failed".

Other problems:

| Symptom | Cause | Fix |
| --- | --- | --- |
| The test works but invited people get nothing | Recipient not verified in the SES sandbox, or mail in spam | Request production access, check DKIM, SPF and DMARC, check spam folders |
| Invites say "No email provider is set up" | Delivery disabled or never saved | Turn on "Enable email delivery" and save |
| A resend is refused, or new customer invitations are refused | The resend cooldown or the per-inviter or per-organisation limit was reached | Wait, or review God Mode, General, "Invitation limits" |
| Staff cannot see an Email code form | Email code is off for Staff, or `DISABLE_EMAIL_OTP_SIGN_IN` is set | Turn it on under God Mode, Authentication, Sign-in methods, or unset the variable |
| Magic link or code never arrives for one person | 3 per hour per address was reached | Wait for the hour to pass |
| Mail stopped after a restore | The encryption key differs from the one that saved the password | Restore the original `TASKDESK_ENCRYPTION_KEY`, or enter the password again and save |
| Customer invitation not received | The job runs once a minute with three attempts, and the queued message is erased after 15 minutes | Use "Copy link", or resend the invitation |

Related guides: [Administration](administration.md), [Install and deploy](install-and-deploy.md), [Troubleshooting](troubleshooting.md).
