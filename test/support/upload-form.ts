import type { Server } from 'node:http';
import request from 'supertest';
import type { UploadSlip } from '../../src/storage/storage.service.js';

/**
 * Sends a file the way a browser does with a presigned POST: every signed
 * field, then the file, last — S3 ignores anything after it. `override`
 * replaces signed fields, for the cases that prove S3 refuses a changed one.
 */
export const postUploadForm = (
  slip: Pick<UploadSlip, 'url' | 'fields'>,
  body: string,
  override: Record<string, string> = {},
) => {
  const form = new FormData();

  for (const [name, value] of Object.entries({
    ...slip.fields,
    ...override,
  })) {
    form.append(name, value);
  }

  form.append('file', new Blob([body], { type: 'text/csv' }));

  return fetch(slip.url, { method: 'POST', body: form });
};

/**
 * Uploads a file through the API the way a client does — a slip, then the
 * file straight to S3 — and returns the key a job or a pipeline then names.
 * The header alone unless `csv` says otherwise: enough for a route that only
 * checks the file is there.
 *
 * @throws when the API gives no slip, or S3 refuses the file.
 */
export const uploadCsv = async (
  server: Server,
  token: string,
  csv = 'sku,name,price,currency\n',
) => {
  const { body } = await request(server)
    .post('/uploads')
    .set('Authorization', `Bearer ${token}`)
    .expect(200);
  const sent = await postUploadForm(body.data, csv);

  if (sent.status !== 204) {
    throw new Error(
      `S3 refused the upload: ${sent.status} ${await sent.text()}`,
    );
  }

  return body.data.key as string;
};
