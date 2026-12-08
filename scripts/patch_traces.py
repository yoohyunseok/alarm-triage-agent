# 이미 만든 사례 JSON의 traces·edges만 원본 traces.parquet로 다시 계산 (클라이언트 스팬 기준 지연)
# 사용: python patch_traces.py <raw 폴더> <cases 폴더>
import json, os, sys
import pandas as pd
BUCKET = 30
SVC_ALIAS = {"frontendservice": "frontend", "frontend-external": "frontend"}
raw, cases = sys.argv[1], sys.argv[2]
for f in sorted(os.listdir(cases)):
    if not f.startswith("re2ob"): continue
    p = os.path.join(cases, f); c = json.load(open(p))
    tp = os.path.join(raw, c["id"], "traces.parquet")
    if not os.path.exists(tp): print("skip", c["id"]); continue
    t0, n, inject = c["t0"], c["n"], c["inject_time"]
    tr = pd.read_parquet(tp)
    tr["ts"] = pd.to_numeric(tr["startTimeMillis"], errors="coerce") // 1000
    tr["dur_ms"] = pd.to_numeric(tr["duration"], errors="coerce").astype(float) / 1000
    tr["svc"] = tr["serviceName"].map(lambda s: SVC_ALIAS.get(s, s))
    sc = pd.to_numeric(tr["statusCode"], errors="coerce")
    tr["err"] = (sc.notna() & (sc != 0)).astype(int)
    tr["b"] = ((tr["ts"] - t0) // BUCKET).astype("Int64")
    pidx = tr.drop_duplicates("spanID").set_index("spanID")
    tr["parent"] = tr["parentSpanID"].map(pidx["svc"])
    cross = tr["parent"].notna() & (tr["parent"] != tr["svc"])
    tr["dur_ms"] = tr["parentSpanID"].map(pidx["dur_ms"]).where(cross, tr["dur_ms"])
    trace_svc = {}
    for svc, g in tr.groupby("svc"):
        d = {"calls": [0] * n, "err_pct": [None] * n, "p90_ms": [None] * n}
        for i, gg in g.groupby("b"):
            if i is pd.NA or not (0 <= i < n): continue
            d["calls"][i] = int(len(gg)); d["err_pct"][i] = round(100 * gg["err"].mean(), 3)
            d["p90_ms"][i] = round(float(gg["dur_ms"].quantile(0.9)), 2)
        trace_svc[svc] = d
    e = tr[cross]; pre, post = e[e["ts"] < inject], e[e["ts"] >= inject]
    edges = []
    for (pa, ch), g in e.groupby(["parent", "svc"]):
        gp, gq = pre[(pre.parent == pa) & (pre.svc == ch)], post[(post.parent == pa) & (post.svc == ch)]
        edges.append({"from": pa, "to": ch, "calls": int(len(g)),
            "p90_ms_before": round(float(gp["dur_ms"].quantile(0.9)), 2) if len(gp) else None,
            "p90_ms_after": round(float(gq["dur_ms"].quantile(0.9)), 2) if len(gq) else None,
            "err_pct_after": round(100 * float(gq["err"].mean()), 3) if len(gq) else None})
    c["traces"], c["edges"] = trace_svc, edges
    json.dump(c, open(p, "w"), ensure_ascii=False, separators=(",", ":"))
    root = c["label"]["service"]
    ed = [x for x in edges if x["to"] == root]
    print(c["id"], " | ".join(f'{x["from"]}->{x["to"]} {x["p90_ms_before"]}->{x["p90_ms_after"]}ms err{x["err_pct_after"]}' for x in ed))
