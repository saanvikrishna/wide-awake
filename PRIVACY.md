# Wide Awake: privacy and data handling

Last updated: 18 December 2026

Wide Awake is a Jira app built on Atlassian Forge. It runs entirely on Atlassian's platform and sends no data anywhere else.

## What it stores
All data is kept in Forge storage inside your Atlassian site.

| Data | Why |
|---|---|
| Which requests are decoys, and what was changed | To refuse approving a decoy and explain why |
| The Atlassian account ID of the person who approved or rejected a decoy, and when | To show that person their own private results, and team totals |
| The account ID of the admin who set it up and confirmed the team notice | To record that the team was told before decoys started |
| Setup choices (project, workflow steps, fields, rate) | To run the app |

Wide Awake does not store names, email addresses or request contents beyond what it needs to explain a decoy.

## Who can see it
- Each person sees only their own results.
- Project admins see team totals only, and only after at least 5 people and 20 decoys are included.
- Nobody, including admins, sees another person's individual results in the app.

## Personal data reporting
Wide Awake reports the account IDs it stores to Atlassian every week. When Atlassian says an account has been closed, Wide Awake deletes that person's private results and replaces their account ID everywhere else.

## Deleting data
Uninstalling Wide Awake deletes its Forge storage. Decoy requests already in Jira stay in your project, closed and labelled `decoy`, so your records remain complete.

## Contact
Open an issue in this project's repository.
