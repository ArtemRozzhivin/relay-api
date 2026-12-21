import { describe, expect, it } from 'vitest';
import type { Prisma } from '../../generated/prisma/client.js';
import { TooManyUnfinishedJobsError } from '../../common/errors/app-error.js';
import {
  UNFINISHED_CAPS,
  assertUnderCap,
  withinRoom,
} from './unfinished-caps.js';

const jobs = (...types: string[]) =>
  types.map((type, index) => ({ id: `job-${index}`, type }));

describe('withinRoom', () => {
  it('keeps a capped type only as far as its room goes, in order', () => {
    const room = new Map([['import.csv', 2]]);

    expect(
      withinRoom(
        jobs('import.csv', 'import.csv', 'import.csv', 'import.csv'),
        room,
      ).map(({ id }) => id),
    ).toEqual(['job-0', 'job-1']);
  });

  it('keeps every job of a type without a cap', () => {
    const room = new Map([['import.csv', 0]]);

    expect(
      withinRoom(jobs('MOCK', 'import.csv', 'CHARGE'), room).map(
        ({ type }) => type,
      ),
    ).toEqual(['MOCK', 'CHARGE']);
  });

  it('counts each type against its own room', () => {
    const room = new Map([
      ['import.csv', 1],
      ['image.process', 2],
    ]);

    expect(
      withinRoom(
        jobs(
          'import.csv',
          'image.process',
          'import.csv',
          'image.process',
          'image.process',
        ),
        room,
      ).map(({ id }) => id),
    ).toEqual(['job-0', 'job-1', 'job-3']);
  });

  it('keeps nothing of a type already past its cap', () => {
    expect(
      withinRoom(jobs('import.csv'), new Map([['import.csv', -1]])),
    ).toEqual([]);
  });

  it('leaves the room it was given as it was', () => {
    const room = new Map([['import.csv', 1]]);

    withinRoom(jobs('import.csv', 'import.csv'), room);

    expect(room.get('import.csv')).toBe(1);
  });
});

describe('assertUnderCap', () => {
  // A transaction in which the account has this many unfinished jobs of the
  // type, the one just written included.
  const holding = (unfinished: number) =>
    ({
      job: { count: () => Promise.resolve(unfinished) },
    }) as unknown as Prisma.TransactionClient;

  it.each([...UNFINISHED_CAPS])(
    'refuses %s past its cap, named in words',
    async (type, { max, name }) => {
      await expect(
        assertUnderCap(holding(max), 'user', type),
      ).resolves.toBeUndefined();

      const refusal = await assertUnderCap(
        holding(max + 1),
        'user',
        type,
      ).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(TooManyUnfinishedJobsError);
      expect((refusal as Error).message).toBe(
        `At most ${max} ${name} jobs can be unfinished at once; try again when one of them finishes`,
      );

      // The dashboard shows the message as it is (#35).
      for (const id of UNFINISHED_CAPS.keys()) {
        expect((refusal as Error).message).not.toContain(id);
      }
    },
  );

  it('lets any number of a type without a cap through', async () => {
    await expect(
      assertUnderCap(holding(1_000), 'user', 'MOCK'),
    ).resolves.toBeUndefined();
  });
});
