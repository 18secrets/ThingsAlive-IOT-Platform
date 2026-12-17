import { BadRequestException, Injectable } from '@nestjs/common';
import { compare, compareSync, hashSync } from 'bcryptjs';
import { createHash, randomBytes } from 'node:crypto';

/**
 * Deliberately short. A serious check needs a real breached-password corpus, which is
 * a dependency and a decision of its own (P1-90); this stops the handful that would
 * otherwise be chosen on a Friday afternoon and does not pretend to be more.
 */
const OBVIOUS = new Set([
  'password', 'passw0rd', 'password123', 'password1234', '123456789012',
  'qwertyuiop', 'letmein12345', 'iloveyou1234', 'administrator', 'thingsalive',
  // The exact string composition rules push everybody towards: one of each
  // required class and nothing else. Without this, the class requirements
  // below would make this the single most common password on the platform.
  'password1!',
]);

/**
 * The cost factor, and the one number here worth revisiting on a schedule.
 *
 * Twelve is roughly a quarter of a second on current hardware, which is slow enough
 * to matter to somebody with a stolen hash table and fast enough that a login does
 * not feel broken. It should rise as hardware does, which is why every hash records
 * its own cost and verification reads it from the hash rather than from here.
 */
const COST = 12;

/** The same eight the console's checklist shows. */
export const MIN_LENGTH = 8;

@Injectable()
export class PasswordService {
  /** Checks the policy, then hashes. Never one without the other. */
  hash(password: string, email?: string): string {
    this.assertAcceptable(password, email);
    return hashSync(password, COST);
  }

  verify(password: string, hash: string | null): boolean {
    // A null hash is an invited user who has never set one. It is not "any password
    // works" — it is "no password works", and saying so here means no caller has to
    // remember the difference.
    if (!hash) return false;
    return compareSync(password, hash);
  }

  /**
   * `verify`, without holding the process while it works. Every request path uses this.
   *
   * At cost 12, bcryptjs spends a quarter of a second or more of pure JavaScript on one
   * comparison. The sync form spends it on the event loop, so every other request the API
   * is serving, /health included, waits behind each login attempt, and a handful of
   * attempts at once is seconds of a frozen API. The async form does the same work in
   * slices and lets other requests run between them. `verify` stays for the seeds and
   * specs that want an answer inline.
   */
  async check(password: string, hash: string | null): Promise<boolean> {
    if (!hash) return false;
    return compare(password, hash);
  }

  assertAcceptable(password: string, email?: string): void {
    const value = password ?? '';
    if (value.length > 200) {
      // Not a strength rule. bcrypt ignores everything past 72 bytes, and an
      // unbounded input is a cheap way to make the server do work on request.
      throw new BadRequestException('That password is too long.');
    }
    // The console always asked for eight and the API never did, so a password set
    // through the API alone could be "Aa1!" (test report MIN-1).
    if (value.length < MIN_LENGTH) {
      throw new BadRequestException(`A password needs at least ${MIN_LENGTH} characters.`);
    }
    if (!/[A-Z]/.test(value)) {
      throw new BadRequestException('A password needs at least one uppercase letter.');
    }
    if (!/[a-z]/.test(value)) {
      throw new BadRequestException('A password needs at least one lowercase letter.');
    }
    if (!/[0-9]/.test(value)) {
      throw new BadRequestException('A password needs at least one number.');
    }
    if (!/[^A-Za-z0-9]/.test(value)) {
      throw new BadRequestException('A password needs at least one special character.');
    }
    if (OBVIOUS.has(value.toLowerCase())) {
      throw new BadRequestException('That password is one of the first anybody tries.');
    }
    const local = email?.split('@')[0]?.toLowerCase();
    if (local && local.length > 2 && value.toLowerCase().includes(local)) {
      // Name the part that matched. "Test@sbi123" against sbi@gmail.com looked like a
      // false alarm to the person typing it, because nothing in it reads as an email.
      throw new BadRequestException(
        `A password should not contain your own email address, including "${local}", the part before the @.`,
      );
    }
  }

  /** A token nobody has to remember, so it can be as long as it likes. */
  newToken(): string {
    return randomBytes(32).toString('base64url');
  }

  /**
   * Tokens are stored as a fast hash rather than a slow one. They are 256 bits of
   * randomness, so there is nothing to guess and nothing for bcrypt's cost to defend
   * against — what matters is only that a database dump contains no usable token.
   */
  fingerprint(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }
}
