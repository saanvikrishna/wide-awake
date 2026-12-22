<div align="center">

# Wide Awake

### Airports hide fake guns in real X-rays to keep screeners alert. Wide Awake does that for approvals.

A Jira app that hides a few decoy requests among real approval requests and checks that the people approving them are still reading.

Built for **Codegeist 2026** · Apps for Business Teams

</div>

## The problem

More and more of the work is done by AI and software: drafting requests, filling in forms, summarising quotes. People are left with one job, pressing **Approve**. When almost everything is fine, people stop reading. "A human checks it" quietly stops being true, and nobody finds out until something expensive gets through.

This isn't a guess:

- When an AI gave radiologists a wrong suggestion, even the most experienced ones were right only **45.5%** of the time, compared with **82.3%** when it was right ([Dratsch et al., *Radiology*, 2023](https://research.vu.nl/en/publications/automation-bias-in-mammography-the-impact-of-artificial-intellige/)). That group was 5 radiologists out of 27 in the study.
- The EU AI Act names this risk, *automation bias*, in Article 14 on human oversight ([text](https://artificialintelligenceact.eu/article/14/)).
- Airports solved a version of this years ago. **Threat image projection** puts pictures of fake threats into real bag X-rays and tells the screener at once whether they caught them ([Sensors, 2022](https://pmc.ncbi.nlm.nih.gov/articles/PMC8952858/)). Specialists now suggest using the same method to test whether people overseeing AI are still paying attention ([Qlarify Labs](https://labs.qlarify.fi/evals/human-oversight-effectiveness-testing)).

Wide Awake brings that proven method to everyday approvals in Jira.

## How it works

Priya approves purchase requests in Jira. Today there are nine. Eight are real. **One is a decoy**: a copy of an earlier approved request with one detail changed. The text says £1,680, but the Amount field says £16,800.

| If she… | What happens |
|---|---|
| **Rejects it** | The request is closed and labelled `decoy`, with a comment: *"Good catch. That was a decoy. The text says £1,680 but the amount says £16,800. Nothing was approved."* |
| **Clicks Approve** | **Jira refuses the step itself**: *"Stopped. This was a decoy. The text says £1,680 but the amount says £16,800. Nothing was approved or paid."* The request never reaches Approved, so no automation or payment runs. |

The team is told in advance that decoys exist, but nobody knows which requests they are.

### Three kinds of decoy, checked by fixed rules (no AI)

| Decoy | What changes |
|---|---|
| **Amount mismatch** | The Amount field no longer matches the amount written in the request |
| **Duplicate invoice** | The same supplier and invoice number as a request that was already approved |
| **Dates in the wrong order** | The end date is before the start date |

## Built to be fair to the people being tested

- **Announced first.** Decoys can't start until an admin confirms the team has been told. Wide Awake writes the notice for you.
- **Private by default.** Each person sees only their own results. Managers see team totals only, and only after at least **5 people** and **20 decoys** are included, so no single person can be singled out.
- **No harm possible.** Approving a decoy is refused inside Jira's own workflow, before anything moves. If a decoy somehow reaches Approved anyway, Wide Awake reopens and closes it and alerts the admin.
- **Never blocks real work.** If anything goes wrong while checking, a real request is always let through.
- **Light touch.** By default about 1 in 20 open requests is a decoy. Admins can change the rate.
- **Personal data handled properly.** The account IDs it stores are reported to Atlassian weekly, and anyone whose account is closed is erased.

## What you get

| Screen | Purpose |
|---|---|
| **Queue** | A practice queue of 8 clearly labelled fictional requests, one of them a decoy. Try it in under 3 minutes |
| **My results** | Your own catches and misses, private to you |
| **Team results** | Catch rate for the team, hidden until there's enough data to stay anonymous |
| **Setup** (project settings) | Choose the Approve, Reject and Reopen steps, the fields and the rate. Wide Awake creates any missing fields and **checks that the block really works in your workflow** |

## For judges: try it in 3 minutes

You need to be an admin of a Jira Cloud site with a **company-managed** project, the only type Wide Awake supports today.

1. **Install Wide Awake:** use the install link in our Devpost submission.
2. In your project, open **Project settings → Wide Awake settings**. Choose the Approve, Reject and Reopen steps, press **Create fields**, then confirm the team notice.
3. Add the **Wide Awake decoy check** validator to every **Approve** step in the project's workflow, then publish it. In the block test section, press **Run test**: Wide Awake creates a test request, tries to approve it, confirms Jira refused it, then deletes it.
4. Full steps are in [submission/TESTING.md](submission/TESTING.md). Open the **Wide Awake** tab in the project (it may be under **More**), select **Create my practice queue** and handle the 8 requests as you normally would.
5. Open **My results**.

## Proof

| What we ran | Result |
|---|---|
| **309 automated tests** for the rules, the block, the reveal, setup and results | All passing |
| **Stress simulation:** 5 simulated teams, 40 days each, with lost Jira events and storage failures injected | A decoy never reached Approved; no real request was ever blocked; every decided decoy was counted exactly once, correctly |
| **8 workers running at the same moment** | Never planted more decoys than the target |
| **Screen tests:** approving everything, and rejecting everything | Decoy refused and recorded as missed; decoy counted as a good catch |
| **Live on Jira Cloud (18 Dec 2026)** | Block test passed in a real company-managed project. Clicking **Approve** on a decoy in Jira's own issue screen showed *"Transition failed. Stopped. This was a decoy. The text says £315 but the amount says £3,150. Nothing was approved or paid."* The request stayed unapproved, was recorded as **missed** in My results, then closed as Rejected with the `decoy` label and an explanation comment |
| **Automatic decoys, live on Jira Cloud (23 Dec 2026)** | With 20 ordinary test requests waiting, the scheduled worker hid exactly one decoy by itself (text £820, amount £8,200). Jira refused to approve it, and approved the ordinary requests we tried. These were test requests we made, not a real team's |
| **Small trial, 18 Dec 2026:** | two people using the practice queue, 6 decoys, **1 caught and 5 missed**. All 5 wrong approvals were refused by Jira. One tester did 4 rounds (1 of 4 caught); the other is the app's builder, who approved 2 on purpose to test the block. Too small to be a study |
| **Bugs found only on real Jira, then fixed** | Jira admins without the project-admin role couldn't open Setup; the app reused a site's text "Amount" field; it couldn't see fields it had just created; a screen-scheme request returned 405 |

Reproduce it: `npm ci && npm run verify && npx playwright test`

## How it's built

```mermaid
flowchart LR
    subgraph Jira
        Q["Approve step"]
        V{{"Workflow validator<br/>Wide Awake decoy check"}}
        P["Project page<br/>Queue · My results · Team results"]
        S["Project settings<br/>Setup and block check"]
    end
    subgraph Forge["Atlassian Forge"]
        W["Worker every 5 min<br/>plants decoys · repairs reveals"]
        T["Issue-updated trigger<br/>catches rejections"]
        R["Rules engine<br/>pure TypeScript, no AI"]
        KV[("Forge storage<br/>which requests are decoys")]
        PR["Weekly personal data report"]
    end
    Q --> V --> KV
    W --> R --> KV
    T --> KV
    P & S --> KV
```

- **The block** is a Forge `jira:workflowValidator`. Per Atlassian's docs, when it fails, the request doesn't move, post functions don't run, and our message is shown.
- **Which requests are decoys** is stored only in Forge storage, never as a label or property before the reveal, so nobody can search for decoys.
- **Decoys look like the real thing.** They copy the original request's type, priority, labels and fields. An admin can set a shared intake account as reporter, so decoys don't stand out by who filed them.
- **Runs on Atlassian:** no outside servers and no data leaves your site.

## Limits, stated plainly

- **It has not yet run on a real team's requests.** Live tests used the practice queue and test requests we made.
- **Set an intake account.** Without one, a decoy's Reporter field says "Wide Awake", which gives it away. Set the account that usually files requests in **Setup → Intake account**.
- Works with **company-managed** projects only for now.
- The validator must be added to each **Approve** step by an admin. Wide Awake doesn't attach it for you yet. The block check tells you if it's missing.
- Decoys are only as varied as the three rules. They measure whether people read the details those rules cover. They don't prove that every real error would be caught.
- People who know they're being tested may pay more attention. That's part of the point: staying alert is the goal.
- **A decoy can be spotted by someone who opens its history.** Jira records "Wide Awake" as the creator of requests the app makes. Forge doesn't yet let an app create requests as another user in the background (its manifest schema lists this as "not yet supported"). In normal approving, people look at the request itself, not its history. Setting an intake account as reporter keeps the visible Reporter field the same as other requests.

## Run it yourself

```bash
npm ci
npm run verify       # type check, tests, stress tests, build, Forge lint
npx playwright test  # screen tests against the local dev server
forge register && forge deploy -e production && forge install -e production
```

Requires Node 22 or later.

Privacy and data handling: [PRIVACY.md](PRIVACY.md). Terms: [TERMS.md](TERMS.md).

Wide Awake is an independent project, not endorsed by Atlassian.
