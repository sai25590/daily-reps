# Daily Reps

Workout routines delivered over WhatsApp. Sends notifications through the official **Meta WhatsApp Cloud API** and runs on **Azure Container Apps**.

```
caller ──POST /api/notifications──► app ──► Cosmos "outbox" ──► Graph API /messages
Meta   ──POST /webhooks/whatsapp ──► app ──► Cosmos "inbox"  ──► Cosmos DB (status, opt-outs)
scheduled job, every 15 min ──POST /internal/tick──► app: retry anything still pending,
                                                      queue the morning cards, goal focus, reminders, goal check-ins, misses and summaries that are due, plan missing weeks
member's phone ──GET /w/<code>, /me/<code>, /g/<code>──► app: the Show me how, track-record and goals pages (signed links, no key)
```

- **One app** does everything. It checks the webhook signature and validates requests, **saves the work to Cosmos DB first** (the *inbox* for what Meta sends, the *outbox* for what to send), answers right away, then does the work in the background: sending to Meta with retries, recording delivery statuses (sent → delivered → read / failed), handling `STOP`/`START`, recording check-ins and answering members' questions.
- **The inbox and outbox are why nothing gets lost.** Each item is marked done when it succeeds. If a send fails, or a restart cuts it off, the item stays *pending*. Every item has an id (the `Idempotency-Key`, or Meta's message id), and a second item with the same id is never created, so nothing is sent or handled twice.
- **A scheduled job** (an Azure Container Apps Job) runs every 15 minutes. It starts a container from the same image, calls `POST /internal/tick` on the app and exits. The app then retries pending items, puts the morning cards that are due in the outbox, and writes any week plan that's missing. After 5 failed attempts, or one permanent error such as an unknown template, an item is marked *failed* and logged.
- Locally, an in-memory store needs no Azure resources.

For an animated walkthrough of the architecture (sending, statuses, STOP, retries, failures, duplicates), plus every Azure resource and what the app does for a pact, open [docs/architecture.html](docs/architecture.html) in a browser. [docs/roadmap.html](docs/roadmap.html) shows the workout pact: what's built and what's still an idea. [docs/goals.html](docs/goals.html) walks through weekly goals: planning, logging, the morning focus and evening check-in, the goals page and the Sunday summary, animated, with a sample week. [docs/cicd.html](docs/cicd.html) explains the deploy pipeline.

## Contents

- [1. Meta setup (one time)](#1-meta-setup-one-time)
  - [1.1 The morning card template](#11-the-morning-card-template)
  - [1.2 The other templates](#12-the-other-templates)
  - [1.3 A second number for the daily to-do list (optional)](#13-a-second-number-for-the-daily-to-do-list-optional)
- [2. Run locally](#2-run-locally)
  - [2.1 Create `.env`](#21-create-env)
  - [2.2 Start the server and send a test message](#22-start-the-server-and-send-a-test-message)
  - [2.3 Receive webhooks (replies, delivery statuses)](#23-receive-webhooks-replies-delivery-statuses)
  - [Troubleshooting](#troubleshooting)
  - [2.4 Set up a pact (the setup page)](#24-set-up-a-pact-the-setup-page)
    - [Every week changes on its own](#weekly-plans) · [Morning cards](#morning-cards) · [Check-ins](#check-ins) · [Misses and the ledger](#misses-and-the-ledger) · [Evening reminder](#evening-reminder) · [Weekly summary](#weekly-summary)
    - [Challenge scores](#challenge-scores) · [Streaks](#streaks) · [Cheers](#cheers) · [Track record](#track-record) · [**Weekly goals**](#weekly-goals) · [Questions](#questions) · [Help](#help)
    - [**Weekly planner without a pact**](#planner-only)
    - [Setup page API](#setup-api) · [Member pages: Show me how, track record, goals](#member-pages)
  - [2.5 Tests](#25-tests)
- [3. Deploy to Azure](#3-deploy-to-azure)
  - [3.1 Tools and sign-in (once)](#31-tools-and-sign-in-once)
  - [3.2 Create the azd environment (once)](#32-create-the-azd-environment-once)
  - [3.3 Preview, then deploy](#33-preview-then-deploy)
  - [3.4 Point Meta at Azure](#34-point-meta-at-azure)
  - [3.5 Where to see the logs](#35-where-to-see-the-logs)
  - [3.6 The AI planner (Azure OpenAI)](#36-the-ai-planner-azure-openai)
  - [3.7 Exercise animations (the exercise library)](#37-exercise-animations-the-exercise-library)
  - [3.8 What the AI costs, per member](#38-what-the-ai-costs-per-member)
- [4. CI/CD (GitHub Actions)](#4-cicd-github-actions)
- [Layout](#layout)
- [Notes and best practices built in](#notes-and-best-practices-built-in)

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
5. **Templates:** `hello_world` (en_US) exists by default. Create your own under WhatsApp Manager → Message templates, using the **Utility** category for transactional notifications. Outside the 24-hour customer-service window, you can message a user **only with approved templates**. The pact uses four: the morning card (1.1), and the partner update, evening reminder and weekly summary (1.2).

The **Client token** under App settings → Advanced is not used by this project.

**While the app is unpublished**, Meta only delivers the test webhooks you trigger from the dashboard. Real replies (button taps, check-ins, questions, `STOP`/`START`) and delivery statuses (sent → delivered → read) only start arriving after you **publish** the app. Sending works either way, which is why morning cards arrive but taps get no answer until then. To publish:
1. **App settings → Basic:** set **Privacy policy URL** to `<API_URL>/privacy` (`azd env get-value API_URL`). The app serves that page itself (`web/privacy.html`); read it and change anything that isn't true for your pact. Also add an **App icon** (1024 × 1024): upload `web/icons/app-icon-1024.png`, the app's own loop-and-check icon, with square corners because Meta rounds them itself. Then pick a **Category** (for example *Health and fitness*), then **Save changes**.
2. At the top of the dashboard, switch **App mode** from *Development* to **Live** (on newer dashboards: **Publish**). Meta lists anything still missing.
3. Check the webhook points at Azure, is subscribed to **messages**, and that the WhatsApp Business Account is linked to the app (3.4, steps 1 and 4). Then tap a button on a card: you should get an answer within seconds.

### 1.1 The morning card template

Every morning the app sends each pact member that day's workout. The app starts that conversation, so Meta only delivers it as an **approved template**: text you register once, with blanks (`{{1}}`, `{{2}}`, …) the app fills in on every send. Meta reviews it, usually within minutes, sometimes up to a day. Until it's approved, every card fails with *"Template name does not exist in the translation (code 132001)"*.

Meta allows no line breaks inside a blank, so the card's layout (blank lines, a bold title line) comes from the fixed text around the blanks, and the exercises in `{{5}}` are numbered ①, ②, ③ so each one stands out. In WhatsApp, `*text*` shows as **bold**.

The card's first button, **Show me how**, opens the day as a web page: one block per exercise with its sets, reps and cue, a short looping AI-made animation (with the real photos fading into each other folded under **See real photos**, for when the animation isn't clear), plus a one-line summary, named steps and a form tip (once the exercise library is imported, 3.7), and the day's notes. It's a link, not media, so nothing is saved on the phone; the page lives in the browser for a while and that's all. Each link ends in a signed code (`/w/<code>`) that names the pact and day, can't be guessed or edited, and works for two weeks.

1. Open [WhatsApp Manager](https://business.facebook.com/wa/manage/message-templates/) → **Message templates** → **Create template**. (From the developer dashboard: WhatsApp → **API Setup** → *Manage message templates*.) Pick the WhatsApp Business Account the test number belongs to.
2. **Category: Utility.** It's a message about something the person signed up for, not an advert. Keep it Utility: Meta doesn't deliver Marketing templates to US numbers, and they cost more elsewhere. Meta judges the category from the wording, so use the body below as written. (A first draft that opened with "Good morning" was flagged as Marketing.)
3. **Name:** `workout_card_v2`. **Language:** **English** (the code `en`). Both must match `MORNING_CARD_TEMPLATE` and `TEMPLATE_LANGUAGE` in `.env` (2.1); if you pick *English (US)*, set `TEMPLATE_LANGUAGE=en_US`.
4. **Variable type:** *Number* (the `{{1}}` style). **Body**, exactly (keep the blank lines and the asterisks):
   ```
   Hi {{1}}, here is today's workout from your pact.

   *{{2}}: {{3}}*
   About {{4}} minutes

   {{5}}

   Tap Done when you finish, Walked 10k if you walked 10,000 steps instead, Swap to move it to a later optional day, or Excuse if you are sick or travelling.
   ```
   Meta asks for a sample of each variable, so its reviewer sees a real message: `{{1}}` `Sai`, `{{2}}` `Workout day`, `{{3}}` `Push and Brace`, `{{4}}` `15`, `{{5}}` `① Squats: 3 x 12, slow down  ② Push-ups: 3 x 8  ③ Plank: 3 x 30 s`
5. **Add button → Visit website** first. **Button text:** `Show me how`. **URL type:** *Dynamic*. **Website URL:** your `API_URL` followed by `/w/{{1}}`, for example `https://ca-api-xxxx.eastus2.azurecontainerapps.io/w/{{1}}` (`azd env get-value API_URL`). If the form shows `{{1}}` next to the box, it adds that part itself: type the address only up to `/w/`. Meta then asks for a sample of the whole address, with an example code in place of `{{1}}`: `<API_URL>/w/Y3Jld3wyMDI2LTEyLTA3.c2FtcGxlLXNhbXBsZS1zYQ`. The app fills in a fresh code on every card. The address must be the real one: Meta checks it, and every card links to it.
6. Then **Add button → Custom** (WhatsApp Manager's name for a quick-reply button), four of them, in this order: `Done`, `Walked 10k`, `Swap`, `Excuse`. Order matters: the app tags them *done*, *steps*, *swap* and *excuse*, with the date (`done:2026-12-07`), so a tap says which day it's for. WhatsApp shows the first two buttons on the message and the rest under **See all options**. What a tap does: *Check-ins* in 2.4.
7. No header or footer. **Submit**, and wait for the status to say **Active**.
8. Check it: on the setup page (2.4), open a saved pact and press **Send a test card** under a member. It either arrives, or the page shows Meta's reason.

The same template serves every pact and member; what changes is the filling. `{{2}}` is *Workout day*, *Light day*, *Challenge day*, *Optional day*, or *Swapped workout* (2.4), `{{3}}` and `{{4}}` are the day's title and minutes from the week's plan, and `{{5}}` is its exercises (numbered ①, ②, ③). The notes and the day's **Calm your mind** practice are on the Show me how page.

Meta refuses a card whose filled-in body is over 1024 characters, so `{{5}}` gets whatever room the rest leaves (about 650–750 characters). A long exercise list is cut after the last exercise that fits, with `…`. The full day is always on the Show me how page and the setup page. If the app's copy of the body (`CARD_BODY` in `src/card/card.ts`) and the approved one ever differ, update both.

**Older templates.** Changing an approved template sends it back to review, which is why each new layout gets a new name. `workout_card` (the same card without Show me how, the notes after `💡` in `{{5}}`) is no longer used once `workout_card_v2` is Active: delete it in WhatsApp Manager then. To go back to it, set `MORNING_CARD_TEMPLATE=workout_card` and `CARD_LINK_BUTTON=false` (2.1). The even older `morning_card` is gone.

**Order matters when this changes:** create `workout_card_v2` and wait for **Active** *before* the code that uses it reaches `main` (which deploys it, section 4). Until then, every card would fail with 132001.

### 1.2 The other templates

Partner updates, evening reminders and weekly summaries go out as messages the app writes itself (with line breaks, bold and, for the reminder, reply buttons) when the person messaged the number in the last 24 hours: Meta allows free-form messages then, and they're free. Outside that window they need an approved template, so create these three (and, for weekly goals, the two goal templates further down) the same way as 1.1: **Category Utility**, **Language English**, **Variable type Number**, no header or footer. Use the body word for word, blank lines and asterisks included: Meta judges the category from the wording, and wording that sounds friendly or promotional gets moved to Marketing, which Meta doesn't deliver to US numbers. Until a template is **Active**, sends that need it fail with code 132001 (logged as `work item failed`), while the in-window messages still work.

**`partner_update`**: when someone checks in, swaps, is excused, misses a day or pays.
```
Hi {{1}}, here is an activity update for your workout pact.

*{{2}}*

You receive these updates because you are a member of this pact.
```
Samples: `{{1}}` `Hari`, `{{2}}` `Sai logged Wednesday's workout as done`. No buttons. Keep the sample plain (no emoji). An earlier wording ending in "Reply to this message to see how the week is going" was flagged as Marketing: an invitation to engage reads as promotion, a notice about the member's own pact reads as Utility.

**`evening_reminder`**: at 20:00 on a required day with nothing logged.
```
Hi {{1}}, this is your evening reminder from your workout pact.

You have not checked in yet for today:
*{{2}}*

Tap Done if you finished it, Walked 10k if you walked 10,000 steps instead, or Excuse if you are sick or travelling. The day stays open until 9 AM tomorrow.
```
Samples: `{{1}}` `Sai`, `{{2}}` `Thursday · Workout day: Push and Brace`. **Add button → Custom**, three, in this order: `Done`, `Walked 10k`, `Excuse` (the app tags them *done*, *steps*, *excuse* with the date).

**`weekly_summary`**: on Sunday at 18:00. The app now sends `weekly_summary_v2` below, the same summary with a button; this one is only for going back.
```
Hi {{1}}, here is the weekly summary from your workout pact.

*This week*
{{2}}

*Next week*
{{3}}

Reply to this message with any questions.
```
Samples: `{{1}}` `Sai`, `{{2}}` `▸ Sai: 4 of 5 done (1 with steps), 1 excused  ▸ Hari: 3 of 5 done, 1 missed ($5)  ▸ Still unpaid: Hari $5`, `{{3}}` `▸ Mon: Push and Brace  ▸ Tue: Legs and Core  ▸ Wed: Easy mobility  ▸ Thu: Full body  ▸ Fri: rest  ▸ Sat: Plank challenge  ▸ Sun: rest`. No buttons.

**`weekly_summary_v2`**: the same summary with a **See your record** button that opens the member's track-record page (2.4). Create it next to `weekly_summary`, with the same body, samples, category and language, and one button: **Add button → Visit website**. **Button text:** `See your record`. **URL type:** *Dynamic*. **Website URL:** your `API_URL` followed by `/me/` (`azd env get-value API_URL`); if the form shows `{{1}}` next to the box, it adds that part itself. For the sample, Meta wants the whole address with an example code: `<API_URL>/me/WyJjcmV3Iiwic2FpIiwiMjAyNi0xMi0xMyJd.c2FtcGxlLXNhbXBsZS1zYQ`. The app fills in a fresh code for each member every Sunday.

**Which one is used:** the app sends `weekly_summary_v2` (the default since it was approved). Members inside the 24-hour window get plain text with the link written out, so the button matters only for the others. Once v2 is Active you can delete `weekly_summary` in WhatsApp Manager. To go back to it, set `WEEKLY_SUMMARY_TEMPLATE=weekly_summary` and `SUMMARY_LINK_BUTTON=false` together (2.1): a mismatch makes every summary sent as a template fail with 132001. When setting up a new number, create `weekly_summary_v2` and wait for it to be **Active** before the first Sunday.

The names must match `PARTNER_UPDATE_TEMPLATE`, `EVENING_REMINDER_TEMPLATE` and `WEEKLY_SUMMARY_TEMPLATE` (2.1); the defaults are the names above.

**Goal templates (optional, for weekly goals in 2.4).** The morning focus, the evening check-in and the planner-only Sunday summary are plain text, so by default they reach only people who messaged the number in the last 24 hours. These three templates let them reach everyone else too. Make them like the others (**Category Utility**, **Language English**, **Variable type Number**, no header or footer), each with one **Visit website** button set up exactly like `weekly_summary_v2`'s, except that the address ends in `/g/` instead of `/me/`: **Button text** `Open my goals`, **URL type** *Dynamic*, **Website URL** your `API_URL` followed by `/g/`. Sample for the button: `<API_URL>/g/WyJjcmV3Iiwic2FpIiwiMjAyNi0xMi0xMyJd.c2FtcGxlLXNhbXBsZS1zYQ`. The app fills in a fresh code for the member each time; it opens their goals page.

**`goals_focus`**: each morning, from the member's card time until noon, on days they have goals.
```
Good morning {{1}}. Here is your plan for today from your weekly goals.

*Today:* {{2}}

*This week so far:* {{3}}

Reply with what you get done during the day.
```
Samples: `{{1}}` `Sai`, `{{2}}` `Interview study: 1 h (evening)  ▸ Chess puzzles: 2`, `{{3}}` `Chess puzzles 6/10 puzzles  ▸ Interview study 1.5 h/3 h`.

**`goals_checkin`**: at 21:00, when something planned for today isn't logged yet.
```
Hi {{1}}, this is your evening check-in for your weekly goals.

Still open today: {{2}}

Reply with what you did, or skip anything you did not get to.
```
Samples: `{{1}}` `Sai`, `{{2}}` `Chess puzzles: 2  ▸ Good sleep (yes or no?)  ▸ Keep calm (1–5?)`.

**`goals_summary`**: Sunday from 18:00, only to people on the weekly planner without a pact (2.4, Weekly planner without a pact). Pact members get their goals inside the pact's weekly summary instead.
```
Hi {{1}}, your goal tracker for the week of {{2}} is now closed.

Result: {{3}}

Moved to next week: {{4}}

These were added to your tracker for next week.
```
Samples: `{{1}}` `Maya`, `{{2}}` `December 14`, `{{3}}` `4 of 6 goals hit (Chess puzzles 8/10, Interview study 2 h/3 h)`, `{{4}}` `5 habits and targets, plus 2 open to-dos: Scan passports, Book dentist`. `{{4}}` is what next week starts with: its own goals if it's already planned, otherwise what carries over on Monday. The button is the same **Open my goals** button as on `goals_focus`.

Why this wording: Meta's automatic check rejected friendlier versions ("here is how your week went", "Send plan my week…", "Reply with any changes") as **Marketing**. A dated, closed period with no request in the text passes as Utility. The text also can't end with a variable, hence the last line.

**Turning them on:** each one can be turned on as soon as it's **Active**. `GOALS_TEMPLATES` lists the approved ones: `focus`, `checkin` and `summary`, comma-separated (for example `focus,checkin`), or `true` for all three. A template that's left out, or not approved yet, isn't used: that message stays text-only inside the 24-hour window. Never list one that isn't **Active**, or its sends fail with 132001. Production sets `focus,checkin`: `goals_summary` hasn't been submitted yet, so add `summary` once it's Active. Locally that's a line in `.env` (2.1). In Azure the setting has to be added to the Container App's environment variables in `infra/modules/resources.bicep` and applied with `azd provision` (3.3). Setting it by hand in the Azure portal works too, but the next `azd provision` would remove it. With it `false` (the default), none of the three is used. If you name the templates differently, set `GOALS_FOCUS_TEMPLATE`, `GOALS_CHECKIN_TEMPLATE` and `GOALS_SUMMARY_TEMPLATE` too.

**Going live later:** add a real number that is not registered on the WhatsApp phone app, complete **Business verification**, and get the display name approved. Meta's brand rules don't allow "WhatsApp" in the display name.

**Profile photo:** members see this picture next to every message from the app's number. In **WhatsApp Manager → Phone numbers**, open the number, go to its **Profile** tab and upload `web/icons/app-icon-1024.png`. The chat app crops it to a circle, and the loop sits well inside that circle.

### 1.3 A second number for the daily to-do list (optional)

The app can answer on a second number of the same WhatsApp Business Account. That number is for the daily to-do list built from your calendar and inbox, which is being built now; until it's finished, the number only replies with a short note. People get it as a separate chat, so:
- workout cards and to-do lists don't mix in one thread, and each number has its own name and picture;
- `STOP` on one number doesn't stop the other;
- the 24-hour window (when the app may send plain text instead of a template) is counted per number, because Meta counts it per number.

The same app, webhook, access token and templates serve both numbers: Meta's webhook says which number each message was sent to, and the app routes it.

1. **Get a number** that isn't registered on the WhatsApp or WhatsApp Business phone app and can receive a text or a call for the verification code. A cheap prepaid SIM or a virtual number works.
2. In the developer dashboard → WhatsApp → **API Setup**, under the phone number list, choose **Add phone number**. Enter a display name (it can't contain "WhatsApp"), then the number and the code Meta sends to it. Meta reviews the display name; the number works for testing meanwhile. Until your business is verified, a WhatsApp Business Account can have two numbers, which is enough here.
3. Pick the new number in API Setup's **From** list and copy its **Phone number ID** (the long ID shown under it, not the phone number). Put it in `.env` as `WHATSAPP_TODO_PHONE_NUMBER_ID`.
4. Nothing else changes in Meta: the system user's token (1, step 4) covers every number in the WABA, the webhook is per app and already receives both numbers' messages, and templates belong to the WABA, so both numbers can use them.
5. In Azure: `azd env set WHATSAPP_TODO_PHONE_NUMBER_ID <id>` then `azd provision` (the number is an app setting in `infra/`, so a plain deploy doesn't pick it up). Then send `hi` to the new number: the reply comes from that number.

Leave `WHATSAPP_TODO_PHONE_NUMBER_ID` empty to keep the to-do line off; everything then works as before.

## 2. Run locally

### 2.1 Create `.env`

```bash
cp .env.example .env
npm install
```

`.env` is git-ignored. Don't commit it, and don't paste its values into chats or tickets.

| Key | Where it comes from | What it's for |
|---|---|---|
| `WHATSAPP_PHONE_NUMBER_ID` | Meta → API Setup | Which WhatsApp number sends the workout messages |
| `WHATSAPP_TODO_PHONE_NUMBER_ID` | Optional. Meta → API Setup, the second number (1.3) | Which number sends the daily to-do list and answers messages sent to it. Empty: the to-do line is off |
| `WHATSAPP_ACCESS_TOKEN` | Meta → API Setup (temporary) or a system user (permanent) | **Meta** authenticates *this server* with it on every send |
| `WHATSAPP_APP_SECRET` | Meta → App settings → Basic | The server checks that incoming webhooks really come from Meta |
| `WHATSAPP_VERIFY_TOKEN` | **You make it up** (random string) | Meta sends it once, when you register the webhook URL, to prove the URL is yours. Paste the same value into Meta's **Verify token** field |
| `API_KEY` | **You make it up** (random, 16+ chars) | Protects *your own* endpoints: `/api/notifications`, the pact setup page's `/api/pacts` (you type the key into the page), and `/internal/tick`, which the scheduled job calls in Azure. The server compares the `x-api-key` header with this value. Meta never sees it |
| `STORE_DRIVER` | Leave it as `memory` | Where the inbox, outbox, statuses, opt-outs, pacts and week plans are kept. `memory` is lost when the server restarts, which is fine locally. Azure uses `cosmos` |
| `AZURE_OPENAI_ENDPOINT` | Optional. `azd env get-value AZURE_OPENAI_ENDPOINT`, after the Azure OpenAI resource exists (section 3.6) | Turns on the AI planner, which writes each week's workouts. Empty: the page says the planner isn't set up and you write weeks by hand. It's an address, not a secret: there is no key, the server signs in with your `az login` |
| `PLANNER_MODEL` | Leave it as `gpt-5.5` | Which Azure OpenAI deployment writes the plans |
| `ROUTER_MODEL` | Leave it empty | Which deployment reads each chat message that no exact command matched, and decides which feature it's for (see *How messages are routed*). Empty means the same as `PLANNER_MODEL`. It exists so routing can later move to a smaller, cheaper deployment without touching the planner. |
| `MORNING_CARD_TEMPLATE` | Leave it as `workout_card_v2` | The name of the morning card template you made in WhatsApp Manager (1.1). Change it only if you named the template differently |
| `CARD_LINK_BUTTON` | Leave it as `true` | Whether that template starts with the **Show me how** link button (1.1). `workout_card_v2` does; set `false` only if you go back to the older `workout_card`, which has no link. Wrong: Meta refuses every card |
| `PARTNER_UPDATE_TEMPLATE`, `EVENING_REMINDER_TEMPLATE`, `WEEKLY_SUMMARY_TEMPLATE` | Leave them as `partner_update`, `evening_reminder`, `weekly_summary_v2` | The names of the three templates in 1.2. Used only for someone who hasn't messaged the number in the last 24 hours; everyone else gets plain text. Change them only if you named the templates differently, or to go back to the older `weekly_summary` (with `SUMMARY_LINK_BUTTON=false`) |
| `SUMMARY_LINK_BUTTON` | Leave it as `true` | Whether the weekly summary template has the **See your record** link button (1.2). `weekly_summary_v2` does; set `false` only together with `WEEKLY_SUMMARY_TEMPLATE=weekly_summary`, which has no button. Wrong: Meta refuses every summary sent as a template |
| `GOALS_TEMPLATES` | Leave it as `false` | Which of the three goal templates in 1.2 (`goals_focus`, `goals_checkin`, `goals_summary`) are approved: `false` (none), `true` (all three) or a comma list of `focus`, `checkin`, `summary`, such as `focus,checkin`. Production sets it in `infra/modules/resources.bicep`. `false`: the morning focus, the evening check-in and the planner-only Sunday summary go only to people who messaged in the last 24 hours, as plain text. List only templates that are **Active**, or their sends fail with 132001 |
| `GOALS_FOCUS_TEMPLATE`, `GOALS_CHECKIN_TEMPLATE`, `GOALS_SUMMARY_TEMPLATE` | Leave them as `goals_focus`, `goals_checkin`, `goals_summary` | The names of those three templates. Change them only if you named the templates differently |
| `PUBLIC_URL` | Leave it empty | The app's own address, for the track-record and goals links it sends in the chat (2.4). Empty: locally `http://localhost:8080`; in Azure it's worked out from `CONTAINER_APP_NAME` and `CONTAINER_APP_ENV_DNS_SUFFIX`, which Container Apps sets on every app. Set it only to send links to another address, such as a tunnel to your PC |
| `TEMPLATE_LANGUAGE` | Leave it as `en` | The language you picked for the template: `en` is *English*, `en_US` is *English (US)*. Must match exactly, or Meta says the template doesn't exist |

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
| `202`, but the log shows `duplicate Idempotency-Key; not sent again` | You reused an `Idempotency-Key`. Use a new one (`test-2`, `test-3`, …). |
| `(#131030) Recipient phone number not in allowed list` | The test number can only message verified recipients. Meta → API Setup → **To** → **Manage phone number list** → add and verify the number. Make sure `to` includes the country code. |
| `work item failed` | Meta rejected the send permanently (or it failed 5 times), so it isn't retried. The `err` field in the same log line gives the reason. |
| `work item failed; the next sweep retries it` | A temporary failure, such as Meta being slow. In Azure the scheduled job retries it within 15 minutes. Locally nothing calls `/internal/tick`; call it yourself (below) to retry. |

To run a retry sweep locally, as the scheduled job does in Azure (`$apiKey` / `$API_KEY` as in 2.2):

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:8080/internal/tick -Headers @{ 'x-api-key' = $apiKey }
# → inbox / outbox counts: done, pending, failed
```

### 2.4 Set up a pact (the setup page)

A *pact* is a group of 2 to 8 people who do the same workouts every day and agree on a stake for each missed day. The pact says which days are required; **what to do each day is written fresh every week by an AI planner** (GPT-5.5 on Azure OpenAI), and you can edit it. The setup page creates and edits pacts. **Nothing is sent until the pact has a start date**: from that day, each member gets a **morning card** with that day's workout at their own time, checks in with its **Done**, **Swap** and **Excuse** buttons, and can ask the number questions (*Check-ins* and *Questions* below). What comes after that is in [docs/roadmap.html](docs/roadmap.html).

1. With the server running (2.2), open <http://localhost:8080/setup>.
2. Paste your `API_KEY` from `.env`. The page keeps it in that browser tab only (sessionStorage) and sends it as the `x-api-key` header. Closing the tab forgets it; **Forget key** does it right away.
3. **New pact**, then fill in:
   - **Morning cards start on**: the first day cards go out. Leave it empty while you're still setting up; nobody gets anything.
   - **Members**: name; phone with country code, digits only (the same format as `to` in 2.2); time zone (start typing, e.g. `Asia/Kolkata`); when their morning card should arrive; the charity their *partner* donates to when this member misses a day; and the stake per missed day.
   - **The week**: for each day, *workout*, *light* or *challenge* (required, a miss costs the stake) or *optional* (never costs anything). At least one day must be required.
   - **Training brief for the AI planner**: minutes per day, and what the planner should know: equipment, space, injuries, goals, who the group is, anything you want to track. It's shared by the whole pact (3.6).
4. **Save pact**. Mistakes are shown under the field they belong to. Then, under each member, **Send a test card** sends that person today's card at once, whatever the time or start date. It needs this week's plan (step 5) and the approved template (1.1), and the phone must be on the test number's allowed list (section 1, step 2). If Meta refuses, the page shows why.
5. Back in the list, **Workouts** shows this week and next week:
   - **Generate with AI** writes the week (up to a minute). **Regenerate** replaces it, after asking, because your edits to that week are lost.
   - Change any title, minutes, exercise, note or **Calm your mind** practice (2–3 minutes of breathing or a pause after the workout, shown on the Show me how page), add or remove exercises, then **Save this week**. The week is then marked *edited by hand*.
   - Without the planner set up (3.6), **Write it by hand** starts an empty week.

<a id="weekly-plans"></a>**Every week changes on its own.** Each tick (every 15 minutes in Azure) the app checks every pact: if this week has no plan it writes one, and from Saturday (2 days before the week starts, in the first member's time zone) it writes next week's. The planner is shown the last 3 weeks and told to vary from them and build on them (3.6). A week that already exists, generated or edited, is never overwritten by the tick. Locally nothing calls the tick; use the buttons, or call `/internal/tick` yourself (Troubleshooting above).

<a id="morning-cards"></a>**Morning cards.** Each tick checks every pact with a start date. A member whose card time has passed today, in their own time zone, gets that day's card from the week's plan. The card goes out within 15 minutes of the time set (the tick runs every 15 minutes). Each card has an id made of the pact, the member and the date, so it goes out once however many ticks see it. Details:
- **Which week:** the plan for the week the member's own date falls in. With members in the US and India, Monday morning in India still reads Monday from the new week's plan.
- **Optional days** get a card only if the plan has exercises on them.
- **No plan yet** (the planner failed and nobody wrote the week): the card waits, and the log says `no plan for this week yet`. It goes out at the next tick after a plan exists.
- **Too late:** a card not sent by 20:00 local time (the app was down, or there was no plan all day) is skipped for that day.
- **STOP:** someone who replied STOP gets nothing until they reply START.
- **Already checked in** for the day (for example by sending "excuse" the night before): no card.
- **Swapped here:** on the optional day a member moved a workout to, their card carries that workout, as *your swapped workout day*.
- Locally nothing calls the tick: send a test card, or call `/internal/tick` yourself (Troubleshooting above).

<a id="check-ins"></a>**Check-ins.** A tap on a card or reminder button, or the word `done`, `steps`, `swap` or `excuse` sent as a message (meaning today), is recorded in Cosmos DB (`checkins`, one item per member and day) and answered at once:
- **Done** logs the day and says how many required days of the week are done. On an optional day it's logged as a bonus. The reply adds one encouraging line taken from the member's own record (a streak milestone, their first workout, a full week, a workout milestone such as the 25th, being first in the pact today, their workout count or done rate, or else a short rotating cheer), then the link to their track record (below) so they can see it updated. Steps, a challenge score and a Done on a day already done end with the link too.
- **Steps** (the **Walked 10k** button on the card or the reminder, or "steps", "10k steps", "walked 10k", "I walked 10,000 steps") means 10,000 steps of walking instead of the workout. It counts as done on any day. It's on trust, like Done.
- **Swap** moves a required day's workout to the next optional day of the same week that hasn't passed and isn't taken by another swap. That day then counts as required, and its card carries the workout. With no optional day left, the answer says so and nothing changes.
- **Excuse** is for being sick or travelling: the day is excused and costs nothing. Excuses aren't limited.
- Swap and Excuse don't apply to optional days. A day logged as done stays done. Any other later answer replaces the earlier one.
- **A day stays open until 09:00 the next morning** (the member's time), so yesterday's card can still be tapped first thing. After that the day is closed and can't be changed.
- **Partners** hear about each change ("📣 Sai finished Wednesday ✅"): as text if they messaged the number in the last 24 hours, else with the `partner_update` template (1.2).

<a id="misses-and-the-ledger"></a>**Misses and the ledger.** When a day closes, a required day (or an optional day a workout was swapped to) with nothing logged becomes a **miss**. It's recorded with an IOU: the member's stake, owed to the charity their partner picked. Each member names "the charity their partner donates to", and a member's partner is the next member in the list, so with two members each pays to the charity the other one picked. Everyone in the pact is told. Days before the start date, and days whose week had no plan (so no card went out), are never misses. The app never touches money: the member donates themselves, then sends **`paid`**, which marks all their unpaid misses as paid and tells the others. The coach answers "what do I owe?", and the weekly summary lists what's still unpaid.

<a id="evening-reminder"></a>**Evening reminder.** From 20:00 (member's time), on a required day with nothing logged yet, the member gets one reminder with **Done**, **Walked 10k** and **Excuse** buttons. Not sent after 23:00. Inside the 24-hour window it's a message with reply buttons; a tap comes back like a card button.

<a id="weekly-summary"></a>**Weekly summary.** On Sunday from 18:00, each member gets the week (done, steps, excused and missed per member, and what's unpaid), next week's plan, one title per day, and a link to their track record (below). Not sent after 23:00.

<a id="challenge-scores"></a>**Challenge scores.** After a challenge, a member texts their result: `score 142` (reps), `score plank 1:35` or `score 95s` (time), `score circuit 6:40`, `score 40 push-ups`, `score 12 points`. It goes on that day's check-in, or on yesterday's when yesterday was the challenge and is still open (scored the next morning before 09:00), and it marks the day done if it wasn't. A day keeps one score of each kind, so a checkpoint can have both `score 32 push-ups` and `score plank 1:40`; sending the same kind again replaces it. The reply says whether it's a new personal best, and the partners are told. For time, a hold (plank, wall sit, hang) counts the longest as best and anything else the fastest. Scores show on the track-record page, the coach sees them, and the planner is given them (3.6).

<a id="streaks"></a>**Streaks.** When a done day makes a member's streak (required days done in a row, as on the track-record page) reach 7, 14, 21, 30, 50, 75, 100 days and so on, or beat their longest streak from 5 days on, their reply says so and the partners' update carries it ("Sai finished Sunday ✅, and is on a 7-day streak 🔥").

<a id="cheers"></a>**Cheers.** `cheer` sends every partner a "Sai cheered you on 👏"; `cheer Hari` sends it to one, and `cheer Hari you've got this` adds a message (up to 140 characters). `kudos` and 👏 work too, and so does any wording the router reads as a cheer ("great job Hari"). People who aren't in the pact can't get a cheer themselves, so the router puts them in the message for the partner to pass on: "send cheers to hari and shonu" sends Hari `Sai cheered you on 👏: "Cheers to you and Shonu!"`. The reply quotes exactly what the partner got. It goes like a pact update: plain text inside the partner's 24-hour window, the `partner_update` template outside it, so it needs no new template.

<a id="track-record"></a>**Track record.** Texting `stats` (or `history`, `my record`, `dashboard`, `progress`) gets the member a private link to their track-record page; every Done, Steps and score reply and the Sunday summary carry one too. The page shows their current and best streak (required days done in a row; excused, swapped and optional days don't break it), their done rate (required days done, of those done or missed), every workout including bonus ones on optional days, and what's unpaid; a calendar of every day since the pact started, one square per day with a symbol for done, 10k steps, bonus, missed, excused and swapped; a bar per week; each member's rate, streak and last 14 days side by side; and, once anyone has texted a score, their personal bests and a table of every challenge with everyone's result. The link names the pact and member and is signed (like the Show me how links), so nobody can open someone else's page by changing it. It works for 30 days. A member who has set weekly goals (below) also sees a **Your goals** section near the top: this week's progress on each goal and, for earlier weeks, how many goals were hit. Only that member's own page shows it.

<a id="weekly-goals"></a>**Weekly goals.** Beyond the workout, each member can keep private goals for the week in the same chat: habits, to-dos and time to put in. [docs/goals.html](docs/goals.html) shows all of this animated, step by step. For example: 10 chess puzzles, a chess lesson with my son, 3 hours of interview study, swimming and tennis classes, finish the office project, good sleep, the workout every day, call my parents every other day, stay calm.
- **Planning.** The member sends `plan my week` (or `plan`, `set goals`). From Monday to Saturday that plans the rest of this week; on Sunday it plans next week. They list their goals in their own words, or send `same` for last week's. The AI asks a few questions if it needs them, such as which days the classes are or when the project is due. Then it replies with the week laid out day by day. `ok` saves it; anything else changes the proposal; `cancel` stops. Check-ins like `done` still work in the middle of planning. Sending `plan my week` mid-week re-plans only the days still ahead.
- **A new week carries over.** Without planning, a new week doesn't start empty. The first time anything reads the new week (the Monday morning focus, a message, `goals`, the goals page), the app copies last week into it:
  - **Habits and targets** (count, time, days, daily, feel, workout) come back with the same target, whether or not they were hit.
  - **To-dos not done** come back; finished ones stay in last week. A to-do keeps its due date only if that date is in the new week or later.
  - **The day plan** moves on by 7 days, from today on. An open to-do lands on the same weekday, or on today if that day has passed.

  The member is told once, at the top of that message ("↪️ New week: I carried over your 6 habits and targets, plus the 3 to-dos you didn't finish…"), with a link to change them. `plan my week` still re-plans the week with the AI. A week that already has goals (planned on Sunday, say) is left alone. A week whose carried goals were all removed stays empty: the week remembers it was carried (`carriedFrom`). Nothing carries over after a week with no goals.
- **Kinds of goal:**
  - **count:** "10 puzzles"
  - **time:** "3 hours"
  - **days:** "Tue and Thu", "every other day"
  - **daily:** "good sleep"
  - **task:** "finish the project by Thu"
  - **feel:** "keep calm", rated 1–5
  - **workout:** counted from the pact's check-ins, so it's never logged twice
- **Logging.** The member texts what they did in their own words, like "did 4 puzzles, called mom, studied 1.5h, calm 4". The AI matches each part to a goal and logs it. The reply is one line from the AI on what was logged ("Logged 25 min of Zscaler prep: 25/90 min this week"). Under it the app adds a status built from what was saved: **✅ Done today** (with amounts), **⏳ Left today** (the same list the evening check-in uses), **📅 Today** (how many are done and left today) and **🎯 This week** (goals finished out of all). A goal counts as *finished* only once its whole week's target is reached, such as 7 of 7 nights for "sleep before 12 every day", so logging one night moves the Today count, not the week's. Talk about the workout, such as "couldn't do the workout" or "skipping today", is left to the coach, even when the member has a workout goal. If something fits no goal, it asks rather than guesses. A message that's resent is never logged twice.
- **Changes any day.** For example `add: dentist Thu 3pm`, `add task: send slides by Fri`, `move tennis to Sunday` or `drop tennis this week`. The AI turns each into steps (add this on that day, take that off), and the app applies them to the days from today on. Nothing else in the plan changes, and past days never change. The app checks that each add really landed on the plan before confirming. If one didn't (for example, the week already has 20 goals, the most it keeps), the member gets "Sorry, I couldn't save that" with a link to the goals page, never the AI's "Added". A log line `goals updated, but some adds did not land` records it. A reply to a change ends with a link to the goals page, so the member can see the change. Follow-ups such as "I don't see it" or "wrong day" go to the same AI, which redoes or fixes the change using the earlier messages. The coach never claims goals can't be changed by message.
- **Where they stand.** `goals` shows each goal's progress and today's plan, with a link to the goals page.
- **The goals page.** A private page (`/g/<code>`) where the member sees and changes everything for the week:
  - **Today:** tick a task or a "did it" day, answer yes/no for a daily goal, rate a feel goal 1–5, or add an amount (puzzles, hours).
  - **Goals:** add, rename or delete goals, and change their kind, target, unit or due date.
  - **Day by day:** what's planned on each day; today and later days can be changed, earlier days stay as they were.
  - **What you logged:** every entry this week, from the chat or the page; wrong ones can be deleted, and earlier days logged.
  - **Weeks:** this week, next week (to plan ahead), and earlier weeks to look back at (they can't be changed).

  The link comes with `goals`, after a week is set, in the morning focus and evening check-in, and from the track-record page. Like the track record it's signed, so it opens only that member's goals; it works for 7 days because it can change things. Saving sends the whole week with the version it was loaded at: if the member logged something in the chat in between, the page says so and asks them to reload instead of overwriting it.
- **Morning focus.** From the member's card time until noon, a short message lists today's goals, what's still open this week, and what to report tonight.
- **Evening check-in.** From 21:00 until 23:00 (the member's time), a message lists what's still open today: planned items with nothing logged, daily goals not answered (yes or no?), feel goals not rated (1–5?), and tasks due today. Nothing open, nothing sent. The member answers in their own words and it's logged like any other message.
- **Which members get them.** The focus and the check-in are plain text, so they go only to members who messaged the number in the last 24 hours (anyone logging daily is inside that window), unless their goal templates are approved and listed in `GOALS_TEMPLATES` (1.2).
- **Sunday summary.** Each member's own summary gets a **Your goals** line ("4 of 6 hit; still open: …"), then **Coming into next week** ("6 habits and targets, plus 2 open to-dos: Scan passports, Book dentist": next week's own goals if already planned, otherwise a preview of what carries over on Monday, nothing saved), and ends with a reminder that goals carry over, and to send `plan my week` to change next week's. Partners' summaries never show it.
- **Privacy.** Goals are private. The coach sees only the asking member's own goals and is told never to share them, and partners never see them.
- **Storage and model.** Goals use the same GPT-5.5 deployment as the planner (3.6). They're kept in the Cosmos container `goals`, one item per member and week. `azd provision` creates that container (3.3).

<a id="resolutions"></a>**New Year resolutions.** Each member can set private yearly targets that their weekly goals feed.
- **Setting them.** The member sends `my resolutions` (or `resolutions`, `new year resolutions`) and talks them through with the AI, the same way as `plan my week`: they say what they want from the year in their own words, the AI asks up to 3 questions, then proposes at most 7 measurable resolutions with targets. `ok` saves them; anything else changes the proposal; `cancel` stops.
  - **Which year:** from December 15 the conversation sets *next* year's resolutions; before that, this year's.
  - **Once they're set:** `resolutions` shows each one with the year's progress, and whether it's ✅ done, on track, or ⚠️ behind. `change resolutions` starts the conversation again from what's set.
- **Kinds of resolution:**
  - **count:** "read 24 books"
  - **time:** "100 hours of guitar"
  - **days:** "run on 150 days"
  - **milestone:** done once, with an optional date: "run a half marathon by October"
  - **weeks:** a habit counted in good weeks: "sleep well, 40 weeks of 52"
- **They drive the weeks.** A weekly goal can count toward one resolution (its `resolutionId`). `plan my week` is given the year's resolutions and their pace, and suggests linked goals, sized to what the year needs and leaning on those that are behind. Links survive the weekly carry-over. Logging a linked goal moves the resolution too, and the reply adds a line like `📆 Read 24 books: 3/24 books this year (on track)`. Something done for a resolution that no weekly goal covers ("finished Atomic Habits", "ran the half marathon") is logged straight to the year.
- **Progress** counts only dates inside the year. For a count or time resolution it adds up linked logs and direct logs. Days are distinct dates, including done check-ins when the linked goal is the workout. A milestone is done by a direct log or a linked task finished. Weeks counts the weeks in which a linked goal hit its target. "On track" means at least 90% of an even pace through the year, as of today. A milestone is behind only after its date.
- **On the goals page,** a section per year shows each resolution with a bar and its status, with **Change resolutions** to edit them (saved on their own, apart from the week). Next year's section appears from December 15. Each goal gets a **Counts toward** picker listing the resolutions of the year the week ends in.
- **Monthly review.** On the 1st of each month, from the member's card time until noon, a message lists each resolution: last month's amount, the year so far, and its status. It then names the one furthest behind, with a nudge to send `plan my week`. On January 1 it's the whole year in review and an invitation to set next year's. It's plain text, so only members who messaged in the last 24 hours get it. Members outside that window are counted in the `tick` line's `result.yearReview.outsideWindow`; there's no Meta template for it yet.
- **Privacy and storage.** Resolutions are private like goals. The coach sees only the asking member's own. They're kept in the same Cosmos container `goals`, one item per member and year (id `<pact>.<member>.year.<year>`, `type: "year"`), so no new Azure resources are needed.

<a id="questions"></a>**Questions.** A message the router sends to the coach (see *How messages are routed* below) goes to the same GPT-5.5 deployment as the planner (3.6), which answers in the chat, for example "summarize my week" or "how did my partners do?". It's given the pact's facts (members, schedule, this week's and last week's plans, everyone's check-ins) and told to answer only from them. It's also given what's unpaid, so "what do I owe?" works, and the asking member's own weekly goals (never anyone else's). Every member can see every other member's check-ins. The app remembers the last 3 exchanges from the past 12 hours, of any kind: questions, goal logs, cheers, check-ins, `usage` (kept with the contact in Cosmos `contacts`). The coach and the router both see them, so a follow-up like "and Hari?" or "what exactly did you send?" makes sense. When a member swipe-replies to (quotes) their workout card or the evening reminder, for example "i couldn't do today", the message always goes to the coach, never to the goals. The coach is told which day's card it was, and lays out the choices for that day: `excuse` (sick or travelling), `swap` to a later optional day, or let it close as a miss and what that would cost. It never checks anyone in itself. This works because Meta's webhook says which message was quoted (`context.id`), and the app looks that up in the `messages` container, where every sent message is stored with its request id. A number that's in no pact and not on the weekly planner is told it isn't signed up, without calling the model. Without the planner set up, questions get a short note instead of an answer, and check-ins still work.

<a id="routing"></a>**How messages are routed.** Each message from a member goes through two steps:

1. **Exact commands first (no AI, instant, free):**
   - The card's buttons.
   - `done`, `steps`, `swap`, `excuse`.
   - `score …`.
   - `cheer …` or `kudos …`. `cheers` counts only with a partner's name after it ("cheers to hari"); otherwise it might just mean thanks.
   - `stats`, `usage`, `paid`, `help`.
   - `plan my week`, `goals`, and anything during a planning conversation.
2. **Everything else goes to the AI router** (`src/chat/router.ts`, deployment `ROUTER_MODEL`). It reads the message, a short summary (partners, today's workout and check-in, this week's goal titles, which message was quoted) and the last few messages. Then it picks one feature and the app runs it:

   | Route | What the app does | Example |
   |---|---|---|
   | `checkin` | Checks in: done, steps, swap or excuse, for today or yesterday. Only when the router is *sure*; if not, the coach explains the choices | "finished my workout", "sick today, excuse me" |
   | `score` | Records a challenge result | "142 pushups", "plank 1:35" |
   | `cheer` | Cheers the partners it names | "Cheers to hari", "great job everyone" |
   | `paid` | Marks the debt paid. Only when the router is *sure* | "I donated to the food bank" |
   | `stats`, `usage`, `help` | The same reply as the command | "show my streak" |
   | `goals` | The goals AI logs or changes goals | "read zscaler 20 min", "what's left?" |
   | `coach` | The coach answers | "I couldn't do today", "how did Hari do?" |

   Some messages never go to the goals AI:
   - A reply quoting the workout card or the evening reminder goes to the coach instead, and a check-in from such a reply is for the card's day.
   - "I couldn't do today" goes to the coach, which explains `excuse`, `swap` or a miss. The router never excuses a day on its own.

   People on the weekly planner only get the same router. The pact's routes (check-in, score, cheer, paid, stats) get a short "that's for the workout pact" note.

If the router fails or no model is set up, the app falls back to the old path: goals first, then the coach. Every routed message logs `message routed` (3.5). Each routing call costs about 1,000 tokens (under a cent) and is counted as `router` in usage (3.8).

<a id="help"></a>**Help.** Daily Reps does two things, the workout pact and the weekly planner, and `help` shows each person the ones they use. `hi`, `hello`, `menu` and `?` get the same reply, since that's what a newcomer usually sends first.
- **A pact member** gets a short reply with both: *Your workout pact* (the essentials and where today stands, like "Thursday, a workout day: not done yet") and *Your weekly planner* (plan, log, check, and "This week: 2 of 5 goals finished").
- **Someone on the planner only** gets just the planner part.
- `help pact` (or `rules`) spells out the deal for that member's pact from its data: which days are required and optional, the stake and charity, when a day closes, every check-in word, and when messages come.
- `help planner` (or `help goals`) explains plan → log → check, the kinds of goal with an example each, and when the planner's messages come.

<a id="planner-only"></a>**Weekly planner without a pact.** Someone who wants only the weekly goals, without workouts or a stake, can use the planner on its own. You add them on a second setup page:
1. Open <http://localhost:8080/setup/planner> (or `<API_URL>/setup/planner` in Azure; the pact setup page links to it) and enter the same API key as on `/setup`.
2. **Add a person**: name, phone with country code, time zone, and when their morning focus may start (default 07:00).
3. **Ask them to text "hi" to the number.** Nothing is sent to them before that: until the goal templates (1.2) are approved, the app can only message people who wrote in the last 24 hours. Their "hi" gets the planner help.

From then on they get everything in *Weekly goals* above except the workout: planning, logging, `goals`, the goals page, the morning focus and the 21:00 check-in. Instead of the pact's Sunday summary they get a goals-only one on Sunday at 18:00 ("📊 Your week") with the same **Next week** preview and a nudge to plan next week. Questions go to the same GPT-5.5 deployment with planner-only instructions and their goals as facts. Pact words like `done`, `swap` or `paid` get a short note that those are for the workout pact.

How it fits together: everyone on the planner is one group with the id `planner`, so their goal weeks, links and AI usage (3.8) work exactly like a pact member's. That id is reserved: a pact named "Planner" gets `planner-pact`. A phone is in one pact **or** on the planner, never both (a pact already includes the planner); the server refuses the second with `409`. Removing someone keeps their goals: add them again under the same name to get them back. The list is one document, `planner:people`, in the Cosmos container `plans`, so it needs no new Azure resource.

Rules the server enforces: a phone can be in only one pact (so a reply always maps to one pact), and two people editing the same pact can't overwrite each other: the second save is refused and the page asks you to reload.

With the in-memory store, pacts and plans are gone when the server restarts. In Azure they're kept in Cosmos DB (containers `pacts`, `plans`, `checkins` and `goals`); open `<API_URL>/setup` (`azd env get-value API_URL`) and use the same API key as in 3.4.

<a id="setup-api"></a>The page only calls the JSON endpoints below, so you can also script them. All need `x-api-key`:

| Method and path | What it does |
|---|---|
| `GET /api/pacts` | `{ "pacts": [...] }` |
| `POST /api/pacts` | Create. Body: `{ name, members: [...], week: { mon: { slot }, … sun }, training: { minutes, notes }, startsOn }`; `startsOn` is `YYYY-MM-DD` or empty. Answers `201` with the pact, including its `id` (made from the name) and `version` |
| `GET /api/pacts/:id` | One pact, or `404` |
| `PUT /api/pacts/:id` | Replace. Same body plus the `version` you loaded. `409` if someone saved in between |
| `DELETE /api/pacts/:id` | `204` |
| `GET /api/pacts/:id/plans` | `{ planner: { configured, model }, current, next, plans: { "<monday>": plan or null } }`. `current` and `next` are the Mondays of this and next week |
| `POST /api/pacts/:id/plans/:monday/generate` | The AI planner writes that week. Body `{ "version": "..." }` when replacing an existing plan (else `409`). `503` if the planner isn't set up, `502` if it failed |
| `POST /api/pacts/:id/members/:memberId/test-card` | Send that member today's morning card now and wait for Meta. `200 { status: "sent" }`; `409` with a `message` when the week has no plan or the number replied STOP; `502` with Meta's reason when it refused (for example `132001`, the template isn't approved yet) |
| `PUT /api/pacts/:id/plans/:monday` | Save a week by hand. Body `{ days: { mon: { title, minutes, exercises: [{ name, detail, exerciseId }], notes }, … sun }, version }` (`version` only when the week exists; `exerciseId` is optional, see 3.7). `409` if it changed in between |
| `GET /api/exercises` | The exercise library (3.7): `{ exercises: [{ id, name, category }] }`. Empty until it's imported |
| `GET /api/usage` | What the AI cost this month, per pact and member (3.8), with the weekly planner's people as one more group (`id: "planner"`). `?month=YYYY-MM` for another month (UTC); `400` if it isn't one |
| `GET /api/planner/people` | The weekly planner's people (2.4, Weekly planner without a pact): `{ people: [{ id, name, phone, timeZone, focusTime }], version }`. `version` is missing while nobody has been added |
| `POST /api/planner/people` | Add one. Body `{ name, phone, timeZone, focusTime, version }` (`focusTime` defaults to `07:00`; `version` as loaded, left out the first time). `201` with `{ person, people, version }`. `409` if the list changed since it was loaded, or (`error: "phone_taken"`) the phone is in a pact or already on the planner |
| `PUT /api/planner/people/:id` | Change one. Same body. `404` for an unknown id |
| `DELETE /api/planner/people/:id?version=…` | Remove one; their goals are kept |

<a id="member-pages"></a>Two pages need no key; the signed code in the address is the key, and a wrong or expired one gets a page saying the link has expired:

- `GET /w/<code>`: the **Show me how** page a card links to (1.1). Works for 14 days.
- `GET /me/<code>`: a member's **track record** (2.4), sent when they text `stats`, after each Done, Steps or score, and with the Sunday summary. Works for 30 days.
- `GET /g/<code>`: a member's **goals page** (2.4, Weekly goals). Works for 7 days. The page reads and saves through two calls that use the same code:
  - `GET /api/goals/<code>?week=YYYY-MM-DD`: one week (this week when `week` is left out; any date finds its Monday). `{ name, today, thisWeek, nextWeek, weekStart, dates, editable, editableFrom, goals, days, log, version, progress, weeks, years, linkYear }`. `version` is missing when the week isn't saved yet; `weeks` lists earlier weeks with how many goals were hit. `years` holds the resolution years the page shows, each `{ year, resolutions, progress, version }`: this year, plus next year from December 15. `linkYear` is the year this week's goals count toward.
  - `PUT /api/goals/<code>/weeks/<monday>`: save that week. Body `{ goals, days, log, version }` (`version` only when the week exists). Only this week and next week (`400` otherwise); days before today keep their plan; entries are kept only for days so far, never for a workout goal. `409` if the week changed since it was loaded, `400` with `error` for anything invalid.
  - `PUT /api/goals/<code>/year/<year>`: save that year's resolutions (2.4, New Year resolutions). Body `{ resolutions, version }` (`version` only when the year exists). Only this year, and next year from December 15 (`400` otherwise). Things logged straight to a resolution that was removed go with it. `409` if the year changed since it was loaded, `400` with `error` for anything invalid. Answers with the page's view, like the week save.

Only this week and next week can be generated or saved (`400` otherwise).

Invalid input gets `400` with `issues: [{ path, message }]`, where `path` is like `members.0.phone`. A phone already in another pact or on the weekly planner gets `409` with the same shape.

### 2.5 Tests

```bash
npm test          # unit + route tests
npm run typecheck
```

## 3. Deploy to Azure

Before you start:
- Use the **permanent** token (section 1, step 4). A 24-hour token stops working shortly after you deploy.
- Make sure local sending works (section 2.2). Deploy uses the same values as `.env`.

Costs roughly **$10–20/month**, mostly the app replica that is always running and the container registry. The scheduled job and Cosmos DB (serverless) cost cents at this volume. These are estimates. Docker is not needed locally, because the image is built in Azure (ACR remote build).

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

`azd up` provisions everything in `infra/` (Bicep), builds the image in ACR and deploys the app. At the end it prints `WEBHOOK_URL` and `API_URL`. Run `azd env get-values` to see them again.

**On a brand-new environment, run `azd provision` once more after the first `azd up`.** The scheduled job runs the app's image, and on the very first provision no image exists yet, so the job is only created on the next provision.

To redeploy after a code change, push to `main` (section 4) or run `azd deploy`. After a change in `infra/`, run `azd provision`.

**Why `azd provision` doesn't roll the app back:** CI deploys new images without updating your local azd environment, so the image name stored there goes out of date. Before every provision, a hook (`infra/hooks/current-image.*`) looks up the image the app is running and stores it, so provisioning keeps it and gives the same image to the scheduled job.

**After a manual `azd deploy`**, the scheduled job still runs the previous image. That's harmless (it only calls `/internal/tick`), and the next CI deploy or `azd provision` brings it up to date.

### 3.4 Point Meta at Azure

1. Meta → WhatsApp use case → **Configure Webhooks**: set the **Callback URL** to `WEBHOOK_URL`, keep the same **Verify token**, then **Verify and save**. Your `messages` subscription stays as it is.
2. Send a test message to the Azure API. It's the same request as in 2.2, but against `API_URL`. Run all of it, also in a new terminal:
   ```powershell
   $apiUrl = (azd env get-value API_URL)
   $apiKey = (Select-String -Path .env -Pattern '^API_KEY=(.*)').Matches[0].Groups[1].Value   # from .env, not printed
   Invoke-RestMethod -Method Post -Uri "$apiUrl/api/notifications" `
     -Headers @{ 'x-api-key' = $apiKey; 'Idempotency-Key' = 'azure-1' } `
     -ContentType 'application/json' `
     -Body '{"to":"15551234567","template":{"name":"hello_world","language":"en_US"}}'
   # → requestId : azure-1
   ```
   - Replace `15551234567` with your own verified test number: country code, digits only.
   - Use a new `Idempotency-Key` for each test (`azure-2`, `azure-3`, …). A reused key is accepted but not sent again.
   - The app's log should show `notification queued`, then `notification sent`.
   - `azd` not recognized: the terminal has an older PATH than Windows. Quit VS Code completely and start it again. If that isn't enough, sign out of Windows and back in.
   - Don't run `$apiKey` on its own: that prints the key. `$apiKey.Length` shows that it's set without showing it.
3. To check that webhooks arrive, click **Test** on `messages` in Meta, then look at the logs: `az containerapp logs show -n <ca-api-name> -g rg-daily-reps-dev --follow`.
4. **Link the WhatsApp Business Account to the app.** The Callback URL says *where* events go, but Meta only sends a WhatsApp Business Account's events to apps it is linked to. The dashboard's **Test** button skips this check, so it can pass while real messages, taps and delivery statuses never arrive. Sending works either way, so a missing link looks like "cards arrive, taps get no answer, the log has no `webhook events saved`". To check and fix it, use the WhatsApp Business Account ID (API Setup, *Messaging account ID* under the test number; not a secret) and your permanent token from `.env`:
   ```powershell
   $waba  = '<WhatsApp Business Account ID>'
   $token = (Select-String -Path .env -Pattern '^WHATSAPP_ACCESS_TOKEN=(.*)').Matches[0].Groups[1].Value   # not printed
   $url   = "https://graph.facebook.com/v23.0/$waba/subscribed_apps?access_token=$token"
   (Invoke-RestMethod $url).data.whatsapp_business_api_data.name   # is daily-reps listed?
   Invoke-RestMethod -Method Post $url                              # if not: link it → success : True
   ```
   Once linked, a tap on a morning card shows `webhook events saved`, then `check-in`, in the log within seconds. You do this once per WhatsApp Business Account (again if you move to a real number on another account).

### 3.5 Where to see the logs

The app (`ca-api-*`; the name is from before it did everything) logs a message's whole journey. The scheduled job (`job-tick-*`) logs one line per run.

| Log line | Where | Meaning |
|---|---|---|
| `notification queued` | app | Your `/api/notifications` request was saved to the outbox |
| `notification sent` | app | Meta accepted the message |
| `work item failed; the next sweep retries it` | app | A temporary failure; the next tick retries it |
| `work item failed` | app | Given up: a permanent error or 5 failed attempts; `err` says why |
| `webhook events saved` | app | A webhook from Meta passed the signature check and was saved to the inbox |
| `inbound message received` / `delivery status` | app | The webhook was processed |
| `tick` | app | A sweep ran; `result` has the counts per box |
| `tick done` / `tick failed` | job | The job's call to `/internal/tick` |
| `week planned` / `week plan failed; the next tick retries` | app | The AI planner wrote (or couldn't write) a pact's week. See 3.6 |
| `morning card queued` | app | A member's card for today was put in the outbox; `notification sent` follows when Meta accepts it. The `tick` line's `result.cards` counts them |
| `no plan for this week yet; the card waits for the next tick` | app | A card is due but the week has no plan. Generate or write it on the setup page |
| `test card sent` | app | **Send a test card** worked |
| `day missed` | app | A required day closed with nothing logged; an IOU was recorded and everyone was told |
| `paid` | app | A member sent PAID. `changed: false` when they owed nothing |
| `model usage` | app | One call to the AI model: `feature`, `model`, `pact`, `member` and its tokens (3.8). `could not record model usage` means the count was lost, not the reply |
| `evening reminder queued` / `weekly summary queued` | app | The 20:00 reminder or the Sunday summary was put in the outbox. The `tick` line's `result.routine` counts reminders, misses and summaries |
| `routine failed for a member; the next tick retries` | app | Closing days, a reminder or a summary failed for one member; `err` says why |
| `score` / `cheer` / `record link sent` | app | A member sent a challenge score, a cheer, or `stats` (2.4) |
| `goal planning started` / `goal planner asked` / `goal plan proposed` / `goal week set` | app | A member is planning their weekly goals in the chat (2.4, Weekly goals) |
| `goals carried over` | app | A new week was filled from last week (2.4, Weekly goals): `goals` carried, how many of them are `tasks`, and how many were `left` behind (to-dos done) |
| `goals updated` / `goal focus queued` / `goal check-in queued` | app | A member logged or changed goals by text; a morning focus or evening check-in was queued (`how`: `text` or `template`). The `tick` line's `result.goals` and `result.goalsCheckIn` count them, and `outsideWindow` counts members skipped for being outside the 24-hour window without the goal templates. `goal intake failed` / `goal planner failed` (error): the model call failed and the member was asked to resend |
| `goal week saved from the page` | app | A member saved their week on the goals page |
| `resolution planning started` / `resolution planner asked` / `resolutions proposed` / `resolutions set` | app | A member is setting a year's resolutions in the chat (2.4, New Year resolutions). `resolution planner failed` (error): the model call failed and they were asked to resend |
| `resolutions saved from the page` | app | A member saved a year's resolutions on the goals page |
| `year review queued` | app | A member's monthly resolutions review went in the outbox (`month` is the month reviewed). The `tick` line's `result.yearReview` counts them (and `outsideWindow`) |
| `goal summary queued` | app | A planner-only person's Sunday summary went in the outbox. The `tick` line's `result.goalsSummary` counts them (and `outsideWindow`) |
| `planner person added` / `planner person updated` / `planner person removed` | app | Someone changed the weekly planner's people on `/setup/planner` |
| `help` | app | Someone asked for help; `topic` is `main`, `pact` or `planner` |
| `check-in` | app | A member tapped a button or sent done / steps / swap / excuse. `action`, `date`, and `changed: false` when nothing changed (already done, no optional day left, …) |
| `coach answered` / `coach could not answer` | app | A question went to GPT-5.5. On failure the member is told to try again; `err` says why |
| `usage sent` | app | A member asked for their AI use (`usage`, "my token usage?"); the app answered from the stored tokens |
| `message routed` | app | The AI router picked a feature for a message: `route`, `sure`, the check-in `action` and `day` when it's one, and `ms`. Never the message text. `router failed; falling back…` means the old path answered (goals, then the coach) |
| `reply to the workout card` | app | A member quoted their workout card or reminder; the message went to the coach (`date` is the card's day) |
| `message from a number in no pact` | app | Someone in no pact and not on the weekly planner wrote to the number |

**Terminal (live):**
```powershell
az containerapp logs show -n <ca-api-name> -g rg-daily-reps-dev --follow --format text
```
Use `--tail 50` instead of `--follow` for the last 50 lines. `az containerapp list -g rg-daily-reps-dev -o table` lists the app name. For the job's runs: `az containerapp job execution list -n <job-tick-name> -g rg-daily-reps-dev -o table`.

**Azure Portal (live):** [portal.azure.com](https://portal.azure.com) → resource group `rg-daily-reps-dev` → open `ca-api-…` → **Monitoring → Log stream**. For the job, open `job-tick-…` → **Execution history**.

**What's stuck or failed:** Cosmos DB `cosmos-…` → **Data Explorer** → `whatsapp` → `outbox` (or `inbox`) → **New SQL Query**: `SELECT * FROM c WHERE c.state != "done"`. `lastError` says what went wrong. Items are deleted automatically 30 days after their last change.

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
| Container Apps env + `ca-api-*` | The app: public HTTPS, always at least 1 replica so Meta's webhooks never wait for a cold start, up to 5 |
| Container Apps Job `job-tick-*` | The scheduled job: every 15 minutes (UTC) it runs the app image with `node dist/tick.js`, which calls `POST /internal/tick` and exits. Billed only for the seconds it runs |
| User-assigned managed identity | Used by the app and the job for ACR, Key Vault, Cosmos and Azure OpenAI. No connection strings or keys anywhere |
| Key Vault | WhatsApp token, app secret, verify token, API key (referenced by the app and job, not copied into them) |
| Azure OpenAI `oai-*` | `gpt-5.5` for the planner and the chat coach, and `gpt-image-2.5-sunburst` for making the exercise animations (sections 3.6, 3.7). Called with identities; keys are off |
| Cosmos DB (serverless) | `inbox` / `outbox` (work in progress, kept 30 days), `messages` (status per wamid), `contacts` (opt-out, last inbound time), `pacts` (the groups made on the setup page), `plans` (each pact's workouts, one item per week), `checkins` (Done / Swap / Excuse, one item per member and day), `goals` (each member's weekly goals, plan and what they logged, one item per member and week) |
| Log Analytics + Application Insights | Logs, traces, request metrics |
| Container Registry | Images |
| Storage account `st*`, container `exercise-gifs` | The exercise animations the Show me how page shows (3.7). One loads for anyone with its exact address, which the page needs; the container can't be listed. Your `az login` identity can upload; the app only links to them |

**Rotating a secret** (for example a new access token, or a new verify token):
1. Put the new value in `.env` and run `azd env set <KEY> <value>`. The `foreach` loop in 3.2 does this for all keys.
2. Run `azd provision` to write it to Key Vault. (`azd deploy` alone doesn't touch secrets.)
3. The app caches Key Vault values for up to about 30 minutes. To use the new value right away, restart it:
   ```powershell
   foreach ($app in az containerapp list -g rg-daily-reps-dev --query "[].name" -o tsv) {
     $rev = az containerapp show -n $app -g rg-daily-reps-dev --query properties.latestRevisionName -o tsv
     az containerapp revision restart -n $app -g rg-daily-reps-dev --revision $rev
   }
   ```
4. **Verify token only:** also paste the new value into Meta → Configure Webhooks → **Verify token** and click **Verify and save**. Meta only uses it for that handshake, so the existing subscription keeps working in the meantime.

Your own `az login` account can't read Key Vault secrets, by design. Only the managed identity can.

**Local dev against Azure resources:** set `STORE_DRIVER=cosmos` and `COSMOS_ENDPOINT` (from `azd env get-values`) in `.env`. Your `az login` identity was given access during provisioning. Careful: the local server then shares the inbox and outbox with Azure, so either one may pick up the other's pending items.

### 3.6 The AI planner (Azure OpenAI)

`azd provision` creates an **Azure OpenAI** resource (`oai-*`) in your subscription with two model deployments:

| Deployment | Job |
|---|---|
| `gpt-5.5` | Writes each week's workouts, answers members' questions in the chat, and routes chat messages (`PLANNER_MODEL`, `ROUTER_MODEL`) |
| `gpt-image-2.5-sunburst` | Draws the middle pose for each exercise animation (3.7), only when you run that script on your PC. The app never calls it. About one image a minute; billed per image |

- **Why Azure OpenAI and not Claude:** Claude on Azure is sold through Azure Marketplace, which Visual Studio (credit) subscriptions can't buy from. Azure OpenAI is sold by Microsoft directly, so it runs on your credits.
- **Cost:** pay per token, taken from your monthly credits; an idle deployment costs nothing. A week's plan is a few thousand tokens, and an answer in the chat about as much, so it's small. The app counts every call's tokens and what they cost, per member (3.8). The deployment's *capacity* (50) is a rate limit in thousands of tokens per minute, not something you pay for.
- **No keys.** Key sign-in is turned off on the resource. The app signs in with its managed identity (role *Cognitive Services OpenAI User*, only allowed to call models); provisioning gives you the same role, for local runs.
- **US only:** the deployments are *Data Zone Standard*, so requests are processed inside the US data zone.

**Use it locally:** put `AZURE_OPENAI_ENDPOINT` from `azd env get-value AZURE_OPENAI_ENDPOINT` into `.env`, make sure `az login` is current, and restart `npm run dev`. The `started` log line then shows `planner: gpt-5.5` and `coach: gpt-5.5` instead of `off`. A new role can take a few minutes to apply; until then generating answers 502 and the log shows a 401 from Azure OpenAI.

**What the planner writes.** It plans the week as a whole: each day gets one focus that fits its kind, and the days build an arc (for example slow strength, legs and balance, core and mobility, recovery, full body, then the challenge) without hitting the same muscles hard two days running. Each session has a shape: warm-up, rounds or a circuit, then a finisher or cool-down, with tempo and holds where they help (*3 s down, 1 s up*). It's told which week of the pact this is (counted from **Morning cards start on**) and shown the last 3 weeks with their reps and times, so it makes each week a little harder and sometimes repeats a past challenge so you can beat your own score. Each exercise's sets and reps are kept short, because the morning card lists them. The longer how-to (rounds and rest, how to score a challenge, easier and harder versions) goes in the day's notes, which are on the Show me how page. Each day also gets a **Calm your mind** practice of 2–3 minutes for after the session (box or 4-6 breathing, counting breaths, a body scan, a gratitude pause), matched to the day and varied across the week; it's on the Show me how page. The planner is given the challenge scores members texted in (2.4): when it repeats a challenge it names each member's score to beat, and every challenge's notes say what to text. Every 4th week of the pact the challenge is a fixed **checkpoint** (most push-ups in one set, then the longest plank), so progress shows on the track-record page. It runs at *high* reasoning effort, so a week can take a minute or so.

**Make it personal through the training brief.** The planner knows only what the pact says. Who the group is (*we're twin brothers in different cities*), what you want (*more core strength, better sleep*), and what to track (*a weekly checkpoint: max push-ups and plank*) all go in **Training brief for the AI planner**, and the plan uses them.

The app logs `week planned` (with the model and how long it took) for each week written, and `week plan failed; the next tick retries` when the planner can't be reached.

### 3.7 Exercise animations (the exercise library)

The Show me how page (1.1) shows, for each exercise in the **exercise library**: the exercise's title, kind and muscles; a short looping clip, **Animated (AI-made)**, with the **Real photos** clip folded under a **See real photos** line the member taps to open (two moving clips next to each other were tiring to watch, and the folded one isn't downloaded until it's opened); a one-line summary; the steps, each with a short name and an explanation (under **How to do it**); and one form tip. The library is about 180 **bodyweight** exercises: strength moves (squats, push-ups, lunges, planks, dips, pull-ups), stretches for light days, and jumps for challenge days. With a library, the AI planner picks exercises from it whenever one fits, so most planned exercises have an animation; for anything it lacks (a walk, a wall sit) it writes its own and the page shows no animation. On the setup page the exercise field suggests library names; an exercise typed by hand gets its animation only when its name matches one exactly.

**Until you import it, the library is empty** and everything works as before: the planner writes whatever exercises it likes, and the page shows them without animations.

**Where it comes from.** [free-exercise-db](https://github.com/yuhonas/free-exercise-db) (public domain, Unlicense; thanks to its authors) has each exercise's name, steps and **two photos**, the start and end position. A script on your PC turns the two photos into an animation:
1. It asks **`gpt-image-2.5-sunburst`** (your Azure OpenAI resource, 3.6) for a third photo: the same person in the same room, halfway through the movement.
2. **RIFE**, a free AI frame-interpolation tool that runs on your PC, fills in smooth frames from start to middle to end.
3. It saves a looping **animated WebP** (like a GIF but about 10 times smaller, ~100–300 KB; every phone browser plays it): hold, move, hold, move back.
4. It also saves the **Real photos** clip: the two photos fading into each other, with no AI. It's free, and shows the real start and end positions behind the AI's smoother version, under **See real photos**.

The text comes from `gpt-5.5` (the planner's model), which rewrites the dataset's long instructions into a clean title, a summary, 3–5 named steps and a tip.

**This is all done once.** The clips and text are kept in `.cache/` (git-ignored), uploaded once, and written into `data/exercises.json`. The app only links to them and never calls the image model. Re-running any step only makes what's missing, so nothing is paid for twice. Making all the clips costs a few dollars in image calls and takes about 3 hours, because the image deployment allows about one image a minute; the text costs cents.

**Steps** (all on your PC, in the repo folder):

1. **Tools, once:** Python 3.12+ with Pillow (`pip install pillow`), ffmpeg on PATH (`winget install Gyan.FFmpeg`), and RIFE: download `rife-ncnn-vulkan-…-windows.zip` from [its releases](https://github.com/nihui/rife-ncnn-vulkan/releases) (MIT licence; it's large because it holds several models) and unzip it anywhere. It runs on any GPU with Vulkan, including laptop Intel and AMD graphics. Make sure `az login` is current.
2. **Make the animations.** Try a few first, then all:
   ```powershell
   python -I scripts/animations/make.py --rife C:\tools\rife-ncnn-vulkan-20221029-windows --only Bodyweight_Squat,Pushups
   python -I scripts/animations/make.py --rife C:\tools\rife-ncnn-vulkan-20221029-windows
   ```
   It prints a line per exercise and writes `.cache/animations/out/review.html`. If it stops (sleep, network), run it again: finished ones are skipped and no image is paid for twice.
3. **Write the text** (a few minutes):
   ```powershell
   npm run describe-exercises
   ```
   It writes `.cache/animations/text/<id>.json` per exercise. To redo one, delete its file and run it again, or run `npm run describe-exercises -- --only <id>`. An exercise without text still gets the dataset's own steps.
4. **Review.** Open `review.html`: every AI animation and real-photos clip next to the start photo, the generated middle and the end photo. Exercises where Azure's content filter refused the middle pose are marked; they use plain interpolation instead. If one looks wrong, delete its folder `.cache/animations/work/<id>` and its `.cache/animations/out/<id>.webp`, then run `make.py --only <id>` for a fresh middle pose. To leave an exercise out of the library, delete its `.webp`.
5. **Create the storage for the clips** (once). This adds a storage account (a few cents a month for ~30 MB), so it's a `provision`:
   ```powershell
   azd provision
   azd env get-value EXERCISE_GIFS_URL    # https://st….blob.core.windows.net/exercise-gifs
   ```
6. **Import.** Put `EXERCISE_GIFS_URL` in `.env` (an address, not a secret), then:
   ```powershell
   npm run import-exercises -- --dry-run   # how many exercises have clips and text
   npm run import-exercises                # uploads the clips, writes data/exercises.json
   ```
   A new role can take a few minutes to apply; until then the upload fails with *AuthorizationPermissionMismatch*.
7. **Commit `data/exercises.json`** on a branch and merge it: the deploy picks it up. The `started` log line shows `exercises: <count>`. Next week's plan (or **Regenerate**) uses the library.

Plans made before the import have no library ids, so their page shows no animations. Regenerate a week, or retype an exercise as its library name, to add them.

### 3.8 What the AI costs, per member

Every call the app makes to the model is counted, so you can see what each member costs and, later, set limits per member. Five things call the model:

| Feature | When | Charged to |
|---|---|---|
| `router` | A chat message that no exact command matched is read, to pick the feature it's for (about 1,000 tokens) | That member |
| `coach` | A member asks a question in the chat | That member |
| `goal-plan` | A member plans their week of goals ("plan my week") | That member |
| `goal-intake` | A member texts in what they did, or a change to their goals | That member |
| `week-plan` | The weekly workout plan is written (on a tick, or **Generate** on the setup page) | The pact: split evenly across its members |

**What's recorded.** Each answer from Azure OpenAI says how many tokens it used: *input* (what was sent: the instructions, the pact's facts, the recent chat), the part of the input that was *cached* (sent recently, so it costs a tenth), and *output* (what the model wrote, including its hidden *reasoning*). The app adds these up per member, per feature and per day, in one document per pact per month (UTC months, like the Azure bill), in the `plans` Cosmos container with the id `usage:<pact id>:<YYYY-MM>`. It stores tokens, never dollars, so a price change doesn't rewrite past months. Calls that came back incomplete or refused are counted too (`failed`), because Azure bills their tokens all the same. Nothing members wrote is copied into it: only the counts.

**What it costs.** Dollars are worked out when you look, from the price table in `src/usage/model.ts`. It holds the list prices (US dollars per million tokens) for the app's deployment, `gpt-5.5` on *Data Zone Standard* in eastus2: input $5.50, cached input $0.55, output $33. Visual Studio credits are charged at list price. A model with no price there is counted but shows in the report's `unpriced`.

To check the prices, or to add a new one when Microsoft changes them, ask Azure's public price list (no sign-in needed):

```powershell
$f = "armRegionName eq 'eastus2' and contains(meterName, '5.5')"
(Invoke-RestMethod ("https://prices.azure.com/api/retail/prices?`$filter=" + [uri]::EscapeDataString($f))).Items |
  Select-Object meterName, retailPrice | Format-Table
```

The rows for this deployment have **`Dz`** (Data Zone) and **`ShortCo`** (short context) in their name: `inp` is input, `cd inp` cached input, `opt` output. A new price gets a new entry with the date it starts (`since`); older months keep the old one.

**See it.** `GET /api/usage` with the `x-api-key` header (`API_KEY`) gives this month; `?month=2026-11` an earlier one:

```powershell
$apiUrl = (azd env get-value API_URL)   # Azure; http://localhost:8080 for npm run dev
$apiKey = (Select-String -Path .env -Pattern '^API_KEY=(.*)').Matches[0].Groups[1].Value   # from .env, not printed
$u = Invoke-RestMethod -Uri "$apiUrl/api/usage" -Headers @{ 'x-api-key' = $apiKey }
$u.pacts | ForEach-Object { $_.members } | Select-Object name, cost, share | Format-Table
$u.total
```

For each pact it lists every member with `own` (their own calls, by feature: calls, failed, tokens and cost), `share` (their part of the pact's weekly plan) and `cost` (both together), plus the pact's `shared` cost and the month's `total`. Someone removed from a pact still shows, as *(removed)*, with what they used before.

**Check it against the bill.** Once a month, compare `total.cost` with **Cost Management** in the Azure portal, filtered to the `oai-*` resource. They should be within a few percent. The bill can be higher because it also has calls the app doesn't count: `npm run dev` with `AZURE_OPENAI_ENDPOINT` set (those go to the in-memory store), the scripts in 3.7, and the image model. A bigger gap means a model call that isn't metered.

**In the chat.** A member can text `usage` (or ask "what is my token usage?", "how many tokens have I used?", "what does my AI cost?") to get their own month. The app writes the reply itself from the stored tokens and the same price table, without calling the model, so the reply costs nothing and its numbers are exact:

```
🤖 Your AI use in December 2026
- 2 replies from the AI · 234k tokens (220k in, 14k out)
- questions 1 · goal logs and changes 1
- Cost: $2.00 ($1.67 your messages + $0.33 your share of the weekly workout plan)
- Today (UTC): 1 reply · 24k tokens
```

Members see only their own use, never anyone else's. Any message with "token" in it counts, and so does "usage" on its own or after "my", "AI" or "token". "AI" next to cost, spend or bill counts too. A goal like "cut my phone usage" doesn't trigger it. The coach sends any other wording to `usage`. People on the weekly planner get the same, charged to the group `planner`.

Each call is also logged as `model usage`, with the pact and member ids, the feature and the tokens (3.5), so single calls can be found in Log Analytics.

The Meta side is not counted: Meta charges per template message only once a payment method is added in WhatsApp Manager. Limits per member are not built yet; this is the data they'll be based on.

## 4. CI/CD (GitHub Actions)

For an animated walkthrough of the pipeline (push to main, pull requests, failing tests, OIDC sign-in, provisioning, rollback), open [docs/cicd.html](docs/cicd.html) in a browser.

`.github/workflows/ci.yml` runs typecheck, tests and build on every push and PR. On a push to `main`, once the secrets and variables below are set, it also runs `azd deploy` (code only) in the GitHub environment `production`, then points the scheduled job at the new image (azd only updates the app).

To redeploy without a new commit: **Actions** → **ci** (left sidebar) → **Run workflow** → branch `main`. Pull requests only build; they never deploy.

**How GitHub signs in to Azure:** GitHub gets a short-lived token from Azure for each run, through OIDC (a "federated credential"). No Azure password or key is stored in GitHub.

**What it can do:** the app registration `daily-reps-github` has:
- **Contributor** on `rg-daily-reps-dev` only, so it can build the image and update the app and the scheduled job;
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

**One deploy at a time:** the deploy job uses a `concurrency` group, so two quick pushes queue up instead of updating the app at the same moment (which fails with `409 ContainerAppOperationInProgress`).

## Layout

```
src/
  main.ts               entry: wires the store, runner and HTTP server
  tick.ts               entry for the scheduled job: POST /internal/tick, then exit
  config.ts             zod-validated env
  api/                  Fastify server: webhook (verify + signature), notifications, /internal/tick,
                        pacts.ts: /setup page and /api/pacts; plans.ts: /api/pacts/:id/plans;
                        cards.ts: the test card; icons.ts: /favicon.ico and /icons/*;
                        workout-page.ts: the Show me how page at /w/<code>;
                        record-page.ts: the track-record page at /me/<code>;
                        goals-page.ts: the goals page at /g/<code> (web/goals.html) and /api/goals/<code>;
                        planner.ts: the /setup/planner page and /api/planner/people;
                        usage.ts: /api/usage
  pact/                 model.ts: the pact shape and its validation
  card/                 card.ts: fills the workout_card_v2 template; link.ts: the signed Show me how, track-record and goals codes;
                        service.ts: whose card is due on each tick, test sends
  exercise/             catalog.ts: the exercise library (data/exercises.json); dataset.ts: turns
                        free-exercise-db into it
  checkin/              model.ts: a day's record (check-in or miss) and the day rules; service.ts: Done / Steps / Swap / Excuse, PAID;
                        record.ts: a member's streaks, rate and every day since the start;
                        score.ts: challenge scores ("score plank 1:35") and personal bests
  chat/                 conversation.ts: every message that isn't STOP/START (check-ins, help, questions), for pact
                        members and planner-only people; help.ts: what "help", "help pact" and "help planner" say;
                        coach.ts: GPT-5.5 answers questions from the pact's (or the planner's) facts and the recent conversation
                        router.ts: picks the feature for a message no exact command matched (cheer, check-in, goals, coach…)
  planner/              model.ts: people on the weekly planner without a pact, shown to the goals code as the pseudo
                        pact "planner"; directory.ts: finds them by phone
  goals/                model.ts: weekly goals (count, time, days, daily, task, feel, workout) and their progress;
                        planner.ts: GPT plans the week in the chat and reads what members text in;
                        service.ts: the planning conversation, logging and changes, "goals", the morning focus,
                        the evening check-in, the planner-only Sunday summary, the goals page's reads and saves
  notify/               notifier.ts: text inside the 24-hour window, the approved template outside it
  routine/              service.ts: on each tick, evening reminders, closing days into misses, Sunday summaries
  plan/                 model.ts: one week of workouts; planner.ts: GPT on Azure OpenAI writes it;
                        service.ts: generate, save edits, fill in missing weeks on each tick
  todo/                 conversation.ts: messages to the to-do number (1.3)
  work/                 handlers.ts: what to do with an inbox / outbox item (sends templates and text replies,
                        routes each message to the workouts or to-do conversation by the number it was sent to)
                        runner.ts: run items now, retry pending ones on a sweep, give up after 5 tries
  whatsapp/             Graph API client (retry/backoff), webhook types, signature check;
                        lines.ts: the two numbers (workouts, to-do) and per-number contact ids
  usage/                model.ts: tokens per member and pact per month, and the price table; meter.ts: counts each
                        model call; report.ts: turns a month into dollars per member (3.8)
  store/                Store interface (inbox, outbox, statuses, contacts, pacts, plans, check-ins, goals, usage): memory | Cosmos DB
web/                    setup.html: the pact setup page (plain HTML + script, served at /setup);
                        planner.html: the weekly planner's setup page (served at /setup/planner);
                        goals.html: a member's goals page (served at /g/<code>, reads and saves through /api/goals);
                        privacy.html: the privacy policy Meta asks for (served at /privacy)
  icons/                the app icon: icon.svg (page header and browser tab), favicon.ico, apple-touch-icon.png
                        (phone home screen), app-icon-1024.png (Meta app icon, business profile photo).
                        Served by src/api/icons.ts at /favicon.ico and /icons/<file>; only those four files
data/                   exercises.json: the exercise library, written by scripts/import-exercises.ts (3.7)
scripts/                animations/make.py: make the exercise clips (3.7); describe-exercises.ts: write their text;
                        import-exercises.ts: upload the clips and write data/exercises.json
infra/                  Bicep (main.bicep → modules/resources.bicep, modules/containerapp.bicep)
  hooks/                preprovision hook: keep the running image when provisioning
```

## Notes and best practices built in

- Webhook signatures (`X-Hub-Signature-256`) are checked with HMAC-SHA256 over the **raw** body, using a timing-safe compare.
- The webhook returns 200 only after the events are saved to the inbox. If saving fails it returns 5xx, so Meta retries the delivery.
- Webhooks can be delivered more than once and in any order. Each event's inbox id comes from Meta's message id (and status), so a repeat is saved once; status updates are stored so that replaying them changes nothing.
- An item is claimed before each attempt, so two attempts never run it at the same time. A claimed item that isn't finished within 5 minutes (the process died) can be claimed again.
- One gap, as with any queue: if Meta accepts a send but the answer is lost (a timeout), the retry sends it again.
- `Idempotency-Key` on `/api/notifications` prevents double sends when callers retry.
- Phone numbers are masked in logs, and secret headers are redacted.
- The Graph API version is set by `GRAPH_API_VERSION`. Meta retires versions about 2 years after release.
- Next steps to consider: replace the API key with Entra ID auth, or put API Management in front. Add a way to retry `failed` items. Alert on `failed` statuses and failed work items.
