# Fact-backed form manifest issuer (unwired)

`issueFactBackedFormManifest` is a trusted-side contract for one exact Greenhouse job and run. It reads the approved hosted profile artifact bound to the run, checks the complete independently attested form snapshot, fills only exact first name, last name, email, and phone fields, and requires a current exact-question approval for any other required answer. It records the profile bytes digest, form fingerprint, action URL, consent version, lease token, and approved question fingerprints and answer digests alongside a create-only encrypted manifest. A definitely rejected ledger commit deletes the orphaned object; an ambiguous timeout retains it so a possibly committed version never points to a deleted object.

This module is **not connected to the browser task or the submit path**. Its ports deliberately have no task-owned implementation. A production adapter must provide all of the following before issuance can be enabled:

- An independent browser owner that captures and signs the **complete** form snapshot. The current signed prompt writer stores one question row and its snapshot digest; it does not store a complete snapshot that this issuer can safely read. A browser task's own report is insufficient.
- A private approval reader that decrypts the exact current job seeker's answer and checks revocation, prompt state, answer digest, run, job, form, consent, and lease. The current approval store writes encrypted answers but exposes no such reader.
- An atomic create-only manifest version transaction that checks deletion, verified profile, run, exact job, current consent and lease, reviewed action, and every referenced approval. Its record must be read and verified by the trusted capture identity before any intercepted POST is accepted.
- Independently captured hidden provider-token values, session cookies, and already verified job-specific upload bytes. This first contract rejects any form with hidden fields and issues no file or cookie authority. Typical real Greenhouse forms therefore remain blocked.

There is no employer POST, deployment, permission change, or live-submission switch in this change. A complete end-to-end test still needs a consented real application and an exact-job employer receipt.
