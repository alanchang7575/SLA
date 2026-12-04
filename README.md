# RFQ SLA Monitor

Tracks customer RFQs against SLA targets, shows each coordinator a queue ordered by time remaining before breach, and keeps an audit trail of every change.

Needs Node.js 24 or later. No packages to install.

## Run

Try it with fictional sample data:

```powershell
npm run demo
```

Sample deadlines are set when the demo database is first created, so they age. For a fresh set, stop the app and delete the `data/demo.db*` files.

Run it for real (starts empty, stored in `data/sla.db`):

```powershell
npm start
```

Open http://localhost:3000. Sign-in names and the starting password are in `config.json`.

## Before real use

1. In `config.json`, replace the sample users with your staff and set your own `initialPassword` **before the first `npm start`**. Users are created once; each person should then change their password in the app.
2. To remove or rename an existing user, edit the `users` table; editing `config.json` only adds new users.
3. Back up the `data` folder.
4. The app listens on this PC only. `HOST=0.0.0.0` shares it on the network, but traffic is plain HTTP, so put it behind an HTTPS reverse proxy first.

## Use it on your phone (private access with Tailscale)

The app stays on your PC and is reached over your own Tailscale network. It is not published to the internet.

1. Install Tailscale on the PC (`winget install --id Tailscale.Tailscale -e`) and sign in.
2. Install the Tailscale app on the phone and sign in to the same account.
3. Start the app on the PC: `node server.js`.
4. In a new terminal: `tailscale serve --bg 3000`. Follow the link if it asks you to enable HTTPS.
5. Open the `https://...ts.net` address it prints on the phone, with Tailscale switched on.

The PC must stay awake with the app running. To stop sharing: `tailscale serve reset`. Do not use `tailscale funnel`, which makes the app public.

**Direct connection (if you cannot use Serve):** skip step 4, start the app bound to the PC's Tailscale address (`tailscale ip -4`), and open `http://<that address>:3000` on the phone. Tailscale encrypts the traffic between your devices.

```powershell
$env:HOST = '<tailscale address>'; node server.js
```

## Public HTML demo

```powershell
node build-html.js
```

This writes `docs/index.html`, a single file that runs entirely in the visitor's browser with fictional data. It has no sign-in, no shared data and no connection to your PC or database. To publish it with GitHub Pages, push the repo, then in **Settings → Pages** choose **Deploy from a branch**, `main`, `/docs`. Rebuild after changing the app.

## SLA rules

| Priority | Target |
|---|---|
| P1 Critical | 4 hours |
| P2 High | 24 hours |
| P3 Normal | 48 hours |
| P4 Low | 72 hours (3 days) |

- The clock runs 24/7 from the time the RFQ was received until it is marked **Resolved** (quotation sent).
- **At risk**: 25% or less of the target time remains. **Breached**: past the deadline.
- Targets and the at-risk threshold are in `config.json`. Changes apply to new tickets and later priority changes; existing deadlines are kept.
- Status flow: Open → In Progress → Resolved → Closed. A Resolved ticket can be reopened with a reason; the original deadline still applies.
- Only the assigned coordinator or a manager can change status. Only a manager can reassign or change priority.
- The audit log is append-only: the database refuses edits and deletions through normal queries. Someone with direct access to the database file could still tamper with it, so restrict access to the server.

## Zendesk / Dynamics 365 intake

The app accepts tickets at `POST /api/intake` with header `X-API-Key` (value in `data/intake-key.txt`, or the `SLA_INTAKE_KEY` environment variable).

```json
{
  "source": "zendesk",
  "externalId": "12345",
  "subject": "Radar annual service quotation",
  "customer": "Customer name",
  "vessel": "Vessel name",
  "priority": "urgent",
  "receivedAt": "2026-12-03T01:15:00Z",
  "assigneeUsername": "coord1",
  "description": "Optional details"
}
```

- `source`: `zendesk` or `d365`. `externalId`, `subject` and `customer` are required.
- `priority`: P1–P4, or urgent / high / normal / low. Defaults to P3.
- Without `assigneeUsername` the ticket goes to the coordinator with the fewest unresolved tickets.
- Sending the same `source` + `externalId` again does not create a duplicate. It also does not update the existing ticket.

Connecting it needs a Zendesk webhook/trigger, or a Power Automate flow for Dynamics 365, and a network address those services can reach. Status changes are not synced back.

## Test

```powershell
npm test
```
