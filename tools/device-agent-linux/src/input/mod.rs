pub mod coords;
pub mod uinput_evdev;
pub mod wayland_eis;
pub mod x11_xtest;

use crate::input::coords::InputCoordinateMapper;
use crate::protocol::binary::{FastInputAction, FastInputPayload};
use crate::protocol::control::ActionStep;
use anyhow::Result;
use std::sync::Mutex;

/// Recorded input event used by `MockInputBackend` for deterministic tests.
#[derive(Debug, Clone, PartialEq)]
pub enum RecordedInputEvent {
    FastInput {
        action: FastInputAction,
        payload: FastInputPayload,
    },
    ActionStep(ActionStep),
}

/// Trait implemented by all persistent low-latency Linux input backends.
pub trait InputBackend: Send + Sync {
    fn backend_name(&self) -> &'static str;
    fn coordinate_mapper(&self) -> InputCoordinateMapper;
    fn inject_fast_input(&self, action: FastInputAction, payload: FastInputPayload) -> Result<()>;
    fn execute_step(&self, step: &ActionStep) -> Result<()>;
    fn last_human_input_ms(&self) -> u64 {
        0
    }
}

/// Deterministic mock input backend (`--backend mock`) recording every injected
/// fast-input packet and control-plane action step.
pub struct MockInputBackend {
    mapper: InputCoordinateMapper,
    events: Mutex<Vec<RecordedInputEvent>>,
}

impl MockInputBackend {
    pub fn new(mapper: InputCoordinateMapper) -> Self {
        Self {
            mapper,
            events: Mutex::new(Vec::new()),
        }
    }

    pub fn recorded_events(&self) -> Vec<RecordedInputEvent> {
        self.events.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn clear_recorded(&self) {
        if let Ok(mut g) = self.events.lock() {
            g.clear();
        }
    }
}

impl InputBackend for MockInputBackend {
    fn backend_name(&self) -> &'static str {
        "mock-input"
    }

    fn coordinate_mapper(&self) -> InputCoordinateMapper {
        self.mapper
    }

    fn inject_fast_input(&self, action: FastInputAction, payload: FastInputPayload) -> Result<()> {
        if let Ok(mut g) = self.events.lock() {
            g.push(RecordedInputEvent::FastInput { action, payload });
        }
        Ok(())
    }

    fn execute_step(&self, step: &ActionStep) -> Result<()> {
        if let Ok(mut g) = self.events.lock() {
            g.push(RecordedInputEvent::ActionStep(step.clone()));
        }
        Ok(())
    }
}
