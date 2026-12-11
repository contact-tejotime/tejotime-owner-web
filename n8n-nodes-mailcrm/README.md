# n8n node for TejoTime MailCRM

This is an n8n node for MailCRM, the cold-email module in the TejoTime admin panel. It works with campaigns, leads, mailboxes, the Inbox, schedules, analytics, notifications, webhooks and settings. It talks to the backend's API-key routes at `/api/v1/mailcrm-api`.

It does everything the Quickly n8n node does, in MailCRM's own words, plus 23 operations of its own. The few Quickly operations that make no sense here are left out, and [What is left out](#what-is-left-out) gives the reason for each.

The package is private, so `npm publish` refuses it. You install it from a tarball.

## Install

1. Build and pack:

   ```sh
   npm ci
   npm run build
   npm pack            # → n8n-nodes-tejotime-mailcrm-1.0.0.tgz
   ```

2. On the n8n host, install the tarball into n8n's custom-nodes folder, then restart n8n. The folder is `~/.n8n/custom`, or `/home/node/.n8n/custom` in the official Docker image; create it if it isn't there.

   ```sh
   cd ~/.n8n/custom
   npm install /path/to/n8n-nodes-tejotime-mailcrm-1.0.0.tgz
   ```

   Instead of the default folder, you can point `N8N_CUSTOM_EXTENSIONS` at a folder that holds the package.

The node is called **TejoTime MailCRM**. It can also be used as an AI agent tool (`usableAsTool`).

## Credential

Create a **TejoTime MailCRM API** credential:

| Field | What to enter |
|---|---|
| API Address | The TejoTime API's address, e.g. `https://api.example.com`. `/api/v1/mailcrm-api` is added for you. The full address, with or without a trailing slash, works too. |
| API Key | A key from the admin panel: **MailCRM → Settings → Integrating → API keys**. It is shown once, when you create it. |

The credential test calls `GET /me`, which works with any key.

A key acts as the owner who created it, but only within the scopes it was given. Each scope is an area plus read or write. Reads need `:read`. Every operation that sends a POST, PATCH, PUT or DELETE needs `:write`, including the ones that only check or preview something: Preview Email, Validate Queue, Diagnose, and the Test operations.

| Resource | Scope area |
|---|---|
| Account | any key |
| Campaign, Sequence Step, Step Variant, Campaign Lead | `campaigns` |
| Lead | `leads` |
| Mailbox, Email Account | `mailboxes` |
| Inbox | `unibox` |
| Schedule, Status → Get App Status | `schedule` |
| Status → Get System Health | `health` (read only) |
| Analytics | `analytics` (read only) |
| Notification | `notifications` |
| Settings, Webhook | `settings` |

A refused request fails with MailCRM's reason and status code, for example a 403 that names the missing scope. No key can manage API keys.

## Operations

| Resource | Operations |
|---|---|
| Account | Get API Key |
| Analytics | Get Campaigns, Get Daily, Get Lead Totals, Get Summary |
| Campaign | Create, Delete, Duplicate, Get, Get Many, Get Queue, Get Queue Summary, Get Sent, Get Step Analytics, Has Leads, Preview Email, Recalculate Queue, Reconcile Personalized Steps, Reorder, Send Test Email, Update |
| Campaign Lead | Add, Bulk Remove, Detect Providers, Export CSV, Get Import Status, Get Many, Get Verification Status, Import CSV, Remove, Start Background Import, Update Enrollment, Verify Emails, Write Custom Email |
| Email Account | Diagnose, Get, Get Many |
| Inbox | Get Many Conversations, Get Sync Status, Get Thread, Get Unread Count, Load Older Mail, Mark Thread Read, Send Email, Sync |
| Lead | Bulk Delete, Bulk Recover, Bulk Set Enrollment Status, Delete, Export CSV, Get, Get History, Get Many, Get Replies, Mark Replied, Recover, Update |
| Mailbox | Delete, Get, Get Many, Get Usage, Pause, Send Test Email, Test Connection, Unpause, Update |
| Notification | Delete, Get Many, Get Settings, Get Unread Count, Mark All Read, Mark Read, Update Settings |
| Schedule | Get Scheduled, Get Scheduled Email, Get Sent, Get Sent Email, Get Stats, Recalculate All, Record Click, Record Open, Validate Queue |
| Sequence Step | Create, Delete, Get Many, Update, Use Fallback for Remaining |
| Settings | Add Known IP, Delete Known IP, Get AI Feature, Get AI Settings, Get Email Verification, Get Inbox Settings, Get Known IPs, Get MCP Setup, Get Pre-Send Hook, Get Scheduling Strategy, Get Server Info, Get Test Mode, Get Time Offset, Known IP Heartbeat, Set Scheduling Strategy, Set Test Mode, Set Time Offset, Test AI Feature, Test Email Verification, Update AI Feature, Update Email Verification, Update Inbox Settings, Update Pre-Send Hook |
| Status | Get App Status, Get System Health |
| Step Variant | Create, Delete, Get Many, Update |
| Webhook | Create, Delete, Get Event Types, Get Many, Simulate Event, Test, Update |

### How it behaves

- **Output items.** A list comes out as one item per row, and an empty list as no items. A request that answers with no body comes out as `{ "success": true }`. Exports come out as a binary file in the field named by **Put Output File in Field** (default `data`); the item's JSON gives the file name, type and size.
- **Paging.** Every list that pages has **Return All** and **Limit**, and the node fetches the pages for you.
- **Pickers.** Campaigns, steps, variants, leads, mailboxes, threads, sent emails, webhooks, known IPs and notifications can be picked from a searchable list, or given **By ID**. Lists that depend on another field, such as steps within a campaign, follow that field.
- **CSV import.** Import CSV and Start Background Import read the file from a binary field (default `data`). Use Start Background Import for large files, then poll Get Import Status until `status` is `completed` or `failed`.
- **Pasted lead lists.** Add, with Input set to List (JSON), also accepts Quickly's field names `custom_data` and `verification_status`.
- **Errors.** A failed request shows MailCRM's own message and code, for example `Campaign not found (NOT_FOUND)` with HTTP code 404, instead of n8n's generic text. A missing ID or invalid JSON stops the node before any request is sent. With **Continue On Fail**, the item's output becomes `{ "error": "<message>" }` and the run goes on.
- **Development-only operations.** Record Open and Record Click work only on a server running in development mode.

## What is left out

| Quickly operation | Why |
|---|---|
| Inbox → Create | Mailboxes come from `MAILCRM_MAILBOXES` in the backend's env file, not from the API. |
| Email Account → Gmail Status, Gmail Disconnect, Gmail Permissions, Office 365 Status, Office 365 Disconnect | MailCRM sends only through Zoho Mail, with app passwords from the env file. There is no Gmail or Office 365 OAuth to check, grant or disconnect. |
| Settings → Get AI Providers, Get AI Models | The AI provider, model and key come from the backend's env file (`AUTOFILL_API_KEY`, `AUTOFILL_MODEL`: Groq). There is nothing to pick. **Update AI Feature** only switches a feature on or off, and switching on tests the connection first. |
| Settings → Verify Tracking Domain | Every tracking link uses the API's own address. The owner removed the Beacon relay and the DNS setup (a tracking hostname per mailbox) on 2026-12-11. |
| Settings → Test Custom Verification | Email verification uses Mailtester Ninja, with the key from the backend's env file (`MAILCRM_MAILTESTER_API_KEY`). The owner removed the custom verification API on 2026-12-11. **Update Email Verification** only switches it on or off, and switching on tests the key first. |

Quickly's Gmail and Office 365 **List Accounts** both become **Email Account → Get Many**, which shows each mailbox's SMTP and IMAP settings. It never shows the passwords.

Quickly's login with a username and password is not offered either. The node uses API keys only.

## Fixes compared with Quickly's node

- **Event dropdowns.** In Quickly's node, the webhook and notification event dropdowns were always empty, because it read the event list in the wrong shape. Here they list every event.
- **Search.** Pickers search on the server. Quickly's node fetched everything and filtered it inside n8n, so long lists showed only their first rows.
- **Threads.** An Inbox thread is picked by its own ID. (Inbox is Quickly's Unibox: the resource's value and its scope area stay `unibox`, so saved workflows and keys keep working.) There is no "inbox||thread" composite to get wrong, and Send Email finds In-Reply-To for you when you give a thread.
- **Errors.** Errors carry MailCRM's message and status code (see [How it behaves](#how-it-behaves)).
- **Step numbers.** Steps are numbered from 1, as in the panel.

## Tests

```sh
npm test            # build, then the static checks
npm run test:live   # build, then every resource against a running MailCRM
```

**Static checks** (`test/static.mjs`) run without a server. They check that:

- every field can be shown;
- every picker and dropdown method exists;
- every `{placeholder}` in a path has a field;
- every dependency points at a real field;
- the parity table covers Quickly's node. That node has 14 resources and 111 operations: 101 are mapped here, and 10 are left out with a reason.

**Live test** (`test/live.mjs`). Run it **only against a test MailCRM**. It creates and deletes campaigns, leads, a webhook and a known IP, writes some settings back unchanged, switches test mode on and back, and marks notifications read. It runs the node's own code through a stand-in for n8n's execution context (`test/harness.mjs`), with real HTTP requests.

| Variable | Meaning |
|---|---|
| `MAILCRM_TEST_URL` | The API's address, e.g. `http://localhost:8081` |
| `MAILCRM_TEST_KEY` | A key with every scope |
| `MAILCRM_TEST_READ_KEY` | Optional. A key with read scopes only, for the scope check |
| `MAILCRM_TEST_SENDS=1` | Optional. Set it when a mail sink stands in for the mailboxes' SMTP, so test emails must go through |
| `MAILCRM_TEST_MAILBOX` | Optional. The mailbox to use; by default, the first one |

The test starts a small local server on 127.0.0.1 to receive the webhook. The API must therefore allow loopback targets, which it does in development mode.

Its Inbox → Send Email step always reaches the mailbox's SMTP server: test mode simulates campaign sends only, never an Inbox reply. Run it with a mail server or a sink there, or that one step fails.

```sh
MAILCRM_TEST_URL=http://localhost:8081 MAILCRM_TEST_KEY=mc_... npm run test:live
```

In PowerShell, set the variables first: `$env:MAILCRM_TEST_URL = "http://localhost:8081"`, and so on.
