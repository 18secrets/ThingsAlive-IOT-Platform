import { archiveConfigFrom, S3ArchiveStorage } from '../src/telemetry/archive/archive-storage';

/**
 * Dev keeps its archives in the class-model bucket (Tapas, 8 Dec), under a folder of
 * their own. The archive log still records `tenants/<id>/telemetry/…`, which the
 * database requires; only where that tree sits in the bucket moves.
 */
describe('archive key prefix', () => {
  const base = {
    ARCHIVE_S3_ENDPOINT: 'https://s3.example.test', ARCHIVE_S3_BUCKET: 'b',
    ARCHIVE_S3_ACCESS_KEY_ID: 'id', ARCHIVE_S3_SECRET_ACCESS_KEY: 'secret',
  };
  const key = 'tenants/acme/telemetry/2026-09/griddb-part-1.parquet';

  it('puts every archive under the prefix, and leaves the recorded key as it was', () => {
    const storage = new S3ArchiveStorage(archiveConfigFrom({ ...base, ARCHIVE_S3_KEY_PREFIX: 'ta2-archive' })!);
    expect(storage.objectPath(key)).toBe(`ta2-archive/${key}`);
  });

  it('uses the bucket root when no prefix is set, as before', () => {
    const config = archiveConfigFrom(base)!;
    expect(config.keyPrefix).toBe('');
    expect(new S3ArchiveStorage(config).objectPath(key)).toBe(key);
  });

  it('accepts a nested prefix', () => {
    expect(archiveConfigFrom({ ...base, ARCHIVE_S3_KEY_PREFIX: 'ta2/archive' })!.keyPrefix).toBe('ta2/archive');
  });

  // A prefix that could climb out of its folder, or that a typo left half-formed, would put
  // archives somewhere nobody looks for them: refused at start, not cleaned up.
  it.each(['/ta2-archive', 'ta2-archive/', '../models', 'ta2//archive', 'ta2 archive', 'ta2/./x'])(
    'refuses the prefix %j', (prefix) => {
      expect(() => archiveConfigFrom({ ...base, ARCHIVE_S3_KEY_PREFIX: prefix })).toThrow(/ARCHIVE_S3_KEY_PREFIX/);
    },
  );
});
