# AWS staging subject fence drill — November 29, 2026

The disposable drill ran in staging account `205064803661`, Region
`us-east-1`, using `npx tsx scripts/aws-subject-fence-drill.ts` from PR #332.
It created two temporary on-demand DynamoDB tables with synthetic run,
posting, entitlement, and consent rows. No browser, employer endpoint, Stripe
account, or real job seeker was involved.

Observed results:

| State at claim | Result |
| --- | --- |
| Paid row exists but `ACCESS_STATE` is absent | Reader returned no stable snapshot; claim denied; no send row |
| A different paid row and subject revision changed after the snapshot | Claim denied; no send row |
| Selected paid row and revision unchanged | Exactly one durable send claim |
| Same claim repeated | Denied; one send row remained |

The script reported `employerRequests: 0`, exited with status 0 after deleting
both tables, and a post-run `list-tables` query for `openapply-drill-*` returned
an empty list. The drill tests the DynamoDB transaction and subject revision
protocol, not any network POST or exact-job employer receipt. Real submission
remains disabled. The new revision is not backfilled for pre-existing paid
accounts; they fail closed until reconciliation or a reviewed backfill.
