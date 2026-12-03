// The box's accounts (TECH_SPEC §15.3), each with one read-and-write API key,
// written to results/accounts.json for k6. Seeded straight into the database:
// sign-up allows 5 an hour from one address, and a run should spend its
// requests on jobs. Runs in the app's image, against its build, so a key is
// minted and hashed exactly as the API checks it.
import { mkdir, writeFile } from 'node:fs/promises';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../dist/generated/prisma/client.js';
import { mintApiKey } from '../dist/api-keys/api-key-secret.js';

const ACCOUNTS = Number(process.env.ACCOUNTS ?? 100);
const DOMAIN = '@load.relay.test';

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

// Accounts with no history, so one run's jobs never count in another's.
await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });

const keys = [];

for (let n = 0; n < ACCOUNTS; n += 1) {
  const { key, prefix, hash } = mintApiKey();

  await prisma.user.create({
    data: {
      email: `load-${n}${DOMAIN}`,
      // Not a hash: nobody signs in, and no password can match it.
      passwordHash: 'none',
      apiKeys: {
        create: { name: 'load', prefix, hash, scopes: ['read', 'write'] },
      },
    },
  });
  keys.push(key);
}

const results = new URL('./results/', import.meta.url);

await mkdir(results, { recursive: true });
await writeFile(new URL('accounts.json', results), JSON.stringify(keys));
await prisma.$disconnect();

console.info(`seeded ${ACCOUNTS} accounts`);
