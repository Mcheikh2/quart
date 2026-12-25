//! From Windows' threads to the engine's.

use std::cell::Cell;
use std::rc::Rc;

use tokio::sync::mpsc::{UnboundedSender, unbounded_channel};

/// Hands over nothing any more once dropped, not even what was already sent.
pub(crate) struct Delivery(Rc<Cell<bool>>);

impl Drop for Delivery {
    fn drop(&mut self) {
        self.0.set(false);
    }
}

/// What is sent, from any thread, is given to `take` in order on this one (it needs its `LocalSet`).
pub(crate) fn deliver<T: 'static>(take: impl Fn(T) + 'static) -> (UnboundedSender<T>, Delivery) {
    let (sender, mut sent) = unbounded_channel();
    let on = Rc::new(Cell::new(true));
    let delivery = Delivery(on.clone());
    // Ends when the last sender is gone.
    tokio::task::spawn_local(async move {
        while let Some(item) = sent.recv().await {
            if on.get() {
                take(item);
            }
        }
    });
    (sender, delivery)
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use quart_core::testing::{run, yield_all};

    use super::*;

    #[test]
    fn it_keeps_the_order_and_stops_at_once() {
        run(async {
            let seen = Rc::new(RefCell::new(Vec::new()));
            let into = seen.clone();
            let (sender, delivery) = deliver(move |n: i32| into.borrow_mut().push(n));
            sender.send(1).unwrap();
            sender.send(2).unwrap();
            yield_all().await;
            assert_eq!(*seen.borrow(), [1, 2]);
            sender.send(3).unwrap();
            drop(delivery);
            sender.send(4).unwrap();
            yield_all().await;
            assert_eq!(*seen.borrow(), [1, 2]);
        });
    }
}
