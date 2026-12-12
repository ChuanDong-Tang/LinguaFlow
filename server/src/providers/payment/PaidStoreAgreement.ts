import { AutoRenewAlreadyActiveError, type AutoRenewService } from "../../services/payment/AutoRenewService.js";

/** Only call after store signature/API, validity and account ownership verification.
 * A second paid store agreement must not erase the first or lose its paid period.
 * Keep the single local billing agreement and audit the additional chain on its order.
 */
export async function registerVerifiedStoreAgreement(
  service: AutoRenewService,
  input: Parameters<AutoRenewService["register"]>[0],
): Promise<{ existingAgreementId: string } | null> {
  try {
    await service.register(input);
    return null;
  } catch (error) {
    if (!(error instanceof AutoRenewAlreadyActiveError) || error.provider !== input.provider || !["apple", "google_play"].includes(input.provider)) throw error;
    const current = (await service.getCurrent(input.userId)).subscription;
    if (!current || current.provider !== input.provider || current.providerAgreementId === input.providerAgreementId) throw error;
    return { existingAgreementId: current.providerAgreementId };
  }
}
