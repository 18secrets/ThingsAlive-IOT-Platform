import { BadRequestException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { DataSource, EntityManager, IsNull, LessThan, MoreThan, Not } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { RequestScope } from '../../auth/types/request-scope';
import { runTenantSpanning, withTenantId } from '../../scope/tenant-session';
import { Tenant } from '../../tenancy/entities/tenant.entity';
import { AppUser } from '../entities/app-user.entity';
import { InvitationPurpose, UserInvitation } from '../entities/user-invitation.entity';
import { UserSecurityEvent, SecurityEventType } from '../entities/user-security-event.entity';
import { UserSession } from '../entities/user-session.entity';
import { TenantRole } from '../entities/tenant-role.entity';
import { PasswordService } from './password.service';
import { rotatedWithinGrace } from '../refresh-grace';

export interface SignInResult {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
  user: { id: string; email: string; fullName: string; tenantId: string; roleSlug: string };
}

/**
 * A refusal carried out of a transaction rather than thrown inside one.
 *
 * Throwing inside `runTenantSpanning` rolls the transaction back, which takes the
 * evidence with it: the failed-login record, the incremented attempt counter, the
 * revocation of a stolen token family. Every one of those is written precisely
 * *because* the request is about to be refused, so they cannot live in a transaction
 * that the refusal aborts. The outcome is returned, committed, and thrown afterwards.
 */
type Refusal = { kind: 'refused'; message: string };
type Allowed<T> = { kind: 'allowed'; value: T };
type Outcome<T> = Allowed<T> | Refusal;

// Tagged with a string rather than a boolean on purpose. This project compiles with
// `strictNullChecks` off, and under that setting TypeScript does not narrow a union
// discriminated by `true`/`false` — the refusal branch type-checks as though it could
// still be the success branch. A string tag narrows correctly either way. Turning the
// flag on is worth doing (P1-91) and is not this slice's job.
const refuse = (message: string): Refusal => ({ kind: 'refused', message });
const allow = <T>(value: T): Allowed<T> => ({ kind: 'allowed', value });

export interface RequestContext {
  ipAddress?: string | null;
  userAgent?: string | null;
}

/** An hour. It names its sign-in (`sid`), so signing out refuses it on the next request
 * (D-003); the hour still bounds a token issued before that claim existed. */
export const ACCESS_TOKEN_SECONDS = 3600;
const REFRESH_TOKEN_DAYS = 30;
const INVITATION_DAYS = 14;
export const RESET_HOURS = 2;

/** Five, then fifteen minutes. Enough to stop online guessing, not enough to be a weapon. */
const MAX_FAILURES = 5;
const LOCKOUT_MINUTES = 15;

/**
 * Signing in (task P1-88).
 *
 * Two tokens rather than one, and that is the whole point of the design. The existing
 * platform issues a single token that lasts a year and carries the user record inside
 * it; anything stolen from a browser is good for twelve months and nothing can be
 * done about it. Here the access token lasts an hour and the refresh token is a row
 * that can be revoked.
 *
 * Refresh tokens rotate on every use. Presenting a retired one means somebody has a
 * copy — the legitimate holder would have the replacement — so the entire family
 * descending from that sign-in is revoked at once. It is the only moment a stolen
 * token is ever detectable, and it costs one column.
 */
@Injectable()
export class CredentialService {
  private readonly logger = new Logger(CredentialService.name);

  constructor(
    private readonly ds: DataSource,
    private readonly passwords: PasswordService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  // ------------------------------------------------------------------- invitations

  /**
   * Mint a token for somebody to set their password with.
   *
   * The plaintext is returned once and never stored. Whoever calls this is
   * responsible for putting it in front of the right person; the platform keeps only
   * enough to recognise it coming back.
   */
  async issueInvitation(
    scope: RequestScope, userId: string, purpose: InvitationPurpose = 'invite', now = new Date(),
  ): Promise<{ token: string; expiresAt: Date }> {
    return withTenantId(this.ds, scope.tenantId, async (m) => {
      const user = await m.getRepository(AppUser).findOne({
        where: { tenantId: scope.tenantId, id: userId },
      });
      if (!user) throw new BadRequestException('No such person in this account.');

      return this.mint(m, user, purpose, scope.userId, now);
    });
  }

  /**
   * A fresh invitation for somebody in this account who lost theirs before using it
   * (dashboard testing, issue 4) — the same rule as `ProvisioningService.resendInvitation`
   * for an account's first administrator, extended to everyone else.
   *
   * Only while they are still `invited`. Once a password is set the way back in is
   * "forgot password", which only the person themselves can start; a suspended person
   * is reinstated first, so letting them back in is one decision rather than a side
   * effect of resending a link.
   */
  async reissueInvitation(
    scope: RequestScope, userId: string, now = new Date(),
  ): Promise<{ email: string; token: string; expiresAt: Date }> {
    return withTenantId(this.ds, scope.tenantId, async (m) => {
      // Locked so two re-sends for one person queue: otherwise both retire nothing,
      // both insert, and two links stay live.
      const user = await m.getRepository(AppUser).findOne({
        where: { tenantId: scope.tenantId, id: userId }, lock: { mode: 'pessimistic_write' },
      });
      if (!user) throw new BadRequestException('No such person in this account.');
      if (user.status === 'suspended') {
        throw new BadRequestException(`${user.email} is suspended. Reinstate them before sending a new invitation.`);
      }
      if (user.status !== 'invited') {
        throw new BadRequestException(
          `${user.email} has already set a password. They need "forgot password" instead.`,
        );
      }
      const { token, expiresAt } = await this.mint(m, user, 'invite', scope.userId, now);
      return { email: user.email, token, expiresAt };
    });
  }

  private async mint(
    m: EntityManager, user: AppUser, purpose: InvitationPurpose, by: string | null, now: Date,
  ): Promise<{ token: string; expiresAt: Date }> {
    const repo = m.getRepository(UserInvitation);

    // Outstanding tokens for the same purpose are retired first. Two live invitations
    // means the older email still works, which is exactly what somebody re-sending an
    // invitation because the first went astray is trying to prevent.
    await repo.update(
      { tenantId: user.tenantId, userId: user.id, purpose, consumedAt: IsNull() },
      { consumedAt: now },
    );

    const token = this.passwords.newToken();
    const expiresAt = new Date(now.getTime() + (purpose === 'invite'
      ? INVITATION_DAYS * 86_400_000
      : RESET_HOURS * 3_600_000));

    await repo.save(repo.create({
      tenantId: user.tenantId, userId: user.id,
      tokenHash: this.passwords.fingerprint(token),
      purpose, expiresAt, consumedAt: null, createdBy: by,
    }));
    return { token, expiresAt };
  }

  /**
   * Set a password with a token, and sign in.
   *
   * The token is consumed in the same transaction as the password is written, so a
   * failure part-way leaves it usable rather than leaving somebody locked out of an
   * account they just set a password on.
   */
  async acceptInvitation(
    token: string, password: string, ctx: RequestContext = {}, now = new Date(),
  ): Promise<SignInResult> {
    const hash = this.passwords.fingerprint(token);

    return runTenantSpanning(this.ds, 'invitation acceptance', async (m) => {
      const invitation = await m.getRepository(UserInvitation).findOne({ where: { tokenHash: hash } });
      // One message for missing, consumed and expired. Which of the three it is tells
      // whoever is guessing something, and tells the rightful holder nothing they can
      // act on beyond "ask for another".
      if (!invitation || invitation.consumedAt || invitation.expiresAt <= now) {
        throw new UnauthorizedException('That link is no longer valid. Ask for a new one.');
      }

      const repo = m.getRepository(AppUser);
      const user = await repo.findOne({ where: { id: invitation.userId } });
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
      await m.getRepository(UserInvitation).save(invitation);

      // Every existing session dies. Setting a password is what somebody does when
      // they believe one is compromised, and leaving old sessions alive would make
      // the act useless in exactly that case.
      await this.revokeAll(m, user, 'password changed', now);
      await this.record(m, 'password.set', { user, ctx, detail: invitation.purpose });

      return this.startSession(m, user, ctx, now);
    });
  }

  // ------------------------------------------------------------------------- login

  async signIn(
    email: string, password: string, ctx: RequestContext = {}, now = new Date(),
  ): Promise<SignInResult> {
    const normalised = email.trim().toLowerCase();

    const outcome = await runTenantSpanning<Outcome<SignInResult>>(this.ds, 'sign-in', async (m) => {
      const repo = m.getRepository(AppUser);
      // Locked, because the count below is read, changed and written back. Two wrong
      // passwords at once would otherwise both read the same count and both write it plus
      // one: an attacker firing in parallel gets guesses the lockout never counts. The
      // async password check made that window a quarter of a second wide.
      const user = await repo.findOne({ where: { email: normalised }, lock: { mode: 'pessimistic_write' } });

      if (!user) {
        // Recorded with no tenant and no user: an address nobody has is precisely the
        // attempt worth counting, and it can be attributed to no account by definition.
        await this.record(m, 'login.failed', {
          ctx, email: normalised, detail: 'no such address',
        });
        return refuse('Email or password is incorrect.');
      }

      if (user.lockedUntil && user.lockedUntil > now) {
        const minutes = Math.max(1, Math.ceil((user.lockedUntil.getTime() - now.getTime()) / 60_000));
        await this.record(m, 'login.failed', { user, ctx, detail: 'locked' });
        // This does tell a stranger the address exists. The trade is deliberate: the
        // alternative is a locked-out employee who cannot tell a wrong password from a
        // lockout, which ends in a support call and a password reset — worse for
        // security than the small signal given up here. Reaching this state also costs
        // an attacker five failed attempts per address, which is itself the throttle.
        return refuse(
          `Too many failed attempts. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`,
        );
      }

      if (!(await this.passwords.check(password, user.passwordHash))) {
        user.failedAttempts = (user.failedAttempts ?? 0) + 1;
        if (user.failedAttempts >= MAX_FAILURES) {
          user.lockedUntil = new Date(now.getTime() + LOCKOUT_MINUTES * 60_000);
          user.failedAttempts = 0;
          await repo.save(user);
          await this.record(m, 'login.locked', { user, ctx });
        } else {
          await repo.save(user);
          await this.record(m, 'login.failed', { user, ctx, detail: 'wrong password' });
        }
        return refuse('Email or password is incorrect.');
      }

      // Checked after the password, for the same reason the user's own status is:
      // before it, this branch would answer "does anybody at this company use the
      // platform" to anybody who asked.
      const tenant = await m.getRepository(Tenant).findOne({ where: { tenantId: user.tenantId } });
      if (tenant && tenant.status === 'suspended') {
        await this.record(m, 'login.failed', { user, ctx, detail: 'tenant suspended' });
        return refuse('This organisation\'s account is suspended. Please contact Things Alive.');
      }

      // Checked after the password, on purpose. Before it, this branch would answer
      // "is there a suspended account at this address" to anybody who asked.
      if (user.status === 'suspended') {
        await this.record(m, 'login.failed', { user, ctx, detail: 'suspended' });
        return refuse('This account has been suspended. Your administrator can restore it.');
      }
      if (user.status === 'invited' || !user.passwordHash) {
        return refuse('This invitation has not been accepted yet.');
      }

      user.failedAttempts = 0;
      user.lockedUntil = null;
      await repo.save(user);
      await this.record(m, 'login.succeeded', { user, ctx });

      return allow(await this.startSession(m, user, ctx, now));
    });

    if (outcome.kind === 'refused') throw new UnauthorizedException(outcome.message);
    return outcome.value;
  }

  // ---------------------------------------------------------------------- sessions

  async refresh(
    refreshToken: string, ctx: RequestContext = {}, now = new Date(),
  ): Promise<SignInResult> {
    const hash = this.passwords.fingerprint(refreshToken);

    const outcome = await runTenantSpanning<Outcome<SignInResult>>(this.ds, 'session refresh', async (m) => {
      const sessions = m.getRepository(UserSession);
      // Locked, so two refreshes with one token queue instead of both reading it as
      // unrotated; the second then finds it rotated a moment ago, inside the grace.
      const session = await sessions.findOne({ where: { tokenHash: hash }, lock: { mode: 'pessimistic_write' } });
      if (!session) return refuse('Please sign in again.');

      const user = await m.getRepository(AppUser).findOne({ where: { id: session.userId } });
      if (!user) return refuse('Please sign in again.');
      // The same holder a moment later (MAJ-5): see REFRESH_REUSE_GRACE_MS.
      const graced = rotatedWithinGrace(session.rotatedAt, session.revokedAt, now) && session.expiresAt > now;

      // A token that has already been rotated or revoked is being presented by
      // somebody who should not have it — the rightful holder has the replacement. It
      // is the only moment a stolen refresh token is detectable, so the whole family
      // goes, which throws out both the thief and the victim. The victim signs in
      // again; the thief cannot.
      if (!graced && (session.rotatedAt || session.revokedAt || session.expiresAt <= now)) {
        if (session.rotatedAt || session.revokedAt) {
          await sessions.update(
            { family: session.family, revokedAt: IsNull() },
            { revokedAt: now, revokedReason: 'reuse detected' },
          );
          await this.record(m, 'session.reuse-detected', { user, ctx, detail: session.family });
        }
        // Suspending somebody revokes their sessions as it happens, so a reload after
        // it lands here, and the console can only say why if this does (TC_136). It
        // tells the token's holder nothing they could not see the hour before.
        if (user.status === 'suspended') {
          return refuse('This account has been suspended. Your administrator can restore it.');
        }
        return refuse('Please sign in again.');
      }

      // The same refusal sign-in gives, or a reload after the account was suspended
      // kept the person signed in (tester bugs TC_136, TC_137): sign-in checked the
      // organisation, refresh did not, so refresh issued tokens every other endpoint
      // then refused, and the console waited on its first call for good. The
      // sessions go too: a suspension is not undone by presenting an older token.
      const tenant = await m.getRepository(Tenant).findOne({ where: { tenantId: user.tenantId } });
      if (tenant && tenant.status === 'suspended') {
        await this.revokeAll(m, user, 'tenant suspended', now);
        return refuse('This organisation\'s account is suspended. Please contact Things Alive.');
      }

      if (user.status !== 'active') {
        await this.revokeAll(m, user, `status ${user.status}`, now);
        return refuse(user.status === 'suspended'
          ? 'This account has been suspended. Your administrator can restore it.'
          : 'This account can no longer sign in.');
      }

      // A graced token keeps the moment it was first rotated, so its minute does not
      // restart with every reuse.
      if (!graced) {
        session.rotatedAt = now;
        await sessions.save(session);
      }
      await this.record(m, 'session.refreshed', { user, ctx, ...(graced ? { detail: 'within reuse grace' } : {}) });

      return allow(await this.startSession(m, user, ctx, now, session.family));
    });

    if (outcome.kind === 'refused') throw new UnauthorizedException(outcome.message);
    return outcome.value;
  }

  /**
   * A second refresh token for the same sign-in, for a new browser tab (test report
   * MAJ-5). Sessions live per tab, and a tab cannot simply copy another's refresh
   * token: tokens rotate, so the second tab to refresh would present a retired one
   * and reuse detection would sign both out.
   *
   * The new row joins the caller's family rather than starting one, which is what
   * keeps this from turning an hour's access token into a month of access: it ends
   * when the sign-in it came from ends — sign-out in any tab, a suspension, or reuse
   * detected anywhere in the family — and expires no later than that sign-in's own
   * current row. The access token is verified here again because it carries the
   * family (`sid`) and the request scope does not.
   */
  async forkSession(
    scope: RequestScope, bearer: string, ctx: RequestContext = {}, now = new Date(),
  ): Promise<SignInResult> {
    if (scope.isPlatformRole) throw new BadRequestException('Staff sessions are not shared between tabs.');
    let sid: string | undefined;
    try {
      const payload = await this.jwt.verifyAsync<Record<string, unknown>>(bearer, {
        secret: this.config.get<string>('AUTH_JWT_SECRET'),
        issuer: this.config.get<string>('AUTH_JWT_ISSUER') || undefined,
      });
      sid = typeof payload.sid === 'string' ? payload.sid : undefined;
    } catch {
      sid = undefined;
    }
    if (!sid) throw new UnauthorizedException('Please sign in again.');

    const outcome = await runTenantSpanning<Outcome<SignInResult>>(this.ds, 'session fork', async (m) => {
      const current = await m.getRepository(UserSession).findOne({
        where: {
          tenantId: scope.tenantId, userId: scope.userId, family: sid,
          rotatedAt: IsNull(), revokedAt: IsNull(), expiresAt: MoreThan(now),
        },
        order: { expiresAt: 'DESC' },
      });
      if (!current) return refuse('Please sign in again.');
      const user = await m.getRepository(AppUser).findOne({ where: { id: scope.userId, tenantId: scope.tenantId } });
      if (!user || user.status !== 'active') return refuse('Please sign in again.');
      await this.record(m, 'session.forked', { user, ctx, detail: sid });
      return allow(await this.startSession(m, user, ctx, now, sid, current.expiresAt));
    });

    if (outcome.kind === 'refused') throw new UnauthorizedException(outcome.message);
    return outcome.value;
  }

  async signOut(refreshToken: string, now = new Date()): Promise<void> {
    const hash = this.passwords.fingerprint(refreshToken);
    await runTenantSpanning(this.ds, 'sign-out', async (m) => {
      const sessions = m.getRepository(UserSession);
      const session = await sessions.findOne({ where: { tokenHash: hash } });
      if (!session) return;
      // The family, not the row. Signing out on one device should not leave a
      // refresh chain alive that the same sign-in produced.
      await sessions.update(
        { family: session.family, revokedAt: IsNull() },
        { revokedAt: now, revokedReason: 'signed out' },
      );
      await this.record(m, 'session.signed-out', { userId: session.userId, tenantId: session.tenantId });
    });
  }

  /** Used when somebody is suspended: every way back in closes at once. */
  async revokeAllFor(tenantId: string, userId: string, reason: string, now = new Date()): Promise<void> {
    await runTenantSpanning(this.ds, `revoke sessions: ${reason}`, async (m) => {
      await m.getRepository(UserSession).update(
        { tenantId, userId, revokedAt: IsNull() },
        { revokedAt: now, revokedReason: reason },
      );
      await this.record(m, 'session.revoked', { tenantId, userId, detail: reason });
    });
  }

  // ---------------------------------------------------------------- self-service

  /**
   * Change your own password, proving you know the current one.
   *
   * Every session dies afterward, same as `acceptInvitation` — a password change is
   * exactly the moment somebody believes an old one may be compromised, and leaving
   * other sessions alive would make the change pointless in that case. The caller
   * (already signed in) is responsible for treating its own access token as dead too;
   * this only guarantees the *refresh* token can't renew it.
   */
  async changeOwnPassword(
    scope: RequestScope, currentPassword: string, newPassword: string, ctx: RequestContext = {}, now = new Date(),
  ): Promise<void> {
    await withTenantId(this.ds, scope.tenantId, async (m) => {
      const repo = m.getRepository(AppUser);
      const user = await repo.findOne({ where: { id: scope.userId } });
      if (!user) throw new UnauthorizedException('Account not found.');
      if (!(await this.passwords.check(currentPassword, user.passwordHash))) {
        throw new BadRequestException('Current password is incorrect.');
      }

      user.passwordHash = this.passwords.hash(newPassword, user.email);
      await repo.save(user);
      await this.revokeAll(m, user, 'password changed', now);
      await this.record(m, 'password.set', { user, ctx, detail: 'self-service change' });
    });
  }

  /** The caller's own name and address, for the screens that show who is signed in. */
  async ownIdentity(scope: RequestScope): Promise<{
    email: string; fullName: string; roleName: string | null; tenantName: string | null; tenantSince: Date | null;
    tenantTimeZone: string | null;
  } | null> {
    return withTenantId(this.ds, scope.tenantId, async (m) => {
      const user = await m.getRepository(AppUser).findOne({ where: { id: scope.userId } });
      if (!user) return null;
      // The role's own name, as Users and Diagnostics show it. Settings said "Client"
      // for the same person they called "CEO/Manager" (test report MIN-3).
      const role = await m.getRepository(TenantRole).findOne({ where: { tenantId: scope.tenantId, slug: user.roleSlug } });
      const tenant = await m.getRepository(Tenant).findOne({ where: { tenantId: scope.tenantId } });
      return {
        email: user.email, fullName: user.fullName, roleName: role?.name ?? null,
        tenantName: tenant?.name ?? null, tenantSince: tenant?.createdAt ?? null,
        tenantTimeZone: tenant?.timeZone ?? null,
      };
    });
  }

  // -------------------------------------------------------------------- resetting

  /**
   * Whether a client user signs in with this address. Tenant-spanning because sign-in
   * has no tenant yet; it reveals nothing to the caller, only to `AuthController`.
   */
  async hasAccount(email: string): Promise<boolean> {
    const normalised = email.trim().toLowerCase();
    return runTenantSpanning(this.ds, 'sign-in account lookup', (m) =>
      m.getRepository(AppUser).exists({ where: { email: normalised } }));
  }

  /**
   * Always the same answer.
   *
   * This is the one place where refusing to say whether an address exists costs
   * nothing: the person who owns it gets an email, and the person who does not learns
   * nothing. A different response for an unknown address would turn this into a way
   * to enumerate every customer's staff list.
   */
  async requestReset(email: string, ctx: RequestContext = {}, now = new Date()): Promise<{ token?: string }> {
    const normalised = email.trim().toLowerCase();

    return runTenantSpanning(this.ds, 'password reset request', async (m) => {
      const user = await m.getRepository(AppUser).findOne({ where: { email: normalised } });
      if (!user || user.status === 'suspended') {
        await this.record(m, 'password.reset-requested', {
          ctx, email: normalised, detail: 'no eligible account',
        });
        return {};
      }
      await this.record(m, 'password.reset-requested', { user, ctx });
      const { token } = await this.mint(m, user, 'reset', null, now);
      // Returned for the caller that sends the email. The route does not expose it.
      return { token };
    });
  }

  // ----------------------------------------------------------------------- shared

  private async startSession(
    m: EntityManager, user: AppUser, ctx: RequestContext, now: Date, family?: string, expiresAt?: Date,
  ): Promise<SignInResult> {
    const refreshToken = this.passwords.newToken();
    const sessions = m.getRepository(UserSession);
    const sid = family ?? randomUUID();
    await sessions.save(sessions.create({
      tenantId: user.tenantId,
      userId: user.id,
      tokenHash: this.passwords.fingerprint(refreshToken),
      family: sid,
      expiresAt: expiresAt ?? new Date(now.getTime() + REFRESH_TOKEN_DAYS * 86_400_000),
      rotatedAt: null, revokedAt: null, revokedReason: null,
      userAgent: ctx.userAgent ?? null,
    }));

    const claim = this.config.get<string>('AUTH_TENANT_CLAIM') || 'client_id';
    // Deliberately thin. The existing platform puts the whole user record in its
    // token, which is how a year-old token still describes somebody's job; everything
    // beyond identity is resolved per request from the account's own tables. `sid` is
    // the family, not this row: a refresh rotates the row but is the same sign-in, and
    // signing out revokes the family.
    const accessToken = await this.jwt.signAsync(
      { sub: user.id, [claim]: user.tenantId, sid },
      {
        secret: this.config.get<string>('AUTH_JWT_SECRET'),
        expiresIn: ACCESS_TOKEN_SECONDS,
        ...(this.config.get<string>('AUTH_JWT_ISSUER')
          ? { issuer: this.config.get<string>('AUTH_JWT_ISSUER') }
          : {}),
      },
    );

    return {
      accessToken,
      refreshToken,
      expiresInSeconds: ACCESS_TOKEN_SECONDS,
      user: {
        id: user.id, email: user.email, fullName: user.fullName,
        tenantId: user.tenantId, roleSlug: user.roleSlug,
      },
    };
  }

  private async revokeAll(m: EntityManager, user: AppUser, reason: string, now: Date): Promise<void> {
    await m.getRepository(UserSession).update(
      { tenantId: user.tenantId, userId: user.id, revokedAt: IsNull() },
      { revokedAt: now, revokedReason: reason },
    );
  }

  private async record(
    m: EntityManager,
    type: SecurityEventType,
    what: {
      user?: AppUser; userId?: string; tenantId?: string | null;
      email?: string; detail?: string | null; ctx?: RequestContext;
    },
  ): Promise<void> {
    const repo = m.getRepository(UserSecurityEvent);
    await repo.save(repo.create({
      tenantId: what.user?.tenantId ?? what.tenantId ?? null,
      userId: what.user?.id ?? what.userId ?? null,
      emailAttempted: what.email ?? null,
      type,
      detail: what.detail ?? null,
      ipAddress: what.ctx?.ipAddress ?? null,
      userAgent: what.ctx?.userAgent ?? null,
    }));
  }

  /** Housekeeping: consumed and expired rows are evidence for a while, then noise. */
  async prune(before: Date): Promise<{ invitations: number; sessions: number }> {
    return runTenantSpanning(this.ds, 'credential housekeeping', async (m) => {
      const invitations = await m.getRepository(UserInvitation).delete({
        expiresAt: LessThan(before), consumedAt: Not(IsNull()),
      });
      const sessions = await m.getRepository(UserSession).delete({ expiresAt: LessThan(before) });
      return { invitations: invitations.affected ?? 0, sessions: sessions.affected ?? 0 };
    });
  }
}
