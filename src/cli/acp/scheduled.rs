use anyhow::{bail, ensure, Context, Result};
use clap::Subcommand;
use jiff::{
    civil::{Time, Weekday},
    tz::{AmbiguousOffset, TimeZone},
    Span,
};
use serde_json::json;

use crate::acp::client::{http::ScheduledPromptRow, HttpClient, HttpError};
use crate::cli::daemon_start::require_daemon;
use crate::daemon::DaemonClientError;
use crate::time::{Duration, Timestamp};

#[derive(Subcommand)]
pub enum ScheduledCommands {
    /// List a session's saved messages.
    List {
        /// ACP session id.
        session: String,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Cancel a saved message.
    Cancel {
        /// ACP session id.
        session: String,
        /// Message id from the scheduled list.
        id: String,
    },
}

pub(super) async fn schedule(
    session: &str,
    text: &str,
    after: Option<&str>,
    at: Option<&str>,
) -> Result<()> {
    let now = Timestamp::now();
    let due = if let Some(after) = after {
        parse_after(after, now)?
    } else if let Some(at) = at {
        parse_at(at, now, TimeZone::try_system().ok().as_ref())?
    } else {
        bail!("Specify --after or --at.");
    };
    ensure!(!text.trim().is_empty(), "The message is empty.");
    let client = HttpClient::new(require_daemon().await?)?;
    let id = uuid::Uuid::new_v4().to_string();
    save(&client, session, &id, text, due).await?;
    println!(
        "Scheduled {id} for {}.",
        local_due(due, &TimeZone::system())
    );
    Ok(())
}

pub(super) async fn run(command: ScheduledCommands) -> Result<()> {
    let client = HttpClient::new(require_daemon().await?)?;
    match command {
        ScheduledCommands::List { session, json } => {
            let rows = client.scheduled_prompts(&session).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&rows)?);
            } else if rows.is_empty() {
                println!("No saved messages.");
            } else {
                let zone = TimeZone::system();
                for row in rows {
                    println!("{}", describe(row, &zone));
                }
            }
        }
        ScheduledCommands::Cancel { session, id } => {
            let body = json!({"action": "cancel", "id": id});
            client.update_scheduled_prompts(&session, &body).await?;
            println!("Cancelled {id}.");
        }
    }
    Ok(())
}

async fn save(
    client: &HttpClient,
    session: &str,
    id: &str,
    text: &str,
    due: Timestamp,
) -> Result<()> {
    let body =
        |retry| json!({"action": "create", "id": id, "text": text, "due_at": due, "retry": retry});
    match client.update_scheduled_prompts(session, &body(false)).await {
        Ok(()) => return Ok(()),
        Err(error) if save_unconfirmed(&error) => {}
        Err(error) => return Err(error.into()),
    }
    client.update_scheduled_prompts(session, &body(true))
        .await
        .with_context(|| format!(
            "Could not confirm the save of {id}. Run `aoe acp scheduled list {session}` and check the conversation before scheduling again."
        ))?;
    Ok(())
}

fn save_unconfirmed(error: &HttpError) -> bool {
    match error {
        HttpError::Server { status, .. } => {
            status.is_server_error() || *status == reqwest::StatusCode::REQUEST_TIMEOUT
        }
        HttpError::Transport
        | HttpError::ScheduledPromptsUnexpectedReply
        | HttpError::Daemon(
            DaemonClientError::Transport
            | DaemonClientError::Timeout
            | DaemonClientError::UnixTransport,
        ) => true,
        _ => false,
    }
}

fn describe(row: ScheduledPromptRow, zone: &TimeZone) -> String {
    let when = row
        .prompt
        .due_at
        .map_or_else(|| "held".to_owned(), |due| local_due(due, zone));
    let delivery = if row.prompt.delivery_started {
        " [delivery unconfirmed]"
    } else {
        ""
    };
    let wake = if row.automatic_wake_paused {
        " [automatic wake paused]"
    } else {
        ""
    };
    format!(
        "{}  {when}{delivery}{wake}  {:?}",
        row.prompt.id, row.prompt.text
    )
}

fn local_due(due: Timestamp, zone: &TimeZone) -> String {
    jiff::Timestamp::from_millisecond(due.as_millis()).map_or_else(
        |_| due.to_rfc3339(),
        |instant| {
            instant
                .to_zoned_datetime(zone.clone())
                .strftime("%a %Y-%m-%d %H:%M:%S %Z (%:z)")
                .to_string()
        },
    )
}

fn parse_after(text: &str, now: Timestamp) -> Result<Timestamp> {
    let mut total = 0i64;
    for part in text.split_inclusive(|c: char| !c.is_ascii_digit()) {
        let scale = match part.as_bytes().last() {
            Some(b's') => 1,
            Some(b'm') => 60,
            Some(b'h') => 60 * 60,
            Some(b'd') => 24 * 60 * 60,
            _ => bail!("Use a duration such as 90s, 15m, or 1h30m."),
        };
        let seconds = part[..part.len() - 1]
            .parse::<i64>()
            .context("Use a duration such as 90s, 15m, or 1h30m.")?
            .checked_mul(scale)
            .context("The delay is too long.")?;
        total = total
            .checked_add(seconds)
            .context("The delay is too long.")?;
    }
    ensure!(total > 0, "The delay must be greater than zero.");
    now.checked_add(Duration::seconds(total))
        .context("The delay is too long.")
}

fn future_time(due: Timestamp, now: Timestamp) -> Result<Timestamp> {
    ensure!(due > now, "The time has passed. Choose a future time.");
    Ok(due)
}

fn parse_at(text: &str, now: Timestamp, zone: Option<&TimeZone>) -> Result<Timestamp> {
    match Timestamp::parse_rfc3339(text) {
        Ok(due) => future_time(due, now),
        Err(_) => parse_clock(
            text,
            now,
            zone.context(
                "Could not determine the local time zone. Use an RFC 3339 time with an offset.",
            )?,
        ),
    }
}

fn parse_clock(text: &str, now: Timestamp, zone: &TimeZone) -> Result<Timestamp> {
    const JUST_PASSED: Duration = Duration::seconds(60 * 60);
    let (weekday, clock) = clock_input(text)
        .context("Use an RFC 3339 timestamp, HH:MM, or a weekday and time such as 'Thu 14:30'.")?;
    let mut date = jiff::Timestamp::from_millisecond(now.as_millis())?
        .to_zoned_datetime(zone.clone())
        .date();
    let period = if let Some(weekday) = weekday {
        while date.weekday() != weekday {
            date = date.yesterday()?;
        }
        Span::new().days(7)
    } else {
        Span::new().days(1)
    };
    // The previous calendar occurrence can be within the last hour after midnight.
    date = date.checked_sub(period)?;
    loop {
        let at = zone.to_ambiguous_timestamp(date.at(clock.hour(), clock.minute(), 0, 0));
        if !matches!(at.offset(), AmbiguousOffset::Gap { .. }) {
            let later = Timestamp::from_unix_secs(at.later()?.as_second())
                .context("Time is out of range.")?;
            if later > now {
                let earlier = Timestamp::from_unix_secs(at.earlier()?.as_second())
                    .context("Time is out of range.")?;
                return Ok(if earlier > now { earlier } else { later });
            }
            ensure!(now - later >= JUST_PASSED,
                "That local time has just passed. Choose a future time or specify the date and offset.");
        }
        date = date.checked_add(period)?;
    }
}

fn clock_input(text: &str) -> Option<(Option<Weekday>, Time)> {
    let (weekday, clock) = match text.trim().split_once(char::is_whitespace) {
        Some((day, clock)) => {
            let day = match day.to_ascii_lowercase().as_str() {
                "mon" => Weekday::Monday,
                "tue" => Weekday::Tuesday,
                "wed" => Weekday::Wednesday,
                "thu" => Weekday::Thursday,
                "fri" => Weekday::Friday,
                "sat" => Weekday::Saturday,
                "sun" => Weekday::Sunday,
                _ => return None,
            };
            (Some(day), clock.trim())
        }
        None => (None, text.trim()),
    };
    let (hour, minute) = clock.split_once(':')?;
    if !(1..=2).contains(&hour.len())
        || minute.len() != 2
        || !hour
            .bytes()
            .chain(minute.bytes())
            .all(|digit| digit.is_ascii_digit())
    {
        return None;
    }
    Some((
        weekday,
        Time::new(hour.parse().ok()?, minute.parse().ok()?, 0, 0).ok()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_schedule_times_in_the_clients_zone() {
        let zone = TimeZone::get("Australia/Melbourne").unwrap();
        let timestamp = |value| Timestamp::parse_rfc3339(value).unwrap();
        let cases = [
            ("2026-12-31T14:00:00+11:00", "15:00", "2026-12-31T04:00:00Z"),
            (
                "2026-12-31T16:30:00+11:00",
                "Thu 15:00",
                "2027-01-07T04:00:00Z",
            ),
            ("2026-10-04T01:00:00+10:00", "02:30", "2026-10-04T15:30:00Z"),
            ("2026-04-05T02:45:00+11:00", "02:30", "2026-04-04T16:30:00Z"),
        ];
        for (now, at, expected) in cases {
            assert_eq!(
                parse_at(at, timestamp(now), Some(&zone)).unwrap(),
                timestamp(expected)
            );
        }
        let now = timestamp("2026-12-31T00:15:00+11:00");
        for recent in ["23:45", "Wed 23:45"] {
            assert!(parse_at(recent, now, Some(&zone))
                .unwrap_err()
                .to_string()
                .contains("just passed"));
        }
        assert!(parse_at("2026-12-30T13:00:00Z", now, Some(&zone)).is_err());
        assert_eq!(
            parse_after("1h30m", now).unwrap(),
            timestamp("2026-12-30T14:45:00Z")
        );
        for invalid in ["0s", "90", "1h30", "999999999999999999h"] {
            assert!(parse_after(invalid, now).is_err(), "{invalid}");
        }
    }

    #[tokio::test]
    async fn retries_an_unconfirmed_save_with_the_same_fields() {
        use axum::{
            response::{Html, IntoResponse},
            routing::{get, post},
            Json, Router,
        };
        use reqwest::StatusCode;
        use serde_json::Value;
        use std::sync::{Arc, Mutex};

        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let handler_seen = Arc::clone(&seen);
        let app = Router::new()
            .route(
                "/api/sessions/old/acp/scheduled-prompts",
                get(|| async { Html("<!doctype html>") }),
            )
            .route(
                "/api/sessions/test/acp/scheduled-prompts",
                post(move |Json(body): Json<Value>| {
                    let handler_seen = Arc::clone(&handler_seen);
                    async move {
                        let mut requests = handler_seen.lock().unwrap();
                        requests.push(body);
                        if requests.len() == 1 {
                            (StatusCode::BAD_GATEWAY, "").into_response()
                        } else {
                            Json(json!({"future_schema": []})).into_response()
                        }
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let endpoint = crate::daemon::DaemonEndpoint::new(url, None, crate::daemon::Source::Env);
        let client = HttpClient::new(endpoint).unwrap();
        let due = Timestamp::parse_rfc3339("2027-01-01T01:30:00Z").unwrap();
        save(&client, "test", "test-id", "hello", due)
            .await
            .unwrap();
        for (session, expected) in [
            ("missing", "Check the session or message ID"),
            ("old", "does not provide the saved-message API"),
        ] {
            let error = client.scheduled_prompts(session).await.unwrap_err();
            assert!(error.to_string().contains(expected), "{error}");
        }
        assert!(matches!(
            client
                .update_scheduled_prompts("old", &json!({"action": "cancel", "id": "test-id"}))
                .await,
            Err(HttpError::ScheduledPromptsUnsupported)
        ));
        server.abort();
        let requests = seen.lock().unwrap();
        let first = json!({"action": "create", "id": "test-id", "text": "hello", "due_at": due, "retry": false});
        let second = json!({"action": "create", "id": "test-id", "text": "hello", "due_at": due, "retry": true});
        assert_eq!(*requests, [first, second]);
    }
}
