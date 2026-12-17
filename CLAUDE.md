# Daily Reps

Workout routines sent over the Meta WhatsApp Cloud API; Node/TypeScript (Fastify), deployed to Azure Container Apps with `azd`. See README.md for architecture, setup and how to run.

## Commands

- `npm run dev`: local server on :8080 with the in-memory store, loads `.env`. Nothing calls `/internal/tick` locally; call it yourself to retry pending work
- `npm test`, `npm run typecheck`: run both before calling a change done. Run tests from PowerShell: from Git Bash, vitest on this machine often fails every file with "Cannot read properties of undefined (reading 'config')" before any test runs

## Azure

- azd environment `daily-reps-dev`, region eastus2, resource group `rg-daily-reps-dev`. azd uses the `az login` session (`auth.useAzCliAuth`).
- One Container App (`ca-api-*`, azd service `api`; keep the name, it's Meta's webhook URL) plus the scheduled job `job-tick-*`. No Service Bus: the Cosmos `inbox`/`outbox` containers hold pending work.
- `azd deploy` after code changes, `azd provision` after `infra/` changes. `azd env get-values` shows API_URL/WEBHOOK_URL. Don't print the secret values it also contains.
- Running `azd up`/`provision` creates or changes billed resources: confirm with the owner first.
- **Every push to `main` deploys to Azure** (GitHub Actions, OIDC via app registration `daily-reps-github`, Contributor on the resource group only). Use a branch + PR for anything not ready to ship. CI never provisions or holds secrets; keep it that way.

## Rules

- **Keep README.md current.** Any change to setup, env vars, commands, endpoints, request formats, Meta dashboard steps or Azure resources updates the README in the same change. That includes the `.env` key table in section 2.1 and `.env.example`. The owner is new to Meta/WhatsApp setup: explain where each value comes from and why it exists, not just its name.
- **Never print or echo secret values** from `.env` (`WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `API_KEY`). To check `.env`, report only whether each key is set (and its length, if useful).
- Don't use "WhatsApp" in the product or display name (Meta brand rules).
- Leave "Require app secret" off in Meta: the Graph client doesn't send `appsecret_proof`.
