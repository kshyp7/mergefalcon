# MergeFalcon

![MergeFalcon demo](docs/media/video-poster.png)

**[Watch the 75-second demo video](docs/media/mergefalcon-demo.mp4)** · **[Product page](https://kshyp7.github.io/mergefalcon/)** · **Try it with no keys:** `npm install && npm run build && npm run demo`

A local tool for engineering teams: keep a playbook for each project (stack, branches, repositories, team, description), then from one place:

- **Complete Git Merge**: merge one branch, or a queue of branches and pull request links, into a target. Each merge opens a pull request and resolves any conflicts with AI. By default a person approves every merge on GitHub; MergeFalcon never pushes to the target branch on its own.
- **Create pull requests**: open several pull requests across repositories without merging.
- **AI review**: have the AI review branches or pull requests, and optionally post the review on GitHub.
- **Pick from open pull requests**: choose sources from GitHub's open pull requests instead of pasting links.
- **Clean up**: delete the `mergefalcon/…` branches once their pull requests are merged.

A project folder can hold one repository or several (frontend, backend, microservices).

It runs only on your machine: the server listens on `127.0.0.1` and has no sign-in.

## Requirements

- **Node.js 22.13 or newer.** Check with `node -v`. With nvm, run `nvm install` and `nvm use` in this folder (`.nvmrc` pins Node 22).
- **git** on your PATH, with push access to the repositories you want to merge. MergeFalcon uses your normal git credentials (SSH key or credential helper) and never asks for a password.
- An **AI provider API key** (OpenAI, Anthropic, Google Gemini, or a local OpenAI-compatible model such as Ollama). Needed to resolve merge conflicts and for AI reviews. See [Where the AI is used](#where-the-ai-is-used).
- A **GitHub connection**: a fine-grained token, or a one-time browser sign-in in **Settings > GitHub login**. **Required:** Complete Git Merge does not start without it, because every merge opens a pull request. See [GitHub login](#github-login).

## Try the demo first (no keys, no GitHub)

```bash
npm install
npm run build
npm run demo        # http://127.0.0.1:3100
```

Demo mode creates two sample repositories (an API and a web app) with open pull requests and a real conflict, and uses a demo AI and a demo GitHub. Nothing leaves your machine, and everything is deleted when you stop it (Ctrl+C). To refresh the screenshots and video in `docs/media/`, run `npm run demo:record` (needs ffmpeg for the MP4).

## Set up and run

```bash
git clone https://github.com/kshyp7/mergefalcon.git
cd mergefalcon
npm install
npm run setup:browser   # downloads the browser MergeFalcon uses for GitHub (once, ~100 MB)
cp .env.example .env
npm run dev
```

Open **http://127.0.0.1:3000**.

Then:

1. Click **Settings** and add an AI provider (provider, model, API key). Click **Test**, then make it active.
   In the same page, under **GitHub login**, click **Sign in to GitHub** and sign in (see [GitHub login](#github-login)).
2. On the **Dashboard**, click **New project**. Enter a **project name** and the **full path** to the project folder on your machine. The folder can be one git repository or a folder that holds several (for example `api/` and `web/`).
3. Pull the project's ring (or click it) and fill in the three tabs:
   - **Environment**: tech stack, stack familiarity, environment branches (for example `development`, `staging`, `main`), and the repositories to include. Repositories are found automatically in the project folder.
   - **Teams** (optional): add team members with a role (PM, Owner, Developer, DevOps, CEO, Director, QA) and, optionally, their GitHub username so they are asked to review.
   - **Project Description**: what the project does and the rules a merge must not break. The AI reads this when it resolves conflicts.
4. When all three tabs are complete, the **AI review**, **Create pull requests** and **Complete Git Merge** buttons appear at the top of the project.

## Several repositories in one project

Put the repositories under one project folder, for example `web/`, `api/` and `services/payments/`. MergeFalcon finds every git repository in the folder and up to two levels below; tick the ones to include under **Environment > Repositories**.

Every action runs over all ticked repositories, one after another. A repository that doesn't have the source branch (common with microservices, where a feature touches only some services) is **skipped**, not failed. Each repository gets its own pull request and its own result. A source found in none of them is reported as an error, which usually means a typo.

## Complete Git Merge

Add one or more **sources** and pick the **target** (one of the project's environment branches). A source is a branch name, or a GitHub pull request link such as `https://github.com/acme/shop/pull/12`. Press Enter after each one, or paste several links at once.

**Several sources form a queue.** They are merged in the order listed, each one on top of the previous, so conflicts *between* the pull requests are caught and resolved too. In Human approval mode the target doesn't move, so MergeFalcon keeps the stack to itself: merge the pull requests on GitHub in the same order. A pull request with AI-resolved conflicts also contains the sources before it, so merging only that one lands them together. With more than one source, choose what happens when one fails: **Stop the queue** (default; nothing after it is merged) or **Skip it and continue**.

For each source, in each repository:

1. Fetches the latest changes from `origin` and checks the source and target exist there. A pull request link is fetched as GitHub's `pull/<number>/head`, so pull requests from forks work too.
2. Lists the commits and files changed (and, if **AI change analysis** is on, an AI summary with risks).
3. For a branch: opens a pull request from source to target in the MergeFalcon GitHub window, with that description, or reuses an open one. If it can't click **Create pull request** itself, it asks you to click it there and carries on once the pull request exists. If no pull request is opened, nothing is merged. For a pull request link, the existing pull request is used.
4. Merges the source into the target in a **temporary git worktree**. Your own checkout, current branch and uncommitted files are never touched.
5. If files conflict, the AI receives each conflicted file: the common ancestor, both branch versions, the commit messages each side made to that file, and your project description. It works out what each branch intended and writes a merged file that keeps both.
6. Validates the result: no conflict markers left, JSON files still parse, JavaScript files pass a syntax check, and Python, PHP, Ruby, shell and YAML files pass one when that tool is installed. Other languages (TypeScript, Java, Go…) rely on the test command. If the project has a **test command**, it runs on the merged result; if it fails, nothing is pushed.
7. Delivers the result according to the project's **merge mode** (see [Merge safety](#merge-safety)):
   - **Human approval** (default): the target branch is not touched. Without conflicts, the pull request is ready for you to merge on GitHub. With AI-resolved conflicts, the merge is pushed to a new branch `mergefalcon/<target>-from-<source>-<time>` and a second pull request is opened with the AI's explanation for each file. Merging it on GitHub completes the original pull request too.
   - **Direct push**: commits the merge and pushes the target branch to `origin`. This is a normal push, never a force push. GitHub then marks the pull request as merged. If the AI reports low confidence on a conflict, that merge is not pushed: it gets a pull request for you to review, and so does everything after it in the queue.

**See what the AI wrote.** Under each resolved file, **See the code** shows the result compared with the target and with the source.

**Wrong target?** If a pull request link merges into a different branch on GitHub than the target you chose, Human approval mode warns you and Direct push refuses to push it.

**Cancel run** stops a merge, review or pull request run, including a running test command. A push that has already started is finished, and anything already pushed or opened on GitHub stays.

If any step fails (a failed validation or test command, someone pushing to the target in the meantime, or no AI provider when there are conflicts), nothing is pushed for that repository. The error is shown and you can run it again. Every run, with its log and the AI's explanation for each resolved file, is kept under **Activity** on the project page.

If the AI keeps one branch's version of a file unchanged, the file is labelled **Kept &lt;target&gt;'s version** (or **Took &lt;source&gt;'s version**). If a merge changes no files at all (everything was already in the target), the result says so; GitHub then shows "0 files changed" for the merge commit.

Limits: at most 25 conflicting files per repository and 30 sources per run. Binary files, very large files and "deleted on one side, changed on the other" conflicts stop the merge, so you can handle them by hand.

> Review what the AI resolved, especially merges into release branches. Each resolved file lists its confidence and the reasoning behind it, and you can still revert the merge commit like any other commit.

## Merge safety

Set per project in the **Environment** tab.

| Setting | What it does |
|---|---|
| **Human approval** (default, recommended) | MergeFalcon never pushes to the target branch. A person reviews and merges on GitHub, so branch protection rules, required reviews and CI checks all still apply. |
| **Direct push** | MergeFalcon pushes each merge to the target itself. Use it only for branches without protection rules. GitHub refuses it on protected branches, and MergeFalcon then tells you to switch to Human approval. It is not available while **Stack Familiarity** is "Unfamiliar": a team that doesn't know the stack shouldn't take AI merges unreviewed. |
| **Test command** | One shell command (for example `npm ci && npm test`) run in the temporary worktree on the merged result, before anything is pushed. It runs in **every** repository of the project, so with several repositories use a command that works in each (for example `npm test --if-present`). A non-zero exit, or more than 15 minutes, stops that repository and pushes nothing. It runs the branches' code on your machine, so only use it with branches you trust. |
| **Team GitHub usernames** | Owners, Developers, QA and DevOps with a GitHub username are @-mentioned on the pull requests MergeFalcon opens, asking them to review. |

Stack familiarity is also given to the AI: with "Unfamiliar" it is told to be conservative, keep both sides and report lower confidence.

## Pick from open pull requests

In **Complete Git Merge** and **AI review**, click **Pick from open pull requests into &lt;target&gt;**. MergeFalcon lists the open pull requests into that branch for every GitHub repository in the project, oldest first. Tick the ones you want and click **Add in this order**. With a token, this uses GitHub's API. With the browser sign-in, it reads the repository's pull request page; if GitHub changes that page, paste the links instead.

## Clean up MergeFalcon branches

In Human approval mode, each AI-resolved merge leaves a `mergefalcon/<target>-from-<source>-<time>` branch on origin. Once its pull request is merged, click **Clean up merged MergeFalcon branches** (above **Activity**). MergeFalcon fetches, lists the `mergefalcon/…` branches whose commits are all in one of the environment branches, and deletes them after you confirm. Branches still waiting for review, and any branch that doesn't start with `mergefalcon/`, are never deleted. You can also turn on GitHub's **Automatically delete head branches** setting.

## Create pull requests

Opens pull requests without merging anything. Add one row per pull request: the **repository**, the **source branch** and the **target branch**. Rows can use different repositories and targets (up to 20). An open pull request for the same branches is reused. Needs the GitHub login.

## AI review

Reviews changes without merging anything. Add branches or pull request links, pick the target and, with several repositories, one repository or all of them. The AI reads the commits and the diff (up to about 60,000 characters; larger diffs are reviewed in part, and the review says so) together with your project description, and returns:

- a verdict: **Approve**, **Comment** or **Request changes**;
- a short summary;
- findings, each with a severity (High, Medium, Low), the file and line, what is wrong, and a suggested fix.

Tick **Also post the review as a comment on the open pull request** to post it on GitHub through the MergeFalcon GitHub window. For a branch, MergeFalcon first looks for its open pull request; if there is none, the review is shown in MergeFalcon only. **Copy review** copies it as text.

## Where the AI is used

| When | What is sent to your AI provider |
|---|---|
| A merge has conflicts | Each conflicted file (all versions), the commit messages that touched it, the project description, tech stack and stack familiarity |
| You start an **AI review** | The commits, the diff and the project description |
| **AI change analysis** is on (Environment tab, off by default) | Every merge and pull request also sends its commits and diff (up to 16,000 characters) to write the pull request description |
| **Test** in Settings | A tiny test request |

With AI change analysis off, a clean merge or a new pull request sends nothing to the AI: pull request descriptions list the commits and files instead. Common secret formats (private keys, AWS and API keys) are masked before anything is sent.

## GitHub login

MergeFalcon needs GitHub only for pull requests: opening them, listing open ones, reading whether they are merged, and posting reviews. Choose one of two ways in **Settings > GitHub login**. If both are set up, the token is used.

### Option A: a fine-grained token (recommended, least privilege)

1. On GitHub, open **Settings → Developer settings → Fine-grained personal access tokens → Generate new token**.
2. Under **Repository access**, pick only your project repositories.
3. Under **Permissions**, set **Pull requests: Read and write** and **Contents: Read**. Nothing else is needed.
4. Paste the token into **Settings > GitHub login > Or use a GitHub token** and click **Check and save**.

MergeFalcon checks the token with GitHub, then stores it encrypted (AES-256-GCM, like the AI keys). It is never shown again or sent to the browser. **Remove** deletes it from MergeFalcon; revoke it on GitHub as well if you no longer need it. Pushing still uses your own git credentials.

### Option B: sign in through a browser window

MergeFalcon opens pull requests the way you would: in a browser, signed in as you. It uses its own browser window (Chromium, driven by [Playwright](https://playwright.dev)).

1. Run `npm run setup:browser` once (part of the setup above).
2. In MergeFalcon, open **Settings > GitHub login** and click **Sign in to GitHub**.
3. A browser window opens on github.com. Sign in there, including 2FA. MergeFalcon never sees your password.
4. Settings shows **Signed in as &lt;you&gt;**. MergeFalcon remembers this, so you don't sign in again next time.

On each merge, that window opens GitHub's compare page in a new tab, fills in the title and description, and clicks **Create pull request**. If GitHub's page changes and it can't find the button, it leaves the tab open and asks you to click it; the merge continues as soon as the pull request exists.

**Sign out** (same place) signs out of GitHub in that window and deletes the saved session. Merges are disabled until you sign in again.

Keep in mind: the saved session lives in `data/github-browser/` (not committed). Like any browser that stays signed in, anyone who can copy that folder could act as you on GitHub, so don't share or back it up elsewhere, and sign out on shared machines.

The browser is only used for the pull request. The merge itself, the conflict resolution and the push use plain git with your own git credentials. Repositories hosted elsewhere (GitLab, Bitbucket, self-hosted) are merged with git and have no pull request step.

## Scripts

| Command | Purpose |
|---|---|
| `npm run setup:browser` | Download the browser used for GitHub login (once) |
| `npm run demo` | Start demo mode on http://127.0.0.1:3100: sample repositories, demo AI, demo GitHub |
| `npm run demo:record` | Record the demo video and screenshots into `docs/media/` (run `npm run build` first) |
| `npm run dev` | Start the app (API and UI together) on http://127.0.0.1:3000 |
| `npm run build` | Build the frontend into `dist/` |
| `npm start` | Run the server (set `NODE_ENV=production` to serve the built `dist/`) |
| `npm test` | Run all tests. The merge tests use real temporary git repositories and a local sample AI, so they need no network or API key |
| `npm run test:e2e` | Run only the end-to-end journeys (AI provider setup, project setup, merge with AI conflict resolution) |
| `npm run lint` | Typecheck |

## Environment (`.env`)

All values are optional.

| Variable | Purpose |
|---|---|
| `CONFIG_ENCRYPTION_KEY` | Your own secret (16+ characters) for encrypting saved keys. Without it, MergeFalcon makes one in `data/encryption.key` |
| `AI_ALLOWED_PRIVATE_HOSTS` | Allows a local model such as Ollama (`localhost`) |
| `PORT` | Server port (default 3000) |
| `APP_URL` | Only if you open the app under another name than `localhost` |

App data (projects, merge history, AI settings) is stored in `data/mergefalcon.db`, and the GitHub login in `data/github-browser/`. Neither is committed.

## Security

MergeFalcon stores a signed-in GitHub browser session and your AI keys on this machine.

- **Treat `data/` like a password.** It also holds `encryption.key`, which unlocks your saved AI keys and token unless you set `CONFIG_ENCRYPTION_KEY`. Anyone who can read `data/github-browser/` can act as you on GitHub. A fine-grained token is safer, because it only reaches the repositories you choose.
- **Only set a test command for branches you trust.** It runs their code on your machine, with your permissions.
- **Git hooks don't run** during a merge, so a pull request can't use them to run its own code.
- **AI keys and GitHub tokens are encrypted** and never sent back to the browser. The server answers only this machine.
- **Found a security problem?** Please don't open a public issue. Use **Report a vulnerability** on the repository's Security tab.

## Troubleshooting

- **`No such built-in module: node:sqlite`**: your Node is older than 22.13. Run `nvm use` or install Node 22.
- **"Branch … does not exist on origin"**: push the branch first. MergeFalcon merges what is on `origin`, not your local-only branches.
- **Complete Git Merge is disabled / "Sign in to GitHub first"**: go to **Settings > GitHub login** and sign in, then click **check again** in the popup.
- **"The MergeFalcon browser is not installed yet"**: run `npm run setup:browser`.
- **"Your GitHub session has expired"**: sign in again under Settings > GitHub login.
- **A repository shows "skipped"**: it doesn't have that source branch, or the pull request link belongs to another repository. That's expected when a feature touches only some repositories.
- **"… was not found in any selected repository"**: check the branch name, and that it's pushed to `origin`.
- **The merge waits on "Click it in the MergeFalcon GitHub window"**: GitHub's page changed or asked you something. Click **Create pull request** in that window; the merge continues by itself.
- **Push fails with an authentication error**: check that `git push` works from a terminal in that repository.
- **"Conflicts need AI to resolve"**: add and activate an AI provider in Settings.

## Contributing

Bug reports and pull requests are welcome. For a larger change, open an issue first so we can agree on the approach.

1. Fork the repository and create a branch.
2. Run `npm install` and `npm run setup:browser`. Use `npm run demo` to try changes without keys or a GitHub account.
3. Add a test for any change in behaviour. Tests must not call the real GitHub or a real AI provider.
4. Run `npm run lint && npm test && npm run build`. The same checks run on every pull request.

Never commit API keys, tokens or anything from `data/`.

## License

[MIT](LICENSE) © 2026 Kashyap Trivedi
