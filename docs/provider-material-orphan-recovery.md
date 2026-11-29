# Provider material orphan recovery

Status: **disabled and undeployed**. This change never sends an employer POST,
creates a job application, or enables autonomous submission.

The trusted provider owner reserves `PROVIDER_INPUTS_ATTEMPT#<run>#<attestation>`
in the run ledger before it writes either encrypted object. The reservation is
conditioned on no deletion tombstone and enters the sparse
`ApprovalRecoveryDueIndex` under its own `PROVIDER_DUE` partition. The due time
is 960 seconds after reservation. A successful manifest-material transaction
creates the current pointer and exact attestation while atomically changing
the attempt to `committed` and removing its due entry. A failed transaction or
crash leaves the attempt discoverable without scanning job seekers or S3.

The optional reconciler queries at most three due pages of 20 keys per tick,
strongly reads each attempt, and conditionally changes it to `reconciling`.
Malformed or incorrectly indexed rows are conditionally removed from the due
index, marked for operator repair, and counted in aggregate quarantine metrics;
their artifacts remain untouched. This keeps a corrupt first page from
starving valid attempts behind it. The claim fences a late
commit, which requires `pending`. It then strongly reads the exact attestation
and current pointer. If both reference the attempt, it preserves the objects.
If either reference is partial or inconsistent, it leaves the attempt pending
for repair. Otherwise it deletes **all versions** of only that attempt's exact
`provider-inputs/` and `verified-job-pdfs/` keys. Three delayed sweeps cover
late S3 visibility and crash retry. The job seeker deletion worker also waits
for an unexpired pending or reconciling attempt before purging that seeker's
objects. An invalid expiry blocks deletion.

## Activation gates

1. The independent owner capture must have a hard runtime of **at most 900
   seconds**. Do not run it as an unbounded Fargate service. The 960-second
   attempt hold depends on that runtime and a clock/S3 completion margin.
2. Verify the existing sparse `ApprovalRecoveryDueIndex` is ACTIVE and permits
   the new `PROVIDER_DUE` partition. The queue only uses its projected keys;
   all decisions use strongly consistent base-table reads.
3. Review the Lambda bundle, CloudFormation change set, and narrow IAM policy.
   Deploy `EnableProviderRecovery=false` first. Enable its Lambda only for a
   synthetic manual drill; keep `EnableSchedule=false` until that drill and
   independent security review pass.
4. In staging, seed two disposable job seeker runs. Crash one owner after its
   first encrypted put, and another after both puts before commit. Assert one
   bounded tick purges only those exact object versions after the hold, a
   committed attestation remains intact, and a partial pointer is held for
   repair. Repeat after worker restart and deletion. Confirm no real employer
   traffic and zero remaining due fixtures.

The trusted owner and persistent job-specific PDF source are still unwired.
This recovery code is a prerequisite, not authorization to enable them.
