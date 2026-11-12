'use server';

/**
 * Every later sign-in's code step. Since Plan 3C the code is checked by Clerk (its sign-in's
 * second factor, or reverification after 12 hours): Plan 3C Task 4 wires this step to Clerk's
 * custom flow. Until then it writes nothing and sends everyone back to the login.
 */
import { redirect } from 'next/navigation';
import type { VerifyState } from '../form-state';

export async function verifyAction(): Promise<VerifyState> {
  redirect('/admin/login');
}
