import { z } from 'zod';

/**
 * An account's email, lower-cased as it comes in. `Bob@x.com` and `bob@x.com`
 * are one mailbox to every provider that matters, so they are one account:
 * registering the second is a 409, and a login or an operator's filter finds
 * the account however it is typed. The database refuses a row that is not
 * lower-cased, so nothing can store one past this.
 */
export const accountEmail = () => z.email().toLowerCase();
