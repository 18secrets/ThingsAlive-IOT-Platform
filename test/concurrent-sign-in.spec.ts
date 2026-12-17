import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { DataSource } from 'typeorm';
import { RequestScope } from '../src/auth/types/request-scope';
import { CredentialService } from '../src/identity/services/credential.service';
import { PasswordService } from '../src/identity/services/password.service';
import { PlatformCredentialService } from '../src/identity/services/platform-credential.service';
import { RoleService } from '../src/identity/services/role.service';
import { UserService } from '../src/identity/services/user.service';
import { createAppDataSource, createTestDataSource, describeDb } from './db';

/**
 * The password check no longer holds the process, and wrong passwords fired together are
 * each counted.
 *
 * On 17 Dec 2026 a slow login was traced in part to bcryptjs's sync compare: a quarter of a
 * second or more of the event loop per attempt, during which the API answered nobody.
 * Making it async opened a quarter-second window between reading a user's failure count
 * and writing it back, so the sign-in now locks the row; the parallel attempts below are
 * what would get past the lockout if it did not.
 */
describe('password check', () => {
  it('lets other work run while it compares', async () => {
    const passwords = new PasswordService();
    const hash = passwords.hash('Correct-Horse-1');
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    try {
      expect(await passwords.check('Correct-Horse-1', hash)).toBe(true);
      expect(await passwords.check('wrong', hash)).toBe(false);
    } finally {
      clearInterval(timer);
    }
    // With the sync compare the interval cannot fire at all until both comparisons end,
    // so any tick at all is the proof; how many depends on the machine.
    expect(ticks).toBeGreaterThan(0);
  });

  it('refuses every password for an account that has none, as verify does', async () => {
    await expect(new PasswordService().check('anything', null)).resolves.toBe(false);
  });
});

describeDb('sign-in: wrong passwords fired together', () => {
  let ds: DataSource;
  let owner: DataSource;
  let clients: CredentialService;
  let staff: PlatformCredentialService;
  let users: UserService;
  let roles: RoleService;

  const NOW = new Date('2026-12-17T09:00:00.000Z');
  const PASSWORD = 'Correct-Horse-1';
  const ATTEMPTS = 4;
  const boss: RequestScope = { tenantId: 'acme', userId: 'u-boss', roles: ['ceo-manager'], isPlatformRole: false };

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    ds = await createAppDataSource();
    const config = {
      get: (key: string) => ({
        AUTH_JWT_SECRET: 'test-secret-for-signing',
        AUTH_TENANT_CLAIM: 'client_id',
      } as Record<string, string>)[key],
    } as unknown as ConfigService;
    clients = new CredentialService(ds, new PasswordService(), new JwtService({}), config);
    staff = new PlatformCredentialService(ds, new PasswordService(), new JwtService({}), config);
    users = new UserService(ds);
    roles = new RoleService(ds);
  }, 30_000);

  afterAll(async () => { await ds?.destroy(); await owner?.destroy(); });

  beforeEach(async () => {
    for (const t of ['user_security_event', 'user_session', 'user_invitation', 'user_equipment_access',
      'user_plant_access', 'app_user', 'tenant_role', 'platform_session', 'platform_user']) {
      await owner.query(`DELETE FROM "${t}"`);
    }
  });

  const failures = async (table: 'app_user' | 'platform_user', email: string): Promise<number> =>
    (await owner.query(`SELECT failed_attempts FROM "${table}" WHERE email = $1`, [email]))[0].failed_attempts;

  it('counts each one against a client account', async () => {
    await roles.provisionDefaults('acme', 'u-master', NOW);
    const { id } = await users.invite(boss, { email: 'dana@acme.test', fullName: 'Dana', roleSlug: 'operator' }, NOW);
    const { token } = await clients.issueInvitation(boss, id, 'invite', NOW);
    await clients.acceptInvitation(token, PASSWORD, {}, NOW);

    const results = await Promise.allSettled(
      Array.from({ length: ATTEMPTS }, () => clients.signIn('dana@acme.test', 'Not-The-Password-1', {}, NOW)),
    );
    expect(results.every((r) => r.status === 'rejected' && r.reason instanceof UnauthorizedException)).toBe(true);
    expect(await failures('app_user', 'dana@acme.test')).toBe(ATTEMPTS);
  });

  it('counts each one against a staff account', async () => {
    await staff.create({ email: 'ops@things-alive.io', fullName: 'Ops', role: 'master-admin', password: PASSWORD });

    const results = await Promise.allSettled(
      Array.from({ length: ATTEMPTS }, () => staff.signIn('ops@things-alive.io', 'Not-The-Password-1', {}, NOW)),
    );
    expect(results.every((r) => r.status === 'rejected' && r.reason instanceof UnauthorizedException)).toBe(true);
    expect(await failures('platform_user', 'ops@things-alive.io')).toBe(ATTEMPTS);
  });

  it('still signs in with the right password', async () => {
    await staff.create({ email: 'ops@things-alive.io', fullName: 'Ops', role: 'master-admin', password: PASSWORD });
    await expect(staff.signIn('ops@things-alive.io', PASSWORD, {}, NOW)).resolves.toHaveProperty('accessToken');
  });
});
