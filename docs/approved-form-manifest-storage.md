# Encrypted reviewed-form artifact boundary

`CandidateVault.putApprovedForm` writes a create-only encrypted artifact under
`candidates/<job seeker>/runs/<run>/approved-forms/<artifact>`. The matching
`readApprovedFormVerified` checks the plaintext SHA-256 against a trusted digest,
and returns bytes that the caller must erase. The artifact is deleted with the
job seeker's other vault objects. The browser task must have **no** IAM write or
read grant for this prefix; only a separately trusted reviewer and capture
identity may use it. This PR neither grants those roles nor deploys a reader.

This is storage plumbing, **not an approved manifest writer**. No code yet
proves each answer comes from the job seeker's reviewed profile or an explicit
answer approval. No durable ledger row anchors the artifact ID and digest to a
run, and the one-send transaction does not fence that row. Those are mandatory
before `loadApprovedFormManifest` can be wired to the capture service. A
trusted writer must also bind the exact job, lead fingerprint, form action,
lease, consent version, reviewed task, and short expiry, then use a create-only
transaction. An encrypted object written before a failed transaction is an
orphan and must be removed by deletion or a bounded cleanup.

Even after that, the parser and sender must canonicalize and send the **same**
validated form bytes. The current general multipart parser does not establish
that property for every provider. No employer POST or production switch is
enabled by this artifact method.
