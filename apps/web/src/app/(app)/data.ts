import { cache } from 'react';
import { companyName } from '@/server/companies';
import { getDb } from '@/server/db/client';

/** The viewer's company name, read once per request (the layout and the page both need it). */
export const getCompanyName = cache(async (companyId: string) =>
  companyName(await getDb(), companyId),
);
