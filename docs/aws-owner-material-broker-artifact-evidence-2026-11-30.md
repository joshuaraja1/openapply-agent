# Owner-material broker artifact preflight — 2026-11-30

This prepares a disabled staging broker artifact. It does **not** deploy or run a private broker or material task.

| Item | Observed value |
| --- | --- |
| Merged code revision | `79bd4a12a69d2a7b8d741ce774c65bf568b83491` |
| ZIP SHA-256 | `0924cfdeeb4935cd6023480250c0f46cdd26098bad6dad65476f6cbb6b37bd61` |
| ZIP size | 495,668 bytes |
| S3 object key | `owner-material-broker/79bd4a12a69d2a7b8d741ce774c65bf568b83491-0924cfdeeb4935cd6023480250c0f46cdd26098bad6dad65476f6cbb6b37bd61.zip` |
| S3 object version | `qKD7w.EEb3tVxusAyXLiW_AlYd8lxb7z` |
| Template SHA-256 | `94c6af9fd23f77d4b0a759b64102d4744c66fd2a8476d8d17f85756455d918d7` |
| Prepared change set | `owner-material-disabled-468d8c28-b32a-4ded-8d21-87d5c17d4d02` in `openapply-staging-owner-material-broker-main` |

The Lambda package contains one `index.js` entry. Two builds produced the same JavaScript entry SHA-256, `c9f7bb9e3c16bbeda2ba21a8d82fe0f81906ae4ba78a48ce4b5ed4314b07e5ff`, but different outer ZIP hashes because ZIP timestamps vary. The exact second ZIP above was uploaded to the versioned staging code bucket with AES256 server-side encryption. Reading that specific object version back yielded the same 495,668 bytes and SHA-256. The deployment helper then streamed the same S3 version, checked its hash and template hash, and prepared a change set with `EnableOwnerMaterialBroker=false`.

CloudFormation reports the change set as `CREATE_COMPLETE` with **no resource changes** and the proposed stack as `REVIEW_IN_PROGRESS`. It has not been executed. No material ECS cluster, broker Lambda, API endpoint, or signing route was created by this preflight. The next gate is an activation review covering the pinned image digest, broker and launcher ZIPs, exact private endpoints, IAM, signed task identity, and a joined task-replacement drill. Real employer submission remains disabled.
