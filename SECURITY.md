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

## Enclava attestation trust model (v2 image release)

- The independently pinned Routstr release key authorizes one image and its
  `platform` values (measurement, platform version, runtime, sidecars, platform
  signer and exact CI provenance). Compromise of this key can approve a harmful
  image/platform; the signed node listing must still reference that release.
- The pinned node operator signs the origin, release reference and its Enclava
  org UUID, app UUID and org keyring fingerprint in `38421`. These three
  tenant-specific inputs enforce **consistency with that operator’s listing**,
  not an independent endorsement of a tenant by the Routstr team. A compromised
  operator key can change its own listing/tenant selection but cannot change
  the platform signer, image or hardware floor. Deployment IDs are not pinned.
- The SDK owns AMD and Sigstore trust roots, the TCB floor, guest policy
  (DEBUG off), revocation freshness, workflow identity, checks, and TLS
  binding. The live node cannot supply expectations.
- A signed `not_after` is an exclusive Unix-second deadline checked again
  before request bytes are sent, including cache hits. It limits stale-release
  exposure but does not revoke a listing before expiry or defeat clock rollback.
- The existing v0.1.22 verifier receives `enclava-trust-policy-v1`; there is no
  custom verifier schema or new check name. Never take the expected keyring or
  expected platform signer from live evidence, and never treat readiness as PASS.

See the [publisher contract and verifier requirements](README.md#portable-release-contract-one-team-signature-many-node-operators).
