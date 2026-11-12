'use server';

/**
 * The authenticator's setup. Since Plan 3C the TOTP secret and the backup codes are Clerk's
 * (`createTOTP` / `verifyTOTP` after a fresh password check): Plan 3C Task 4 wires this step to
 * Clerk's custom flow. Until then it writes nothing and sends everyone back to the login.
 */
import { redirect } from 'next/navigation';
import type { SetupState } from '../form-state';

export async function confirmSetupAction(): Promise<SetupState> {
  redirect('/admin/login');
}
