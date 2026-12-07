declare module "#enclava-verifier" {
  const init: () => Promise<unknown>;
  export default init;
  export function verify_bundle(bundle: Uint8Array, policy: Uint8Array, contextJson: string): string;
}
