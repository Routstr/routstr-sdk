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

## Enclava attestation trust model (proposed portable v2 release)

- The independently pinned Routstr release key authorizes one image and its
  `platform` values (measurement, platform version, runtime, sidecars, platform
  signer and exact CI provenance). Compromise of this key can approve a harmful
  image/platform; the signed node listing must still reference that release.
- The node operator signs the origin and release reference in `38421`, not the
  hardware floor. No per-org keyring, app or deployment identity is required or
  trusted. This design proves a release on a channel, **not tenant continuity**.
- The SDK owns AMD and Sigstore trust roots, the TCB floor, guest policy
  (DEBUG off), revocation freshness, workflow identity, checks, and TLS
  binding. The live node cannot supply expectations.
- A signed `not_after` is an exclusive Unix-second deadline checked again
  before request bytes are sent, including cache hits. It limits stale-release
  exposure but does not revoke a listing before expiry or defeat clock rollback.
- **Blocker:** bundled v0.1.22 requires a trusted org keyring and cannot
  establish operator-independent platform authorization. Portable routing
  refuses it. An updated independently reviewed verifier is required; never
  derive a trusted org keyring from the node to make an appraisal pass.

See the [publisher contract and verifier requirements](README.md#portable-release-contract-one-team-signature-many-node-operators).
