# Trusted job PDF source

`renderTrustedJobPdf` is a disabled library port for the provider-material
attestation writer. It starts from a current trusted run, strongly read official
lead, and the exact approved profile artifact named by that run. It generates
Jake résumé source for that lead, compiles it with the existing offline Tectonic
renderer, and accepts only the renderer's verified PDF bytes and SHA-256.

The function requires a dedicated root owned by its process with mode `0700`,
then renders in a new private directory. It copies the run binding before
waiting on any service, checks the result's job and source fingerprints, opens
the PDF without following symlinks, reads at most two megabytes, checks its
digest again, and re-reads the current run and official lead before returning. It erases the
decrypted profile buffer and removes the temporary directory. Its caller owns
the returned PDF bytes and must erase them after the create-only encrypted
upload. PDF files above the provider's two-megabyte limit fail closed.

The trusted deployment must supply the existing fail-closed current-run reader,
a strongly consistent official lead reader, and a vault read scoped to
`RUN.profileArtifactId`. The optional renderer seam is for controlled tests;
production must use offline `renderLocalJakePdf`. This module has no HTTP
entry point, IAM role, deployment, or employer POST. It is not connected to the
provider attestation writer or browser owner yet. An integration test across
those services and the exact-job employer receipt remains required before
real submission can be enabled.
