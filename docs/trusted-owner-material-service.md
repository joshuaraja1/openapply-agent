# Unwired trusted owner material service

`createAwsTrustedOwnerMaterialService` composes the existing exact-run ledger,
strong official-lead read, purpose-bound KMS/S3 candidate vault, private
Greenhouse owner capture, local verified résumé PDF, and create-only provider
material attestation. It exports no Lambda handler, CLI command, public URL, or
browser-task entry. No deployed task invokes it.

Default owner capture is disabled unless the isolated owner process supplies
the exact private API base URL, region, and VPC endpoint ID as trusted
configuration. The service validates that endpoint before issuing and derives
the private read's candidate, run, and lease scope from the current ledger run.
The private API independently checks the owner task identity, paid access,
one-run permit, exact reviewed job, lease, and consent before reading either
the posting or embed. The caller cannot choose an employer URL for that API.

The service accepts a dedicated Ed25519 private key only inside the eventual
isolated owner process. It checks that key against the pinned owner public key
before constructing AWS ports. The browser task must not receive that secret,
the provider attestation table write grant, or direct access to the encrypted
provider-input and verified-PDF object prefixes. The owner process must fetch
the signing key from a separately scoped secret and rotate the public-key
allowlist without persisting plaintext key material or logging hidden values.

The ledger's `loadCurrentRun` is the sole run source: it checks deletion,
paid access, current consent, lease, reviewed action, one-run permit, exact
lead, and unconfirmed submit intent. The service re-reads the exact official
lead around form capture, uses the trusted offline PDF renderer, reserves an
orphan-recovery attempt before either ciphertext write, and commits only through
the ledger's conditional transaction. A changed lead or failed reservation
leaves the run unconfirmed; the disabled orphan-recovery path handles any
late ciphertext after its hold and deletion fences are activated.

Before adding a runnable entry point, provision and test the isolated owner
identity, signer secret, exact IAM grants, independent hard task stop, and
deny-by-default egress including DNS and WebRTC/UDP. Measure the full runtime
against the provider-material/deletion holds. Use a controlled employer
sandbox or a specifically consented named application to capture the exact
employer response. Then wire the separately trusted one-send sender and
first-party receipt verifier. This composition does not send an employer POST
or make OpenApply autonomous on its own.
