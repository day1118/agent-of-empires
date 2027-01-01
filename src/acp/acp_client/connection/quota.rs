//! When the plan's usage windows reset, from ACP's unstable `quota/status` and
//! `quota/status_update`. Both carry the whole snapshot of the connection's account.

use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::{Agent, UntypedMessage};
use serde_json::Value;
use tracing::debug;

use super::notifications::Shared;
use crate::acp::acp_client::session_identity::{ordered_native_request, OrderedRequestResult};
use crate::acp::establishment::NativeRequestContext;
use crate::acp::event_sender::{EventMetadata, EventScope};
use crate::acp::state::{Event, QuotaReset, QUOTA_STATUS_METHOD};
use crate::time::Timestamp;

const STATUS_TIMEOUT: Duration = Duration::from_secs(15);

/// The pool of the account's main plan. Any other pool limits one model or is extra spend.
const PLAN_POOLS: [&str; 2] = ["plan", CODEX_POOL];
const CODEX_POOL: &str = "codex";

/// The plan windows by length, and the `RateLimitInfo.kind` each has when it blocks.
const WINDOWS: [(&str, &str); 2] = [("PT5H", "five_hour"), ("P7D", "seven_day")];

/// Agents report one reset a few seconds apart between reads.
const SAME_RESET_SECS: i64 = 60;

/// `None` when the payload is not a quota snapshot.
fn plan_resets(status: &Value) -> Option<Vec<QuotaReset>> {
    let pools = status.get("pools")?.as_array()?;
    let Some(pool) = pools
        .iter()
        .find(|pool| PLAN_POOLS.iter().any(|id| pool["poolId"] == *id))
    else {
        return Some(Vec::new());
    };
    // Codex reports an unused window as resetting one full window from now.
    let unused = |meter: &Value| {
        let used = meter["usedPercent"].as_f64().unwrap_or(0.0);
        pool["poolId"] == CODEX_POOL && used <= 0.0
    };
    let meters = pool["meters"].as_array()?;
    let reset = |(window, kind): &(&str, &str)| {
        let meter = meters.iter().find(|meter| meter["window"] == *window)?;
        let resets_at = Timestamp::parse_rfc3339(meter["resetsAt"].as_str()?).ok()?;
        (!unused(meter)).then(|| QuotaReset {
            kind: (*kind).into(),
            resets_at,
        })
    };
    Some(WINDOWS.iter().filter_map(reset).collect())
}

fn same_resets(known: &[QuotaReset], new: &[QuotaReset]) -> bool {
    known.len() == new.len()
        && known.iter().zip(new).all(|(known, new)| {
            let moved = known.resets_at.as_unix_secs() - new.resets_at.as_unix_secs();
            known.kind == new.kind && moved.abs() < SAME_RESET_SECS
        })
}

impl Shared {
    /// Reads the snapshot once in the background. Nothing waits for the answer, and a session
    /// whose agent gives none just has no known resets.
    pub(super) fn request_quota_status(self: &Arc<Self>, connection: &ConnectionTo<Agent>) {
        let Some(context) = self
            .control
            .as_ref()
            .and_then(|control| control.original_request_context())
        else {
            return;
        };
        let Ok(request) = UntypedMessage::new(QUOTA_STATUS_METHOD, serde_json::json!({})) else {
            return;
        };
        // The new connection has published no resets yet, so its first answer always counts.
        *self.quota_resets.lock().expect("quota resets mutex") = None;
        let state = &self.connection_state;
        let sent = ordered_native_request(connection, state, Some(context.clone()), request);
        let request = match sent {
            Ok(request) => request,
            Err(error) => {
                debug!(target: "acp.protocol", %error, "quota/status was not sent");
                return;
            }
        };
        let shared = Arc::downgrade(self);
        tokio::spawn(async move {
            let answer = tokio::time::timeout(STATUS_TIMEOUT, request.wait()).await;
            let Ok(OrderedRequestResult::Correlated(Ok(status))) = answer else {
                debug!(target: "acp.protocol", "quota/status gave no snapshot");
                return;
            };
            if let Some(shared) = shared.upgrade() {
                shared.publish_quota(&status, Arc::new(context)).await;
            }
        });
    }

    /// Records the plan's resets when they differ from the last ones of this connection.
    pub(super) async fn publish_quota(&self, status: &Value, scope: Arc<NativeRequestContext>) {
        let Some(resets) = plan_resets(status) else {
            return;
        };
        {
            let mut known = self.quota_resets.lock().expect("quota resets mutex");
            if known
                .as_deref()
                .is_some_and(|known| same_resets(known, &resets))
            {
                return;
            }
            *known = Some(resets.clone());
        }
        let metadata = EventMetadata {
            scope: EventScope::SessionCurrent,
            native_origin: scope.origin(),
            ..EventMetadata::history()
        };
        let _ = self
            .event_tx
            .with_scoped_metadata(metadata, Some(scope))
            .send(Event::QuotaResetsUpdated { resets })
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SOON: &str = "2027-01-02T03:30:00.000Z";
    const LATER: &str = "2027-01-08T23:00:00.000Z";

    fn reset(kind: &str, at: &str) -> QuotaReset {
        QuotaReset {
            kind: kind.into(),
            resets_at: Timestamp::parse_rfc3339(at).unwrap(),
        }
    }

    #[test]
    fn only_the_plan_windows_with_a_known_reset_are_kept() {
        let meter = |window: &str, used: f64, at: &str| {
            json!({ "window": window, "usedPercent": used, "resetsAt": at })
        };
        let pool = |id: &str, meters: Value| json!({ "poolId": id, "meters": meters });
        let read = |pools: Value| plan_resets(&json!({ "pools": pools })).unwrap();
        let five = meter("PT5H", 40.0, SOON);
        let week = meter("P7D", 20.0, LATER);
        let weekly = [reset("seven_day", LATER)];
        let both = [reset("five_hour", SOON), weekly[0].clone()];

        let model = pool("seven_day_opus", json!([meter("P7D", 90.0, SOON)]));
        let claude = pool("plan", json!([five, week]));
        let other = pool("codex", json!([five, week]));
        let other_unused = pool("codex", json!([meter("PT5H", 0.0, SOON), week]));
        let no_reset = pool("plan", json!([{ "window": "PT5H" }, week]));
        let monthly = pool("plan", json!([meter("P1M", 5.0, LATER)]));
        assert_eq!(read(json!([model, claude])), both);
        assert_eq!(read(json!([other])), both);
        assert_eq!(read(json!([other_unused])), weekly);
        assert_eq!(read(json!([no_reset])), weekly);
        for pools in [json!([monthly]), json!([model]), json!([])] {
            assert!(read(pools).is_empty());
        }
        assert_eq!(plan_resets(&json!({ "error": "x" })), None);
    }

    #[test]
    fn a_reset_that_only_jitters_is_the_same() {
        let known = [reset("five_hour", SOON)];
        for (at, same) in [
            ("2027-01-02T03:30:59Z", true),
            ("2027-01-02T03:31:00Z", false),
        ] {
            assert_eq!(same_resets(&known, &[reset("five_hour", at)]), same, "{at}");
        }
        assert!(!same_resets(&known, &[reset("seven_day", SOON)]));
        assert!(!same_resets(&known, &[]));
    }
}
