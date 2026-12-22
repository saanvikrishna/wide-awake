# Wide Awake: voiceover

Voice: en-US-AndrewNeural. Real screen recordings; the Team results page is a real screenshot.

**1.** Many teams approve purchases in Jira. Today, tools and AI fill in many of these requests. People click Approve. But do they still read them?

**2.** Wide Awake checks. It adds a decoy to the approval queue: a copy of an approved request, with one detail changed. This is the practice queue, so these requests are made up. The text says one thousand six hundred and eighty pounds. The amount field says sixteen thousand eight hundred.

**3.** I approve it in Jira, the way a busy person does. Jira stops the step, and the status goes back. The message says what was wrong. Nothing is approved. Nothing is paid.

**4.** This is Saanvi, a real tester, on the same practice queue. She rejected the decoy. Wide Awake shows: good catch.

**5.** In her third round, she approved a decoy. Jira refused it.

**6.** Each person sees only their own results. Saanvi caught one decoy and missed two.

**7.** My own results show the decoys I approved. Only I can see this page.

**8.** Team results are still locked. So far, two people have met six decoys. The page opens at five people and twenty decoys, so no one can be singled out.

**9.** Before decoys start, the admin must confirm that the team was told. Then Wide Awake tests the block on the real workflow. It creates a test request, tries to approve it, and checks that Jira refuses it. The test passes.

**10.** Wide Awake runs only on Atlassian Forge. There are no outside servers. Fixed rules decide everything, not AI. All three hundred and nine tests pass.

**11.** Wide Awake is free, and it is now in review for the Atlassian Marketplace. Airports hide fake threats in bags to keep screeners alert. Wide Awake does the same for approvals.
