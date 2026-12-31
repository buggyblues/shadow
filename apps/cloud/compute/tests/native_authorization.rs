//! Check the sanitized observations against their counters and receipts.
//! These tests verify consistency, not the availability of any provider.
use serde_json::Value;

fn report() -> Value {
    serde_json::from_str(include_str!("../evidence/native-authorization.json")).unwrap()
}

fn count(row: &Value, field: &str) -> u64 {
    row[field]
        .as_u64()
        .unwrap_or_else(|| panic!("missing {field}"))
}

#[test]
fn gateway_limits_and_receipts() {
    let report = report();
    let rows = report["gateway"]["executeOnly"].as_array().unwrap();
    assert_eq!(rows[0]["dbSealedRead"], false);
    let runs: Vec<_> = rows
        .iter()
        .filter(|r| r.get("parallel").is_some())
        .collect();
    assert_eq!(runs.len(), 5);
    for r in runs {
        let denied = r["codes"]["429"].as_u64().unwrap_or(0);
        assert_eq!(count(r, "count"), count(&r["codes"], "200") + denied);
        assert_eq!(count(r, "forwarded"), count(&r["codes"], "200"));
        assert_eq!(count(r, "wrongTenant"), 0);
        assert!(count(r, "peakUpstream") <= 32);
    }
    let stress = rows.iter().find(|r| r.get("hotOk").is_some()).unwrap();
    assert_eq!(count(stress, "hotOk"), 8);
    assert_eq!(count(stress, "hotLimited"), 16);
    assert_eq!(count(stress, "restOk"), 8);
    let revoked = rows
        .iter()
        .find(|r| r.get("crossPrincipal").is_some())
        .unwrap();
    for (k, v) in [
        ("crossPrincipal", 403),
        ("exactRetry", 409),
        ("uncertainRetry", 409),
        ("afterRestart", 200),
    ] {
        assert_eq!(count(revoked, k), v);
    }
    let ledger = rows.last().unwrap();
    let receipts = ledger["receipt"].as_array().unwrap();
    let outcome = |kind: &str| receipts.iter().find(|r| r["outcome"] == kind).unwrap();
    let settled = outcome("settled");
    assert_eq!(count(ledger, "wrongTenant"), 0);
    assert_eq!(
        count(ledger, "forwarded"),
        count(settled, "n") + count(outcome("pending"), "n")
    );
    assert_eq!(settled["micros"], (168 * count(settled, "n")).to_string());
    assert_eq!(count(settled, "hosts"), count(&rows[0], "actors"));
}

#[test]
fn signed_out_turns_and_checkpoint_controls() {
    let report = report();
    for k in ["queued", "repeat", "optimized", "automatic"] {
        let Some(batch) = report.get(k) else {
            assert_ne!(k, "queued");
            continue;
        };
        let total = count(batch, "offered");
        for key in ["accepted", "completed", "finishedAfterLogout"] {
            assert_eq!(count(batch, key), total);
        }
        for key in ["deduplicated", "signedOut"] {
            assert_eq!(count(batch, key), count(batch, "owners"));
        }
        assert!(count(batch, "peakLeases") <= count(&report["host"], "workerSlots"));
        let rows = batch["byEngine"].as_array().unwrap();
        assert_eq!(rows.len() as u64, count(batch, "owners"));
        assert_eq!(rows.iter().map(|r| count(r, "settled")).sum::<u64>(), total);
        for r in rows {
            assert_eq!(count(r, "oom"), 0);
            assert_eq!(count(r, "heldMicros"), 0);
            assert_eq!(count(r, "modelMicros"), 168 * count(r, "settled"));
            assert_eq!(
                count(r, "computeMicros"),
                count(r, "reservedMs").div_ceil(100)
            );
        }
    }
    let recovery = &report["recovery"];
    assert_eq!(recovery["sessionAfterLogout"], 401);
    let checkpoint = &recovery["checkpoint"];
    for key in ["verifiedSignIns", "verifiedSignOuts"] {
        assert_eq!(
            count(checkpoint, key),
            count(checkpoint, "regularCleanCycles")
        );
    }
    assert_eq!(checkpoint["afterForgetRows"], 0);
    assert_eq!(checkpoint["nonOwnerChange"], 404);
    let withdrawn = &recovery["withdrawalDuringRequest"];
    assert_eq!(withdrawn["restartStatus"], 409);
    assert_eq!(withdrawn["settledIncrementMicros"], 0);
    assert!(count(withdrawn, "unresolvedHoldMicros") > 0);
}

#[test]
fn scheduler_renewal_and_wrapping_key_rotation() {
    let report = report();
    let batch = &report["automatic"];
    assert_eq!(count(batch, "manualActionsBeforeLastReply"), 0);
    assert!(count(batch, "standby") >= count(batch, "owners") - count(batch, "peakLeases"));
    let recovery = &report["recovery"];
    let wake = &recovery["wakeup"];
    for field in ["manualStopRespected", "sameBot", "oneReceipt"] {
        assert_eq!(wake[field], true);
    }
    let renewal = &recovery["reconnect"];
    assert_eq!(renewal["stayedStopped"], true);
    assert_eq!(renewal["holdBeforeMicros"], renewal["holdAfterMicros"]);
    assert_eq!(count(renewal, "after"), count(renewal, "before") + 1);
    let attempts = renewal["attempts"].as_array().unwrap();
    assert_eq!(
        attempts
            .iter()
            .map(|e| count(e, "code"))
            .collect::<Vec<_>>(),
        [403, 409, 409, 200, 200, 409, 409]
    );
    let rotation = &recovery["rotation"];
    assert_eq!(rotation["roleSelectProfile"], false);
    assert_eq!(
        rotation["loginStates"],
        serde_json::json!(["apiKey", "apiKey", "empty", "empty"])
    );
    assert_eq!(rotation["deleted"], true);
    let checks = rotation["checks"].as_array().unwrap();
    assert_eq!(checks.len(), 6);
    for check in checks {
        let case = check["step"].as_str().unwrap();
        assert_eq!(
            check["accepted"],
            matches!(case, "rehearse" | "apply" | "next")
        );
        assert_eq!(check["rewrapped"], case == "apply");
        assert_eq!(check["payloadAndAnchorUnchanged"], true);
    }
}

#[test]
fn personal_plan_scope_restart_withdrawal_and_quota() {
    let report = report();
    let plan = &report["recovery"]["personalPlan"];
    assert_eq!(plan["liveProvider"], false);
    let login = &plan["login"];
    assert_eq!(count(login, "stateMismatchHttp"), 400);
    assert_eq!(count(login, "principalChoices"), 2);
    for key in [
        "visibleBeforeLogin",
        "neighborChoices",
        "visibleAfterLogout",
    ] {
        assert_eq!(count(login, key), 0);
    }
    let session = &plan["session"];
    assert!(count(session, "filesScanned") > 0);
    for key in ["plainCredentialMarkerHits", "crossPrincipalReplyBytes"] {
        assert_eq!(count(session, key), 0);
    }
    assert_eq!(session["accountUnchanged"], true);
    assert_eq!(session["secondBrokerAcquiredLock"], false);
    assert_eq!(count(session, "uncertainRefreshAttempts"), 1);
    assert_eq!(session["invalidGrantLeftSession"], false);
    let run = &plan["run"];
    let offline = &run["afterBrokerRestart"];
    assert_eq!(offline["clientSessionHttp"], 401);
    assert_eq!(offline["verified"], true);
    assert_eq!(count(offline, "settled"), count(run, "firstSettled") + 1);
    let revoked = &run["withdrawal"];
    assert_eq!(count(revoked, "settled"), count(offline, "settled"));
    assert_eq!(revoked["moreCharges"], false);
    assert!(count(revoked, "authorizationGoneMs") <= count(revoked, "stoppedMs"));
    let renew = &run["renewal"];
    assert_eq!(renew["oldRevision"], 409);
    assert_eq!(renew["neighbor"], 403);
    assert_eq!(renew["explicit"], 200);
    assert_eq!(renew["replayed"], 200);
    assert_eq!(renew["autoStarted"], false);
    let quota = &plan["quota"];
    assert_eq!(quota["requests"], 1);
    assert_eq!(quota["task"], "interrupted");
    assert_eq!(quota["pausedAfterRestart"], true);
    assert_eq!(quota["autoStartedOnResume"], false);
    assert_eq!(count(quota, "settled") + count(quota, "heldMicros"), 0);
    assert!(count(quota, "intervalEndMs") < count(quota, "priorIntervalEndMs"));
}
