"""Verify every completion, calculate pooled latency, and separate rejected work.
Outputs no IDs, paths or payloads. Each row includes three independent runs.
"""
from collections import Counter
import json
from pathlib import Path
from statistics import mean, median
from summarize import percentile, analyze, analyze_live

root = Path(__file__).resolve().parents[1] / "evidence"
products = ("app", "bot", "computer")
roles = ("controller", "scheduler", "node")


def percent(xs):
    return {"p" + str(q): percentile(xs, q) for q in (50, 95, 99)}


def read(path):
    sample = json.loads(path.read_text())
    assert all(sample[k] for k in ("cleaned", "checkedInstances", "validatedOutputs"))
    assert sample["runtime"] == "runc" and sample["test"] == "native-products"
    assert [(r["clients"], r["mixed"]) for r in sample["rounds"]] == [
        (n, False) for n in (1, 8, 32, 64, 128, 256)] + [(256, True)]
    for r in sample["rounds"]:
        req = r["requests"]
        assert r["sameNodeEpoch"] and len(req) == r["clients"] * r["repeats"] == 256
        assert r["workUs"] >= r["requestUs"] > 0
        assert all("key" not in item and item["us"] > 0 for item in req)
        assert Counter(i["class"] for i in req) == (
            {"app": 128, "bot": 64, "computer": 64} if r["mixed"] else {"app": 256})
        jobs = [i for i in req if i["class"] != "app" and i["code"] == "ok"]
        assert len(set(i["id"] for i in jobs)) == len(jobs)
        assert all(i["runMs"] >= 0 and i["waitMs"] >= 0 for i in jobs)
        assert sum(i["class"] == "bot" for i in jobs) == r["turns"]
        for name in products:
            assert r["after"][name]["cpuUs"] >= r["before"][name]["cpuUs"]
            assert r["after"][name]["peakBytes"] >= r["after"][name]["bytes"] > 0
        for role in roles:
            assert r["after"][role]["cpuTicks"] >= r["before"][role]["cpuTicks"]
    return sample


def summarize(patterns):
    batch = [read(root / ("native-pressure-" + part + ".json")) for part in patterns]
    assert len(batch) == 3 and len({v["ticksPerSecond"] for v in batch}) == 1
    hz = batch[0]["ticksPerSecond"]
    groups = {}
    for group in zip(*(v["rounds"] for v in batch)):
        tag = "mixed" if group[0]["mixed"] else str(group[0]["clients"])
        rows = [row for r in group for row in r["requests"]]
        elapsed = sum(r["workUs"] if tag=="mixed" else r["requestUs"] for r in group)
        ok = [q for q in rows if q["code"] == "ok"]
        assert ok
        table = {
            "connectMs": [r["connectMs"] for r in group],
            "workMs": [r["workUs"]/1000 for r in group],
            "totalRequests": len(rows),
            "successes": len(ok),
            "completedPerSecond": round(1e6*len(ok)/elapsed, 2),
            "nodeHoursPer1000": round(elapsed / len(ok) / 3.6e6, 7),
            "classes": {},
            "processes": {},
        }
        for name in products:
            scoped = [q for q in rows if q["class"]==name]
            done = [q for q in ok if q["class"]==name]
            if not done:
                continue
            metrics = {
                "counts": dict(Counter(q["code"] for q in scoped)),
                "successResponseUs": percent([q["us"] for q in done]),
                "peakMiB": round(max(r["after"][name]["peakBytes"] for r in group)/2**20, 3),
                "cpuMsPerSuccess": round(sum(
                    r["after"][name]["cpuUs"]-r["before"][name]["cpuUs"] for r in group)/1000/len(done), 4),
                "cpuThrottledMs": round(sum(
                    r["after"][name]["throttledUs"]-r["before"][name]["throttledUs"] for r in group)/1000, 3),
            }
            if name!="app":
                metrics["endMs"] = percent([q["runMs"]+q["waitMs"] for q in done])
            if len(scoped)>len(done):
                metrics["refusalOrErrorUs"]=percent([q["us"] for q in scoped if q["code"]!="ok"])
            table["classes"][name]=metrics
        for role in roles:
            snapshots = [r[t][role] for r in group for t in ("afterResponses", "after")]
            table["processes"][role] = {
                "maxRssMiB": round(max(s["rssKiB"] for s in snapshots)/1024, 3),
                "cpuSeconds": round(sum(r["after"][role]["cpuTicks"]-r["before"][role]["cpuTicks"]
                                        for r in group)/hz, 4),
            }
        groups[tag]=table
    return {"runs":patterns, "meanSetupMs":round(mean(s["readyMs"] for s in batch),1), "rounds":groups}


def leadership():
    out={}
    for test in ("terms","terms-final"):
        live=checked(test,"stableEndpoint sameNodeProcess oldTermsRejected")
        assert live["hostCount"]==1 and live["filesAfterFailover"]==live["uniqueReceipts"]==7
        assert live["controllerProcesses"]==live["schedulerProcesses"]==2
        assert len(live["cases"])==6
        for row in live["cases"]:
            assert row["sameReceipt"] and row["oldProcessGone"] and row["fenced"]
            assert 0<row["statusMs"]<=row["writeMs"]<60000
        out[test]={k:[r["writeMs"] for r in live["cases"] if r["fault"]==k] for k in ("pause","exit")}
    flags=("termsAdvanced measuredRpcOnly liveSchedulerTerm newWriteOnThirdReplica databaseVolumesCleaned "
           "incorrectClusterRejected incorrectSyncPeerRejected idempotencyPreserved priorFileVerified "
           "sameGuest queuedMutationRecovered authorizationPreserved readOnlyRejected oldPrimaryRemoved")
    for name,delay in (("pgpair04",0),("pgpair05",23),("pgpair06",0)):
        pair=checked(name,flags)
        assert pair["hostCount"]==1 and pair["databases"]==3 and pair["mode"]=="paired"
        assert pair["endpoints"]=="stable" and pair["synchronous"]=="remote_apply"
        assert pair["delaySeconds"]==delay and pair["leaseRestarted"]==(delay==23)
        assert 0<=pair["rpcDistanceToSynchronousCommit"]<=6 and 0<pair["pauseWithheldMs"]<=pair["pauseAckMs"]
        assert delay*1000<pair["authorizedApiMs"]<=pair["verifiedBusinessMs"]<60000
        out[name]=pair["verifiedBusinessMs"]
    return out


def scheduling():
    out={}
    def verify(row):
        assert row["acknowledgedWithoutBody"]==16 and row["uniqueWrites"]==row["clients"]==48
        assert row["sameGuest"] and row["allDigestsVerified"] and row["sameAddresses"]
        sequence=row["clientObservedMs"]
        assert len(sequence)==48 and sorted(sequence)==sequence
        assert 0<sequence[0] and sequence[-1]<=row["completeMs"] and row["retries"]["tenant_full"]>0
        assert (row["p50Ms"],row["p95Ms"],row["p99Ms"])==(sequence[23],sequence[45],sequence[-1])
        assert round(48000/row["completeMs"],2)==row["throughput"]
    for tag in ("poll","notify","bounded","final"):
        rows=checked("standby-load"+("-"+tag if tag!="poll" else ""),"verified")["variants"]
        assert [r["fault"] for r in rows]==["none","exit","pause"]
        for row in rows:
            verify(row)
        profile=checked("scheduling-"+tag,"countsIncludeSupervisor noServiceRestarts")
        samples=profile["runs"]
        assert len(samples)==3
        for row in samples:
            verify(row)
            assert min(row[k] for k in ("serviceCpuMs","databaseCpuMs","servicePssKiB","databaseCgroupBytes"))>0
        out[tag]={k:median(r[k] for r in samples) for k in ("p50Ms","p95Ms","p99Ms","throughput","servicePssKiB","databaseCgroupBytes")}
        out[tag]["totalCpuMs"]=median(r["databaseCpuMs"]+r["serviceCpuMs"] for r in samples)
        out[tag]["idle"]=profile["idle"]
    return out

def agent_reports():
    flags="oldGrantUnchanged ownerPreemption rejectedConflicts revokedOnOpenConnection sameReceipt"
    live=checked("studio-reports",flags)
    assert live["identity"]=="fixture" and live["accountProvider"]=="fixture"
    assert live["concurrentWriters"]==4 and live["committed"]==1 and live["rejectedMalformed"]==6
    model=live["localModel"]
    assert model["choices"]==5 and sum(model["byTool"].values())==model["firstChoice"]
    assert 0<=model["freeTextCorrect"]<=model["freeTextTrials"] and model["heldOutCorrect"]<=model["heldOut"]
    assert model["completed"] is True and model["correctRows"]<=model["candidateRows"]
    variants=checked("agent-roundtrip","allVariantsVerified")["samples"]
    assert [r["variant"] for r in variants]==["unpooled","pooled","observe"]
    times={}
    for row in variants:
        assert all(row[k] is True for k in flags.split()) and row["committed"]==1
        samples=row["sequentialReadMs"]
        assert len(samples)==12 and min(samples)>0
        times[row["variant"]]={"p50":median(samples),"max":max(samples)}
    burst=checked("observe","changedBudgetRetry committedInReply conflictDenied reconciled sharedBinding")
    assert burst["batchCalls"]==96 and burst["committed"]==1 and burst["invalidRejected"]==6
    assert 0<=burst["returnedComplete"]<=burst["batchCalls"]
    return {"readMs":times,"oneCommit":burst["batchCalls"],"modelEvaluated":True,"realLogin":False}


def sources():
    flags=('actualWheel defaultDenied digestMismatchDenied disabledNetwork expiredDenied finalGrantsEmpty '
           'freshVenv inFlightRevocation invalidAddressRejected noVolumeLeak oversizedRejected persistentImport '
           'projectMismatchDenied staleChangeDenied tenantMismatchDenied twoScheduledPageReports unknownAliasDenied')
    for name in ('sources-before','sources'):
        result=checked(name,flags)
        assert result['runtime']=='runc' and len(result['wheelSha256'])==64
        assert 0<result['reopenedImportMs']<result['twoWebsiteReportsVerifiedMs']
        assert min(result['downloadMs'],result['createVenvMs'],result['installMs'])>0
    comparison=checked('source-latency','allVerified noVolumeLeak')
    assert comparison['hostCount']==1 and [s['mode'] for s in comparison['samples']]==['poll','channel']
    stats={}
    for row in comparison['samples']:
        assert row['allVerified'] is True and row['noVolumeLeak'] is True and row['bytes']==11050
        measured=row['terminalMs']
        assert len(measured)==len(row['httpsMs'])==8
        assert all(0<=x<=t and t>0 for x,t in zip(row['httpsMs'],measured))
        grant=row['granted']
        initial=row['unconfigured']
        assert grant['memoryBytes']>0 and min(grant['processes'],initial['processes'])>0
        assert row['revoked']['processes']==initial['processes']
        stats[row['mode']]=dict(samples=8,medianMs=median(measured),maxMs=max(measured),
            httpsMedianMs=median(row['httpsMs']),memoryDeltaBytes=grant['memoryBytes']-initial['memoryBytes'],
            taskDelta=grant['processes']-initial['processes'])
    return stats


def database_failover():
    suite = checked("database-failover","delayedFailureReproducedAndFixed")
    assert suite["hostCount"]==1 and suite["before"]["computerRecoveredWithin25SecondsAfterDoctor"] is False
    rows=suite["samples"]
    assert [row["delaySeconds"] for row in rows]==[23,0,0,0]
    for row in rows:
        assert row["hostCount"]==1 and row["databases"]==3 and row["synchronous"]=="remote_apply"
        for key in ("databaseVolumesCleaned incorrectClusterRejected readOnlyRejected incorrectSyncPeerRejected "
                    "oldPrimaryRemoved authorizationPreserved queuePolicyPreserved sameGuest queuedMutationRecovered "
                    "priorFileVerified idempotencyPreserved newWriteOnThirdReplica managedLifecycleGuard").split():
            assert row[key] is True
        assert row["leaseRestarted"] is (row["delaySeconds"]>12)
        assert 550<=row["pauseWithheldMs"]<row["pauseAckMs"]
        assert 0<row["fencedMs"]+row["delaySeconds"]*1000<=row["promotedMs"]<=row["nextSynchronousPeerMs"]
        assert row["nextSynchronousPeerMs"]<=row["authorizedApiMs"]<=row["verifiedBusinessMs"]
    return {"shortBusinessMs":[row["verifiedBusinessMs"] for row in rows[1:]],
            "delayedBusinessMs":rows[0]["verifiedBusinessMs"],"hostCount":1}


def linux_recovery():
    run = checked("linux-recovery","sqliteHttpVerified duplicateKeysNoExtraRows ageBoundedRetries "
                  "explicitRepair noVolumeLeak")
    assert run["runtime"] == "runc" and run["hostCount"] == 1
    samples = run["samples"]
    assert [(s["series"], s["fault"]) for s in samples] == [(i,j) for i in range(5) for j in range(1,4)]
    for sample in samples:
        assert 0 < sample["readyMs"] <= sample["terminalMs"] <= sample["verifiedHttpMs"]
    metrics = {}
    for field in ("readyMs","terminalMs","verifiedHttpMs"):
        values = [s[field] for s in samples]
        metrics[field] = dict(p50=percentile(values,50),p95=percentile(values,95),max=max(values))
    return dict(hosts=1,samples=len(samples),latencyMs=metrics)


def checked(name, flags):
    filename = "studio-agent.json" if name == "studio-agent" else name + "-product.json"
    return require_flags(name, json.loads((root / filename).read_text()), flags)


def require_flags(name, sample, flags):
    for flag in flags.split():
        assert sample.get(flag) is True, (name, flag)
    return sample


def shared_node():
    data = checked("shared-node", "sameNameIsolated receiptScoped runcDenied runscGuestVerified "
                   "cgroupVerified privateFilesystem networkNone nonRoot terminalReconnected "
                   "revocationClosed queueReplayedOnce sameGuests cleaned")
    assert (data["hostCount"], data["arch"], data["driver"], data["runtime"]) == (
            1, "aarch64", "native", "systrap")
    assert data["runsc"].startswith("release-") and len(data["trials"]) == 3
    assert (data["cpuMilli"], data["memoryMiB"], data["pids"]) == (500,224,140)
    throughput, recovery, quiet, busy, closed = [], [], [], [], []
    for trial in data["trials"]:
        fault = trial["restart"]
        assert trial["onlineMs"] > 0 and fault["replayed"] == 2
        assert 0 < fault["reconnectedMs"] <= fault["bothReadBackMs"]
        recovery.append(fault["bothReadBackMs"])
        assert [b["phase"] for b in trial["batches"]] == ["dual", "quiet", "busy"]
        for batch in trial["batches"]:
            compared = {"north", "south"} if batch["phase"] == "dual" else {"south"}
            assert set(batch["results"]) == compared and batch["clients"] == 24*len(compared)
            assert batch["perSecond"] == round(1000*batch["clients"]/batch["elapsedMs"], 2)
            assert set(batch["resources"]) == {"north","south"}
            for g in batch["resources"].values():
                assert 0 < max(g["startBytes"], g["endBytes"]) <= g["peakBytes"] <= 224*1048576
                assert g["cpuUs"] >= 0 and g["throttledPeriods"] >= 0
            for values in batch["results"].values():
                ys = values["completionMs"]
                assert ys == sorted(ys) and len(ys) == values["count"] == 24
                assert values["backpressure"] > 0 and 0 < ys[0] <= ys[-1] <= batch["elapsedMs"]
                assert [values["p50"], values["p95"], values["p99"]] == [ys[11], ys[22], ys[23]]
        pair, idle, full = trial["batches"]
        n = full["neighbor"]
        assert 350 <= n["cpuMilli"] <= 555 and n["throttledPeriods"] > 0
        assert n["intervalMs"] >= 3000 and n["endBytes"] > 90*1048576
        assert 0 < full["revocationToCloseMs"] < 6000
        throughput.append(pair["perSecond"])
        quiet.append(idle["results"]["south"]["p95"])
        busy.append(full["results"]["south"]["p95"])
        closed.append(full["revocationToCloseMs"])
    fault = checked("shared-memory","dockerConfirmed guestOom peerIntact nameCheck savedFile newGeneration cleaned")
    assert (fault["guestMiB"], fault["allocationMiB"], fault["staleGuards"]) == (224,232,3)
    assert 0 < fault["observedMs"] <= fault["detectedByMs"] and fault["recoveredMs"] > 0
    assert fault["oomCount"] >= fault["kills"] >= 1
    peer = fault["peer"]["results"]["south"]
    assert peer["count"] == len(peer["completionMs"]) == fault["peer"]["clients"] == 24
    assert peer["p95"] == sorted(peer["completionMs"])[22]
    ui = checked("shared-memory-console","live localized guardedRecovery olderWindowRefused secondSessionIntact "
                 "expiryOneLine navVisible noOverflow sameOrigin")
    assert ui["widths"] == [1320,390,320]
    return dict(arch=data["arch"], runtime=data["runtime"], dualPerSecond=throughput,
                quietP95Ms=quiet, busyP95Ms=busy, bothReadBackMs=recovery, revokedMs=closed,
                memoryLimit=dict(guestMiB=fault["guestMiB"], recoveryMs=fault["recoveredMs"],
                                 peerWrites=peer["count"], widths=ui["widths"]))


def handoff():
    data=checked("handoff","appSameBuild badConfirmationDenied botStatePreserved botTurnOnce "
      "capacityHeld deleteCancelsMove humanControlProtected lateDestinationFenced noOvercommit "
      "noRedirectBeforeProof offlineNoDuplicate oldGenerationRejected pinnedVolumeProtected "
      "projectDenied projectFiles savedHome staleRedirectDenied taskReceipt unmovedStillOnline")
    assert data["physicalHosts"]==1 and data["wssPrincipals"]==2
    assert data["repeatMoveReplays"]==11 and len(data["runs"])==3
    assert checked("handoff-console","moveThroughReady wrongIdDenied noOverflow sameOrigin")["widths"]==[1320,390,320]
    series={}
    for key,size in (("admit12Ms",1),("blockedMs",1),("afterResumeMs",1),("controlRecoveryMs",1),
                     ("bothLostToPendingMs",1),("redirectThroughReadMs",1),
                     ("appBotThroughReplyMs",2),("moveThroughReadMs",6)):
        values=[]
        for row in data["runs"]:
            current=[row[key]] if size==1 else row[key]
            assert len(current)==size and all(type(x) is int and x>0 for x in current)
            if key=="blockedMs":
                assert current[0]>=4200
            values.extend(current)
        values.sort()
        midpoint=len(values)//2
        series[key]=dict(count=len(values),min=values[0],max=values[-1],
                         median=(values[midpoint]+values[-1-midpoint])/2)
    return dict(physicalHosts=1,wssPrincipals=2,times=series)


def terminal_burst():
    before = checked("keys-before", "singleByteFrames")
    after = checked("keys-fixed", "singleByteFrames")
    for sample in [before,after]:
        assert sample["runtime"] == "runc" and sample["rounds"] == 4
        assert sample["completed"] + sample["disconnected"] == len(sample["samples"])
        assert all(row["bytes"] > row["payload"] and row["elapsedMs"]>0 for row in sample["samples"])
        for i in range(4):
            rounds = [s for s in sample["samples"] if s["ordinal"]==i]
            assert [s["payload"] for s in rounds]==[96,256,512,1024][:len(rounds)] and rounds
            assert all(s["outcome"]=="ok" for s in rounds[:-1])
            assert rounds[-1]["outcome"] == ("disconnected" if sample is before else "ok")
    assert before["disconnected"]==4 and after["disconnected"]==0 and after["completed"]==16
    return {"beforeDisconnects":before["disconnected"],"fixedDisconnects":after["disconnected"],
            "beforeCompleted":before["completed"],"fixedCompleted":after["completed"],
            "fixedFrames":sum(s["bytes"] for s in after["samples"])}


def metering():
    flags = "busyEqualsAllocated filteredShareStable operatorMetadataOnly projectDenied"
    first = checked("meter-before", flags)
    assert first["changedClosedReadings"]>0
    fixed = [checked("meter-fixed"+str(i),flags) for i in range(1,4)]
    for sample in [first,*fixed]:
        weights = sample["reservationMilliCPU"]
        assert weights == {"computer":500, "bot":250, "app":250}
        assert abs(sample["scopeCostDeltaMicros"]) <= 1
        assert sample["closedReadings"] == 32 and sample["overlapMs"] > 0
        for name, weight in weights.items():
            assert abs(sample["shareMs"][name]-sample["overlapMs"]*weight/1000) <= 3
    assert all(sample["changedClosedReadings"] == 0 for sample in fixed)
    return {"baselineChanged":first["changedClosedReadings"], "baselineSamples":first["closedReadings"],
            "fixedChanged":0, "fixedSamples":sum(sample["closedReadings"] for sample in fixed),
            "fixedOverlapMs":[s["overlapMs"] for s in fixed], "fixedSharesMs":[s["shareMs"] for s in fixed]}


def browser_desktop():
    table = {}
    for mode in ("modules","bundle"):
        run = checked("viewer-"+mode, "approvedDestinations")
        rows = run["widths"]
        assert run["test"]=="first-paint" and [r["width"] for r in rows]==[1320,390,390,1320]
        for item in rows:
            assert all(item[key] is True for key in (
                "gallery", "terminalFit", "desktopInput", "fileVerified", "desktopZoom"))
            resources = item["desktopAssets"]
            assert resources["requests"] == (1 if mode=="bundle" else 52)
            assert resources["elapsedMs"]>0 and resources["bytes"]>0
            assert item["reconnectMs"]>0 and item["desktopDrawnMs"]>=resources["elapsedMs"]
        assert len({r["desktopAssets"]["bytes"] for r in rows})==1
        table[mode] = {"requests":resources["requests"],"bytes":resources["bytes"],
                       "medianLoadMs":median(r["desktopAssets"]["elapsedMs"] for r in rows),
                       "medianFirstFrameMs":median(r["desktopDrawnMs"] for r in rows),
                       "medianReconnectMs":median(r["reconnectMs"] for r in rows)}
    return table


def endpoint():
    common=('loopbackOnly fixtureIdentities realTls scopeBound projectOnly noSecretInList '
            'noProjectProfile staticSite dynamicSite requestAndResponseIsolation readOnlyEnforced '
            'badAuthorityDenied bodyLimit singleDelivery changedBodyDenied privateSessionIsolated '
            'recheckedInFlight keepAliveRevoked listenerRestart lostResponseReplayed rotatedWithoutDuplicate '
            'failedRolloutPreserved newVersion rollback stopRevoked projectRevoked')
    for name in ['edge-direct','edge']:
        data=checked(name,common)
        assert data['badSignatures']==6 and data['concurrentEvents']==16
        for row in data['bursts']:
            observed=Counter(code for code,_ in row['samples'])
            assert sum(observed.values())==row['rounds']*row['clients']==row['ok']+row['limited']+row['unavailable']
            assert (observed[200],observed[429],observed[503])==(row['ok'],row['limited'],row['unavailable'])
            assert row['p95us']==percentile([us for code,us in row['samples'] if code==200],95)
    assert data['otherHostsServed'] and data['expiryMs']>=59950
    slow=data['slow']
    assert slow['rejected']==sum(1 for code,ms in slow['rows'] if code==429) and len(slow['rows'])==24
    assert 0<slow['rejected']<24 and all(slow[k]>0 for k in ('siteMs','botMs'))
    checked('endpoint-browser','pinnedTls realBrowser loopbackOnly dynamicRendered staticRendered scriptRead '
            'applicationPost crossOriginBlocked noCookies readOnlyEnforced noBotGet disposed')
    runs=checked('endpoint-load','realTls oneVersion allRevoked loopbackOnly')['runs']
    policies=[(24,0),(24,40),(8,56),(4,60)]
    assert len(runs)==16
    for i in range(4):
        assert [(r['limit'],r['queue']) for r in runs if r['trial']==i+1]==policies[i:]+policies[:i]
    table=[]
    for a,b in policies:
        group=[r for r in runs if (r['limit'],r['queue'])==(a,b)]
        for r in group:
            assert (r['rounds'],r['clients'])==(5,64) and len(r['elapsedUs'])==5
            assert len(r['successUs'])==r['ok']==320-r['limited']-r['unavailable']
            assert all(0<t<15_000_000 for t in r['successUs']+r['elapsedUs'])
            assert r['p50us']==median(r['successUs']) and r['p95us']==percentile(r['successUs'],95)
            assert r['p99us']==percentile(r['successUs'],99) and r['edgeCpuMs']>=0
            assert r['okPerSecond']==round(r['ok']*1e6/sum(r['elapsedUs']),2)
        ok=[us for r in group for us in r['successUs']]
        total_us=sum(sum(r['elapsedUs']) for r in group)
        table.append(dict(active=a,queue=b,success=len(ok),limited=sum(r['limited'] for r in group),
                          unavailable=sum(r['unavailable'] for r in group),successUs=percent(ok),
                          successesPerSecond=round(len(ok)*1e6/total_us,2),
                          cpuMs=sum(r['edgeCpuMs'] for r in group),
                          largestPssKiB=max(r['maxSampledPssKiB'] for r in group)))
    return dict(profiles=table,expireMs=data['expiryMs'],otherSiteMs=slow['siteMs'],otherBotMs=slow['botMs'])


def commitments():
    b=checked("budget","activeCarryForward appEnforced botEnforced clearKeepsHistory controllerReplay "
       "currencyGuarded directChecked invalidScopeDenied noDeleteRefund noPartialBindings noUnknownAsFree "
       "priceParity releaseReplayOnce resizeDifferenceOnly scopeProtected sleepRetainsCap stalePolicyDenied "
       "syntheticRates zeroAfterRetiredRollover zeroIsCeiling")
    assert b["physicalHosts"]==1 and b["requests"]==32 and b["projects"]==2
    assert b["replays"]==15 and b["uniqueMachines"]==1 and b["refused"]==16 and b["approvalBurstMs"]>0
    def micros(cpu,mem,disk):
        units=10000000*cpu*1024+(5000000*mem+1000000*disk)*1000
        return (units+512000)//1024000
    assert b["initialMicros"]==micros(500,256,8) and b["peakMicros"]==micros(750,256,8)
    assert b["reducedMicros"]==micros(400,256,8) and b["serviceMicros"]==micros(250,128,0)
    assert b["tenantIncreaseMicros"]==b["peakMicros"]+2*b["serviceMicros"]
    ui=checked("budget-console","exactAmount staleEditRejected typedConfirmation readOnlyProject "
       "emptyProject existingComputer noOverflow sameOrigin")
    assert ui["widths"]==[1320,390,320]
    checked("studio-budget","projectCapVisible localDraftHint noDraftSent")
    restore=checked("budget-restore","sameMonth sameLedger limitRetained pausedOnRestore "
        "otherCurrencyDenied belowHeldDenied")
    assert restore["committedMicros"]>0
    return {"ceilingTestMs":b["approvalBurstMs"],"tenantIncreaseMicros":b["tenantIncreaseMicros"],
            "sameMonthRestore":True,"physicalHosts":1}


def approvals():
    tested=checked('provision','privateScope priceChecked noImplicitSpend reuse revisionChecked atomicBinding singleAudit revocation projectOnly verifiedTask')
    assert tested['requests']==32 and tested['replays']==31 and tested['uniqueBindings']==tested['uniqueMachines']==1
    assert tested['exactEstimate']==6257813 and tested['firstTaskMs']>=tested['approvalBurstMs']>0
    expiry=checked('plan_expiry','expiredRejected capacityReclaimed noPlacement')
    assert expiry['pendingCap']==32 and expiry['elapsedMs']>=120000
    links=checked('bindings','pickerChecked heldNoSubstitution scopeChecked revokedPickerDenied singleWrite admissionAtomic')
    assert links['requests']==32 and links['replays']==31
    fields='studioDataHost fullComposer invalidHostHidden liveCloud nonEditorDenied writeDenied computerProvisioned retriedSameApproval'
    displays={}
    for stage in ('studio-plan','studio-picker','studio-suggest','studio-budget','studio-choices'):
        view=checked(stage,fields)
        assert view['identity']=='fixture' and view['transport']=='fastify.inject'
        assert [x['width'] for x in view['widths']]==[320,412,920]
        assert [x['action'] for x in view['widths']]==['create','reuse','reuse']
        assert all(x['fits'] and x['approval'] and x['readOnlyTask'] and x['requiresExplicitAttachment'] for x in view['widths'])
        displays[stage]=[x['firstListMs'] for x in view['widths']]
    checked('studio-suggest','localDraftHint noDraftSent')
    checked('studio-choices','localDraftHint multiPurposeLocal manualChoicePreserved stableOffer noDraftSent')
    readonly=checked('studio-readonly','bindOnly studioDataHost fullComposer invalidHostHidden liveCloud nonEditorDenied writeDenied')
    assert [x['width'] for x in readonly['widths']]==[320,412,920]
    assert all(x['automatic'] and x['manual'] and x['readOnlyTask'] and x['fits'] and x['unbind']
               and x['requiresExplicitAttachment'] and not x.get('approval') for x in readonly['widths'])
    displays['studio-readonly']=[x['firstListMs'] for x in readonly['widths']]
    routing={}
    for name,algorithms,pos,neg in (
        ('workload-model',['predicted'],20,8),
        ('workload-index',['rule','index','consensus'],20,8),
        ('workload-index-held',['rule','index','consensus'],40,20)
    ):
        flags='offline synthetic noCredentials '+('noProvisioning' if name=='workload-model' else 'selectionOnly')
        scores=checked(name,flags)
        cases=scores['rows']
        good=[x for x in cases if x['expected']!='clarify']
        unclear=[x for x in cases if x['expected']=='clarify']
        assert len(good)==pos==scores['positive'] and len(unclear)==neg==scores['negative']
        assert len(set(x['case'] for x in cases))==pos+neg
        routing[name]={}
        for col in algorithms:
            correct=sum(x[col]==x['expected'] for x in good)
            declined=sum(x[col]=='clarify' for x in unclear)
            skip=sum(x[col]=='clarify' for x in good)
            metrics=dict(correct=correct,abstained=skip,wrong=pos-correct-skip,negativesDeclined=declined)
            if col=='predicted':
                assert (correct,declined)==(scores['correct'],scores['declined'])
            else:
                assert metrics==scores['summary'][col]
            routing[name][col]=metrics
    draft=checked('studio-hints','offline synthetic reviewedExamples selectionOnly noCredentials')
    assert set(draft["sha256"])=={"before","after"} and len(set(draft["sha256"].values()))==2
    assert len(draft["rows"])==110 and all(len(s)==64 for s in draft["sha256"].values())
    for group,positive,negative in (("original",40,20),("extension",30,20)):
        rows=[r for r in draft["rows"] if r["group"]==group]
        defined=[r for r in rows if r["expected"]!='clarify']
        unclear=[r for r in rows if r["expected"]=='clarify']
        assert len(defined)==positive and len(unclear)==negative
        stats={}
        for stage in ("before","after"):
            correct=sum(x[stage]==x["expected"] for x in defined)
            skipped=sum(x[stage]=="clarify" for x in defined)
            clarified=sum(x[stage]=="clarify" for x in unclear)
            stats[stage]=dict(correct=correct,abstained=skipped,wrong=positive-correct-skipped,
                              negativesDeclined=clarified)
        assert stats["after"]["wrong"]==0 and stats["after"]["negativesDeclined"]==negative
        assert stats["after"]["correct"]>=stats["before"]["correct"]
        routing["localHints-"+group]=stats
    test=checked('picker','licensedProject selected')
    for mode in ['separate','combined','reused']:
        times=sorted(x['elapsedMs'] for x in test['records'] if x['mode']==mode)
        assert len(times)==12 and abs(median(times)-test['summary'][mode]['p50Ms'])<0.051
        assert test['summary'][mode]['p95Ms']==times[-1]
    return dict(approvals=tested,expiry=expiry,firstListMs=displays,offlineRouting=routing,transport=test['summary'])


def kernel_storage():
    data=checked("kernel-storage","bothLimitsReached bothDirectionsRestored")
    assert data["kernel"].startswith("6.8.") and data["arch"]=="aarch64"
    assert data["host"]=="disposable-vm" and data["container"]["uid"]==1000
    assert data["container"]["network"]=="none"
    assert {x["filesystem"] for x in data["admission"]}=={"xfs","ext4"}
    for row in data["admission"]:
        assert row["limited"]==10 and row["granted"]==2
        assert row["limitBytes"]==80*2**20 and row["limitInodes"]==4096
        assert row["limitBytes"]*.85<=row["peakBytes"]<=row["limitBytes"]
        assert row["peakInodes"]==row["limitInodes"] and row["bytesAtInodeLimit"]<2**20
        assert all(row[k] for k in ("adminSlotsVerified","otherDatabaseIntact","cleanReuse","sleepRetainedSlot","noLeftoverVolumes"))
    assert set(data["sameMount"])=={"ext4","xfs"}
    keys={"git128Ms","venvExecMs","sqliteWal40Ms","write32SyncMs","read32Ms"}
    def verify(rows,summary,count):
        assert len(rows)==count and set(summary)==keys
        for key in keys:
            assert all(r[key]>0 for r in rows)
            assert summary[key]==round(median(r[key] for r in rows),2)
    for obj in data["sameMount"].values():
        assert obj["warmupPairs"]==1
        for mode in ("control","limited"):
            verify([x[mode] for x in obj["pairs"]],obj[mode],10)
    assert {x["filesystem"] for x in data["sessions"]}=={"docker-local","xfs","ext4"}
    for entry in data["sessions"]:
        assert entry["warmup"]==1 and entry["cpu"]==750 and entry["mem"]==384
        verify(entry["samples"],entry["median"],7)
    assert {(x["sourceFs"],x["targetFs"]) for x in data["offline"]}=={("xfs","ext4"),("ext4","xfs")}
    for row in data["offline"]:
        assert 0<row["offlineRestoreMs"]<=row["restoreThroughVerificationAndCleanupMs"]
        assert row["diskArchiveBytes"]>=row["payloadMiB"]*2**20>=32*2**20
        assert all(row[k] for k in ("quotaDowngradeRefused","samePoolRefused","mismatchRejectedBeforeBootstrap",
            "restorePaused","credentialsRotated","sqliteVerified","executableVerified","contentVerified",
            "venvSymlinksVerified","projectTreeVerified","disksCleaned","databasesCleaned"))
    assert all(data["mountLoss"].values()) and all(data["replay"].values())
    assert data["replay"]["restoredControllerTerm"]==data["replay"]["restoredSchedulerTerm"]==1
    ui=checked("quota-console","approvedDestinations")["widths"]
    assert {v["width"] for v in ui}=={1320,390,320}
    assert all(all(v[k] for k in ("terminal","usage","quota","schedule","liveCounters")) for v in ui)
    return {"kernelLimits":True,"filesystems":["ext4","xfs"],"limits":data["admission"],"widths":[v["width"] for v in ui]}


def home_usage():
    flags='permissionMarkedPartial hardLinkCountedOnce externalLinkNotFollowed fifoDidNotBlock staleHidden quotaNotAdvertised noPrivateNames'
    data=checked('home_usage',flags)
    assert data['logicalBytes']==392*2**20 and data['removedBytes']==8*2**20
    assert data['removedBytes']<=data['allocatedBytes']<9*2**20
    ui=checked('development-console','approvedDestinations')['widths']
    assert {row['width'] for row in ui}=={390,1320}
    assert all(all(row[k] for k in ('development','terminal','usage','schedule')) for row in ui)
    common='unprivileged otherUidDenied readOnlyParent cleanRemount fsckClean modeAndOwnerEnforced'
    for name in ('bounded-storage','bounded-storage-kernel'):
        result=checked(name,common)
        assert result['bounds']['limitErrno']=='ENOSPC'
        assert 0<result['bounds']['filledBytes']<result['imageMiB']*2**20
        assert len(result['helperSigkill'])==3
        assert all(x['blocked']=='ENOTCONN' and x['checkedFsckCode']==0 and x['markerAndWal']=='survived' for x in result['helperSigkill'])
        assert len(result['rawDirect'])==len(result['rawBounded'])==3
        assert all(row['git128Ms']>0 for row in result['rawDirect'])
        if name=='bounded-storage-kernel':
            assert all(row['git128Ms']>0 and row['create0444']=='ok' for row in result['rawBounded'])
        else:
            assert all(row['git128Ms'] is None and row['create0444']=='EACCES' for row in result['rawBounded'])
    return {'runtime':data,'dashboard':ui,'boundedStorage':'test-only'}


def provisioning():
    home=checked("home","moduleRestored sqliteRestored unicodeBinaryRestored quotaEnforced privateHomeExcluded "
                 "discardAtomic saveFailedSafely deleted")
    assert all(home[k] for k in ("staleRejected","upgradePreserved","restartPreserved","shrinkDenied"))
    assert home["upgradeMiB"]==2*home["capacityMiB"]
    assert home["runtime"]=="runc" and 1048576<home["binaryBytes"]<home["checkpointBytes"]<=home["capacityMiB"]*1048576
    assert home["restoreToTerminalMs"]>0 and home["checkpointMs"]>0
    assigned=checked("bindings","singleWrite projectScope delegationScope manualPin previewReadOnly revisionGuard "
                     "blockedWithoutFallback continuity admissionAtomic replayAfterSwitch fileLocality")
    assert assigned["requests"]==assigned["replays"]+1==32
    metrics=checked("metrics","processChange noHostDetails clearedOnStop")
    assert metrics["freshSamples"]>=metrics["activeSamples"]>=2
    assert metrics["largestCpuMilli"]>150 and metrics["idleMemoryBytes"]+16777216<metrics["peakObservedBytes"]
    offers=checked("offers","adminOnly priceMatches readOnlyQuote regionGuard unknownOSDenied unsupportedFiltered "
                   "staleOfferDenied freeOfChargeNotAssumed scopedCreate")
    assert offers["plans"]==3
    ssh=checked("ssh","openSsh sharedShell terminalResize singleWriter holdRequired releaseFenced keysCleaned savedFile nonRoot")
    assert all(ssh[k]>0 for k in ("firstCommandMs","reattachMs","releaseToExitMs"))
    persistent=checked("persistent","processSurvivedServiceRestarts authorizationVersioned sameGuest unchangedRevisionStable "
                   "homeReused failedSavePreserved disableSupported sqliteAndBinaryVerified ephemeralProcessGone deleted")
    assert persistent["firstCommitMs"]>0 and persistent["savedBytes"]>2097152 and persistent["autosaveSeconds"]==30
    assert all(persistent[k]>0 for k in ("controllerRecoveryMs","nodeRecoveryMs","restoreAndVerifyMs"))
    development=checked("development","diskBacked privatePermissions virtualEnvironment gitHistory sqliteUnicode nonSparse "
                        "contentVerified otherHomeIsolated executablePreserved deleteWhileSleeping noVolumeLeak sameVolumeAfterReplace")
    assert development["storage"]=="local-volume" and development["payloadMiB"]>=1024>development["guestMiB"]
    assert all(development[k]>0 for k in ("guestReadyMs","hashMs","releaseAndReplaceMs","wakeMs","verifyMs","writeAndFsyncMs"))
    startup=checked("startup","childExitHandled interactiveSessionKept linkRejected disabledPersists restartedWithoutOwner "
                    "crashCircuitOpened oldGuestFenced singleRecovery sqliteVerified noVolumeLeak")
    assert startup["retryBudget"]==4 and startup["processRecoveryObservedMs"]>0
    assert 0<startup["replacementReadyMs"]<=startup["serviceObservedMs"]<=startup["verifiedTerminalMs"]
    backup=checked("backup-set","incompleteBackupRefused mismatchRejectedBeforeBootstrap restorePaused separateIdentities "
                   "credentialsDisabled credentialsRotated contentVerified sqliteVerified venvSymlinksVerified "
                   "executableVerified projectTreeVerified disksCleaned databasesCleaned")
    assert backup["homes"]==1 and backup["diskArchiveBytes"]>=backup["payloadMiB"]*2**20>=128*2**20
    assert 0<backup["offlineRestoreMs"]<=backup["restoreThroughVerificationAndCleanupMs"] and backup["offlineBackupMs"]>0
    plans=checked("schedule","aggregateOnly ambiguousRunNotRepeated boundedLogs coalescedSleep duplicateTriggerDenied "
                  "failedHistory linkRejected manualCancellation noVolumeLeak offlineReports timeoutEnforced uniqueSlots")
    assert plans["runtime"]=="runc" and plans["intervalSeconds"]==5
    assert plans["detachedVerificationMs"]>=10000 and min(plans["wakeVerifiedMs"],plans["interruptionVerifiedMs"])>0
    studio=checked("studio","studioDataHost fullComposer invalidHostHidden liveCloud nonEditorDenied writeDenied bindOnly")
    assert studio["identity"]=="fixture" and [row["width"] for row in studio["widths"]]==[320,412,920]
    for row in studio["widths"]:
        assert row["firstListMs"]>0
        assert all(row[k] for k in "hostCommand automatic manual readOnlyTask requiresExplicitAttachment reopened unbind fits".split())
    agent=checked("studio-agent","realCloud restrictedTools deduplicated sharedBinding branchIsolation manualPin ownerBlocksAgent "
                  "resumed revokedOnOpenConnection")
    assert agent["firstTaskMs"]>0 and agent["identity"]=="fixture"
    return {"backupSet":backup,"startup":startup,"development":development,"recovery":persistent,"studio":studio,"agent":agent,"ssh":ssh,"routing":assigned,"liveCounters":metrics,"plans":offers["plans"],"capacityMiB":home["capacityMiB"],"checkpointBytes":home["checkpointBytes"],
            "checkpointMs":home["checkpointMs"],"restoreToTerminalMs":home["restoreToTerminalMs"]}


CLI_FLAGS = "botReceipt privateOrigin pty returnedControl saved scopedFiles"
PUBLISH_FLAGS = ("allowListVerified badSelectionRejected delegationDenied independentAfterDelete "
                 "originalRevision otherProjectDenied replayAfterDelete rollbackWithoutOriginal "
                 "sameNameReplacementDenied singlePublication staleMutationDenied")
HOSTING_FLAGS = ("appRollback failedUpdateKeepsTraffic memoryAfterReplace noComputerRequired "
                 "oneCommit principalIsolation realHttpAcrossReleases scopedLogs sessionIsolation "
                 "stoppedRejectsNewMessages")
CONTINUITY_FLAGS = ("newSchedulerTick noComputerDependency queuedAcrossRestarts revocationReclaimed "
                    "sameInstances sessionRecovered tenantIsolation unknownNotReplayed versionCompareAndSwap")


def hosting_flow():
    # Keep this single-build smoke test separate from the older recovery series.
    sample = json.loads((root / "hosting-flow.json").read_text())
    require_flags("hosting-flow", sample, "cleaned originalContainersRetained")
    assert sample["test"] == "hosting-flow" and sample["scope"]["runtime"] == "private runc"
    cases = {case["test"]: case for case in sample["results"]}
    flags = {
        "hosting": HOSTING_FLAGS,
        "snapshot-publish": PUBLISH_FLAGS,
        "cli-hosting": CLI_FLAGS,
        "continuity": CONTINUITY_FLAGS,
        "hosting-console": "noComputer programUpload privatePreview sessionIsolation stateAfterSignOut",
        "product-console": "approvedDestinations",
    }
    assert cases.keys() == flags.keys() and len(cases) == len(sample["results"])
    for name, required in flags.items():
        require_flags(name, cases[name], required)
    for name in ("hosting", "snapshot-publish", "continuity"):
        assert cases[name]["runtime"] == "runc"
    hosted, published = cases["hosting"], cases["snapshot-publish"]
    assert hosted["sameKeyWriters"] == 8 and hosted["versions"] == 4
    panel = cases["hosting-console"]
    assert panel["widths"] == [1320, 390, 320] and panel["invalidFiles"] == 4
    views = cases["product-console"]["widths"]
    assert [v["width"] for v in views] == [1320, 390]
    for view in views:
        require_flags("product-console", view,
                      "terminalFit desktopInput fileVerified chat publishedSnapshot rollBack deleteGuard")
    grant = sample["separateStudioTest"]
    assert grant["controllerSha256"] == sample["build"]["controllerSha256"]
    require_flags("limited-console", grant["console"],
                  "noServiceRequests noHostingEntry appListDenied botListDenied")
    require_flags("studio-agent", grant["receipt"],
                  "realCloud restrictedTools deduplicated sharedBinding branchIsolation manualPin "
                  "ownerBlocksAgent resumed revokedOnOpenConnection")
    timings = {"bothReadyMs": hosted["bothReadyMs"], "twoReleasesMs": published["twoReleasesMs"]}
    for field in ("schedulerTrafficMs", "controllerTrafficMs", "nodeTrafficMs", "appRecoveryMs", "botRecoveryMs"):
        timings[field] = cases["continuity"][field]
    assert min(timings.values()) > 0
    return {"singleRun": timings, "consoleWidths": panel["widths"], "sameKeyWriters": hosted["sameKeyWriters"]}


def journey():
    catalog = checked("catalog", "defaultsMatch filesMatch quotaFilter agentDenied drainWithdrawsChoices "
                        "onePlacementOnRetry unsupportedDenied")
    assert set(catalog["createReadyMs"]) == {"terminal", "desktop", "workspace", "media", "bot", "site", "custom", "render", "game"}
    assert catalog["runtime"] == "runc" and all(x > 0 for x in catalog["createReadyMs"].values())
    checked('operator','guardedBatchPolicy usageFilter taskSubmit fleetInventory sameOriginOnly noStorage projectLimits')
    desktop = checked("console", "approvedDestinations")
    assert [w["width"] for w in desktop["widths"]] == [1320, 390]
    for row in desktop["widths"]:
        assert row["desktopDrawnMs"] > 0
        for flag in ("development","scenarios","agentSelection","sshGuide","customQuote","liveDetails","autosave","resize","deleteGuard","gallery", "terminalFit", "desktopZoom", "fileVerified", "desktopInput", "chat", "publishedSnapshot", "rollBack"):
            assert row[flag] is True
    scene=checked("scenarios","renderVerified renderReturned snapshotToService afterComputerDeleted duplicateTurnRejected htmlForm privateHttp")
    assert scene["runtime"]=="runc" and 0<scene["renderBytes"]<=96*1024 and min(scene["orbitCommandMs"],scene["roomCommandMs"])>0
    terminals = checked("sessions", "checkpointed concurrentWriterDenied invalidTreePreserved originGate "
                       "persistedAfterSleep processSurvivesDisconnect releaseFenced replayDenied")
    assert (terminals["width"], terminals["height"]) == (1280, 800)
    assert terminals["regionBytes"] >= 128 * 128 * 4
    checked("cli", CLI_FLAGS)
    published = checked("publish", PUBLISH_FLAGS)
    assert published["twoReleasesMs"] > 0
    hosting = checked("web", HOSTING_FLAGS)
    assert hosting["sameKeyWriters"] == 8 and hosting["versions"] == 4
    faults = [checked(name, CONTINUITY_FLAGS)
              for name in ("continuity", "continuity-2", "continuity-3")]
    fields = ["schedulerTrafficMs", "controllerTrafficMs", "nodeTrafficMs", "appRecoveryMs", "botRecoveryMs"]
    for run in faults:
        assert run["runtime"] == "runc" and all(run[field] > 0 for field in fields)
    return {field: [run[field] for run in faults] for field in fields}


if __name__=="__main__":
    baseline=summarize(["a","early1","early2"])
    gates=summarize(["gate1","gate2","gate3"])
    for item in gates["rounds"].values():
        assert set(item["classes"]["app"]["counts"])<= {"ok","overloaded"}
    for name in ("1", "8", "32", "64", "128"):
        assert gates["rounds"][name]["successes"] == 3 * 256
    mixed=gates["rounds"]["mixed"]["classes"]
    assert mixed["app"]["counts"]=={"ok":384}
    for label in ("bot","computer"):
        assert set(mixed[label]["counts"]) <= {"tenant_full","ok"}
        assert sum(mixed[label]["counts"].values())==192
    reg=root/"regression"
    transaction=analyze(reg/("batch-"+suffix+".jsonl") for suffix in
                        ["lifecycle","runc","systrap","fair","fault","mixed","reversed"])
    print(json.dumps({"verified":True,"sharedNode":shared_node(),"commitments":commitments(),"handoff":handoff(),"endpoints":endpoint(),"proposals":approvals(),"homeUsage":home_usage(),"kernelStorage":kernel_storage(),"provisioning":provisioning(),"viewer":browser_desktop(),"terminalBurst":terminal_burst(),"metering":metering(),"continuity":journey(),"hostingFlow":hosting_flow(),"linuxRecovery":linux_recovery(),"databaseFailover":database_failover(),"sourceAccess":sources(),"agentReports":agent_reports(),"leadership":leadership(),"scheduling":scheduling(),"baseline":baseline,"gates":gates,
                      "transaction":transaction,"burst":analyze_live([reg/"batch-live.jsonl"])},
                     indent=2, sort_keys=True))
