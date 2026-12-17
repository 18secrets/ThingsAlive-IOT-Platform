import { BadRequestException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { DataSource, EntityManager, IsNull } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { runTenantSpanning } from '../../scope/tenant-session';
import { PLATFORM_ROLES, PlatformRole } from '../../auth/platform-roles';
import { PlatformInvitation } from '../entities/platform-invitation.entity';
import { PlatformUser } from '../entities/platform-user.entity';
import { PlatformSession } from '../entities/platform-session.entity';
import { UserSecurityEvent, SecurityEventType } from '../entities/user-security-event.entity';
import { PasswordService } from './password.service';
import { ACCESS_TOKEN_SECONDS, RESET_HOURS, RequestContext, SignInResult } from './credential.service';
import { rotatedWithinGrace } from '../refresh-grace';

type Refusal = { kind: 'refused'; message: string };
type Allowed<T> = { kind: 'allowed'; value: T };
type Outcome<T> = Allowed<T> | Refusal;
const refuse = (message: string): Refusal => ({ kind: 'refused', message });
const allow = <T>(value: T): Allowed<T> => ({ kind: 'allowed', value });

const REFRESH_TOKEN_DAYS = 30;
const MAX_FAILURES = 5;
const LOCKOUT_MINUTES = 15;
const INVITATION_DAYS = 14;

/** Why a staff member's sessions ended when their role changed (TC_149); read back at refresh. */
export const ROLE_CHANGED = 'role changed';

/**
 * Sign-in for Things Alive staff — PlatformUser's counterpart to CredentialService.
 *
 * The token this issues is deliberately shaped exactly like the one `mint-token.ts`
 * produces: a `roles` claim naming one of PLATFORM_ROLES and the tenant claim set to
 * a fixed sentinel. AuthGuard decides `isPlatformRole` purely from that `roles`
 * claim (auth.guard.ts) and, for a platform role, never resolves scope from the
 * database — so an access token from here is indistinguishable to the rest of the
 * app from one minted by the CLI script, and needs no guard change to work.
 *
 * What it adds over the CLI script is what a login is supposed to be: a password
 * instead of shell access to the running service, a refresh token that can be
 * revoked by deleting the session row, and — because the access token carries the
 * session id (`sid`) that minted it — an *access* token that stops working the
 * moment that session is revoked or the account is suspended, rather than living out
 * its hour regardless. A CLI-minted bootstrap token carries no `sid` and keeps the
 * old behaviour: the guard only ever looks one up when the claim is present.
 */
@Injectable()
export class PlatformCredentialService {
  private readonly logger = new Logger(PlatformCredentialService.name);

  constructor(
    private readonly ds: DataSource,
    private readonly passwords: PasswordService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  async findByEmail(email: string): Promise<PlatformUser | null> {
    return this.ds.getRepository(PlatformUser).findOne({ where: { email: email.trim().toLowerCase() } });
  }

  /** Routes a refresh/sign-out call: does this opaque token belong to a platform session at all? */
  async hasSession(refreshToken: string): Promise<boolean> {
    const hash = this.passwords.fingerprint(refreshToken);
    return (await this.ds.getRepository(PlatformSession).count({ where: { tokenHash: hash } })) > 0;
  }

  async signIn(email: string, password: string, ctx: RequestContext = {}, now = new Date()): Promise<SignInResult> {
    const normalised = email.trim().toLowerCase();

    // Neither platform_user nor platform_session carries RLS — but user_security_event
    // does (see the Credentials migration), and this method writes to it with no
    // tenant in scope, the same reason CredentialService.signIn spans tenants too.
    const outcome = await runTenantSpanning(this.ds, 'platform sign-in', async (m) => {
      const repo = m.getRepository(PlatformUser);
      // Locked, because the count below is read, changed and written back. Two wrong
      // passwords at once would otherwise both read the same count and both write it plus
      // one: an attacker firing in parallel gets guesses the lockout never counts. The
      // async password check made that window a quarter of a second wide.
      const user = await repo.findOne({ where: { email: normalised }, lock: { mode: 'pessimistic_write' } });

      if (!user) {
        await this.record(m, 'login.failed', { emailAttempted: normalised, ctx, detail: 'no such address' });
        return refuse('Email or password is incorrect.');
      }

      if (user.lockedUntil && user.lockedUntil > now) {
        const minutes = Math.max(1, Math.ceil((user.lockedUntil.getTime() - now.getTime()) / 60_000));
        await this.record(m, 'login.failed', { userId: user.id, ctx, detail: 'locked' });
        return refuse(`Too many failed attempts. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`);
      }

      if (!(await this.passwords.check(password, user.passwordHash))) {
        user.failedAttempts = (user.failedAttempts ?? 0) + 1;
        if (user.failedAttempts >= MAX_FAILURES) {
          user.lockedUntil = new Date(now.getTime() + LOCKOUT_MINUTES * 60_000);
          user.failedAttempts = 0;
          await repo.save(user);
          await this.record(m, 'login.locked', { userId: user.id, ctx });
        } else {
          await repo.save(user);
          await this.record(m, 'login.failed', { userId: user.id, ctx, detail: 'wrong password' });
        }
        return refuse('Email or password is incorrect.');
      }

      if (user.status === 'suspended') {
        await this.record(m, 'login.failed', { userId: user.id, ctx, detail: 'suspended' });
        return refuse('This account has been suspended.');
      }
      // Unreachable via the `verify` check above today, since a null hash always
      // fails it first — kept anyway, the same belt-and-braces `credential.service.ts`
      // keeps for `AppUser`, in case that ever stops being true.
      if (user.status === 'invited' || !user.passwordHash) {
        return refuse('This invitation has not been accepted yet.');
      }

      user.failedAttempts = 0;
      user.lockedUntil = null;
      await repo.save(user);
      await this.record(m, 'login.succeeded', { userId: user.id, ctx });

      return allow(await this.startSession(m, user, ctx, now));
    });

    if (outcome.kind === 'refused') throw new UnauthorizedException(outcome.message);
    return outcome.value;
  }

  async refresh(refreshToken: string, ctx: RequestContext = {}, now = new Date()): Promise<SignInResult> {
    const hash = this.passwords.fingerprint(refreshToken);

    const outcome = await runTenantSpanning(this.ds, 'platform session refresh', async (m) => {
      const sessions = m.getRepository(PlatformSession);
      // Locked and graced as client sessions are (MAJ-5; see REFRESH_REUSE_GRACE_MS).
      const session = await sessions.findOne({ where: { tokenHash: hash }, lock: { mode: 'pessimistic_write' } });
      if (!session) return refuse('Please sign in again.');

      const user = await m.getRepository(PlatformUser).findOne({ where: { id: session.platformUserId } });
      if (!user) return refuse('Please sign in again.');
      const graced = rotatedWithinGrace(session.rotatedAt, session.revokedAt, now) && session.expiresAt > now;

      if (!graced && (session.rotatedAt || session.revokedAt || session.expiresAt <= now)) {
        if (session.rotatedAt || session.revokedAt) {
          await sessions.update(
            { family: session.family, revokedAt: IsNull() },
            { revokedAt: now, revokedReason: 'reuse detected' },
          );
          await this.record(m, 'session.reuse-detected', { userId: user.id, ctx });
        }
        // Suspending staff revokes their sessions as it happens, so a reload after it
        // lands here, and the console can only say why if this does (tester bug TC_136).
        if (user.status === 'suspended') return refuse('This account has been suspended.');
        if (session.revokedReason === ROLE_CHANGED) return refuse('Your role was changed. Please sign in again.');
        return refuse('Please sign in again.');
      }

      if (user.status === 'suspended') return refuse('This account has been suspended.');

      if (!graced) await sessions.update(session.id, { rotatedAt: now });
      return allow(await this.startSession(m, user, ctx, now, session.family));
    });

    if (outcome.kind === 'refused') throw new UnauthorizedException(outcome.message);
    return outcome.value;
  }

  async signOut(refreshToken: string, now = new Date()): Promise<void> {
    const hash = this.passwords.fingerprint(refreshToken);
    await runTenantSpanning(this.ds, 'platform sign-out', async (m) => {
      const sessions = m.getRepository(PlatformSession);
      const session = await sessions.findOne({ where: { tokenHash: hash } });
      if (!session) return;
      await sessions.update(
        { family: session.family, revokedAt: IsNull() },
        { revokedAt: now, revokedReason: 'signed out' },
      );
      await this.record(m, 'session.signed-out', { userId: session.platformUserId, ctx: {} });
    });
  }

  /**
   * A signed-in staff member setting a new password for themselves.
   *
   * Every session dies afterwards, including the one that made this call — the same
   * reason `acceptInvitation` revokes everything on the tenant side. Somebody who
   * just proved they know the current password is exactly somebody who can sign in
   * again with the new one.
   */
  async changePassword(
    platformUserId: string, currentPassword: string, newPassword: string,
    ctx: RequestContext = {}, now = new Date(),
  ): Promise<void> {
    await runTenantSpanning(this.ds, 'platform password change', async (m) => {
      const repo = m.getRepository(PlatformUser);
      const user = await repo.findOne({ where: { id: platformUserId } });
      if (!user) throw new UnauthorizedException('Please sign in again.');
      if (user.status === 'suspended') {
        throw new UnauthorizedException('This account has been suspended.');
      }
      if (!(await this.passwords.check(currentPassword, user.passwordHash))) {
        throw new UnauthorizedException('Current password is incorrect.');
      }

      user.passwordHash = this.passwords.hash(newPassword, user.email);
      user.failedAttempts = 0;
      user.lockedUntil = null;
      await repo.save(user);

      await m.getRepository(PlatformSession).update(
        { platformUserId, revokedAt: IsNull() },
        { revokedAt: now, revokedReason: 'password changed' },
      );
      await this.record(m, 'password.set', { userId: user.id, ctx });
    });
  }

  /** Every way back in closes at once — used when a platform user is suspended. */
  async revokeAllFor(platformUserId: string, reason: string, now = new Date()): Promise<void> {
    await this.ds.getRepository(PlatformSession).update(
      { platformUserId, revokedAt: IsNull() },
      { revokedAt: now, revokedReason: reason },
    );
  }

  // ------------------------------------------------------------------- invitations

  /**
   * Mint a token for a staff member to set their first password with — `platform_user`'s
   * counterpart to `CredentialService.issueInvitation`. Same shape: the plaintext is
   * returned once and never stored, and any invitation still outstanding for this
   * person is retired first, so re-sending one never leaves two live at once.
   *
   * Neither `platform_user` nor `platform_invitation` carries RLS, so this needs no
   * `runTenantSpanning` — unlike `acceptInvitation` below, which writes to
   * `user_security_event`.
   */
  async issueInvitation(
    platformUserId: string, by: string, now = new Date(),
  ): Promise<{ token: string; expiresAt: Date }> {
    return this.ds.transaction((m) => this.mintInvitation(m, platformUserId, by, now, false));
  }

  /**
   * A fresh invitation for somebody who lost theirs before using it (dashboard
   * testing, issue 4). Without this the only way forward was a new account, and the
   * email the person actually uses was already taken by the abandoned one.
   *
   * Only while they are still `invited`. Once a password is set an invitation would
   * be a second way to take over the account, and a suspended person is reinstated
   * first so that letting them back in is one decision rather than a side effect.
   */
  async reissueInvitation(
    platformUserId: string, by: string, now = new Date(),
  ): Promise<{ email: string; token: string; expiresAt: Date }> {
    return this.ds.transaction(async (m) => {
      const { email, token, expiresAt } = await this.mintInvitation(m, platformUserId, by, now, true);
      return { email, token, expiresAt };
    });
  }

  private async mintInvitation(
    m: EntityManager, platformUserId: string, by: string, now: Date, onlyIfInvited: boolean,
  ): Promise<{ email: string; token: string; expiresAt: Date }> {
    // The row lock serialises two invitations for one person. Without it both retire
    // nothing, both insert, and two tokens stay live, which retiring exists to prevent.
    const user = await m.getRepository(PlatformUser).findOne({
      where: { id: platformUserId }, lock: { mode: 'pessimistic_write' },
    });
    if (!user) throw new BadRequestException('No such platform user.');
    if (onlyIfInvited && user.status === 'suspended') {
      throw new BadRequestException(`${user.email} is suspended. Reinstate them before sending a new invitation.`);
    }
    if (onlyIfInvited && user.status !== 'invited') {
      throw new BadRequestException(
        `${user.email} has already set a password. A new invitation cannot replace it.`,
      );
    }

    const repo = m.getRepository(PlatformInvitation);
    await repo.update(
      { platformUserId: user.id, consumedAt: IsNull() },
      { consumedAt: now },
    );

    const token = this.passwords.newToken();
    const expiresAt = new Date(now.getTime() + INVITATION_DAYS * 86_400_000);
    await repo.save(repo.create({
      platformUserId: user.id,
      tokenHash: this.passwords.fingerprint(token),
      expiresAt, consumedAt: null, createdBy: by,
    }));
    return { email: user.email, token, expiresAt };
  }

  /**
   * A reset token for a staff member who forgot their password (dashboard testing,
   * issue 10). Staff had no way back in at all: change-password needs the current one.
   *
   * It is a `platform_invitation` with the reset's short life rather than a new kind of
   * row: accepting one already sets the password, activates the account and ends every
   * session, which is exactly a reset. Outstanding tokens are retired first, and a
   * suspended person gets nothing — same as `CredentialService.requestReset`, and like
   * it this says nothing to the caller about whether the address exists.
   */
  async requestReset(email: string, ctx: RequestContext = {}, now = new Date()): Promise<{ token?: string }> {
    const normalised = email.trim().toLowerCase();
    return runTenantSpanning(this.ds, 'platform password reset request', async (m) => {
      const user = await m.getRepository(PlatformUser).findOne({
        where: { email: normalised }, lock: { mode: 'pessimistic_write' },
      });
      if (!user || user.status === 'suspended') return {};

      const repo = m.getRepository(PlatformInvitation);
      await repo.update({ platformUserId: user.id, consumedAt: IsNull() }, { consumedAt: now });
      const token = this.passwords.newToken();
      await repo.save(repo.create({
        platformUserId: user.id,
        tokenHash: this.passwords.fingerprint(token),
        expiresAt: new Date(now.getTime() + RESET_HOURS * 3_600_000),
        consumedAt: null, createdBy: null,
      }));
      await this.record(m, 'password.reset-requested', { userId: user.id, ctx });
      return { token };
    });
  }

  /**
   * Set a password with an invitation token, and sign in — the same shape as
   * `CredentialService.acceptInvitation`, including the one message for missing,
   * consumed and expired, and revoking every session afterwards (there should be
   * none yet, but the pattern costs nothing to keep and this is the moment somebody
   * proves they hold the invitation).
   */
  async acceptInvitation(
    token: string, password: string, ctx: RequestContext = {}, now = new Date(),
  ): Promise<SignInResult> {
    const hash = this.passwords.fingerprint(token);

    return runTenantSpanning(this.ds, 'platform invitation acceptance', async (m) => {
      const invitation = await m.getRepository(PlatformInvitation).findOne({ where: { tokenHash: hash } });
      if (!invitation || invitation.consumedAt || invitation.expiresAt <= now) {
        throw new UnauthorizedException('That link is no longer valid. Ask for a new one.');
      }

      const repo = m.getRepository(PlatformUser);
      const user = await repo.findOne({ where: { id: invitation.platformUserId } });
      if (!user) throw new UnauthorizedException('That link is no longer valid. Ask for a new one.');
      if (user.status === 'suspended') {
        throw new UnauthorizedException('This account has been suspended.');
      }

      user.passwordHash = this.passwords.hash(password, user.email);
      user.status = 'active';
      user.activatedAt = user.activatedAt ?? now;
      user.failedAttempts = 0;
      user.lockedUntil = null;
      await repo.save(user);

      invitation.consumedAt = now;
      await m.getRepository(PlatformInvitation).save(invitation);

      await m.getRepository(PlatformSession).update(
        { platformUserId: user.id, revokedAt: IsNull() },
        { revokedAt: now, revokedReason: 'password changed' },
      );
      await this.record(m, 'password.set', { userId: user.id, ctx, detail: 'invite' });

      return this.startSession(m, user, ctx, now);
    });
  }

  /**
   * Change your own password, proving you know the current one — PlatformUser's
   * counterpart to `CredentialService.changeOwnPassword`. Every session dies
   * afterward, same reasoning as there.
   */
  /** The caller's own name and address, for the screens that show who is signed in. */
  async ownIdentity(platformUserId: string): Promise<{ email: string; fullName: string } | null> {
    return runTenantSpanning(this.ds, 'platform own identity', async (m) => {
      const user = await m.getRepository(PlatformUser).findOne({ where: { id: platformUserId } });
      return user ? { email: user.email, fullName: user.fullName } : null;
    });
  }

  async changeOwnPassword(
    platformUserId: string, currentPassword: string, newPassword: string, ctx: RequestContext = {}, now = new Date(),
  ): Promise<void> {
    await runTenantSpanning(this.ds, 'platform password change', async (m) => {
      const repo = m.getRepository(PlatformUser);
      const user = await repo.findOne({ where: { id: platformUserId } });
      if (!user) throw new UnauthorizedException('Account not found.');
      if (!(await this.passwords.check(currentPassword, user.passwordHash))) {
        throw new BadRequestException('Current password is incorrect.');
      }

      user.passwordHash = this.passwords.hash(newPassword, user.email);
      await repo.save(user);
      await m.getRepository(PlatformSession).update(
        { platformUserId: user.id, revokedAt: IsNull() },
        { revokedAt: now, revokedReason: 'password changed' },
      );
      await this.record(m, 'password.set', { userId: user.id, ctx, detail: 'self-service change' });
    });
  }

  /**
   * Creates the very first platform user, or any subsequent one. There is no HTTP
   * route for this today — see scripts/create-platform-user.ts, run from the
   * server's own shell, the same trust boundary `token:platform` always relied on.
   */
  async create(input: { email: string; fullName: string; role: PlatformRole; password: string }): Promise<PlatformUser> {
    const email = input.email.trim().toLowerCase();
    if (!PLATFORM_ROLES.includes(input.role)) {
      throw new Error(`"${input.role}" is not a platform role: ${PLATFORM_ROLES.join(', ')}`);
    }
    const passwordHash = this.passwords.hash(input.password, email);
    const repo = this.ds.getRepository(PlatformUser);
    const existing = await repo.findOne({ where: { email } });
    if (existing) throw new Error(`${email} already has a platform credential.`);
    return repo.save(repo.create({ email, fullName: input.fullName, role: input.role, passwordHash }));
  }

  // ----------------------------------------------------------------------- shared

  private async startSession(
    m: EntityManager, user: PlatformUser, ctx: RequestContext, now: Date, family?: string,
  ): Promise<SignInResult> {
    const refreshToken = this.passwords.newToken();
    const session = await m.getRepository(PlatformSession).save(m.getRepository(PlatformSession).create({
      platformUserId: user.id,
      tokenHash: this.passwords.fingerprint(refreshToken),
      family: family ?? randomUUID(),
      expiresAt: new Date(now.getTime() + REFRESH_TOKEN_DAYS * 86_400_000),
      userAgent: ctx.userAgent ?? null,
    }));

    const claim = this.config.get<string>('AUTH_TENANT_CLAIM') || 'client_id';
    const issuer = this.config.get<string>('AUTH_JWT_ISSUER') || undefined;
    // No `sub`-as-DB-id assumption anywhere downstream: the guard only ever reads
    // `roles` off a platform token (see this file's class comment), so `sub` here is
    // free to be the real platform_user.id, same as a tenant user's access token.
    //
    // `sid` is what makes this token revocable: the guard looks it up on every
    // request (auth.guard.ts) and refuses one whose session has since been revoked
    // or whose account has since been suspended. A CLI-minted bootstrap token carries
    // no `sid` and is unaffected — see this file's class comment.
    const accessToken = await this.jwt.signAsync(
      { sub: user.id, [claim]: 'things-alive', roles: [user.role], sid: session.id },
      { secret: this.config.get<string>('AUTH_JWT_SECRET'), expiresIn: ACCESS_TOKEN_SECONDS, ...(issuer ? { issuer } : {}) },
    );

    return {
      accessToken,
      refreshToken,
      expiresInSeconds: ACCESS_TOKEN_SECONDS,
      user: { id: user.id, email: user.email, fullName: user.fullName, tenantId: 'things-alive', roleSlug: user.role },
    };
  }

  private async record(
    m: EntityManager,
    type: SecurityEventType,
    opts: { userId?: string; emailAttempted?: string; ctx: RequestContext; detail?: string },
  ): Promise<void> {
    await m.getRepository(UserSecurityEvent).save(m.getRepository(UserSecurityEvent).create({
      tenantId: null,
      userId: opts.userId ?? null,
      emailAttempted: opts.emailAttempted ?? null,
      type,
      detail: opts.detail ?? null,
      ipAddress: opts.ctx.ipAddress ?? null,
      userAgent: opts.ctx.userAgent ?? null,
    }));
  }
}
