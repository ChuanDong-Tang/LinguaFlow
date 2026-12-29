import type { UserRepository } from "@lf/core/ports/repository/UserRepository.js";
import type { UserSessionRepository } from "@lf/core/ports/repository/UserSessionRepository.js";
import type { VerificationCodeService } from "./VerificationCodeService.js";
import { maskEmail, maskPhone } from "./contactNormalization.js";

export interface ConfirmDeleteAccountInput {
  userId: string;
  authingToken?: string;
  method: "PHONE_PASSCODE" | "EMAIL_PASSCODE";
  passCode: string;
}

export class AccountDeletionService {
  constructor(
    private readonly userRepository: UserRepository,
    private readonly userSessionRepository: UserSessionRepository,
    private readonly codes: VerificationCodeService,
  ) {}

  async prepare(input: { userId: string; authingToken?: string }): Promise<{
    authingToken: string;
    method: "PHONE_PASSCODE" | "EMAIL_PASSCODE";
    target: string;
  }> {
    const user = await this.userRepository.findById(input.userId);
    if (!user) throw new Error("User not found");
    const phone = user.phone?.trim();
    const target = phone || user.email?.trim().toLowerCase();
    if (!target) throw new Error("Account has no phone or email");

    await this.codes.issue({
      channel: phone ? "phone" : "email",
      target,
      purpose: "delete_account",
      userId: input.userId,
    });
    return {
      // Older clients require a non-empty field to enable confirmation.
      authingToken: "local",
      method: phone ? "PHONE_PASSCODE" : "EMAIL_PASSCODE",
      target: phone ? maskPhone(target) : maskEmail(target),
    };
  }

  async confirm(input: ConfirmDeleteAccountInput): Promise<{ success: true }> {
    const user = await this.userRepository.findById(input.userId);
    if (!user) throw new Error("User not found");
    const target = input.method === "PHONE_PASSCODE" ? user.phone?.trim() : user.email?.trim().toLowerCase();
    if (!target) throw new Error("Account has no contact for this method");
    const verified = await this.codes.verify({ target, purpose: "delete_account", code: input.passCode });
    if (verified.userId !== input.userId) throw new Error("Verification code belongs to another account");
    await this.userSessionRepository.revokeAllByUserId(input.userId, new Date());
    await this.userRepository.markPendingDeleteById(input.userId);
    return { success: true };
  }
}
