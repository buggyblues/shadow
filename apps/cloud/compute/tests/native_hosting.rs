//! Recompute the published single-node measurements. This checks the
//! arithmetic and exclusions, not the liveness of the original deployment.
use serde_json::Value;

fn amount(row: &Value, field: &str) -> u64 {
    row[field]
        .as_u64()
        .unwrap_or_else(|| panic!("invalid {field}"))
}

#[test]
fn native_receipts_reconcile_without_charging_holds() {
    let report: Value =
        serde_json::from_str(include_str!("../evidence/native-hosting.json")).unwrap();
    assert_eq!(report["cleaned"], true);
    assert_eq!(report["ledgerReconciled"], true);
    for name in [
        "activeSessions",
        "activeLeases",
        "activeIntervals",
        "pendingRequests",
    ] {
        assert_eq!(amount(&report["teardown"], name), 0);
    }
    assert_eq!(
        report["teardown"]["originalRunningContainerIdsUnchanged"],
        true
    );
    let rates = &report["pricing"];
    assert_eq!(rates["unknownIncludedInTotal"], false);
    assert_eq!(report["ledger"].as_array().unwrap().len(), 3);
    let tokens = |row: &Value| {
        amount(row, "input") * amount(rates, "inputMicrosPerToken")
            + amount(row, "output") * amount(rates, "outputMicrosPerToken")
    };
    let mut total = 0;
    let mut held = 0;
    let mut uncertain = 0;
    for row in report["ledger"].as_array().unwrap() {
        let compute = amount(row, "computeMicros");
        // The ledger rounds each interval upward. The displayed duration
        // rounds the sum to milliseconds; the fixture is priced at 1 micro/ms.
        assert_eq!(amount(rates, "slotMicrosPerHour"), 3_600_000);
        let ms = amount(row, "reservedMs");
        assert!((ms..=ms + amount(row, "intervals")).contains(&compute));
        assert_eq!(amount(row, "modelMicros"), tokens(row));
        assert_eq!(amount(row, "totalMicros"), compute + tokens(row));
        total += compute + tokens(row);
        held += amount(row, "heldMicros");
        uncertain += amount(row, "uncertain");
    }
    let aggregate = &report["aggregate"];
    assert_eq!(total, amount(aggregate, "totalMicros"));
    assert_eq!(held, amount(aggregate, "heldMicros"));
    assert_eq!(uncertain, amount(aggregate, "uncertain"));
    for turn in report["turns"].as_array().unwrap() {
        if turn["status"] == "interrupted" {
            assert_eq!(amount(turn, "modelMicros"), 0);
            assert_eq!(amount(turn, "upstreamRequests"), 1);
            assert_eq!(amount(turn, "unsettledRequests"), 1);
        } else if turn["modelMicros"].is_number() {
            assert_eq!(amount(turn, "modelMicros"), tokens(turn));
        }
    }
}
