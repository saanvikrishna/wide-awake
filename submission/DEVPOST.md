# Wide Awake: Devpost draft

Track: **Apps for Business Teams** · Bonus: **Best Marketplace published app**
Fill in the `TODO` items only with real results. Delete any line you can't back up.

## Tagline (under 200 characters)
Airports hide fake guns in real X-rays to keep screeners alert. Wide Awake hides decoy requests in Jira approvals to check people are still reading.

## Inspiration
AI now writes the requests, the summaries and the recommendations. People are left with one job: pressing Approve. When almost everything is fine, people stop reading, and "a human checks it" quietly stops being true.

Airports met the same problem decades ago. Real threats are rare, so screeners lose focus. Their answer was **threat image projection**: the X-ray machine adds a picture of a fake threat to a real bag and tells the screener at once whether they caught it. We asked: why doesn't anyone do this for approvals?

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
- 303 automated tests, a 5-team × 40-day stress simulation, and screen tests, all passing.
- TODO: live result on Jira Cloud (the block test passing, a real refusal on camera).
- TODO: small real trial. *"N people each handled 20 requests; X of Y decoys were caught."* Use the true numbers, whatever they are, and call it a small trial.

## What we learned
The hard part of human oversight isn't adding a human. It's knowing whether the human is still looking.

## What's next
More decoy rules (for example a changed bank detail), Jira Service Management approvals, and a catch-rate trend per team.

## Bonus: Marketplace
Submitted for Marketplace review on 18 December 2026 as "Wide Awake: Decoy Checks for Jira Approvals" (free). Review ticket: https://ecosystem.atlassian.net/browse/ECOHELP-199742

## Links
- Install link: TODO
- Repository: https://github.com/saanvikrishna/wide-awake
- Video (under 5 minutes): TODO
