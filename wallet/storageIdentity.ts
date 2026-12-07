import type { StorageAdapter } from "./interfaces";

// A stable symbol also works when the SDK's storage and Node entry points
// are bundled separately.
const storeIdentity = Symbol.for("@routstr/sdk:storage-identity");
type StoreBoundAdapter = StorageAdapter & { [storeIdentity]?: object };

export function bindStorageIdentity(adapter: StorageAdapter, store: object): StorageAdapter {
  return Object.defineProperty(adapter, storeIdentity, { value: store });
}

export function storageIdentity(adapter: StorageAdapter): object {
  return (adapter as StoreBoundAdapter)[storeIdentity] ?? adapter;
}
