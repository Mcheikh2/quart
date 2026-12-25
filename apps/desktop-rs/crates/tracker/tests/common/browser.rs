//! The person's browser, as the tracker sees it through `SignInSource`.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use async_trait::async_trait;
use quart_core::api::DeviceInfo;
use quart_core::ports::{SignInGrant, SignInSource, SignInStop};
use quart_core::testing::{Gate, Mock};

/// Starts every code and verifier, so that a leak is easy to see.
pub const GRANT_MARK: &str = "grant-";

pub struct FakeBrowser {
    /// The page's answer, asked for once per sign-in.
    pub request: Mock<DeviceInfo, Result<SignInGrant, SignInStop>>,
    /// The email of who approves next: the code names them, and the server gives their key.
    pub person: Rc<RefCell<String>>,
    /// How many times the page was opened again.
    pub reopened: Cell<usize>,
    /// How many times the sign-in was given up.
    pub cancelled: Cell<usize>,
    /// The page's answer was already on its way: giving up comes too late to hold it.
    pub answers_anyway: Cell<bool>,
    /// Opened to end the request running.
    waiting: RefCell<Option<Gate>>,
}

impl FakeBrowser {
    /// `person` approves each time, with a new code: `grant-code-1:<email>`, `grant-code-2:<email>`…
    pub fn new(person: &str) -> Self {
        let person = Rc::new(RefCell::new(person.to_owned()));
        let (approves, asked) = (person.clone(), Cell::new(0));
        let request = Mock::new(move |_| {
            asked.set(asked.get() + 1);
            Ok(grant(asked.get(), &approves.borrow()))
        });
        Self {
            request,
            person,
            reopened: Cell::default(),
            cancelled: Cell::default(),
            answers_anyway: Cell::default(),
            waiting: RefCell::default(),
        }
    }

    /// Holds the next page back until the gate opens; then `email` approves, with the code `n`.
    pub fn approves_after(&self, gate: &Gate, n: u32, email: &'static str) {
        self.request.once_async(gate.then(move |_| Ok(grant(n, email))));
    }

    /// The page is open and the tracker waits for it.
    pub fn is_waiting(&self) -> bool {
        self.waiting.borrow().is_some()
    }
}

pub fn grant(n: u32, email: &str) -> SignInGrant {
    SignInGrant { code: format!("{GRANT_MARK}code-{n}:{email}"), verifier: format!("{GRANT_MARK}secret-{n}") }
}

#[async_trait(?Send)]
impl SignInSource for FakeBrowser {
    async fn request(&self, device: &DeviceInfo) -> Result<SignInGrant, SignInStop> {
        let given_up = Gate::default();
        self.waiting.replace(Some(given_up.clone()));
        let answer = self.request.call(device.clone());
        let result = tokio::select! {
            biased;
            () = given_up.passed() => Err(SignInStop::Cancelled),
            result = answer => result,
        };
        self.waiting.replace(None);
        result
    }

    fn reopen(&self) {
        self.reopened.set(self.reopened.get() + 1);
    }

    fn cancel(&self) {
        self.cancelled.set(self.cancelled.get() + 1);
        if !self.answers_anyway.get()
            && let Some(waiting) = &*self.waiting.borrow()
        {
            waiting.open();
        }
    }
}
