import { describe, expect, it, vi } from 'vitest';
import { isOwnUpload, mintUploadKey } from './object-keys.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

const storageHolding = (...keys: string[]) => ({
  exists: vi.fn(async (key: string) => keys.includes(key)),
});

describe('isOwnUpload', () => {
  it("accepts the account's own upload that is still in the bucket", async () => {
    const key = mintUploadKey(OWNER);

    expect(await isOwnUpload(storageHolding(key), OWNER, key)).toBe(true);
  });

  it("refuses the account's own key once the file is gone", async () => {
    const key = mintUploadKey(OWNER);

    expect(await isOwnUpload(storageHolding(), OWNER, key)).toBe(false);
  });

  // The prefix alone decides it: no request to S3 for a file the caller may
  // not read, however real it is.
  it("refuses another account's upload without asking the bucket", async () => {
    const key = mintUploadKey(OTHER);
    const storage = storageHolding(key);

    expect(await isOwnUpload(storage, OWNER, key)).toBe(false);
    expect(storage.exists).not.toHaveBeenCalled();
  });
});
