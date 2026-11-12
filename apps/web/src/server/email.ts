/** One address with a local part, an @ and a dotted domain, without spaces. */
export function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/**
 * One plain address, fit for a `mailto:` link as it stands: a valid address with none of the
 * characters that would add a second address (`,` `;`), a display name (`<` `>` `"`) or mail
 * headers (`?` `&`).
 */
export function isPlainEmail(email: string): boolean {
  return isValidEmail(email) && !/[,;<>"?&]/.test(email);
}
