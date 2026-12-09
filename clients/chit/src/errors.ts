/** The program's errors, with a sentence a member can act on. */
import { KIT_ERRORS, programError, type ErrorTable, type ProgramError } from "rollup-kit-web";

/** `chit::Error`. `test/fixtures.test.ts` fails when the two lists differ. */
export const CHIT_ERRORS: ErrorTable = {
  0x7000: { name: "InvalidInstruction", message: "The program did not understand the request." },
  0x7001: { name: "Unauthorized", message: "This wallet may not do that." },
  0x7002: { name: "Paused", message: "This is paused for now. Try again later." },
  0x7003: { name: "InvalidTerms", message: "These circle terms are outside what is allowed." },
  0x7004: { name: "InvalidAmount", message: "That amount cannot be used here." },
  0x7005: { name: "InsufficientFunds", message: "Your balance in the circle is too low. Top up first." },
  0x7006: { name: "CircleNotForming", message: "The circle has already started." },
  0x7007: { name: "CircleFull", message: "Every seat in this circle is taken." },
  0x7008: { name: "NotEligible", message: "This wallet or seat cannot do that in this circle." },
  0x7009: { name: "AlreadyWon", message: "This seat has already won its round." },
  0x700a: { name: "RoundNotOpen", message: "No round is open for this right now." },
  0x700b: { name: "TooEarly", message: "It is too early for that." },
  0x700c: { name: "DueNotPaid", message: "Pay this round's contribution before bidding." },
  0x700d: { name: "BidTooHigh", message: "The discount is above the circle's maximum." },
  0x700e: { name: "StaleRef", message: "The price feed is behind. The round opens when it catches up." },
  0x700f: { name: "AltRefused", message: "The other token is not accepted right now. Pay in USDC." },
  0x7010: { name: "SgtRequired", message: "Joining needs a verified Seeker Genesis Token." },
  0x7011: { name: "HasDefault", message: "This wallet has a default on its record." },
  0x7012: { name: "NothingOwed", message: "There is nothing to pay." },
  0x7013: { name: "NotClosed", message: "The circle has not finished yet." },
  0x7014: { name: "NotActive", message: "The circle is not running, or not in that phase." },
  0x7015: { name: "RevealMismatch", message: "That is not the bid you committed to." },
  0x7016: { name: "NotSealed", message: "The bid book is not sealed yet." },
  0x7017: { name: "RecordsPending", message: "Every seat must be recorded before the circle closes." },
  0x7018: { name: "StillOwed", message: "This receipt has not been paid in full yet." },
};

export const ERRORS: ErrorTable = { ...KIT_ERRORS, ...CHIT_ERRORS };

/** The program error in a failed transaction or its logs, if it is one of ours. */
export const chitError = (failure: unknown): ProgramError | null => programError(failure, ERRORS);

/** For `execute({ explain })`: the sentence to show, or `null` to fall back to the raw error. */
export const explain = (failure: unknown): string | null => chitError(failure)?.message ?? null;
