# MergeFalcon

Create and merge GitHub pull requests in bulk, across all your repositories, from one page on your own computer.

![MergeFalcon demo](docs/media/video-poster.png)

**[Watch the demo video](docs/media/mergefalcon-demo.mp4)** · **[Product page](https://kshyp7.github.io/mergefalcon/)**

- **Create pull requests** for many branches, repositories and targets at once.
- **Merge pull requests** one after another, in the order you choose.
- **See conflicts early.** Pull requests with conflicts are tagged in the list, skipped when merging, and listed for you to resolve.
- **GitHub's rules stay in charge.** Approvals, checks and branch protection are never bypassed.
- **Private.** It runs only on your computer and never sees your GitHub token.

## Quick start

You need [Node.js](https://nodejs.org) 22.13 or newer (check with `node -v`) and a GitHub account.

```bash
git clone https://github.com/kshyp7/mergefalcon.git
cd mergefalcon
npm install
npm run dev
```

Open **http://127.0.0.1:3000**. Press Ctrl+C in the terminal to stop it.

**Just looking?** The demo uses made-up repositories and needs no GitHub account:

```bash
npm install
npm run build
npm run demo
```

Open **http://127.0.0.1:3100**. Nothing leaves your computer, and everything is deleted when you stop it.

## Set up

### 1. Sign in to GitHub

1. Open **Settings** and click **Sign in to GitHub**.
2. MergeFalcon shows a one-time code. Click **Copy code and open GitHub**, paste the code and approve **GitHub CLI**.
3. Settings shows **Signed in as** and your username.

MergeFalcon uses the official [GitHub CLI](https://cli.github.com) (`gh`). If it isn't on your computer, MergeFalcon downloads it for you. If you already use `gh`, you are already signed in.

**Sign out** is in the same place. It signs out `gh`, so your terminal is signed out too.

### 2. Create a project

A project is a group of repositories that you work on together, for example a frontend and a backend. You can have as many projects as you like.

1. On the dashboard, click **New project** and give it a name.
2. Under **Environment Branches**, add the branches you merge into, for example `development`, `staging` and `main`.
3. Open **Add repositories**, tick the ones you want, and click **Save**.

![Project page](docs/media/03-environment.png)

## Use it

| Button | What it does |
|---|---|
| **Create pull requests** | Creates pull requests. Nothing is merged. |
| **Merge pull requests** | Merges pull requests that are already open. |
| **Create and merge** | Creates each pull request and merges it before creating the next one. |

### Create pull requests

Tick one or more **repositories**, **source branches** and **target branches**. Every combination gets a pull request: two repositories, one source and one target make two pull requests.

![Create pull requests](docs/media/04-create-pull-requests.png)

- The list shows every pull request before it is created. Remove the ones you don't want.
- A branch that a repository doesn't have is left out for that repository.
- If the same pull request is already open, it is used again.
- **Have a list of branches?** Paste it into **Source branches**: one name per line, or separated by commas. Bullets and `origin/` are ignored.
- **Add another group** is for a different combination. You can create up to 20 pull requests at a time.

**Create and merge** works the same way, and asks you to confirm before it starts.

### Merge pull requests

The page lists the open pull requests into your environment branches, grouped by repository.

![Merge pull requests](docs/media/05-merge-pull-requests.png)

1. Click the arrow next to a pull request to review it on GitHub.
2. Tick the ones to merge, up to 30. They merge in the order you tick them.
3. Check the full list and confirm.

If something changed on GitHub in the meantime, click **Refresh**. It also clears your ticks.

### Conflicts

A pull request with conflicts has a **conflicts** tag. It is skipped, the others continue, and it is listed at the end with a link. Resolve the conflict yourself, then merge the pull request again.

Merging one pull request can cause a conflict in the next one, so each is checked again just before its turn.

![Result of a run](docs/media/07-run-result.png)

### Why was it not merged?

MergeFalcon shows the reason next to the pull request:

| Reason | What to do |
|---|---|
| It has conflicts | Resolve them, then merge again |
| It needs an approving review, or changes were requested | Get the review on GitHub |
| A check failed | Fix the check |
| Its checks are still running after 15 minutes | Try again when they finish |
| It is a draft | Mark it as ready for review |
| Its branch is behind the target | Click **Update branch** on GitHub |
| You have no write access | Ask the owner of the repository |

Merges use a merge commit if the repository allows it, otherwise squash, otherwise rebase.

### Cancel and history

**Cancel run** stops before the next pull request. What is already created or merged on GitHub stays. Every run is kept with its log under **Activity** on the project page, only on your computer.

## Good to know

- **Merging can't be undone from MergeFalcon.** To undo a merge, use **Revert** on the pull request on GitHub.
- **GitHub only.** GitLab, Bitbucket and GitHub Enterprise Server are not supported.
- **One GitHub account at a time.**
- **Tested on macOS.** The automatic tests also run on Linux. Windows has not been tested yet.

## Privacy and security

- The server listens only on `127.0.0.1`, so other computers can't open it, and it refuses requests from other websites. It has no sign-in of its own: anyone who uses your computer account can use it.
- The GitHub CLI keeps your sign-in in your system's credential store, or in its own settings folder if there is none. MergeFalcon never sees, saves or asks for a token. The sign-in has the access `gh` asks for, which covers all your repositories.
- When MergeFalcon downloads `gh`, it takes the latest official release, checks it against the SHA-256 checksum that GitHub publishes, and keeps it in `data/gh/`. Nothing is installed system-wide.
- Projects and history are in `data/mergefalcon.db` on your computer. There is no tracking.
- **Found a security problem?** Please don't open a public issue. Use **Report a vulnerability** on the repository's Security tab.

## Settings file

All values are optional. To change one, run `cp .env.example .env` and edit `.env`.

| Name | Purpose |
|---|---|
| `PORT` | Server port (default 3000) |
| `MERGEFALCON_GH_PATH` | Full path of `gh`, if MergeFalcon can't find it |
| `APP_URL` | Only if you open the app under another name than `localhost` |
| `ALLOWED_HOSTS` | More names that point at this computer |

`GH_TOKEN` and `GITHUB_TOKEN` are ignored: only the `gh` sign-in is used.

## Update

```bash
git pull
npm install
npm run dev
```

Your projects and history stay. Coming from a version with AI merges? Those features are gone. Projects that pointed to a folder need their GitHub repositories picked again. An AI key you had saved stays encrypted in `data/mergefalcon.db` but is no longer used; to be safe, delete the key at your AI provider.

## Problems

- **`No such built-in module: node:sqlite`**: your Node.js is too old. Install 22.13 or newer. With nvm: `nvm install && nvm use`.
- **`Port 3000 is already in use`**: MergeFalcon may already be running. Open http://localhost:3000, or use another port: `PORT=3001 npm run dev`.
- **"Could not set up the GitHub CLI"**: install it yourself, then click **Sign in to GitHub** again. macOS: `brew install gh`. Windows: `winget install --id GitHub.cli`. Linux: see [cli.github.com](https://cli.github.com).
- **"GitHub ended your sign-in"**: sign in again in **Settings**.
- **A repository is missing from the list**: check that the signed-in account can open it. For an organization's repository, the organization may have to approve **GitHub CLI** first.
- **A pull request is missing from the list**: only pull requests into the project's environment branches are shown.

## Contributing

Bug reports and pull requests are welcome. For a larger change, open an issue first so we can agree on the approach.

1. Fork the repository and create a branch.
2. Run `npm install`. `npm run build && npm run demo` lets you try things without a GitHub account.
3. Add a test for any change in behaviour. Tests must not call the real GitHub.
4. Run `npm run lint && npm test && npm run build`. The same checks run on every pull request.

| Command | Purpose |
|---|---|
| `npm run dev` | Start the app on http://127.0.0.1:3000 |
| `npm run demo` | Start the demo on http://127.0.0.1:3100 (after `npm run build`) |
| `npm run build` | Build the pages into `dist/` |
| `npm start` | Start the server; with `NODE_ENV=production` it serves `dist/` |
| `npm run lint` | Check the types |
| `npm test` | Run all tests; they need no network and no GitHub account |
| `npm run demo:record` | Record the video and screenshots in `docs/media/` (run `npm run build` and `npx playwright install chromium` first; needs ffmpeg for the MP4) |

| Folder | What is in it |
|---|---|
| `server.ts`, `server/` | The server: projects, the GitHub sign-in, and the runs |
| `src/` | The pages (React) |
| `tests/` | The tests, with a stand-in for GitHub |
| `scripts/demo/` | The demo and the recorder |
| `docs/` | The product page |

Never commit tokens or anything from `data/`.

## License

[MIT](LICENSE) © 2026 Kashyap Trivedi
