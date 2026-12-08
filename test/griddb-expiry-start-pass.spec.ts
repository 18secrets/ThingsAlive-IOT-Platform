import { GriddbExpiryScheduler, START_PASS_DELAY_MS } from '../src/telemetry/griddb/griddb-expiry.scheduler';
import { GriddbExpiryService } from '../src/telemetry/griddb/griddb-expiry.service';

/**
 * The expiry pass must run soon after every start, not a full tick later: Dev redeploys
 * most days, and a clock that every deploy restarts never reaches a day (8 Dec).
 */
describe('GridDB expiry: a pass soon after start', () => {
  const env = { ...process.env };
  let runs: Date[];
  let scheduler: GriddbExpiryScheduler;

  beforeEach(() => {
    jest.useFakeTimers();
    runs = [];
    const expiry = { run: async (now: Date) => { runs.push(now); } } as unknown as GriddbExpiryService;
    scheduler = new GriddbExpiryScheduler(expiry);
  });

  afterEach(() => {
    scheduler.onModuleDestroy();
    jest.useRealTimers();
    process.env = { ...env };
  });

  it('runs once a few minutes after start, then on the daily tick', async () => {
    process.env.TELEMETRY_ARCHIVE_ENABLED = 'true';
    delete process.env.TELEMETRY_ARCHIVE_TICK_SECONDS;
    scheduler.onModuleInit();
    await jest.advanceTimersByTimeAsync(START_PASS_DELAY_MS - 1);
    expect(runs).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(runs).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(86_400_000 - START_PASS_DELAY_MS);
    expect(runs).toHaveLength(2);
  });

  it('a restart before the day is out still gets its pass', async () => {
    process.env.TELEMETRY_ARCHIVE_ENABLED = 'true';
    scheduler.onModuleInit();
    await jest.advanceTimersByTimeAsync(60_000);
    scheduler.onModuleDestroy();
    scheduler.onModuleInit();
    await jest.advanceTimersByTimeAsync(START_PASS_DELAY_MS);
    expect(runs).toHaveLength(1);
  });

  it('a stop before the start pass leaves nothing behind to run', async () => {
    process.env.TELEMETRY_ARCHIVE_ENABLED = 'true';
    scheduler.onModuleInit();
    scheduler.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(2 * 86_400_000);
    expect(runs).toHaveLength(0);
  });

  it('runs nothing, at start or later, while TELEMETRY_ARCHIVE_ENABLED is not true', async () => {
    delete process.env.TELEMETRY_ARCHIVE_ENABLED;
    scheduler.onModuleInit();
    await jest.advanceTimersByTimeAsync(2 * 86_400_000);
    expect(runs).toHaveLength(0);
  });
});
