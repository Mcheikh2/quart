import type { FieldName } from '@/server/auth-flows';

/** What a form action hands back to its form: a translated error, where it goes, and the values to keep. */
export interface FormState {
  error?: string;
  field?: FieldName;
  values?: Record<string, string>;
}
