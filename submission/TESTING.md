# Testing instructions for judges

You need to be an admin of a Jira Cloud site. No keys, payment or outside accounts are needed.

1. **Install** Wide Awake with the install link in our Devpost submission and choose your site.
2. **Create a project.** In Jira, create a business space from the **Procurement** template and choose **company-managed**. Its workflow already has Approve and Reject steps.
3. **Add the block.** Go to **Project settings → Workflows** and edit the workflow. On **both** Approve steps (from Requested and from In Review), add the validator **Wide Awake decoy check**. Save and publish.
   Optional: add a step named **Reopen** from Approved to Requested. Wide Awake uses it only as a safety net.
4. **Set up.** Go to **Project settings → Apps → Wide Awake settings**:
   - Press **Create fields**.
   - Leave the steps as Approve, Reject and Reopen.
   - Optional: under **Intake account**, set the account that files requests, so decoys show the same Reporter.
   - Tick the box that confirms the team was told, then press **Save setup**.
   - Press **Run test**. It passes only if Jira really refuses to approve a decoy.
5. **Try it.** Open the **Wide Awake** tab in the project (it may be under **More**) and press **Create my practice queue**. Approve or reject the 8 made-up requests. One is a decoy.
   - Approve the decoy: Jira refuses, and tells you what was wrong.
   - Reject the decoy: "Good catch".
6. Open **My results** to see your own score. **Team results** stays locked until 5 people have met 20 decoys.

**To see decoys among ordinary requests:** approve at least one request that has a supplier, invoice number and amount, with the same total written in its description as "Total: £120.". Then keep at least 20 requests waiting for approval, or lower the rate in settings. A decoy appears within about 5 minutes.
