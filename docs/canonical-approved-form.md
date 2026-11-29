# Canonical approved form bytes

`canonicalizeApprovedEmployerForm` is an unwired capture-side primitive. It
first snapshots browser-provided bytes and headers, verifies their exact
semantic fields against a trusted approved-form manifest, then builds fresh
URL-encoded or multipart bytes from the manifest's answer and provider-token
values. Uploaded file bytes come from the intercepted form only after their
name, filename, media type, and SHA-256 match the manifest. The output uses the
manifest's reviewed cookie. Unknown and duplicate fields fail closed.

This avoids forwarding the browser's raw multipart bytes after approval. The
caller owns the returned byte array and must erase it after the one permitted
send. The result must be generated **before** the durable one-send claim and
then sent without further mutation or retry. It does not issue consent, approve
answers, parse employer receipts, or open a network path.

The manifest still needs a fact-backed trusted writer, encrypted loading, and
a version fence in the one-send transaction. Provider token and cookie
handling needs a trusted session owner. Real Greenhouse form behavior and
response parsing need a consented site fixture. Keep the capture route
disabled until those boundaries are implemented and reviewed.
