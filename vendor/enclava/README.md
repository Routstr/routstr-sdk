# Enclava verifier provenance

`enclava_verifier_wasm.js` and `enclava_verifier_wasm_bg.wasm` are unmodified
`web/verifier/pkg/` members of [`enclava-labs/cap` v0.1.22](https://github.com/enclava-labs/cap/releases/tag/v0.1.22),
source commit `0a678e4872ec1e663c3cf866498c8640997f6cd6`. The verifier is
independent of provider images and policies; this directory does not confer
trust on a provider or a deployment.

| File | SHA-256 |
| --- | --- |
| `enclava-verifier-web.tar.gz` (upstream release archive) | `f7bca15a06d0bb64e408e29cf761590688a53ce002ceffff0923feebb2c618d6` |
| `enclava_verifier_wasm.js` | `5b86159c41f4df313ab8bc32da6a822f5a6c1cbca6e4d9a936f8402b22d11b38` |
| `enclava_verifier_wasm_bg.wasm` | `72ca7fe1f940822a13f83d71261935e8da29b9b305aefbedc9da76b26c599548` |

To verify the archive, run the following in a temporary directory (Cosign
v2.6.1 was used for this release):

```sh
archive=enclava-verifier-web.tar.gz
url=https://github.com/enclava-labs/cap/releases/download/v0.1.22
curl -fsSLO "$url/$archive"
curl -fsSLO "$url/$archive.sigstore.json"
cosign verify-blob --bundle "$archive.sigstore.json" \
  --certificate-identity 'https://github.com/enclava-labs/cap/.github/workflows/release.yml@refs/tags/v0.1.22' \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' "$archive"
sha256sum "$archive" # compare with the table above before extraction
tar -xzf "$archive"
sha256sum -c web/verifier/release/SHA256SUMS
```

Redistributed under the upstream MIT [license](./LICENSE); retain it and the
[dependency notices](./THIRD-PARTY-NOTICES.txt) with the distributed verifier.
For an update, verify the new release workflow identity and archive, replace
both files together, refresh the hashes, and review upstream licensing and
the locked crate graph (`cargo tree --locked -p enclava-verifier-wasm --target
wasm32-unknown-unknown -e normal,build`) before updating the notices.
