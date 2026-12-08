"""RCAEval RE2 사례 폴더를 데모용 요약 JSON으로 변환한다."""
import argparse, json, os, re, sys
import numpy as np
import pandas as pd

BUCKET = 30
SVC_ALIAS = {"frontendservice": "frontend", "frontend-external": "frontend"}

def read_table(case, kind):
    for name in (f"{kind}.parquet", f"{kind}.csv"):
        p = os.path.join(case, name)
        if os.path.exists(p):
            if p.endswith(".parquet"):
                return pd.read_parquet(p)
            return pd.read_csv(p, dtype=str if kind != "metrics" else None, keep_default_na=False, low_memory=False)
    if kind == "metrics" and os.path.exists(os.path.join(case, "metrics.json")):
        raw = json.load(open(os.path.join(case, "metrics.json")))
        frames = [pd.DataFrame(v, columns=["time", k]).set_index("time") for k, v in raw.items() if v]
        return pd.concat(frames, axis=1).sort_index().reset_index()
    return None

def label_from_name(case):
    m = re.match(r"re\d?(?:ob|ss|tt)?_([a-z\-]+?)_(cpu|mem|disk|delay|loss|socket|f\d)_(\d+)", os.path.basename(os.path.normpath(case)))
    return {"service": m.group(1), "fault": m.group(2), "rep": int(m.group(3))} if m else None

def series(df, col, t0, n, scale=1.0, agg="median"):
    x = df[["time", col]].dropna()
    b = ((x["time"] - t0) // BUCKET).astype(int)
    g = x[col].groupby(b).agg(agg)
    out = [None] * n
    for i, v in g.items():
        if 0 <= i < n and pd.notna(v):
            out[i] = round(float(v) * scale, 4)
    return out

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cases", nargs="+")
    ap.add_argument("--out", default="data/cases")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    index = []
    for case in a.cases:
        cid = os.path.basename(os.path.normpath(case))
        inject = int(open(os.path.join(case, "inject_time.txt")).read().split()[0])
        m = read_table(case, "metrics")
        m["time"] = pd.to_numeric(m["time"])
        t0 = int(m["time"].min()) // BUCKET * BUCKET
        n = int((m["time"].max() - t0) // BUCKET) + 1
        services = {}
        for col in m.columns[1:]:
            mm = re.match(r"^(.*)_(cpu|mem|workload|socket|diskio|error|latency-50|latency-90)$", col)
            if not mm:
                continue
            svc, kind = SVC_ALIAS.get(mm.group(1), mm.group(1)), mm.group(2)
            if svc == "main":
                continue
            m[col] = pd.to_numeric(m[col], errors="coerce")
            key, scale, agg = {
                "cpu": ("cpu", 1, "median"), "mem": ("mem_mb", 1 / 1048576, "median"),
                "workload": ("rps", 1, "mean"), "socket": ("socket", 1, "median"),
                "diskio": ("diskio", 1, "median"), "error": ("metric_err", 1, "max"),
                "latency-50": ("p50_ms", 1000, "median"), "latency-90": ("p90_ms", 1000, "median"),
            }[kind]
            if key in services.get(svc, {}) and kind in ("workload", "error"):
                continue
            services.setdefault(svc, {})[key] = series(m, col, t0, n, scale, agg)
        edges, trace_svc = [], {}
        tr = read_table(case, "traces")
        if tr is not None and len(tr):
            tr = tr.copy()
            tr["ts"] = pd.to_numeric(tr["startTimeMillis"], errors="coerce") // 1000
            tr["dur_ms"] = pd.to_numeric(tr["duration"], errors="coerce") / 1000
            tr["svc"] = tr["serviceName"].map(lambda s: SVC_ALIAS.get(s, s))
            sc = pd.to_numeric(tr["statusCode"], errors="coerce")
            tr["err"] = (sc.notna() & (sc != 0)).astype(int)
            tr["b"] = ((tr["ts"] - t0) // BUCKET).astype("Int64")
            pidx = tr.drop_duplicates("spanID").set_index("spanID")
            tr["parent"] = tr["parentSpanID"].map(pidx["svc"])
            # 서비스 경계를 넘는 호출은 호출한 쪽(클라이언트) 스팬 시간으로 잰다.
            # 서버 스팬은 처리 시간만 담아 네트워크 지연·패킷 손실이 안 보이기 때문 (예: currency delay 주입 시 서버 0.2ms, 클라이언트 66→208ms)
            tr["dur_ms"] = tr["parentSpanID"].map(pidx["dur_ms"]).where(tr["parent"].notna() & (tr["parent"] != tr["svc"]), tr["dur_ms"])
            for svc, g in tr.groupby("svc"):
                gb = g.groupby("b")
                d = {"calls": [0] * n, "err_pct": [None] * n, "p90_ms": [None] * n}
                for i, gg in gb:
                    if i is pd.NA or not (0 <= i < n):
                        continue
                    d["calls"][i] = int(len(gg))
                    d["err_pct"][i] = round(100 * gg["err"].mean(), 3)
                    d["p90_ms"][i] = round(float(gg["dur_ms"].quantile(0.9)), 2)
                trace_svc[svc] = d
            e = tr.dropna(subset=["parent"])
            e = e[e["parent"] != e["svc"]]
            pre, post = e[e["ts"] < inject], e[e["ts"] >= inject]
            for (p, c), g in e.groupby(["parent", "svc"]):
                gp, gq = pre[(pre.parent == p) & (pre.svc == c)], post[(post.parent == p) & (post.svc == c)]
                edges.append({"from": p, "to": c, "calls": int(len(g)),
                    "p90_ms_before": round(float(gp["dur_ms"].quantile(0.9)), 2) if len(gp) else None,
                    "p90_ms_after": round(float(gq["dur_ms"].quantile(0.9)), 2) if len(gq) else None,
                    "err_pct_after": round(100 * float(gq["err"].mean()), 3) if len(gq) else None})
        logs = {}
        lg = read_table(case, "logs")
        if lg is not None and len(lg):
            lg = lg.copy()
            lts = pd.to_numeric(lg["timestamp"], errors="coerce")
            lg["ts"] = lts // 1_000_000_000 if lts.max() > 1e15 else lts // 1  # RE2-OB logs are already in seconds
            lg["svc"] = lg["container_name"].map(lambda s: SVC_ALIAS.get(s, s))
            lg["b"] = ((lg["ts"] - t0) // BUCKET)
            tpl = lg["log_template"] if "log_template" in lg else lg["message"]
            lg["tpl"] = tpl.fillna("").astype(str).str.slice(0, 160)
            lvl = lg["level"].fillna("").astype(str).str.lower() if "level" in lg else pd.Series("", index=lg.index)
            errcol = lg["error"].fillna("").astype(str) if "error" in lg else ""
            lg["bad"] = lvl.isin(["error", "warn", "warning", "fatal"]) | (errcol != "") | lg["message"].astype(str).str.contains(r"(?i)error|fail|exception|timeout|refused|unavailable", regex=True)
            pre_s = max(1, inject - int(lg["ts"].min())) if lg["ts"].notna().any() else 1
            post_s = max(1, int(lg["ts"].max()) - inject) if lg["ts"].notna().any() else 1
            for svc, g in lg.groupby("svc"):
                cnt = [0] * n
                for i, k in g.groupby("b").size().items():
                    if pd.notna(i) and 0 <= int(i) < n:
                        cnt[int(i)] = int(k)
                before = g[g.ts < inject]["tpl"].value_counts() / pre_s * 60
                after = g[g.ts >= inject]["tpl"].value_counts() / post_s * 60
                allk = set(before.index) | set(after.index)
                changes = sorted(({"template": k, "per_min_before": round(float(before.get(k, 0)), 1), "per_min_after": round(float(after.get(k, 0)), 1)} for k in allk),
                                 key=lambda r: -abs(r["per_min_after"] - r["per_min_before"]) / (r["per_min_before"] + 1))[:6]
                bad = g[g["bad"] & (g.ts >= inject - 120)].head(8)
                logs[svc] = {"count": cnt, "template_changes": changes,
                             "error_lines": [{"t": int(r.ts), "msg": str(r.message)[:200]} for r in bad.itertuples()]}
        out = {"id": cid, "system": "online-boutique", "source": "RCAEval RE2", "label": label_from_name(case),
               "inject_time": inject, "t0": t0, "bucket_s": BUCKET, "n": n,
               "services": services, "traces": trace_svc, "edges": edges, "logs": logs}
        path = os.path.join(a.out, cid + ".json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
        index.append({"id": cid, "label": out["label"], "inject_time": inject})
        print(f"{cid}: {n} buckets, services {len(services)}, edges {len(edges)}, logs {len(logs)} -> {path} ({os.path.getsize(path)//1024} KB)")
    with open(os.path.join(a.out, "index.json"), "w", encoding="utf-8") as f:
        json.dump(index, f, ensure_ascii=False, indent=1)

if __name__ == "__main__":
    main()
