# Wide Awake: voiceover

Voice: en-US-AndrewNeural. Real screen recordings; the Team results page is a real screenshot.

**1.** Airports hide fake threats in bags, to keep screeners alert. Wide Awake does the same for Jira approvals. This request was a decoy. Someone clicked Approve, and Jira refused.

**2.** Many teams approve purchases in Jira. Tools and AI now fill in many of these requests. People click Approve. But do they still read them?

**3.** Wide Awake checks. It adds a decoy to the approval queue: a copy of an approved request, with one detail changed. This is the practice queue, so these requests are made up. The text says one thousand six hundred and eighty pounds. The amount field says sixteen thousand eight hundred.

**4.** I approve it in Jira, the way a busy person does. Jira stops the step, and the status goes back. The message says what was wrong. Nothing is approved. Nothing is paid.

**5.** This is Saanvi, a real tester, on the same practice queue. She rejected the decoy. Wide Awake shows: good catch.

**6.** In her third round, she approved a decoy. Jira refused it, and the miss was recorded for her.

**7.** Each person sees only their own results. Saanvi caught one decoy and missed two.

**8.** Team results are still locked. So far, two people have met six decoys. The page opens at five people and twenty decoys, so no one can be singled out.

**9.** Before decoys start, the admin must confirm that the team was told. Then Wide Awake tests the block on the real workflow. It creates a test request, tries to approve it, and checks that Jira refuses it. The test passes.

**10.** Wide Awake runs only on Atlassian Forge. There are no outside servers. Fixed rules decide everything, not AI. All three hundred and nine tests pass.

**11.** Wide Awake is free, and it is in review for the Atlassian Marketplace. A person in the loop only helps if that person is still looking. Wide Awake checks.
