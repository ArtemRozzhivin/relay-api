import { Readable } from 'node:stream';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { describe, expect, it } from 'vitest';
import { TerminalJobError } from '../../../common/errors/app-error.js';
import {
  readRows,
  unescapeFormula,
  type ParsedRecord,
} from './import-csv.parse.js';

const HEADER = 'sku,name,price,currency\n';

// The file as chunks, and how many of its bytes the parser asked for: a guard
// that stops a record late has already held it whole.
const read = async (chunks: Iterable<string>) => {
  let served = 0;
  const records: ParsedRecord[] = [];
  const body = Readable.from(
    (function* () {
      for (const chunk of chunks) {
        served += chunk.length;
        yield Buffer.from(chunk);
      }
    })(),
  );

  const finished = readRows(body, async (rows) => {
    for await (const row of rows) {
      records.push(row);
    }
  }).then(
    () => undefined,
    (error: unknown) => error,
  );

  return { error: await finished, records, served: () => served };
};

const repeat = function* (times: number, chunk: string) {
  yield HEADER;

  for (let i = 0; i < times; i += 1) {
    yield chunk;
  }
};

describe('reading an import file', () => {
  it('keys each row by its column, skipping unknown ones and absent cells', async () => {
    const { records } = await read([
      'SKU,Name,Price,Currency,Weight\nA-1,Mug,8.99,EUR,3kg\nB-2,Bowl\n',
    ]);

    expect(records).toEqual([
      {
        record: { sku: 'A-1', name: 'Mug', price: '8.99', currency: 'EUR' },
        info: expect.objectContaining({ lines: 2 }),
      },
      {
        record: { sku: 'B-2', name: 'Bowl' },
        info: expect.objectContaining({ lines: 3 }),
      },
    ]);
  });

  // Older spreadsheet exports end lines with \r alone.
  it('reads a file whose lines end in a carriage return', async () => {
    const { records } = await read([
      'sku,name,price,currency\rA-1,"Mug\rlarge",8.99,EUR\rB-2,Bowl,1,EUR\r',
    ]);

    expect(records.map(({ record }) => record.name)).toEqual([
      'Mug\rlarge',
      'Bowl',
    ]);
  });

  it('stops a row of bare commas after its first fields, not at its end', async () => {
    const { error, served } = await read(repeat(64, ','.repeat(32 * 1024)));

    expect(error).toBeInstanceOf(TerminalJobError);
    expect((error as Error).message).toBe(
      'The file is not valid CSV near line 2: a row has more than 1000 fields',
    );
    expect(served()).toBeLessThan(256 * 1024);
  });

  // Each physical line stays short, but the quoted line breaks keep it all
  // one row: a cap per line would let this through.
  it('stops the same row when quoted line breaks split it into short lines', async () => {
    const { error, served } = await read(
      repeat(60, `${','.repeat(60 * 1024)}"\n"`),
    );

    expect((error as Error).message).toMatch(/more than 1000 fields/);
    expect(served()).toBeLessThan(256 * 1024);
  });

  it('refuses a header of more than a thousand columns', async () => {
    const { error } = await read([`${'a,'.repeat(1500)}b\n1,2\n`]);

    expect((error as Error).message).toMatch(/line 1: a row has more than/);
  });

  // A cancelled import, or a write that failed, must not leave the download
  // open behind it.
  it('destroys the file when its reader stops early', async () => {
    const file = Readable.from(
      (function* () {
        for (const chunk of repeat(10_000, 'MUG-1,Mug,4.50,EUR\n')) {
          yield Buffer.from(chunk);
        }
      })(),
    );
    const seen: string[] = [];

    await expect(
      readRows(file, async (rows) => {
        for await (const { record } of rows) {
          seen.push(record.sku!);

          if (seen.length === 2) {
            throw new Error('stopped');
          }
        }
      }),
    ).rejects.toThrow('stopped');
    expect(seen).toEqual(['MUG-1', 'MUG-1']);
    expect(file.destroyed).toBe(true);
  });
});

describe('unescapeFormula', () => {
  // Every first character a cell can have, through the export's escaping
  // and back. Should csv-stringify start escaping another one, this fails.
  // Not a lone surrogate half, which is no text: a file cannot carry one,
  // nor Postgres store it.
  it('undoes exactly what the export escapes, for every first character', () => {
    const values = Array.from({ length: 0x10000 }, (_, code) => code)
      .filter((code) => code < 0xd800 || code > 0xdfff)
      .map((code) => `${String.fromCharCode(code)}x`);
    const written = (
      parse(
        stringify(
          values.map((value) => [value]),
          // Every field quoted, so a bare \r reads back as itself.
          { escape_formulas: true, quoted: true },
        ),
      ) as string[][]
    ).map(([field]) => field!);

    expect(written.filter((field) => field.startsWith("'"))).toHaveLength(11);
    expect(written.map(unescapeFormula)).toEqual(values);
  });

  it("keeps a ' before anything else, which is the seller's own", () => {
    expect(unescapeFormula("'tis the season")).toBe("'tis the season");
    expect(unescapeFormula("''=1")).toBe("''=1");
    expect(unescapeFormula("Rock 'n' roll")).toBe("Rock 'n' roll");
  });

  it('is applied to every field the import reads', async () => {
    const { records } = await read([
      HEADER,
      `'=A1,'-Mug,'+1.00,'@EUR\n`,
      `'B-2,Plate,2.00,EUR\n`,
    ]);

    expect(records.map(({ record }) => record)).toEqual([
      { sku: '=A1', name: '-Mug', price: '+1.00', currency: '@EUR' },
      { sku: "'B-2", name: 'Plate', price: '2.00', currency: 'EUR' },
    ]);
  });
});
