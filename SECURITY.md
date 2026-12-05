## SECURITY.md
# Security Policy

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately to **team@routstr.com**.

Do not open a public GitHub issue or disclose the vulnerability publicly until we have had a
reasonable opportunity to investigate and coordinate a fix.

Please include, where possible:

- The affected Routstr package and version or commit
- A description of the vulnerability and its potential impact
- Steps to reproduce or a proof of concept

Do not include real Cashu tokens, seed phrases, private keys, or other secrets.

We will acknowledge your report and coordinate remediation and disclosure with you.

## Supported Versions

Security fixes are provided for the latest released version.
## Enclava attestation trust model

The Enclava trust policy travels inside the signed kind-8428 release, so the
release signer is the authority for the accepted measurement, minimum TCB
floor, deployment identity and image digest. The SDK separately pins what a
signer must not be able to lower:

- the AMD ARK allowlist (`ENCLAVA_TRUSTED_AMD_ARK_SHA256`); a new root needs an
  SDK release,
- the SEV-SNP guest-policy DEBUG bit must be forced off (bit 19 covered by the
  mask and cleared by the value),
- TLS channel binding required, exactly the released image digest, and every
  baseline check present.

The SDK does not pin a TCB floor, because firmware and microcode revisions
change often; the release signer's floor is used.

Replacing a kind-8428 release is **not revocation**. A client that already
holds a listing keeps accepting fresh proofs under the retired release and
policy until it refreshes discovery. Signed expiry or a minimum release epoch
would close that gap; neither is implemented, so recovery from a compromised
release currently requires a client-side re-pin or a new pinned signer.
