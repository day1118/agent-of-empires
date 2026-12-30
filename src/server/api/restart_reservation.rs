//! The restart reservation a planned-restart controller takes on the local socket.

use std::sync::Arc;

use axum::extract::{Extension, Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;

use super::api_error_with_code_header;
use crate::daemon::ApiErrorCode;
use crate::server::admission::{ReserveRefused, GUARDED, UNGUARDED, UNOBSERVED};
use crate::server::principal::Principal;
use crate::server::state::AppState;

fn local_owner(principal: Option<Extension<Principal>>) -> Result<(), Response> {
    if principal.is_some_and(|Extension(principal)| principal.is_local_peer()) {
        return Ok(());
    }
    Err(api_error_with_code_header(
        ApiErrorCode::LocalOwnerRequired,
        "Restart reservations require the local Daemon owner",
    ))
}

pub async fn reserve_restart(
    principal: Option<Extension<Principal>>,
    State(state): State<Arc<AppState>>,
) -> Response {
    if let Err(response) = local_owner(principal) {
        return response;
    }
    let (refused, busy) = match state.session_service.reserve_restart().await {
        Ok(reservation) => {
            return Json(serde_json::json!({
                "reservation_id": reservation.id,
                "expires_in_secs": reservation.expires_in.as_secs(),
                "guarded": GUARDED,
                "unguarded": UNGUARDED,
                "unobserved": UNOBSERVED,
                // Stays false until nothing is unguarded or unobserved.
                "restart_permitted": false,
            }))
            .into_response();
        }
        Err(ReserveRefused::AlreadyReserved) => ("already_reserved", Vec::new()),
        Err(ReserveRefused::HandoffInFlight) => ("handoff_in_flight", Vec::new()),
        Err(ReserveRefused::Busy(sessions)) => ("busy", sessions),
        Err(ReserveRefused::Lapsed) => ("lapsed", Vec::new()),
    };
    (
        StatusCode::CONFLICT,
        Json(serde_json::json!({ "refused": refused, "busy_sessions": busy })),
    )
        .into_response()
}

/// Answers `released: false` for any id that does not hold admission, so a stale abort
/// is harmless.
pub async fn release_restart_reservation(
    principal: Option<Extension<Principal>>,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Response {
    if let Err(response) = local_owner(principal) {
        return response;
    }
    let released = state.session_service.admission.release(&id);
    Json(serde_json::json!({ "released": released })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_local_owner_reserves_without_permission_to_restart() {
        let state = crate::server::test_support::build_test_app_state(Vec::new());
        let local = || Some(Extension(Principal::LocalPeer { uid: 1000 }));
        let body = |response: Response| async move {
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 16)
                .await
                .unwrap();
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()
        };

        let device = reserve_restart(Some(Extension(Principal::Device)), State(state.clone()));
        assert_eq!(device.await.status(), StatusCode::FORBIDDEN);
        assert!(!state.session_service.admission.is_closed());

        let reserved = body(reserve_restart(local(), State(state.clone())).await).await;
        assert_eq!(reserved["restart_permitted"], false);
        assert_eq!(reserved["guarded"], serde_json::json!(["turn_handoff"]));
        let again = reserve_restart(local(), State(state.clone())).await;
        assert_eq!(again.status(), StatusCode::CONFLICT);

        let stale =
            release_restart_reservation(local(), State(state.clone()), Path("old.1".into()));
        assert_eq!(body(stale.await).await["released"], false);
        assert!(state.session_service.admission.is_closed());
        let id = reserved["reservation_id"].as_str().unwrap().to_string();
        let released = release_restart_reservation(local(), State(state.clone()), Path(id));
        assert_eq!(body(released.await).await["released"], true);
        assert!(!state.session_service.admission.is_closed());
    }
}
