# Unwired trusted owner material service

`createAwsTrustedOwnerMaterialService` composes the existing exact-run ledger,
strong official-lead read, purpose-bound KMS/S3 candidate vault, private
Greenhouse owner capture, local verified résumé PDF, and create-only provider
material attestation. The service exports no Lambda handler, public URL, or
browser-task entry. No deployed task invokes it.

`src/cloud/trusted-owner-material-task-cli.ts` now provides a **disabled**
one-run CLI for an eventual dedicated owner-material container. It requires
`OPENAPPLY_OWNER_TASK_MODE=greenhouse-material`,
`OPENAPPLY_OWNER_MATERIAL_ENABLED=1`, and
`OPENAPPLY_SUBMISSION_MODE=disabled`. It checks the exact ECS task definition,
cluster, and link-local task metadata. For each captured payload it calls a
private, IAM-signed signing endpoint. The broker verifies the authenticated
ECS task ARN, exact active `OWNER_TASK#run` row, current lease, consent,
permit, reviewed action, lead, and absence of the JOB row before its role fetches
the Ed25519 signing key from Secrets Manager. It returns only a signature.
The material task role has no direct secret-read grant; the CLI never receives
the key. The
secret ARN, task, cluster, KMS key, and region must share the same AWS account
and partition. The broker checks the secret against a pinned owner public key.
The CLI then issues materials for only the configured candidate, run, and
launcher lease. The service rechecks that scope at every current-run read, so
a task with a stale lease cannot adopt a successor lease. Its
stdout/stderr contain only a generic success or failure line.

The task environment must supply the exact candidate, run, and lease IDs;
private read API base URL and endpoint ID; ledger and entitlement tables;
artifact bucket and KMS key ARN; private work root and Tectonic paths; owner
attester ID; and base64-encoded JSON maps of reviewer and owner public PEM
keys. The private signing key itself is never an environment variable. The
entry point and signing API are **not referenced by deployed AWS resources**.
The exact IAM and per-run broker requirements are in
[`trusted-owner-material-deployment.md`](trusted-owner-material-deployment.md).
A separate task role, broker-only secret IAM grant, private network confinement, strict
stop/expiry, and combined end-to-end crash test remain required before any
staging activation. This CLI does not submit an employer application.

Default owner capture is disabled unless the isolated owner process supplies
the exact private API base URL, region, and VPC endpoint ID as trusted
configuration. The service validates that endpoint before issuing and derives
the private read's candidate, run, and lease scope from the current ledger run.
The private API independently checks the owner task identity, paid access,
one-run permit, exact reviewed job, lease, and consent before reading either
the posting or embed. The caller cannot choose an employer URL for that API.

The service uses a per-payload signing callback. A reusable Ed25519 private key
is accepted only by fixture tests. The browser task must not receive that secret,
the provider attestation table write grant, or direct access to the encrypted
provider-input and verified-PDF object prefixes. The broker must fetch
the signing key from a separately scoped secret for each signature and rotate the public-key
allowlist without persisting plaintext key material or logging hidden values.

The ledger's `loadPreIntentMaterialRun` checks deletion, paid access, current
consent, lease, reviewed action, one-run permit, exact lead, and absence of the
JOB row. The manifest issuer separately uses `loadCurrentRun`, which requires
submit intent and a reserved receipt ID. The service re-reads the exact official
lead around form capture, uses the trusted offline PDF renderer, reserves an
orphan-recovery attempt before either ciphertext write, and commits only through
the ledger's conditional transaction. A changed lead or failed reservation
leaves the run unconfirmed; the disabled orphan-recovery path handles any
late ciphertext after its hold and deletion fences are activated.

Before activating the entry point, provision and test the isolated owner
identity, signer secret, exact IAM grants, independent hard task stop, and
deny-by-default egress including DNS and WebRTC/UDP. Measure the full runtime
against the provider-material/deletion holds. Use a controlled employer
sandbox or a specifically consented named application to capture the exact
employer response. Then wire the separately trusted one-send sender and
first-party receipt verifier. This composition does not send an employer POST
or make OpenApply autonomous on its own.
