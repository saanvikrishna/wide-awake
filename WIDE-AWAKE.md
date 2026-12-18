# Wide Awake

**Airports hide fake guns in real X-rays to keep screeners awake. Wide Awake does that for approvals.**

Codegeist 2026 · Apps for Business Teams · Bonus: Best Marketplace published app
Status: idea chosen 17 Dec 2026. Nothing is built yet. Replaces Say It Once.
Name: no clash found in the entries or the Marketplace. "Decoy" was dropped because a Marketplace company is called DECOY IT; "Good Catch" because safety apps use it. The fake requests are still called decoys.

## 1. The flip

Everyone else asks: *how do we get a human to approve what the AI did?*
Wide Awake asks: ***is the human still looking?***

AI now writes the requests, summaries and recommendations. People are left with one job: pressing Approve. When almost everything is fine, they stop reading. "A human checks it" quietly becomes untrue, and nobody finds out until something expensive gets through.

## 2. What happens

Priya approves purchase requests in Jira. Today there are nine.

1. Eight are real. **One is a decoy**: a copy of an old request with one thing changed. The text says £1,680. The Amount field says £16,800.
2. The team knows decoys exist. Nobody knows which one it is.
3. **She rejects it** → "Good catch. That was a decoy."
4. **She clicks Approve** → Jira refuses: *"Stopped. This was a decoy. The text says £1,680 but the amount says £16,800."* Nothing is approved and nothing is paid.
5. She sees her own result. Her manager sees only the team's number.

## 3. Why this can win

| Criterion | Reason |
|---|---|
| Tech implementation | Uses Jira's own Approve step. The block happens inside the workflow, not in a separate screen |
| Design | No new screen for the approver to learn. One sentence at the exact moment it matters |
| Potential impact | Any team that approves money, access, contracts or content |
| Innovation | It tests the human, not the AI. No entry found doing this |
| Presentation | **The judge gets tested.** They approve a queue and one of their own clicks may be refused |

Same shape as Dibs: turn the AI question around, let fixed rules decide, and enforce it inside the tool people already use.

## 4. Evidence

| Fact | Source | Checked |
|---|---|---|
| Airports project fake threats into bag X-rays because real ones are rare; screeners get immediate feedback | [Sensors, 2022](https://pmc.ncbi.nlm.nih.gov/articles/PMC8952858/) | Abstract |
| Very experienced radiologists were right 82% of the time when the AI was right, 45.5% when it was wrong (only 5 people in that group, 27 overall) | [Dratsch et al., Radiology, 2023](https://research.vu.nl/en/publications/automation-bias-in-mammography-the-impact-of-artificial-intellige/) | Search summary; open before filming |
| EU AI Act Article 14 names "automation bias"; applies to high-risk systems from 2 Dec 2027 | [Article 14](https://artificialintelligenceact.eu/article/14/) | Date read; open 14(4) for the wording before filming |
| Specialists already recommend planting known errors to test reviewers | [Qlarify Labs](https://labs.qlarify.fi/evals/human-oversight-effectiveness-testing), [Engaginglab](https://engaginglab.com/en/blog/automation-bias-human-oversight/) | Read |

Do not use the "93% of AI prompts are approved" figure. Only secondary sources were found.

## 5. Duplicates

- 1,637 entries searched for planted errors, rubber-stamping, automation bias, approver attention, spot checks and mystery shoppers: **no match**.
- Nearest: *Agent Probation* and *Earned Autonomy* (decide how much to trust the **AI**), *Tickets Pièges* (plants a canary to catch an **AI**), *FireDrill* (outage practice for engineers).
- Marketplace searches found approval-flow apps, none that test approvers.
- Outside Atlassian: fake-invoice **email** phishing tests are common. Those test an inbox, not the approval step.
- **Not our invention.** Say "a proven airport method, brought to everyday approvals". Never say "first ever".

## 6. What we build

1. **Setup page.** Choose project, Approve step, Amount field and how often (default 1 in 20). Includes a ready-to-send notice telling the team decoys exist. Decoys cannot start until the admin confirms the team was told.
2. **Decoy maker.** Copies a past approved request and changes one thing. Fixed rules, no AI:
   - amount no longer matches the text
   - same supplier and invoice number as one already approved
   - end date before start date
3. **The block.** A workflow validator on the Approve step.
4. **The reveal.** What was planted, where to look, caught or missed. Then the item is closed and labelled `decoy` so reports can leave it out.
5. **My results** (private to each approver) and **Team results** (counts only, hidden until there are at least 5 approvers and 20 decoys).

**Cut:** AI-written decoys, scores by person, leaderboards, Confluence, emails, native JSM approvals, team-managed projects.

## 7. Technical design

| Part | Forge piece |
|---|---|
| Block on Approve | `jira:workflowValidator` with a function (Preview, company-managed). Docs: on failure the item does not move, post functions do not run, and our message is shown |
| Caught | `avi:jira:updated:issue` when a decoy reaches Rejected |
| Create decoys | `scheduledTrigger`, checks the 1-in-N rate |
| Which items are decoys | Forge storage only. Never a label or issue property before the reveal, because people could search for it |
| Screens | `jira:projectPage`, `jira:projectSettingsPage` |
| Rules | Pure TypeScript with tests |

No external servers. Personal data is account IDs only, so Atlassian's regular account-ID reporting is required.

**Safety:** if the decoy check fails on a *real* item, let it through, so Wide Awake never blocks real work. A decoy must never reach Approved: if one does, reopen it and alert the admin.

## 8. Test these first

1. **The block works.** Approving a decoy from the issue, from the board and in bulk is refused with our message each time. Approving a real item is not slowed noticeably. *If the issue view fails, stop and use Say It Once.*
2. **The miss is saved.** The function can record the result while refusing the step.
3. **No giveaway.** Reporter, creator, history and created time must not expose the decoy. Items created by an app may show the app's name. *Likely the hardest problem.* Fix to test: set Reporter to a shared intake account, and have all sample requests created the same way. State any remaining giveaway openly.

## 9. Objections

| They will say | Answer |
|---|---|
| "If a rule can spot it, just use the rule" | Use rules too. The decoy measures whether the person is reading, which protects against what no rule covers. Airports have detection machines and still do this |
| "It's a trap for staff" | Announced first, private result, no names to managers, blocked before harm |
| "It wastes time" | One extra item in 20 by default |
| "People behave better when tested" | Yes. Staying alert is the goal. We call the number a catch rate on decoys, not proof of catching every real error |
| "It pollutes reports" | Decoys are labelled after the reveal and can be filtered out. Before that they do count, and we say so |
| "Our automation fires on new items" | Setup warns about rules that run on creation |

## 10. Judge test: one person, three minutes

1. Install, open **Wide Awake**, press **Create practice queue**. It makes 8 purchase requests, clearly labelled fictional, with one decoy.
2. Approve or reject each one as you normally would.
3. Approve the decoy and Jira refuses. Reject it and you get "Good catch".
4. Open **My results**.

Sample requests are fictional and labelled. The block, the record and the results are real.

## 11. Real proof

Run a real trial with up to 9 friends on the free Jira site. Tell them it is a test of an approval tool and that some requests are planted. Each handles 20 requests. Publish the actual number caught, whatever it is, and call it a small trial, not a study.

## 12. Video, about 2:45

| Time | Shot |
|---|---|
| 0:00 | "Airports hide fake guns in real bags. If the screener misses it, the machine tells them." |
| 0:12 | Approving a queue at normal speed. Click, click, click. **Jira refuses.** |
| 0:30 | "One of these was fake. Did you see it?" Show the amount |
| 0:45 | The problem: AI does the work, people press Approve |
| 1:05 | Setup, the team notice, 1 in 20 |
| 1:30 | A caught decoy, then private and team results |
| 2:00 | Real trial number |
| 2:20 | How the block works inside Jira |
| 2:35 | "You have a human in the loop. Wide Awake checks they're still looking." |

## 13. Build order

1. Three tests from section 8
2. Decoy rules with unit tests, then validator and reveal
3. Setup and practice queue
4. Results pages
5. Trial with friends, listing, video

The Marketplace identity check needs the owner's ID and selfie. Start it now; it can run alongside.

## 14. Scores (judgement, not odds)

| | Say It Once | Wide Awake |
|---|---|---|
| Originality | 8.5 | **9** |
| Business Teams, top 3 | 8 | **8.5** |
| Business Teams, 1st | 7 | **7.5** |
| Marketplace bonus | 7.5 | 7.5 |

These assume the tests in section 8 pass.
