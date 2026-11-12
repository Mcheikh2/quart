import a from './admin.module.css';

/** "Étape 1 sur 2" with its two-segment bar: the setup, then the recovery codes. */
export function Steps({ step, text }: { step: 1 | 2; text: string }) {
  return (
    <p className={a.steps}>
      <span>{text}</span>
      <i className={a.on} aria-hidden="true" />
      <i className={step === 2 ? a.on : undefined} aria-hidden="true" />
    </p>
  );
}
