//! The computer: its input, its windows, its screens, macOS' permissions.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;

use async_trait::async_trait;
use quart_core::ports::{
    AppSample, Bounds, Capture, CompositeLayout, DisplayImage, DisplayInfo, EncodedShot, FetchedImage, ImageFetcher, InputHook,
    InputKind, OnInput, PermissionKind, Permissions, PortError, ScreenCapturer, ShotEncoder, WindowSampler,
};
use quart_core::testing::Mock;
use quart_core::time::Ms;

/// The keyboard and mouse. Remembers whom it was told to call, so that a test can deliver an input late.
#[derive(Default)]
pub struct FakeHook {
    listener: RefCell<Option<OnInput>>,
    started: RefCell<Vec<OnInput>>,
    stops: Cell<usize>,
}

impl FakeHook {
    pub fn is_active(&self) -> bool {
        self.listener.borrow().is_some()
    }

    pub fn starts(&self) -> usize {
        self.started.borrow().len()
    }

    pub fn stops(&self) -> usize {
        self.stops.get()
    }

    /// Whom the first `start` told to call.
    pub fn first_listener(&self) -> OnInput {
        self.started.borrow().first().cloned().expect("a hook started once")
    }

    pub fn fire(&self, kind: InputKind, at: Ms) {
        let listener = self.listener.borrow().clone();
        if let Some(listener) = listener {
            listener(kind, at);
        }
    }
}

impl InputHook for FakeHook {
    fn start(&self, on_input: OnInput) -> Result<(), PortError> {
        self.started.borrow_mut().push(on_input.clone());
        self.listener.replace(Some(on_input));
        Ok(())
    }

    fn stop(&self) {
        self.stops.set(self.stops.get() + 1);
        self.listener.replace(None);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SampleCall {
    pub at: Ms,
    pub include_title: bool,
}

/// Called with whether the title is wanted.
pub struct FakeSampler(pub Mock<bool, Option<AppSample>>);

#[async_trait(?Send)]
impl WindowSampler for FakeSampler {
    async fn sample(&self, include_title: bool) -> Option<AppSample> {
        self.0.call(include_title).await
    }
}

pub struct FakeCapturer(pub Mock<(), Result<Capture, PortError>>);

#[async_trait(?Send)]
impl ScreenCapturer for FakeCapturer {
    async fn capture_all(&self) -> Result<Capture, PortError> {
        self.0.call(()).await
    }
}

/// A captured 1920×1080 display whose left edge is at `x`.
pub fn display(id: &str, x: i32) -> (DisplayInfo, DisplayImage) {
    (
        DisplayInfo { id: id.into(), bounds: Bounds { x, y: 0, width: 1920, height: 1080 } },
        // The fake encoder never reads the pixels.
        DisplayImage { width: 1920, height: 1080, bgrx: Vec::new() },
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncodeCall {
    pub at: Ms,
    pub blur: bool,
}

/// Called with whether to blur.
pub struct FakeEncoder(pub Mock<bool, Result<EncodedShot, PortError>>);

#[async_trait(?Send)]
impl ShotEncoder for FakeEncoder {
    async fn encode(
        &self,
        _images: HashMap<String, DisplayImage>,
        _layout: CompositeLayout,
        blur: bool,
    ) -> Result<EncodedShot, PortError> {
        self.0.call(blur).await
    }
}

/// Called with the link.
pub struct FakeImages(pub Mock<String, Result<FetchedImage, PortError>>);

#[async_trait(?Send)]
impl ImageFetcher for FakeImages {
    async fn fetch(&self, url: &str) -> Result<FetchedImage, PortError> {
        self.0.call(url.to_owned()).await
    }
}

/// macOS' permissions; the test grants them.
#[derive(Default)]
pub struct FakePermissions(RefCell<Vec<PermissionKind>>);

impl FakePermissions {
    pub fn without(missing: &[PermissionKind]) -> Self {
        Self(RefCell::new(missing.to_vec()))
    }

    pub fn grant_all(&self) {
        self.0.borrow_mut().clear();
    }
}

impl Permissions for FakePermissions {
    fn missing(&self) -> Result<Vec<PermissionKind>, PortError> {
        Ok(self.0.borrow().clone())
    }
}
