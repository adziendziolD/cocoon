// Called after auth.me, before the authenticated pages mount. Never put a credential in a storage key.
let account: string | undefined;
export function selectSpace(userId?: string): void {
  account = userId;
}

export const spaceKey = (key: string) => account ? key + '.' + account : key;
