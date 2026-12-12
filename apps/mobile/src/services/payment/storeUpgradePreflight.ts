/** Store queries prove device-side ownership; backend identifiers alone do not. */
export type StoreUpgradePurchase = {
  purchaseState?: string;
  originalTransactionIdentifierIOS?: string | null;
  expirationDateIOS?: number | null;
  purchaseToken?: string | null;
  pendingPurchaseUpdateAndroid?: { purchaseToken?: string | null } | null;
};
export class StoreUpgradeOwnershipError extends Error {
  constructor() { super("STORE_UPGRADE_OWNERSHIP_UNCONFIRMED"); }
}
export function ownsOriginalStoreSubscription(input: {
  provider: "apple" | "google_play";
  expectedId?: string | null;
  purchases: readonly StoreUpgradePurchase[];
  allowPendingReplacement?: boolean;
  now?: number;
}): boolean {
  const expected = input.expectedId?.trim();
  if (!expected) return false;
  return input.purchases.some(purchase => {
    if (purchase.purchaseState !== "purchased") return false;
    if (input.provider === "apple") {
      return purchase.originalTransactionIdentifierIOS === expected &&
        typeof purchase.expirationDateIOS === "number" &&
        purchase.expirationDateIOS > (input.now ?? Date.now());
    }
    return purchase.purchaseToken === expected || Boolean(input.allowPendingReplacement &&
      purchase.pendingPurchaseUpdateAndroid?.purchaseToken === expected);
  });
}
export async function requireOriginalStoreSubscription(input: {
  provider: "apple" | "google_play";
  expectedId?: string | null;
  query: () => Promise<readonly StoreUpgradePurchase[]>;
  allowPendingReplacement?: boolean;
  timeoutMs?: number;
}): Promise<string> {
  if (!input.expectedId?.trim()) throw new StoreUpgradeOwnershipError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const purchases = await Promise.race([
      input.query(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new StoreUpgradeOwnershipError()), input.timeoutMs ?? 10000);
      }),
    ]);
    if (!ownsOriginalStoreSubscription({ ...input, purchases })) throw new StoreUpgradeOwnershipError();
    return input.expectedId.trim();
  } catch {
    throw new StoreUpgradeOwnershipError();
  } finally {
    if (timer) clearTimeout(timer);
  }
}
