# Trusted exact-question prompt ledger

`DynamoQuestionPromptStore` is an **unwired, create-only contract** for the
`QUESTION_PROMPT#<run>#<prompt>` row consumed by the hosted exact-question
approval flow. It does not expose an HTTP route, grant browser-task IAM, deploy
an attester, or enable an employer submission.

The input is an Ed25519-signed, bounded capture of one question from a
#334-style Greenhouse snapshot. The signature covers the job seeker, signed-in
subject, exact run and job, prompt ID, lease token, consent version, embed and
reviewed POST URLs, form and question fingerprints, full selected question and complete #334 snapshot,
full-snapshot digest, capture and expiry times, and reviewer ARN. The writer
accepts only keys configured for an independently trusted reviewer. A browser
task's unsigned JSON is rejected. The trusted reviewer **must independently
read the live employer frame and verify the complete snapshot** before signing;
signing data merely forwarded from the browser task would defeat this boundary.
The private key must never be supplied to a browser task or frontend.

The writer also recomputes the snapshot digest and every selected question
fingerprint, rejecting changed or duplicated questions. After signature
verification, the writer reads the run and reviewed form action
consistently. It verifies the Greenhouse embed and POST URL against the run's
official job identity. Its DynamoDB transaction checks the deletion marker,
run and signed-in subject, current consent, current lease, and reviewed action
before creating the prompt row. The Put requires the key not to exist. A
changed or duplicate prompt fails instead of silently replacing an earlier
question. The reader rejects malformed or expired rows and suppresses prompts
after deletion, consent withdrawal, run replacement, or form-action revocation.
The downstream approval transaction still rechecks consent and the prompt.

**Remaining production work:** build and isolate the trusted browser owner
that acquires the complete #334 snapshot itself, computes its digest, signs the
capture, and calls this writer with restricted ledger rights. Add its IAM
policy, key custody and rotation, replay monitoring, browser isolation, and a
consented end-to-end test. The answer approval and future form manifest must
recheck current consent, exact question, and current action at submission time.
No current browser container should receive the reviewer private key or a
`QUESTION_PROMPT` Put permission.
