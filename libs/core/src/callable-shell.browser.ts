// The browser entry has no node:vm realm to make shells in; it does not include createSecureProxy.
export function createCallableShell(_constructable: boolean): object | undefined {
  return undefined;
}
