'use client';

import { useState } from 'react';
import { Button, Dialog, Toast } from '@/components';
import s from './kit.module.css';

/** The kit's toast, held in place for the specimen: closing it does nothing here. */
export function ToastSpecimen() {
  return (
    <div className={s.toastStage}>
      <Toast
        message="Temps manuel approuvé pour Camille Roux."
        action={{ label: 'Annuler', onClick: () => {} }}
        onClose={() => {}}
      />
    </div>
  );
}

/** A live toast: approve, then undo; it closes itself after 8 s unless hovered or focused. */
export function ToastDemo() {
  const [toast, setToast] = useState<{ id: number; message: string; undo: boolean } | null>(null);
  const show = (message: string, undo: boolean) => setToast({ id: Date.now(), message, undo });
  return (
    <div className={s.line}>
      <Button variant="primary" onClick={() => show('Temps manuel approuvé pour Camille Roux.', true)}>
        Approuver
      </Button>
      {toast && (
        <Toast
          key={toast.id}
          message={toast.message}
          action={toast.undo ? { label: 'Annuler', onClick: () => show('Approbation annulée.', false) } : undefined}
          onClose={() => setToast(null)}
        />
      )}
    </div>
  );
}

/** A destructive confirmation, as the super-admin will ask it. */
export function DialogDemo() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="danger" icon="no-entry" onClick={() => setOpen(true)}>
        Suspendre l’entreprise
      </Button>
      <Dialog open={open} title="Suspendre Carthage Studio ?" onClose={() => setOpen(false)}>
        <p>Le suivi s’arrête pour les 7 membres. Les données restent consultables.</p>
        <footer>
          {/* the safe choice gets the focus */}
          <Button autoFocus onClick={() => setOpen(false)}>
            Annuler
          </Button>
          <Button variant="danger" icon="no-entry" onClick={() => setOpen(false)}>
            Suspendre
          </Button>
        </footer>
      </Dialog>
    </>
  );
}
