# GitHub App setup (development)

Liman talks to GitHub through a **GitHub App**, not an OAuth App: it signs users in with the App's user authorization, reads repositories with short-lived installation tokens and receives webhooks for the repositories the App is installed on. Development uses its own App, `liman-dev-06`, so nothing here touches a production App.

This guide creates the App, stores its credentials outside the repository and checks that GitHub can deliver webhooks. It takes about ten minutes.

Production gets a separate App (phase 4) with `https://` URLs and its own key and secrets. Never reuse the development credentials there.

## Values used below

| Setting         | Value                                             |
| --------------- | ------------------------------------------------- |
| App name        | `liman-dev-06` (names are global on GitHub)       |
| Homepage URL    | `https://github.com/Enesyldrm00/Liman-Mini-Pass`  |
| Callback URL    | `http://liman.localhost/api/auth/github/callback` |
| Setup URL       | `http://liman.localhost/api/github/setup`         |
| Webhook URL     | your smee.io channel (step 1)                     |
| Private key     | `secrets/app.pem`                                 |
| Who can install | Only this account                                 |

The callback and setup URLs point at the local stack (`pnpm stack:up`), where Traefik sends `liman.localhost/api/*` to the API. Sign-in (the callback) works since 0.7 and the setup endpoint since 0.8; the webhook receiver arrives in 1.2.

## 1. Create a smee.io channel

GitHub cannot reach `localhost`, so in development webhooks go through [smee.io](https://smee.io), which relays them to a local client.

1. Open <https://smee.io/new>. You land on a channel page; its address is your channel URL (`https://smee.io/<random>`).
2. Keep the tab open: deliveries show up there live.

Treat the channel URL as private. The channel page shows every delivery with its headers, so anyone who has the URL can:

- read the payloads (repository names, commit messages);
- **replay** a delivery: post a captured body and its `X-Hub-Signature-256` back to the channel. The signature still matches, because HMAC only proves the body came from GitHub, not that it is new. Liman's webhook endpoint (1.2) drops repeated deliveries, but `X-GitHub-Delivery` is not covered by the signature and duplicate records are kept for 7 days, so the signature check alone does not stop a replay.

What they cannot do is send a body GitHub never signed or change one; Liman rejects those (ROADMAP section 13). The URL goes only into `.env`, never into a committed file. If it leaks, open a new channel (see [Rotating credentials](#rotating-credentials)).

This is a development-only exposure: the production App sends webhooks straight to Liman over HTTPS, with no relay in between.

The local client that forwards the channel to the API is added in 1.2, together with the webhook endpoint. For this step the channel page is enough.

## 2. Create the App

Go to **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App** (<https://github.com/settings/apps/new>) and fill in the form from top to bottom.

**Basic information**

- **GitHub App name:** `liman-dev-06`. App names are global on GitHub and `liman-dev` was already taken. If you set up another App and this name is taken too, pick another one and use it as `GITHUB_APP_SLUG`.
- **Homepage URL:** `https://github.com/Enesyldrm00/Liman-Mini-Pass`

**Identifying and authorizing users**

- **Callback URL:** `http://liman.localhost/api/auth/github/callback`
- **Expire user authorization tokens:** leave checked. Liman uses the user token only during the request that receives it and never stores it.
- **Request user authorization (OAuth) during installation:** leave **unchecked**. When it is checked, GitHub disables the Setup URL and sends users to the callback URL after installing. Liman's setup endpoint sends the user through sign-in, which syncs installations from GitHub with the user's own token (ADR-0002).
- **Enable Device Flow:** leave unchecked.

**Post installation**

- **Setup URL:** `http://liman.localhost/api/github/setup`
- **Redirect on update:** check it, so changing the repository selection later also returns to Liman.

**Webhook**

- **Active:** checked.
- **Webhook URL:** your smee.io channel URL.
- **Webhook secret:** generate a random value and keep it for `.env`:

  ```sh
  openssl rand -hex 32
  ```

- **SSL verification:** leave enabled.

**Permissions**

Repository permissions:

| Permission | Access    | Why                                          |
| ---------- | --------- | -------------------------------------------- |
| Contents   | Read-only | Clone the repository at a commit; `push` events |
| Metadata   | Read-only | List repositories and branches (mandatory)   |

Leave every other repository, organization and account permission at **No access**. Liman never writes to GitHub.

**Subscribe to events**

- Check **Push**. The option appears once Contents is set to read.
- `installation` and `installation_repositories` have no checkbox: GitHub sends them to every App that has an active webhook. Liman uses them to keep installations in sync (1.2).

**Where can this GitHub App be installed?**

- Choose **Only on this account**.

Click **Create GitHub App**.

## 3. Collect the credentials

On the App's **General** page:

1. Note the **App ID** and the **Client ID**.
2. Under **Client secrets**, click **Generate a new client secret** and copy it right away; GitHub shows it once.
3. Under **Private keys**, click **Generate a private key**. A `.pem` file is downloaded. Move it into the repository's `secrets/` directory:

   ```sh
   mkdir -p secrets
   mv ~/Downloads/liman-dev-06.*.private-key.pem secrets/app.pem
   chmod 600 secrets/app.pem   # macOS/Linux; owner read/write only
   ```

   `mv` leaves no copy behind; if you copied the file instead, delete the one in Downloads.

`secrets/`, `*.pem` and `.env` (and variants such as `.env.local`) are git-ignored. Confirm before committing anything:

```sh
git check-ignore -v secrets/app.pem .env
git status --short   # neither path may appear here
```

Both paths must be listed by `check-ignore`. If one is missing, stop and fix `.gitignore` first. Stage files by name rather than with `git add -A`.

## 4. Fill in `.env`

Copy `.env.example` to `.env` if you have not yet, then set:

| Variable                      | Where it comes from                   |
| ----------------------------- | ------------------------------------- |
| `GITHUB_APP_ID`               | App ID (step 3)                       |
| `GITHUB_APP_SLUG`             | The App name in its URL, `liman-dev-06` |
| `GITHUB_APP_CLIENT_ID`        | Client ID (step 3)                    |
| `GITHUB_APP_CLIENT_SECRET`    | Client secret (step 3)                |
| `GITHUB_APP_PRIVATE_KEY_PATH` | `./secrets/app.pem`                   |
| `GITHUB_WEBHOOK_SECRET`       | The value generated in step 2         |
| `SMEE_URL`                    | Your smee.io channel URL (step 1)     |
| `LIMAN_ALLOWED_GITHUB_IDS`    | Your numeric GitHub user ID, see below |

The allow list holds **numeric user IDs**, not logins, because a login can be renamed and then taken by someone else. Find yours with:

```sh
gh api user --jq .id
# or, without gh:
curl -s https://api.github.com/users/<your-login> | grep '"id"'
```

The API reads the client ID and secret, the allow list and `SESSION_TTL_HOURS` at startup and refuses to start without them. In the local stack, compose passes `.env` to the api service; connection settings such as `DATABASE_URL` still come from `infra/compose/compose.yaml`. Since 0.8 it also reads the App ID, the slug and the private key; it parses the key at startup and exits if the file is missing or is not an RSA private key. In the local stack the key is mounted into the api container as a compose secret (`/run/secrets/github_app_key`), so the path in `.env` only matters when the API runs on the host.

## 5. Check webhook delivery

GitHub sends a `ping` event as soon as the App is created.

1. On the smee.io channel page you should see a delivery with the header `x-github-event: ping`.
2. In the App settings, open **Advanced → Recent Deliveries**. The `ping` delivery should be listed with a green tick and response `200` (that is smee's answer).

If the ping is missing, check the Webhook URL and that **Active** is checked, then use **Redeliver** on the delivery.

## 6. Install the App

1. Open **Install App** in the App settings (or `https://github.com/apps/liman-dev-06/installations/new`).
2. Install it on your account, on **Only select repositories** with at least one repository you want to deploy, for example `liman-sample-app`.
3. GitHub redirects to the Setup URL with `installation_id` and `setup_action=install` in the query string. The API does not trust that ID: it sends the browser through sign-in (instant, since you already authorized the App), stores the installations GitHub reports for you and lands you on the panel. `GET /api/github/installations` now lists the installation.
4. The smee.io channel shows an `installation` delivery with `action: created`.

Changing the repository selection later sends an `installation_repositories` delivery.

## 7. Receive webhooks locally

Since 1.2 the API accepts deliveries at `POST /api/webhooks/github`. GitHub cannot reach `localhost`, so a forwarder in the local stack reads your smee.io channel and posts each delivery to the api container.

1. Make sure `.env` has `SMEE_URL` (your channel, step 1) and `GITHUB_WEBHOOK_SECRET` (the same value as the App's **Webhook secret**). The API refuses to start without the secret.
2. Start the stack, then the forwarder:

   ```sh
   pnpm stack:up
   pnpm stack:webhooks   # the `smee` service; it is not part of stack:up
   docker logs -f liman-smee-1
   ```

   The log says `Forwarding https://smee.io/… to http://api:3000/api/webhooks/github`. Only `SMEE_URL` is passed to this container, none of the other values in `.env`.

3. Check the signature path: in the App settings, open **Advanced → Recent Deliveries** and **Redeliver** a recent `push`. The api log shows `POST /api/webhooks/github` answered 202 (`push ignored`, no app on that branch yet) or 200. A 401 there means the secrets differ (`GITHUB_WEBHOOK_SECRET` vs the App's **Webhook secret**).
4. Create an app in the panel for a repository and branch, then push a commit to that branch. The api logs `push queued builds` with `builds: 1`, and a `queued` row appears in `builds`:

   ```sh
   docker exec liman-postgres-1 psql -U liman -d liman -c \
     "select status, commit_sha, commit_message from builds order by queued_at desc limit 5"
   ```

   Until the worker arrives (1.3), the build stays `queued` and its job waits in Redis.

What the endpoint answers:

| Delivery                                                   | Status | Body                                                |
| ---------------------------------------------------------- | ------ | --------------------------------------------------- |
| `Content-Encoding` set (compressed body) | 415 | error, body not read |
| Signature missing or wrong                                 | 401    | error, nothing written                              |
| `ping`                                                     | 200    | `{"status":"pong"}`                                 |
| `push` to the branch of an active app | 200 | `{"status":"queued","builds":n,"alreadyBuilt":m}`; `already_built` when every app built this commit before |
| `push` to another branch, a tag or a deleted branch        | 202    | `{"status":"ignored","reason":…}`, nothing written  |
| The same `X-GitHub-Delivery` again                         | 200    | `{"status":"duplicate"}`                            |
| `installation` `deleted`, `suspend`, `unsuspend` for a known installation | 200 | what was done |
| `installation` `created`, another action, an unknown installation or another App | 202 | `{"status":"ignored"}` |
| Any other event                                            | 202    | `{"status":"ignored"}`                              |

Notes:

- smee.io parses each delivery and the client sends it on as re-encoded JSON, not as the bytes GitHub signed. For GitHub's compact JSON this has been byte-for-byte the same so far (checked in 1.2 with real push deliveries), so the signature verifies. If a delivery answers 401 through smee but the secrets match, the re-encoding is the first suspect. In production GitHub posts to the API directly and this does not apply.
- **Redeliver** sends the same `X-GitHub-Delivery`, so the API answers `duplicate` for a delivery it already handled. To test again, push a new commit.
- Anyone with the channel URL can read the deliveries on its page, signatures included. The signature does not cover `X-GitHub-Delivery`, so a replay with a fresh ID is possible; the API does not build the same commit twice for an app, which takes the value out of that. Two replays still work: an old push re-sent for an app created after it, and an old commit pushed again after a newer one (the guard sees it as built and does not rebuild it, so the newer version stays live). Treat the channel URL like a secret and rotate it if it leaks (below).
- The smee container is on its own `liman-webhooks` network with the api only; it cannot reach Postgres or Redis.
- Stop the forwarder with `docker compose -f infra/compose/compose.yaml --profile webhooks stop smee`.

## Rotating credentials

- **Private key:** generate a new key, replace `secrets/app.pem`, restart api and worker, then delete the old key on GitHub.
- **Client secret:** generate a new one, update `.env`, restart the API, delete the old one.
- **Webhook secret:** change it on GitHub and in `.env` together; deliveries signed with the other value are rejected while they differ.
- **smee.io channel:** open a new one at <https://smee.io/new>, set it as the App's Webhook URL and as `SMEE_URL`, restart the forwarder. The old channel stays readable, so stop using it.

A leaked key or secret is rotated right away, before anything else. Deleting a leaked private key does not revoke installation tokens already issued with it; they stay valid for up to one hour. If misuse is suspected, also uninstall and reinstall the App.
