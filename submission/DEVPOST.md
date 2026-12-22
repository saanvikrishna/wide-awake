# Wide Awake: Devpost draft

Track: **Apps for Business Teams** · Bonus: **Best Marketplace published app**

## Tagline (under 200 characters)
Airports hide fake guns in real X-rays to keep screeners alert. Wide Awake hides decoy requests in Jira approvals to check people are still reading.

## Inspiration
AI and automation now help write requests, summaries and recommendations. People are left with one job: pressing Approve. When almost everything is fine, it's easy to stop reading, and "a human checks it" quietly stops being true.

Airports met the same problem decades ago. Real threats are rare, so screeners lose focus. Their answer was **threat image projection**: the X-ray machine adds a picture of a fake threat to a real bag and tells the screener at once whether they caught it. Specialists already suggest the same method for people who oversee AI. We brought it to everyday Jira approvals.

## What it does
- Hides a **decoy** among real approval requests in a Jira project: a copy of an earlier approved request with one detail changed (amount, duplicate invoice, or dates).
- If someone **rejects** it: *"Good catch. That was a decoy."*
- If someone **approves** it: **Jira refuses the step itself**. Nothing is approved, so nothing is paid.
- Each person sees their own results privately. Team totals appear only once at least 5 people and 20 decoys are included.
- A practice queue lets anyone try it in under 3 minutes.

## How we built it
- **Forge workflow validator** on the Approve step. If it fails, Jira doesn't move the request, doesn't run post functions, and shows our message.
- **Scheduled worker** that plants decoys at the chosen rate (default 1 in 20) and repairs anything a lost Jira event left behind.
- **Issue-updated trigger** that records catches.
- **Fixed rules in pure TypeScript.** No AI decides anything, so results are explainable.
- **Which requests are decoys** is stored only in Forge storage until the reveal, so nobody can search for decoys.
- **Weekly personal data report** to Atlassian, erasing anyone whose account is closed.
- Runs entirely on Atlassian: no outside servers.

## Challenges
- **Never block real work.** Every failure path lets real requests through. Only a known decoy is refused.
- **Never let a decoy through.** A 40-day stress simulation with lost events and storage failures checks this after every simulated day.
- **Decoys must not give themselves away.** Copies carry the same type, priority, labels and fields as the original, and can be filed by a shared intake account.
- **Fairness.** Decoys can't start until the admin confirms the team was told. Managers never see individuals.

## Accomplishments
- 309 automated tests, a 5-team × 40-day stress simulation, and screen tests, all passing.
- Live on Jira Cloud: Jira's own issue screen refused a decoy approval, shown in the video. In a later live test with 20 ordinary test requests waiting, the worker hid one decoy by itself. Jira refused to approve it and approved the ordinary requests we tried.
- **Small trial, 18 Dec 2026:** two people using the practice queue, 6 decoys, **1 caught and 5 missed**. All 5 wrong approvals were refused by Jira. One tester did 4 rounds (1 of 4 caught); the other is the app's builder, who approved 2 on purpose to test the block.

## What we learned
The hard part of human oversight isn't adding a human. It's knowing whether the human is still looking.

## Limits today
It hasn't yet run on a real team's requests: our live tests used the practice queue and test requests we made. Without an intake account set, a decoy's Reporter field says "Wide Awake". Jira's history shows Wide Awake as the creator of a decoy, so someone who checks the history could spot it.

## What's next
A trial with a real team's requests. More decoy rules (for example a changed bank detail), Jira Service Management approvals, and a catch-rate trend per team.

## Bonus: Marketplace
Submitted for Marketplace review on 18 December 2026 as "Wide Awake: Decoy Checks for Jira Approvals" (free). Review ticket: https://ecosystem.atlassian.net/browse/ECOHELP-199742

## Links
- Install link: (paste from the developer console)
- Repository: https://github.com/saanvikrishna/wide-awake
- Video (2:33): (paste the YouTube link)
