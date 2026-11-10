import type { ButtonHTMLAttributes } from 'react';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';
import s from './Button.module.css';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'md' | 'sm';

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  /** primary: cobalt, the one next action. secondary: outlined. ghost: cobalt text. danger: vermilion outline. */
  variant?: ButtonVariant;
  /** md is the 32 px control; sm (28 px) sits in rows and lists. */
  size?: ButtonSize;
  /** A leading icon. Alone (no children), the button is square: give it an `aria-label`. */
  icon?: IconName;
  type?: 'button' | 'submit';
}

/**
 * The button classes, for a link that looks like a button (`<Link className={buttonClass(...)}>`).
 * A link that does an action should still be a link: it navigates.
 */
export function buttonClass(variant: ButtonVariant = 'secondary', size: ButtonSize = 'md'): string {
  return cx(s.button, s[variant], size === 'sm' && s.sm);
}

/** A button, `type="button"` unless it submits its form. */
export function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  type = 'button',
  className,
  children,
  ...rest
}: ButtonProps) {
  const square = icon !== undefined && (children === undefined || children === null || children === false);
  return (
    <button
      {...rest}
      type={type}
      className={cx(buttonClass(variant, size), square && s.square, className)}
      data-variant={variant}
      data-size={size}
    >
      {icon && <Icon name={icon} />}
      {children}
    </button>
  );
}
