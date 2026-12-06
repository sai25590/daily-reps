# Daily Reps

Workout routines delivered over WhatsApp. Sends notifications through the official **Meta WhatsApp Cloud API** and runs on **Azure Container Apps**.

```
caller ──POST /api/notifications──► api ──► Service Bus "outbound" ──► worker ──► Graph API /messages
Meta   ──POST /webhooks/whatsapp ──► api ──► Service Bus "inbound"  ──► worker ──► Cosmos DB (status, opt-outs)
```

- **api** checks the webhook signature, validates requests, puts them on a queue and returns immediately. It never calls Meta itself.
- **worker** sends messages, retrying with backoff on throttling and 5xx errors. Permanent failures go to the dead-letter queue. It records delivery statuses (sent → delivered → read / failed) and handles `STOP`/`START` opt-outs.
- Both run from one image, chosen by `ROLE=api|worker`. Locally, `ROLE=all` with in-memory queue and store needs no Azure resources.

For an animated walkthrough of the architecture (sending, statuses, STOP, retries, dead-letter, duplicates), open [docs/architecture.html](docs/architecture.html) in a browser.

## 1. Meta setup (one time)

Everything below is in your app's dashboard at [developers.facebook.com](https://developers.facebook.com) → **My Apps** → **daily-reps**. That is not the WhatsApp phone app and not WhatsApp Manager. The WhatsApp pages are under **Use cases** → WhatsApp → **Customize**.

1. **Create the app:** **Create app** → type **Business** → add the **WhatsApp** product. This creates a Meta Business portfolio and a WhatsApp Business Account (WABA).
2. **API Setup** (under the WhatsApp use case): note the **Phone number ID**. It is the long numeric ID under the test number, not the phone number itself. Add your own phone as a test recipient; the free test number can message up to 5 verified recipients. You can also generate a temporary access token here.
3. **App settings → Basic → App secret → Show:** copy it. It is used to check webhook signatures. Leave **App settings → Advanced → Require app secret** **off**: this app doesn't send `appsecret_proof`, so turning it on breaks sending.
4. **Permanent token:** the token on the API Setup page expires after about 24 hours, so use it only for quick tests. For a token that doesn't expire, create a system user in **Meta Business settings** ([business.facebook.com/settings](https://business.facebook.com/settings), not the developer dashboard):
   1. **Users → System users → Add**. Name it, for example, `daily-reps-sender`, with role **Admin**.
   2. **Assign assets:** under **Apps**, pick `daily-reps` with **Full control**; under **WhatsApp accounts**, pick your WABA with **Full control**.
   3. **Generate new token:** app `daily-reps`, expiration **Never**, permissions `whatsapp_business_messaging` and `whatsapp_business_management`. Copy it right away, because Meta shows it only once.
   4. Put it in `.env` as `WHATSAPP_ACCESS_TOKEN`. Restart `npm run dev` and send a test message to confirm it works.
5. **Templates:** `hello_world` (en_US) exists by default. Create your own under WhatsApp Manager → Message templates, using the **Utility** category for transactional notifications. Outside the 24-hour customer-service window, you can message a user **only with approved templates**.

The **Client token** under App settings → Advanced is not used by this project.

**While the app is unpublished**, Meta only delivers the test webhooks you trigger from the dashboard. Real replies (`STOP`/`START`) and delivery statuses (sent → delivered → read) only start arriving after you **publish** the app, which needs a privacy policy URL, an app icon and a category. Sending works either way.

**Going live later:** add a real number that is not registered on the WhatsApp phone app, complete **Business verification**, and get the display name approved. Meta's brand rules don't allow "WhatsApp" in the display name.

## 2. Run locally

### 2.1 Create `.env`

```bash
cp .env.example .env
npm install
```

`.env` is git-ignored. Don't commit it, and don't paste its values into chats or tickets.

| Key | Where it comes from | What it's for |
|---|---|---|
| `WHATSAPP_PHONE_NUMBER_ID` | Meta → API Setup | Which WhatsApp number sends the messages |
| `WHATSAPP_ACCESS_TOKEN` | Meta → API Setup (temporary) or a system user (permanent) | **Meta** authenticates *this server* with it on every send |
| `WHATSAPP_APP_SECRET` | Meta → App settings → Basic | The server checks that incoming webhooks really come from Meta |
| `WHATSAPP_VERIFY_TOKEN` | **You make it up** (random string) | Meta sends it once, when you register the webhook URL, to prove the URL is yours. Paste the same value into Meta's **Verify token** field |
| `API_KEY` | **You make it up** (random, 16+ chars) | Protects *your own* `/api/notifications` endpoint. The server compares the `x-api-key` header with this value. Meta never sees it |

Generate the two made-up values with:

```bash
openssl rand -hex 16   # WHATSAPP_VERIFY_TOKEN
openssl rand -hex 24   # API_KEY
```

There are two separate checks:

```
you (curl) ──x-api-key: API_KEY──► Daily Reps server ──WHATSAPP_ACCESS_TOKEN──► Meta
           check 1: the server compares             check 2: Meta authenticates
           the header with API_KEY in .env          the server's token
```

### 2.2 Start the server and send a test message

You don't need webhooks for this.

```bash
npm run dev              # http://localhost:8080, restarts on code changes (restart it after editing .env)
```

In a second terminal, from the project folder, send a request. Both versions read `API_KEY` from `.env`, so you don't paste it by hand.

`API_KEY` appears in both places because there are two sides. The **server** reads it from `.env` to know which key to expect. The **caller** (curl here; later whatever triggers workouts) sends it in the `x-api-key` header. They must match.

**PowerShell** (the default VS Code terminal on Windows):

```powershell
$apiKey = (Select-String -Path .env -Pattern '^API_KEY=(.*)').Matches[0].Groups[1].Value
Invoke-RestMethod -Method Post -Uri http://localhost:8080/api/notifications `
  -Headers @{ 'x-api-key' = $apiKey; 'Idempotency-Key' = 'test-1' } `
  -ContentType 'application/json' `
  -Body '{"to":"1234567890","template":{"name":"hello_world","language":"en_US"}}'
# → requestId : test-1
```

**Git Bash / macOS / Linux:**

```bash
API_KEY=$(grep '^API_KEY=' .env | cut -d= -f2-)
curl -X POST http://localhost:8080/api/notifications \
  -H "x-api-key: $API_KEY" -H "content-type: application/json" \
  -H "Idempotency-Key: test-1" \
  -d '{"to":"15551234567","template":{"name":"hello_world","language":"en_US"}}'
# → 202 {"requestId":"test-1"}
```

Don't paste the bash version into PowerShell. The `\` line breaks, `$API_KEY` and the quoting all work differently there; PowerShell continues a line with a backtick.

- `to` is the number with country code, digits only (a leading `+` is also accepted). It must be one of your verified test recipients.
- Reusing an `Idempotency-Key` doesn't send twice. Use a new key for each real send.
- `template.bodyParams: ["Sai", "42"]` fills `{{1}}`, `{{2}}`. Pass `template.components` (Graph API format) for headers and buttons.
- `401` means the `x-api-key` doesn't match `API_KEY`. The server log in the first terminal shows the result of the send to Meta.

### 2.3 Receive webhooks (replies, delivery statuses)

1. Expose port 8080 with a tunnel:
   ```bash
   winget install Microsoft.devtunnel     # once
   devtunnel user login                   # once
   devtunnel host -p 8080 --allow-anonymous
   ```
   It prints a URL like `https://abc123-8080.usw2.devtunnels.ms`. `ngrok http 8080` works too.
2. Keep `npm run dev` running. In Meta → WhatsApp use case → **Configuration** (or Basic setup → **Configure Webhooks**), enter:
   - **Callback URL:** `https://<tunnel>/webhooks/whatsapp`
   - **Verify token:** your `WHATSAPP_VERIFY_TOKEN`
3. Click **Verify and save**. Meta calls your URL immediately, so the server and tunnel must be running.
4. Under **Webhook fields**, subscribe to **messages**.

The tunnel URL changes each time unless you create a persistent tunnel (`devtunnel create`). If it changes, update the Callback URL in Meta.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `No connection could be made because the target machine actively refused it` | The server isn't running. Start `npm run dev` in one terminal and send requests from a second one. |
| `401` from `/api/notifications` | The `x-api-key` header doesn't match `API_KEY` in `.env`. Restart `npm run dev` after editing `.env`. |
| `202`, but the log shows `duplicate messageId; not delivered again` | You reused an `Idempotency-Key`. Use a new one (`test-2`, `test-3`, …). |
| `(#131030) Recipient phone number not in allowed list` | The test number can only message verified recipients. Meta → API Setup → **To** → **Manage phone number list** → add and verify the number. Make sure `to` includes the country code. |
| `message dead-lettered` | Meta rejected the send permanently, so it isn't retried. The `err` field in the same log line gives the reason. |

### 2.4 Tests

```bash
npm test          # unit + route tests
npm run typecheck
```

## 3. Deploy to Azure

Before you start:
- Use the **permanent** token (section 1, step 4). A 24-hour token stops working shortly after you deploy.
- Make sure local sending works (section 2.2). Deploy uses the same values as `.env`.

Costs roughly **$20–40/month**, mostly Service Bus Standard, the api replica that is always running, and the container registry. Docker is not needed locally, because the image is built in Azure (ACR remote build).

### 3.1 Tools and sign-in (once)

```powershell
winget install microsoft.azd          # Azure Developer CLI; open a new terminal afterwards
az login                              # Azure CLI (already installed)
az account show                       # check it's the right tenant/subscription
azd config set auth.useAzCliAuth true # azd reuses the az login instead of its own
```

### 3.2 Create the azd environment (once)

```powershell
azd env new daily-reps-dev --subscription <subscription-id> --location eastus2
azd env set AZURE_TENANT_ID <tenant-id>
```

Copy the secrets from `.env` into the azd environment without typing them out:

```powershell
foreach ($k in 'WHATSAPP_PHONE_NUMBER_ID','WHATSAPP_ACCESS_TOKEN','WHATSAPP_APP_SECRET','WHATSAPP_VERIFY_TOKEN','API_KEY') {
  $v = (Select-String -Path .env -Pattern "^$k=(.*)").Matches[0].Groups[1].Value
  azd env set $k $v | Out-Null
  "$k set (length $($v.Length))"
}
```

azd stores them in `.azure/daily-reps-dev/.env` (git-ignored). Provisioning copies them into Key Vault.

### 3.3 Preview, then deploy

```powershell
azd provision --preview   # lists what would be created; changes nothing
azd up                    # provision + build + deploy, about 10–15 minutes
```

`azd up` provisions everything in `infra/` (Bicep), builds the image in ACR and deploys both container apps. At the end it prints `WEBHOOK_URL` and `API_URL`. Run `azd env get-values` to see them again.

To redeploy after a code change, run `azd deploy`. After a change in `infra/`, run `azd provision`.

### 3.4 Point Meta at Azure

1. Meta → WhatsApp use case → **Configure Webhooks**: set the **Callback URL** to `WEBHOOK_URL`, keep the same **Verify token**, then **Verify and save**. Your `messages` subscription stays as it is.
2. Send a test message to the Azure API. It's the same request as in 2.2, but against `API_URL`:
   ```powershell
   $apiUrl = (azd env get-value API_URL)
   Invoke-RestMethod -Method Post -Uri "$apiUrl/api/notifications" `
     -Headers @{ 'x-api-key' = $apiKey; 'Idempotency-Key' = 'azure-1' } `
     -ContentType 'application/json' `
     -Body '{"to":"15551234567","template":{"name":"hello_world","language":"en_US"}}'
   ```
3. To check that webhooks arrive, click **Test** on `messages` in Meta, then look at the logs: `az containerapp logs show -n <ca-api-name> -g rg-daily-reps-dev --follow`.

### 3.5 Where to see the logs

There are two apps: **api** (`ca-api-*`) receives requests and webhooks; **worker** (`ca-worker-*`) does the sending and processing. A message's journey shows up in both:

| Log line | App | Meaning |
|---|---|---|
| `notification queued` | api | Your `/api/notifications` request was accepted |
| `notification sent` | worker | Meta accepted the message |
| `message dead-lettered` | worker | Meta rejected it permanently; `err` says why |
| `webhook events enqueued` | api | A webhook from Meta arrived and passed the signature check |
| `inbound message received` / status lines | worker | The webhook was processed |

**Terminal (live):**
```powershell
az containerapp logs show -n <ca-api-name> -g rg-daily-reps-dev --follow --format text
az containerapp logs show -n <ca-worker-name> -g rg-daily-reps-dev --follow --format text
```
Use `--tail 50` instead of `--follow` for the last 50 lines. `az containerapp list -g rg-daily-reps-dev -o table` lists the app names.

**Azure Portal (live):** [portal.azure.com](https://portal.azure.com) → resource group `rg-daily-reps-dev` → open `ca-api-…` or `ca-worker-…` → **Monitoring → Log stream**.

**Azure Portal (history and search):** in the same app, go to **Monitoring → Logs**, close the query picker, and run:
```kusto
ContainerAppConsoleLogs_CL
| where TimeGenerated > ago(1h)
| project TimeGenerated, ContainerAppName_s, Log_s
| order by TimeGenerated desc
```
Logs reach this table after a delay of about 2–5 minutes. **Application Insights** (`appi-…`) → **Transaction search** or **Failures** shows requests and errors as traces.

Phone numbers are masked in the logs (`1949*****13`), and secret headers and the webhook verify token are redacted.

Meta has only **one** callback URL per app. While it points at Azure, your local tunnel gets no webhooks. To test locally again, set it back to the tunnel URL.

What gets created (resource group `rg-<env>`):

| Resource | Purpose |
|---|---|
| Container Apps env + `ca-api-*`, `ca-worker-*` | api (public HTTPS, min 1 replica), worker (no ingress, scales on queue depth) |
| User-assigned managed identity | Used by both apps for ACR, Key Vault, Service Bus and Cosmos. No connection strings or keys anywhere |
| Key Vault | WhatsApp token, app secret, verify token, API key (referenced by the apps, not copied into them) |
| Service Bus (Standard) | `outbound` / `inbound` queues with duplicate detection, 10 delivery attempts, then dead-letter |
| Cosmos DB (serverless) | `messages` (status per wamid), `contacts` (opt-out, last inbound time) |
| Log Analytics + Application Insights | Logs, traces, request metrics |
| Container Registry | Images |

**Rotating a secret** (for example a new access token, or a new verify token):
1. Put the new value in `.env` and run `azd env set <KEY> <value>`. The `foreach` loop in 3.2 does this for all keys.
2. Run `azd provision` to write it to Key Vault. (`azd deploy` alone doesn't touch secrets.)
3. The apps cache Key Vault values for up to about 30 minutes. To use the new value right away, restart both apps:
   ```powershell
   foreach ($app in az containerapp list -g rg-daily-reps-dev --query "[].name" -o tsv) {
     $rev = az containerapp show -n $app -g rg-daily-reps-dev --query properties.latestRevisionName -o tsv
     az containerapp revision restart -n $app -g rg-daily-reps-dev --revision $rev
   }
   ```
4. **Verify token only:** also paste the new value into Meta → Configure Webhooks → **Verify token** and click **Verify and save**. Meta only uses it for that handshake, so the existing subscription keeps working in the meantime.

Your own `az login` account can't read Key Vault secrets, by design. Only the apps' managed identity can.

**Local dev against Azure resources:** set `QUEUE_DRIVER=servicebus`, `STORE_DRIVER=cosmos` and the endpoints from `azd env get-values` in `.env`. Your `az login` identity was given access during provisioning. Run the api and worker separately with `ROLE=api` and `ROLE=worker`.

## 4. CI/CD (GitHub Actions)

For an animated walkthrough of the pipeline (push to main, pull requests, failing tests, OIDC sign-in, provisioning, rollback), open [docs/cicd.html](docs/cicd.html) in a browser.

`.github/workflows/ci.yml` runs typecheck, tests and build on every push and PR. On a push to `main`, once the secrets and variables below are set, it also runs `azd deploy` (code only) in the GitHub environment `production`.

To redeploy without a new commit: **Actions** → **ci** (left sidebar) → **Run workflow** → branch `main`. Pull requests only build; they never deploy.

**How GitHub signs in to Azure:** GitHub gets a short-lived token from Azure for each run, through OIDC (a "federated credential"). No Azure password or key is stored in GitHub.

**What it can do:** the app registration `daily-reps-github` has:
- **Contributor** on `rg-daily-reps-dev` only, so it can build the image and update the container apps;
- **Reader** on the subscription, so `azd` can find the environment's resources.

**Infrastructure and secrets stay out of CI:** changes to `infra/` and to secrets are still a deliberate `azd provision` from your machine, so the WhatsApp secrets never live in GitHub. That's why:
- this setup doesn't use `azd pipeline config`, which can copy the deployment parameters, secrets included, into GitHub;
- the workflow doesn't run `azd env refresh`, which demands every parameter. It looks up the resource group and registry instead, which is all `azd deploy` needs.

Setup (once; run in Git Bash, which needs `MSYS_NO_PATHCONV=1` so `/subscriptions/...` isn't treated as a file path):

```bash
export MSYS_NO_PATHCONV=1
SUB=<subscription-id>; REPO=<owner>/daily-reps
# GitHub's OIDC subject includes the owner and repo IDs, e.g. repo:owner@123/daily-reps@456:environment:production
SUBJ="repo:$(gh api repos/$REPO --jq '"\(.owner.login)@\(.owner.id)/\(.name)@\(.id)"'):environment:production"
APP=$(az ad app create --display-name daily-reps-github --query appId -o tsv)
az ad sp create --id $APP
az ad app federated-credential create --id $APP --parameters "{\"name\":\"github-production\",\"issuer\":\"https://token.actions.githubusercontent.com\",\"subject\":\"$SUBJ\",\"audiences\":[\"api://AzureADTokenExchange\"]}"
SP=$(az ad sp show --id $APP --query id -o tsv)
az role assignment create --assignee-object-id $SP --assignee-principal-type ServicePrincipal --role Contributor --scope /subscriptions/$SUB/resourceGroups/rg-daily-reps-dev
az role assignment create --assignee-object-id $SP --assignee-principal-type ServicePrincipal --role Reader --scope /subscriptions/$SUB

gh api -X PUT repos/$REPO/environments/production
gh secret set AZURE_CLIENT_ID -R $REPO -b $APP
gh secret set AZURE_TENANT_ID -R $REPO -b <tenant-id>
gh secret set AZURE_SUBSCRIPTION_ID -R $REPO -b $SUB
gh variable set AZURE_ENV_NAME -R $REPO -b daily-reps-dev
gh variable set AZURE_LOCATION -R $REPO -b eastus2
```

**Secrets vs variables:** the client, tenant and subscription IDs aren't credentials; without the federated credential, which only accepts this repo's `production` environment, they grant nothing. They're still stored as **secrets** so that GitHub masks them as `***` in workflow logs, which anyone can read in a public repo. The environment name and region are plain **variables**, and `AZURE_ENV_NAME` also switches deploy on or off. You can see both under repo **Settings → Secrets and variables → Actions**.

**One deploy at a time:** the deploy job uses a `concurrency` group, so two quick pushes queue up instead of updating the container apps at the same moment (which fails with `409 ContainerAppOperationInProgress`).

## Layout

```
src/
  main.ts               entry; wires drivers by env and starts api and/or worker
  config.ts             zod-validated env
  api/                  Fastify server, webhook (verify + signature), notifications endpoint
  worker/               outbound send + inbound status/opt-out handlers  ← add business logic here
  whatsapp/             Graph API client (retry/backoff), webhook types, signature check
  queue/                Queue interface: memory | Service Bus
  store/                Store interface: memory | Cosmos DB
infra/                  Bicep (main.bicep → modules/resources.bicep, modules/containerapp.bicep)
```

## Notes and best practices built in

- Webhook signatures (`X-Hub-Signature-256`) are checked with HMAC-SHA256 over the **raw** body, using a timing-safe compare.
- The webhook returns 200 only after the events are safely queued. If queueing fails it returns 5xx, so Meta retries the delivery.
- Webhooks can be delivered more than once and in any order. Duplicates are dropped by Service Bus duplicate detection, and status updates are stored so that replaying them changes nothing.
- `Idempotency-Key` on `/api/notifications` prevents double sends when callers retry.
- Phone numbers are masked in logs, and secret headers are redacted.
- The Graph API version is set by `GRAPH_API_VERSION`. Meta retires versions about 2 years after release.
- Next steps to consider: replace the API key with Entra ID auth, or put API Management in front. Add a dead-letter replay tool. Alert on `failed` statuses and dead-letter queue depth.
