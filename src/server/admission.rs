//! Daemon-wide admission of new agent turns, and the restart reservation that closes it.
//!
//! A turn handoff holds an [`AdmissionPermit`] until its turn is visible as active, and a
//! reservation closes admission only while no permit is out, then checks for active work.
//! So a turn is either seen by that check or refused.
//!
//! A reservation is the brief commit step of a planned restart, not the advisory notice
//! that one is pending. It binds to this Daemon process and lapses after
//! [`RESERVATION_TTL`]. Only the turn handoff takes a permit yet ([`UNGUARDED`] lists the
//! rest), so a reservation never reports that a restart is safe.

use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::time::Instant;

pub(crate) const RESERVATION_TTL: Duration = Duration::from_secs(120);

/// Entry points with a permit.
pub(crate) const GUARDED: &[&str] = &["turn_handoff"];

/// Entry points that start work without a permit.
pub(crate) const UNGUARDED: &[&str] = &[
    // Create, start, restart, fork and import launch workers.
    "session_lifecycle",
    // The reconciler's resume pass and the idle wake for a queue drain.
    "worker_resume",
    // Pane, live and home terminal input, and `aoe send` to a pane Session.
    "terminal_input",
    // Plugin workers, background agents and plugin-driven tool calls.
    "plugin_background_work",
];

/// Work the reservation's check cannot see.
pub(crate) const UNOBSERVED: &[&str] = &[
    // Pane Sessions report status from screen detection, which can miss a running command.
    "pane_session_activity",
    // Plugin workers and their tool calls report no turn.
    "plugin_background_work",
];

pub(crate) struct AdmissionGate {
    daemon: String,
    state: Mutex<GateState>,
}

#[derive(Default)]
struct GateState {
    permits: usize,
    reservation: Option<Held>,
    issued: u64,
}

struct Held {
    id: String,
    expires: Instant,
}

impl GateState {
    fn reserved(&mut self) -> Option<&Held> {
        if self
            .reservation
            .as_ref()
            .is_some_and(|held| held.expires <= Instant::now())
        {
            self.reservation = None;
        }
        self.reservation.as_ref()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AdmissionClosed;

#[must_use = "admission lasts only while the permit is held"]
pub(crate) struct AdmissionPermit {
    gate: Arc<AdmissionGate>,
}

impl Drop for AdmissionPermit {
    fn drop(&mut self) {
        self.gate.lock().permits -= 1;
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ReserveRefused {
    AlreadyReserved,
    HandoffInFlight,
    /// The Session ids whose work the check found.
    Busy(Vec<String>),
    /// The check outlasted the reservation, so admission reopened meanwhile.
    Lapsed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Reservation {
    pub id: String,
    pub expires_in: Duration,
}

impl Default for AdmissionGate {
    fn default() -> Self {
        Self {
            daemon: uuid::Uuid::new_v4().to_string(),
            state: Mutex::default(),
        }
    }
}

impl AdmissionGate {
    fn lock(&self) -> MutexGuard<'_, GateState> {
        self.state.lock().expect("admission gate poisoned")
    }

    pub(crate) fn admit(self: &Arc<Self>) -> Result<AdmissionPermit, AdmissionClosed> {
        let mut state = self.lock();
        if state.reserved().is_some() {
            return Err(AdmissionClosed);
        }
        state.permits += 1;
        Ok(AdmissionPermit {
            gate: Arc::clone(self),
        })
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.lock().reserved().is_some()
    }

    /// Close admission, then keep it closed only if `busy` resolves empty. `busy` runs
    /// after the close, so it must not wait on new work.
    pub(crate) async fn reserve(
        &self,
        busy: impl Future<Output = Vec<String>>,
    ) -> Result<Reservation, ReserveRefused> {
        let id = {
            let mut state = self.lock();
            if state.reserved().is_some() {
                return Err(ReserveRefused::AlreadyReserved);
            }
            if state.permits > 0 {
                return Err(ReserveRefused::HandoffInFlight);
            }
            state.issued += 1;
            let id = format!("{}.{}", self.daemon, state.issued);
            state.reservation = Some(Held {
                id: id.clone(),
                expires: Instant::now() + RESERVATION_TTL,
            });
            id
        };
        // Reopens admission if the check finds work or the caller drops this future.
        let mut closing = Closing {
            gate: self,
            id: Some(id),
        };
        let busy = busy.await;
        if !busy.is_empty() {
            return Err(ReserveRefused::Busy(busy));
        }
        let id = closing.id.take().expect("reservation id is taken once");
        let mut state = self.lock();
        match state.reserved() {
            Some(held) if held.id == id => Ok(Reservation {
                expires_in: held.expires.saturating_duration_since(Instant::now()),
                id,
            }),
            _ => Err(ReserveRefused::Lapsed),
        }
    }

    /// Reopen admission if `id` holds it. Any other id, including one from an earlier
    /// Daemon process or a lapsed reservation, changes nothing.
    pub(crate) fn release(&self, id: &str) -> bool {
        let mut state = self.lock();
        if !state.reserved().is_some_and(|held| held.id == id) {
            return false;
        }
        state.reservation = None;
        true
    }
}

struct Closing<'a> {
    gate: &'a AdmissionGate,
    id: Option<String>,
}

impl Drop for Closing<'_> {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            self.gate.release(&id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_reservation_serializes_with_turn_admission() {
        let gate = Arc::new(AdmissionGate::default());
        let permit = gate.admit().expect("open");
        assert_eq!(
            gate.reserve(async { Vec::new() }).await,
            Err(ReserveRefused::HandoffInFlight)
        );
        drop(permit);

        let probe = Arc::clone(&gate);
        let refused = gate
            .reserve(async move {
                assert!(probe.admit().is_err(), "closed while the check runs");
                vec!["s1".to_string()]
            })
            .await;
        assert_eq!(refused, Err(ReserveRefused::Busy(vec!["s1".into()])));
        assert!(gate.admit().is_ok(), "a refused reservation reopens");

        let id = gate.reserve(async { Vec::new() }).await.expect("quiet").id;
        assert_eq!(gate.admit().err(), Some(AdmissionClosed));
        assert_eq!(
            gate.reserve(async { Vec::new() }).await,
            Err(ReserveRefused::AlreadyReserved)
        );
        assert!(gate.release(&id));
        assert!(gate.admit().is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn stale_or_abandoned_reservations_do_not_hold_admission() {
        let gate = Arc::new(AdmissionGate::default());
        let other_daemon = AdmissionGate::default();
        let abandoned = tokio::time::timeout(
            Duration::from_millis(1),
            gate.reserve(std::future::pending::<Vec<String>>()),
        )
        .await;
        assert!(abandoned.is_err());
        assert!(gate.admit().is_ok(), "a dropped check reopens");

        let lapsed = gate
            .reserve(async {
                tokio::time::advance(RESERVATION_TTL).await;
                Vec::new()
            })
            .await;
        assert_eq!(lapsed, Err(ReserveRefused::Lapsed));
        assert!(gate.admit().is_ok(), "a check that outlasts the reservation fails");

        let id = gate.reserve(async { Vec::new() }).await.expect("quiet").id;
        assert!(!other_daemon.release(&id), "bound to its Daemon");
        assert!(!gate.release("earlier-daemon.1"));
        assert!(gate.is_closed());
        tokio::time::advance(RESERVATION_TTL).await;
        assert!(gate.admit().is_ok(), "a reservation lapses");
        assert!(!gate.release(&id), "a late release changes nothing");
    }
}
