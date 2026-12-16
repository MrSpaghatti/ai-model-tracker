#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "pyarrow"]
# ///
"""theta_atlas.py — build the Weight Space Labs Theta population atlas for
models.spagserv.uk, and look up a model's nearest neighbours in it.

Theta (weightspacelabs.ai/theta) embeds the weights of ~50k open-weight models
(from a 3.2M-model Hugging Face pool) into a 128-d latent space. The published
dataset carries NO model names — only an anonymous index plus coarse labels
(domain / task_group / model_type). So the most this can honestly deliver is:

  * `map`     — an interactive 2-D projection of the whole population (PCA of
                the 128-d latents, coloured by domain), written to
                docs/data/theta-atlas.json for docs/atlas.html to render.
  * `nearest` — given a 128-d latent (a .npy/.json vector, or an atlas index),
                list its closest neighbours in the population with their labels.
  * `embed`   — encode a checkpoint you hold with the local Theta-200M encoder
                (torch lives in ~/hermes/theta-encoder, not here) to get that
                128-d latent, print its neighbours, and register the name->latent
                pair — the "named fork" that labels anonymous atlas points.

Run:   uv run scripts/theta_atlas.py map            # -> docs/data/theta-atlas.json
       uv run scripts/theta_atlas.py nearest --latent vec.npy
       uv run scripts/theta_atlas.py nearest --idx 12345
       uv run scripts/theta_atlas.py embed HuggingFaceTB/SmolLM2-135M --name smollm2-135m

The embeddings are MIT-licensed (weightspacelabs/theta-embeddings).
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path

import numpy as np

DATASET = "weightspacelabs/theta-embeddings"
SCALES = {"200M": "theta-200M", "1B": "theta-1B", "3B": "theta-3B"}
CACHE = Path(os.environ.get("THETA_CACHE", str(Path.home() / ".cache" / "theta-embeddings")))
REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = REPO_ROOT / "docs" / "data" / "theta-atlas.json"
REGISTRY = Path(os.environ.get("THETA_REGISTRY",
                str(Path.home() / "hermes" / "theta-encoder" / "registry.json")))

COLS = ["model_idx", "latent", "domain", "task_group", "model_type"]


def _url(scale: str) -> str:
    return (f"https://huggingface.co/datasets/{DATASET}/resolve/main/"
            f"{SCALES[scale]}/population.parquet")


def ensure_parquet(scale: str) -> Path:
    CACHE.mkdir(parents=True, exist_ok=True)
    dest = CACHE / f"population-{scale}.parquet"
    if dest.exists() and dest.stat().st_size > 1_000_000:
        return dest
    print(f"downloading {_url(scale)} -> {dest}", file=sys.stderr)
    req = urllib.request.Request(_url(scale), headers={"User-Agent": "theta-atlas/1.0"})
    with urllib.request.urlopen(req, timeout=120) as r, open(dest, "wb") as f:
        f.write(r.read())
    return dest


def load(scale: str):
    import pyarrow.parquet as pq

    table = pq.read_table(ensure_parquet(scale), columns=COLS).to_pydict()
    latent = np.stack([np.asarray(v, dtype=np.float32) for v in table["latent"]])
    idx = np.asarray(table["model_idx"], dtype=np.int64)
    domains = table["domain"]
    tasks = table["task_group"]
    types = table["model_type"]
    return latent, idx, domains, tasks, types


def nn_agreement(latent: np.ndarray, labels: list[str]) -> float:
    """Fraction of points whose nearest neighbour (Euclidean, full 128-d latent)
    shares their label. Uses the |a|^2+|b|^2-2ab expansion so the distance never
    materialises as an (n, n, d) tensor (the 50k x 50k broadcast is ~26 GB and
    gets the process OOM-killed); only a (block, n) score matrix per row block."""
    n = latent.shape[0]
    lab = np.array(labels)
    sq = (latent * latent).sum(1)  # (n,)
    hits, total = 0, 0
    block = 2048
    for i0 in range(0, n, block):
        i1 = min(i0 + block, n)
        rows = np.arange(i0, i1)
        d2 = sq[rows, None] + sq[None, :] - 2.0 * (latent[i0:i1] @ latent.T)
        d2[np.arange(i1 - i0), rows] = np.inf  # drop self-distance
        nn = d2.argmin(1)
        hits += int((lab[nn] == lab[i0:i1]).sum())
        total += (i1 - i0)
    return hits / total


def pca2(latent: np.ndarray, lo_pct: float = 1.0, hi_pct: float = 99.0):
    """Top-2 principal components (deterministic), scaled into [0, 1].

    Raw PCA is unreadable here: a handful of models with huge latent norms own
    the whole range (comp-1 spans ~25000 while the central 50% of 50k models
    spans 0.02), so everything collapses into a line. L2-normalising each latent
    first keeps only the model's *direction* in weight-embedding space — that is
    what we want to cluster on — and tames the outliers. A mild percentile clip
    then frames the population, with outliers clamped to the edges.

    Returns (xy, fit); hand `fit` to project() to place new latents in the same
    space."""
    x = latent.astype(np.float64)
    x /= np.clip(np.linalg.norm(x, axis=1, keepdims=True), 1e-12, None)
    mean = x.mean(0, keepdims=True)
    x -= mean
    # economy SVD on the (n x d) matrix; deterministic, no randomness.
    u, s, vt = np.linalg.svd(x, full_matrices=False)
    comps = u[:, :2] * s[:2]
    lo = np.percentile(comps, lo_pct, axis=0)
    hi = np.percentile(comps, hi_pct, axis=0)
    comps = np.clip(comps, lo, hi)
    fit = {"mean": mean[0], "vt": vt[:2], "lo": lo, "hi": hi}
    xy = (comps - lo) / np.clip(hi - lo, 1e-12, None)
    return xy, fit


def project(fit: dict, latent: np.ndarray) -> np.ndarray:
    """Project latents into the SAME 2-D space a pca2() fit defined, so models we
    fingerprint ourselves can be overlaid on the frozen population map."""
    x = latent.astype(np.float64).reshape(-1, len(fit["mean"]))
    x /= np.clip(np.linalg.norm(x, axis=1, keepdims=True), 1e-12, None)
    comps = (x - fit["mean"]) @ fit["vt"].T
    comps = np.clip(comps, fit["lo"], fit["hi"])
    return (comps - fit["lo"]) / np.clip(fit["hi"] - fit["lo"], 1e-12, None)


def counts(labels: list[str]) -> dict:
    out: dict[str, int] = {}
    for v in labels:
        out[v] = out.get(v, 0) + 1
    return dict(sorted(out.items(), key=lambda kv: -kv[1]))


def vocab(labels: list[str]) -> list[str]:
    """Stable index order: by descending frequency, ties broken alphabetically."""
    return list(counts(labels).keys())


def build_overlay(fit: dict, latent: np.ndarray, domains, tasks, types) -> list[dict]:
    """Project the models WE have fingerprinted (theta-encoder registry) into the
    atlas space and label each by its nearest population neighbour. This is the
    'named fork': the published atlas is deliberately anonymous, so the name layer
    comes from latents we generate ourselves."""
    if not REGISTRY.exists():
        return []
    reg = json.loads(REGISTRY.read_text())
    out: list[dict] = []
    lnorm = np.linalg.norm(latent, axis=1)
    for name, ent in reg.items():
        if name.startswith("_") or not isinstance(ent, dict):
            continue        # registry metadata keys (e.g. _note_*) are not models
        lp = ent.get("latent")
        if not lp or not Path(lp).exists():
            continue
        q = np.load(lp).astype(np.float32).reshape(-1)
        if q.shape[0] != latent.shape[1]:
            print(f"overlay: {name} latent has {q.shape[0]} dims, skipping", file=sys.stderr)
            continue
        xy = project(fit, q[None, :])[0]
        # cosine, matching thetakit.nearest() (our latents live in the SAME scale's space)
        sim = (latent @ q) / np.clip(lnorm * float(np.linalg.norm(q)), 1e-12, None)
        j = int(sim.argmax())
        out.append({
            "name": name,
            "model": ent.get("model", ""),
            "x": int(round(xy[0] * 4095.0)), "y": int(round(xy[1] * 4095.0)),
            "nn_domain": domains[j], "nn_task": tasks[j], "nn_type": types[j],
            "nn_cos": round(float(sim[j]), 4),
        })
    return out


def build_map(scale: str, out: Path, max_points: int) -> None:
    latent, idx, domains, tasks, types = load(scale)
    n = latent.shape[0]
    print(f"loaded {n} rows from Theta-{scale}", file=sys.stderr)

    print("computing PCA(2)…", file=sys.stderr)
    xy, fit = pca2(latent)
    coords = np.round(xy * 4095.0).astype(np.int32)

    print("scoring nearest-neighbour agreement…", file=sys.stderr)
    nn_same_domain = nn_agreement(latent, domains)
    nn_same_task = nn_agreement(latent, tasks)

    dom_vocab, task_vocab, type_vocab = vocab(domains), vocab(tasks), vocab(types)
    di = {v: i for i, v in enumerate(dom_vocab)}
    ti = {v: i for i, v in enumerate(task_vocab)}
    mi = {v: i for i, v in enumerate(type_vocab)}

    order = np.arange(n)
    if max_points and max_points < n:
        # Deterministic, proportional thinning per domain so the density stays
        # faithful and rare domains (e.g. tabular=13) survive.
        rng = np.random.default_rng(1)
        dom_arr = np.array(domains)
        keep: list[int] = []
        for d in dom_vocab:
            members = order[dom_arr == d]
            quota = max(1, round(max_points * len(members) / n))
            quota = min(quota, len(members))
            keep.extend(rng.choice(members, size=quota, replace=False).tolist())
        order = np.array(sorted(keep))
        print(f"thinned to {len(order)} points", file=sys.stderr)

    points = [
        [int(coords[i, 0]), int(coords[i, 1]), di[domains[i]], ti[tasks[i]], mi[types[i]]]
        for i in order
    ]

    mine = build_overlay(fit, latent, domains, tasks, types)
    print(f"overlaid {len(mine)} of our own models", file=sys.stderr)

    # Coverage of the population's labelled clusters by the models WE fingerprinted.
    # Recomputed on every rebuild, so the atlas stats grow as we encode more models.
    anchored_types = sorted({m["nn_type"] for m in mine if m.get("nn_type")})
    type_counts = counts(types)
    typed_total = sum(type_counts.values()) or 1
    typed_hits = sum(type_counts.get(t, 0) for t in anchored_types)
    cosines = sorted(float(m["nn_cos"]) for m in mine if m.get("nn_cos") is not None)
    anchors = {
        "fingerprinted": len(mine),
        "types_anchored": len(anchored_types),
        "types_total": len(type_vocab),
        "domains_anchored": len({m["nn_domain"] for m in mine if m.get("nn_domain")}),
        "domains_total": len(dom_vocab),
        "typed_coverage": round(typed_hits / typed_total, 4),
        "median_nn_cos": (round(cosines[len(cosines) // 2], 4) if cosines else None),
    }

    doc = {
        "version": 1,
        "generated_at": _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "scale": scale,
        "source": DATASET,
        "source_url": "https://huggingface.co/datasets/" + DATASET,
        "attribution": "Theta embeddings — Weight Space Labs (weightspacelabs.ai/theta), MIT",
        "projection": "PCA (2 components) of the L2-normalised 128-d latents",
        "total": int(n),
        "shown": int(len(order)),
        "domains": dom_vocab,
        "task_groups": task_vocab,
        "model_types": type_vocab,
        "counts": {
            "domain": counts(domains),
            "task_group": counts(tasks),
        },
        "stats": {
            "nn_same_domain": round(nn_same_domain, 4),
            "nn_same_task_group": round(nn_same_task, 4),
            "anchors": anchors,
        },
        "points": points,
        "mine": mine,
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(doc, separators=(",", ":")))
    print(f"wrote {out} ({out.stat().st_size/1024:.0f} KiB, {len(points)} points, "
          f"nn_same_domain={nn_same_domain:.3f})", file=sys.stderr)


def load_query_latent(args, latent) -> np.ndarray:
    if args.idx is not None:
        return latent[args.idx].astype(np.float32)
    p = Path(args.latent)
    if p.suffix == ".npy":
        return np.load(p).astype(np.float32).reshape(-1)
    return np.asarray(json.loads(p.read_text()), dtype=np.float32).reshape(-1)


def run_nearest(scale: str, args) -> None:
    latent, idx, domains, tasks, types = load(scale)
    q = load_query_latent(args, latent)
    if q.shape[0] != latent.shape[1]:
        sys.exit(f"query latent has {q.shape[0]} dims; expected {latent.shape[1]}")
    d = ((latent - q[None, :]) ** 2).sum(-1)
    if args.idx is not None:
        d[args.idx] = np.inf  # exclude the query itself
    order = np.argsort(d)[: args.k]
    print(f"# nearest neighbours in Theta-{scale} (n={latent.shape[0]})")
    for rank, i in enumerate(order, 1):
        print(f"{rank:3d}  idx={idx[i]:<6d} dist={d[i]**0.5:8.4f}  "
              f"domain={domains[i]:<12s} task={tasks[i]:<14s} type={types[i]}")


THETA_HOME = Path.home() / "hermes" / "theta-encoder"


def run_embed(args) -> None:
    """Encode a checkpoint with the local Theta-200M encoder and look its
    neighbours up in the population. Shells out to ~/hermes/theta-encoder so
    this script stays dependency-light (it never imports torch)."""
    py = THETA_HOME / ".venv" / "bin" / "python"
    cli = THETA_HOME / "thetacli.py"
    if not py.exists() or not cli.exists():
        sys.exit(f"encoder not installed at {THETA_HOME} (need .venv/ and thetacli.py)")
    cmd = [str(py), str(cli), "embed", args.model, "-k", str(args.k)]
    if args.name:
        cmd += ["--name", args.name]
    if args.out:
        cmd += ["--out", args.out]
    if getattr(args, "stream", False):
        cmd += ["--stream"]
    if getattr(args, "gguf", None):
        cmd += ["--gguf", args.gguf]
    raise SystemExit(subprocess.call(cmd, cwd=str(THETA_HOME)))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    m = sub.add_parser("map", help="build docs/data/theta-atlas.json")
    m.add_argument("--scale", choices=SCALES, default="200M")
    m.add_argument("--out", default=str(DEFAULT_OUT))
    m.add_argument("--max-points", type=int, default=0,
                   help="thin the map to N points (0 = keep all 50k)")

    nn = sub.add_parser("nearest", help="nearest neighbours of a latent vector")
    nn.add_argument("--scale", choices=SCALES, default="200M")
    nn.add_argument("--idx", type=int, default=None, help="atlas row index")
    nn.add_argument("--latent", default=None, help="path to a .npy or .json 128-d vector")
    nn.add_argument("-k", type=int, default=20)

    em = sub.add_parser("embed", help="encode a HF checkpoint with Theta; list its neighbours")
    em.add_argument("model", nargs="?", help="HF repo id or local path to a safetensors checkpoint")
    em.add_argument("--name", default=None, help="register under this name (theta-encoder registry)")
    em.add_argument("--out", default=None, help="where to write the 128-d .npy latent")
    em.add_argument("-k", type=int, default=10)
    em.add_argument("--stream", action="store_true",
                    help="stream the token grid (7B+: ~8x less peak RAM, and a 27B does not fit otherwise)")
    em.add_argument("--gguf", default=None,
                    help="fingerprint this GGUF file instead (no HF load; run it on the 64-core host)")

    args = ap.parse_args()
    if args.cmd == "map":
        build_map(args.scale, Path(args.out), args.max_points)
    elif args.cmd == "nearest":
        if args.idx is None and args.latent is None:
            sys.exit("nearest needs --idx or --latent")
        run_nearest(args.scale, args)
    elif args.cmd == "embed":
        run_embed(args)


if __name__ == "__main__":
    main()
