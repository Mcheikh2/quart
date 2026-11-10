import { Fragment, type ReactNode } from 'react';
import { fillParts } from './view';

/** A message with React nodes in its placeholders: a name or a number in bold, say. */
export function rich(template: string, vars: Record<string, ReactNode>): ReactNode {
  return fillParts(template, vars).map((part, i) => <Fragment key={i}>{part}</Fragment>);
}
