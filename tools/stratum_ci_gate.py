#!/usr/bin/env python3
"""Universal STRATUM Optical Prism Pre-CI & GitHub Actions Gate (fleet_ci_gate.py).

Zero external dependencies (Python 3.10+ stdlib). Works identically on Windows,
macOS, Linux self-hosted runners, and GitHub-hosted runners.

Subcommands:
  plan          Compute job skip matrix + exact STRATUM Optical Prism test filters
                (writes GitHub Actions outputs when --github-output is passed).
  pre-push      Required local pre-CI gate (invoked by git pre-push hook). Blocks
                push on STRATUM fracture/RLS breaks or failing selected tests.
  install-hook  Install the required git pre-push hook in a repo (or globally via
                --global-hooks-dir).
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import os
import pathlib
import re
import shlex
import shutil
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request
from typing import Any

DEFAULT_STRATUM_URL = os.environ.get("STRATUM_API_URL", "http://127.0.0.1:4220").rstrip("/")
DEFAULT_TIMEOUT_SECS = float(os.environ.get("STRATUM_TIMEOUT_SECS", "8"))

# Any modification to these manifests, lockfiles, workflows, schemas, or build configs
# MUST escalate from `direct` to `safe` so dependency/build/CI regressions are never missed.
ALWAYS_SAFE_GLOBS: tuple[str, ...] = (
    "Cargo.toml",
    "Cargo.lock",
    "**/Cargo.toml",
    "**/Cargo.lock",
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "**/package.json",
    "**/package-lock.json",
    "pyproject.toml",
    "**/pyproject.toml",
    "requirements*.txt",
    "**/requirements*.txt",
    "rust-toolchain*",
    "**/tauri.conf.json",
    "**/build.rs",
    ".github/workflows/*",
    ".github/actions/**",
    "Dockerfile*",
    "**/Dockerfile*",
    "*.sql",
    "**/*.sql",
    "tsconfig*.json",
    "**/tsconfig*.json",
    "vitest.config.*",
    "**/vitest.config.*",
    "playwright.config.*",
    "**/playwright.config.*",
    "pytest.ini",
    "tools/release.py",
    "tools/stratum_ci_gate.py",
    ".fleet-ci.json",
)

DOC_ONLY_GLOBS: tuple[str, ...] = (
    "docs/**",
    "*.md",
    "**/*.md",
    "LICENSE*",
    "NOTICE*",
    ".gitignore",
)

GENERIC_RUST_STEMS: frozenset[str] = frozenset(
    {"lib", "main", "mod", "types", "error", "errors", "utils", "util", "helpers", "config", "common", "shared"}
)

DEFAULT_SUBSYSTEMS: dict[str, dict[str, Any]] = {
    "portability": {
        "paths": ["**"],
        "always": True,
        "exclude_doc_only": False,
    },
    "secrets": {
        "paths": ["**"],
        "always": True,
        "exclude_doc_only": False,
    },
    "docs": {
        "paths": ["docs/**", "book.toml", "*.md"],
    },
    "rust_hub": {
        "paths": [
            "Cargo.toml",
            "Cargo.lock",
            "crates/**",
            "src/**",
            "rust-toolchain*",
            ".github/workflows/ci.yml",
            "tools/stratum_ci_gate.py",
        ],
    },
    "app_frontend": {
        "paths": [
            "app/src/**",
            "app/public/**",
            "app/index.html",
            "app/package.json",
            "app/package-lock.json",
            "app/vite.config.*",
            "app/vitest.config.*",
            "app/tsconfig*.json",
            "app/eslint*",
            "web/**",
            ".github/workflows/ci.yml",
        ],
    },
    "connectors": {
        "paths": [
            "connectors/**",
            "crates/harness-core/**",
            "crates/harness-server/**",
            "Cargo.toml",
            "Cargo.lock",
            ".github/workflows/ci.yml",
        ],
    },
    "sdk_python": {
        "paths": ["sdk/python/**", ".github/workflows/ci.yml"],
    },
    "sdk_typescript": {
        "paths": ["sdk/typescript/**", ".github/workflows/ci.yml"],
    },
    "win_shell": {
        "paths": [
            "app/src-tauri/**",
            "app/scripts/**",
            "app/src/**",
            "app/package.json",
            "app/package-lock.json",
            "crates/**",
            "Cargo.toml",
            "Cargo.lock",
            ".github/workflows/ci.yml",
        ],
    },
    "mac_shell": {
        "paths": [
            "app/src-tauri/**",
            "app/scripts/**",
            "app/package.json",
            "app/package-lock.json",
            "crates/harness-core/src/secrets*",
            "crates/harness-core/src/launch*",
            "crates/harness-core/src/keychain*",
            "crates/harness-core/src/macos*",
            "crates/harness-core/src/platform*",
            "crates/harness-core/src/http*",
            "crates/harness-core/src/routes*",
            "crates/harness-core/src/access*",
            "crates/harness-core/src/auth*",
            "crates/harness-core/src/brains*",
            "crates/harness-core/tests/api.rs",
            "Cargo.toml",
            "Cargo.lock",
            ".github/workflows/ci.yml",
        ],
    },
}

DEFAULT_BRANCH_NAMES: frozenset[str] = frozenset({"main", "master", "refs/heads/main", "refs/heads/master"})


def _run_git(repo_dir: pathlib.Path, args: list[str], check: bool = False) -> tuple[int, str, str]:
    proc = subprocess.run(
        ["git", "-C", str(repo_dir), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if check and proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed ({proc.returncode}): {proc.stderr.strip()}")
    return proc.returncode, proc.stdout, proc.stderr


def detect_repo_name(repo_dir: pathlib.Path, explicit: str | None = None) -> str:
    if explicit and explicit.strip():
        return explicit.strip().split("/")[-1]
    gh_repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    if gh_repo:
        return gh_repo.split("/")[-1]
    rc, out, _ = _run_git(repo_dir, ["remote", "get-url", "origin"])
    if rc == 0 and out.strip():
        url = out.strip().rstrip("/")
        if url.endswith(".git"):
            url = url[:-4]
        name = url.split("/")[-1].split(":")[-1]
        if name:
            return name
    return repo_dir.resolve().name


def resolve_ref(repo_dir: pathlib.Path, ref: str) -> str | None:
    if not ref or set(ref) == {"0"}:
        return None
    rc, out, _ = _run_git(repo_dir, ["rev-parse", "--verify", f"{ref}^{{commit}}"])
    return out.strip() if rc == 0 and out.strip() else None


def detect_base_head(
    repo_dir: pathlib.Path,
    base_arg: str | None,
    head_arg: str | None,
) -> tuple[str | None, str]:
    head = resolve_ref(repo_dir, head_arg or "HEAD") or "HEAD"
    if base_arg:
        resolved_base = resolve_ref(repo_dir, base_arg)
        if resolved_base:
            return resolved_base, head
    # GitHub Actions PR / push context
    gh_base_ref = os.environ.get("GITHUB_BASE_REF", "").strip()
    if gh_base_ref:
        for cand in (f"origin/{gh_base_ref}", gh_base_ref):
            r = resolve_ref(repo_dir, cand)
            if r:
                rc, mb, _ = _run_git(repo_dir, ["merge-base", r, head])
                return (mb.strip() if rc == 0 and mb.strip() else r), head
    for cand in ("origin/main", "origin/master", "main", "master", "HEAD~1"):
        r = resolve_ref(repo_dir, cand)
        if r and r != head:
            rc, mb, _ = _run_git(repo_dir, ["merge-base", r, head])
            return (mb.strip() if rc == 0 and mb.strip() else r), head
    return resolve_ref(repo_dir, "HEAD~1"), head


def collect_changed_files(
    repo_dir: pathlib.Path,
    base: str | None,
    head: str,
    include_working_tree: bool = False,
) -> list[tuple[str, str]]:
    """Return list of (status_letter, posix_rel_path) for changed files."""
    changes: dict[str, str] = {}
    if base and base != head:
        rc, out, _ = _run_git(repo_dir, ["diff", "--name-status", f"{base}..{head}"])
        if rc == 0:
            for ln in out.splitlines():
                parts = ln.split("\t")
                if len(parts) < 2:
                    continue
                st = parts[0].strip()
                if st.startswith(("R", "C")) and len(parts) >= 3:
                    # Treat rename as delete old + add new so callers of old path are never missed
                    changes[parts[1].replace("\\", "/")] = "D"
                    changes[parts[2].replace("\\", "/")] = "A"
                else:
                    changes[parts[1].replace("\\", "/")] = st[0]
    if include_working_tree:
        rc, out, _ = _run_git(repo_dir, ["status", "--porcelain=v1", "-uall"])
        if rc == 0:
            for ln in out.splitlines():
                if len(ln) < 4:
                    continue
                code = ln[:2]
                path = ln[3:].strip()
                if " -> " in path:
                    old_p, new_p = path.split(" -> ", 1)
                    changes[old_p.replace("\\", "/")] = "D"
                    changes[new_p.replace("\\", "/")] = "A"
                else:
                    st = "D" if "D" in code else ("A" if "?" in code or "A" in code else "M")
                    changes[path.replace("\\", "/")] = st
    return sorted((st, p) for p, st in changes.items())


def _match_glob(path: str, pattern: str) -> bool:
    norm = path.replace("\\", "/").lstrip("/")
    pat = pattern.replace("\\", "/").lstrip("/")
    if pat == "**":
        return True
    if pat.startswith("**/"):
        sub = pat[3:]
        if fnmatch.fnmatch(norm, sub) or fnmatch.fnmatch(norm, pat):
            return True
    if pat.endswith("/**"):
        prefix = pat[:-3].rstrip("/")
        return norm == prefix or norm.startswith(prefix + "/")
    # Convert glob to regex for exact ** semantics
    escaped = ""
    i = 0
    while i < len(pat):
        if pat[i : i + 2] == "**":
            if i + 2 < len(pat) and pat[i + 2] == "/":
                escaped += r"(?:.*/)?"
                i += 3
            else:
                escaped += r".*"
                i += 2
        elif pat[i] == "*":
            escaped += r"[^/]*"
            i += 1
        elif pat[i] == "?":
            escaped += r"[^/]"
            i += 1
        else:
            escaped += re.escape(pat[i])
            i += 1
    return re.fullmatch(escaped, norm) is not None


def _any_match(path: str, patterns: tuple[str, ...] | list[str]) -> bool:
    return any(_match_glob(path, p) for p in patterns)


def load_repo_config(repo_dir: pathlib.Path) -> dict[str, Any]:
    cfg_path = repo_dir / ".fleet-ci.json"
    if cfg_path.is_file():
        try:
            return json.loads(cfg_path.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {}


def build_files_overlay(
    repo_dir: pathlib.Path,
    repo_name: str,
    changed_files: list[tuple[str, str]],
    head: str,
    include_working_tree: bool,
    max_files: int = 120,
    max_file_bytes: int = 512 * 1024,
) -> tuple[dict[str, str | None], bool]:
    """Build exact STRATUM `files` overlay (`{repo/path: content | None}`).
    Returns `(overlay, overflowed)`."""
    overlay: dict[str, str | None] = {}
    if len(changed_files) > max_files:
        return overlay, True
    for st, rel in changed_files:
        key = f"{repo_name}/{rel}"
        if st == "D":
            overlay[key] = None
            continue
        if include_working_tree:
            disk = repo_dir / rel
            if not disk.is_file():
                overlay[key] = None
                continue
            raw = disk.read_bytes()
        else:
            proc = subprocess.run(
                ["git", "-C", str(repo_dir), "show", f"{head}:{rel}"],
                capture_output=True,
            )
            if proc.returncode != 0:
                continue
            raw = proc.stdout
        if len(raw) > max_file_bytes or b"\x00" in raw[:4096]:
            continue
        overlay[key] = raw.decode("utf-8", errors="replace")
    return overlay, False


def _wsl_curl_exe() -> str | None:
    if os.name == "posix" and pathlib.Path("/mnt/c/Windows/System32/curl.exe").is_file():
        return "/mnt/c/Windows/System32/curl.exe"
    return None


def _http_post_json(url: str, body: dict[str, Any], timeout: float) -> dict[str, Any]:
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError:
        raise
    except Exception:
        curl_exe = _wsl_curl_exe()
        if not curl_exe or not ("127.0.0.1" in url or "localhost" in url):
            raise
        proc = subprocess.run(
            [
                curl_exe, "-sS", "--max-time", str(max(1, int(timeout))),
                "-w", "\n%{http_code}", "-X", "POST",
                "-H", "Content-Type: application/json",
                "-H", "Accept: application/json",
                "--data-binary", "@-", url,
            ],
            input=data,
            capture_output=True,
            timeout=timeout + 3,
        )
        if proc.returncode != 0:
            raise ConnectionError(proc.stderr.decode("utf-8", "replace").strip() or f"curl.exe rc={proc.returncode}")
        out = proc.stdout.decode("utf-8", "replace")
        body_txt, _, code_txt = out.rpartition("\n")
        status = int(code_txt.strip()) if code_txt.strip().isdigit() else 500
        if status >= 400:
            raise urllib.error.HTTPError(url, status, f"HTTP {status}", {}, None)
        return json.loads(body_txt)


def probe_pr_gauntlet(url: str | None = None, timeout: float = 3.0) -> dict[str, Any]:
    """Optional CT 104 pr-gauntlet (:4340) pre-check; strictly non-blocking if unreachable."""
    base = (url or os.environ.get("PR_GAUNTLET_URL") or "http://127.0.0.1:4340").rstrip("/")
    health_url = f"{base}/api/health"
    try:
        with urllib.request.urlopen(health_url, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return {"reachable": True, "status": data.get("status", "ok"), "url": base}
    except Exception as exc:
        return {"reachable": False, "status": "skipped_unreachable", "url": base, "detail": str(exc)[:160]}


def query_stratum(
    stratum_url: str,
    repo_name: str,
    base: str | None,
    head: str,
    overlay: dict[str, str | None],
    include_working_tree: bool,
    timeout: float,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, str]:
    """Query STRATUM `/api/gate` and `/api/fracture`.
    Prefers exact `branch` SHA diff when the mirror already has both commits;
    falls back seamlessly to exact `files` overlay for brand-new/uncommitted diffs."""
    base_url = stratum_url.rstrip("/")
    req_body: dict[str, Any] | None = None
    mode = "none"

    if not include_working_tree and base and head and base != head:
        branch_req = {"branch": {"repo": repo_name, "base": base, "head": head}}
        try:
            gate = _http_post_json(f"{base_url}/api/gate", branch_req, timeout)
            fracture = _http_post_json(f"{base_url}/api/fracture", branch_req, timeout)
            return gate, fracture, "branch"
        except urllib.error.HTTPError:
            # Mirror doesn't have these brand-new commits yet -> fall through to exact files overlay!
            pass
        except Exception:
            return None, None, "unreachable"

    if overlay:
        req_body = {"repo": repo_name, "files": overlay}
        mode = "files_overlay"
    else:
        return None, None, "empty_overlay"

    try:
        gate = _http_post_json(f"{base_url}/api/gate", req_body, timeout)
        fracture = _http_post_json(f"{base_url}/api/fracture", req_body, timeout)
        return gate, fracture, mode
    except Exception:
        return None, None, "unreachable"


def extract_selected_tests_by_framework(
    gate: dict[str, Any],
    repo_name: str,
    tier: str,
) -> dict[str, list[dict[str, Any]]]:
    """Group STRATUM-selected tests for `repo_name` at `tier` by framework."""
    tests_list: list[dict[str, Any]] = gate.get("tests") or []
    runners_list: list[dict[str, Any]] = gate.get("runners") or []
    sel_ids: list[int] = ((gate.get("selections") or {}).get(tier) or {}).get("tests") or []

    tid_to_fw: dict[int, str] = {}
    for r in runners_list:
        if r.get("repo") != repo_name:
            continue
        fw = str(r.get("framework") or "")
        for tid in r.get("tests") or []:
            tid_to_fw[int(tid)] = fw

    grouped: dict[str, list[dict[str, Any]]] = {}
    prefix = f"test::{repo_name}::"
    for tid in sel_ids:
        if not (0 <= tid < len(tests_list)):
            continue
        item = tests_list[tid]
        item_id = str(item.get("id") or "")
        if not item_id.startswith(prefix):
            continue
        fw = tid_to_fw.get(tid, "")
        if not fw:
            continue
        rel_path = item_id[len(prefix) :]
        grouped.setdefault(fw, []).append(
            {
                "id": item_id,
                "path": rel_path,
                "title": item.get("title") or "",
                "selector": item.get("selector") or rel_path,
                "seconds": item.get("seconds") or 0.0,
            }
        )
    return grouped


def build_cargo_nextest_filter(
    cargo_tests: list[dict[str, Any]],
    changed_files: list[tuple[str, str]],
) -> str:
    """Build a conservative, zero-false-negative `cargo nextest -E` filter expression."""
    clauses: list[str] = []
    seen: set[str] = set()

    def add(expr: str) -> None:
        if expr not in seen:
            seen.add(expr)
            clauses.append(expr)

    # 1. Include every STRATUM Optical Prism selected cargo test
    for t in cargo_tests:
        rel = t["path"].replace("\\", "/")
        sel = str(t.get("selector") or "").strip()
        m_int = re.match(r"^crates/([^/]+)/tests/([^/]+)\.rs$", rel)
        m_src = re.match(r"^crates/([^/]+)/src/(.+)\.rs$", rel)
        m_root_int = re.match(r"^tests/([^/]+)\.rs$", rel)
        if m_int:
            pkg, bin_name = m_int.group(1), m_int.group(2)
            add(f"(package({pkg}) & binary({bin_name}))")
        elif m_root_int:
            add(f"binary({m_root_int.group(1)})")
        elif m_src:
            # Running the full touched crate (`package(<pkg>)`) eliminates dynamic-dispatch
            # and HTTP-route integration-test false negatives while skipping untouched crates.
            add(f"package({m_src.group(1)})")
        elif sel and sel not in GENERIC_RUST_STEMS:
            add(f"test({sel})")

    # 2. Always include touched Rust crate sources (package-level = 0% false negatives)
    #    and directly edited integration test files.
    for st, rel in changed_files:
        if st == "D":
            continue
        m_src = re.match(r"^crates/([^/]+)/src/.+\.rs$", rel)
        m_int = re.match(r"^crates/([^/]+)/tests/([^/]+)\.rs$", rel)
        if m_src:
            add(f"package({m_src.group(1)})")
        elif m_int:
            add(f"(package({m_int.group(1)}) & binary({m_int.group(2)}))")
        elif re.match(r"^tests/([^/]+)\.rs$", rel):
            add(f"binary({pathlib.PurePosixPath(rel).stem})")

    return " | ".join(clauses)


def compute_plan(
    repo_dir: pathlib.Path,
    *,
    repo_name: str | None = None,
    base: str | None = None,
    head: str | None = None,
    event_name: str = "pull_request",
    ref_name: str = "",
    stratum_url: str = DEFAULT_STRATUM_URL,
    timeout: float = DEFAULT_TIMEOUT_SECS,
    include_working_tree: bool = False,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    rname = detect_repo_name(repo_dir, repo_name)
    resolved_base, resolved_head = detect_base_head(repo_dir, base, head)
    changed_files = collect_changed_files(repo_dir, resolved_base, resolved_head, include_working_tree)
    repo_cfg = load_repo_config(repo_dir)

    always_safe_globs = tuple(repo_cfg.get("always_safe_globs", [])) + ALWAYS_SAFE_GLOBS
    subsystems_cfg = dict(DEFAULT_SUBSYSTEMS)
    for k, v in (repo_cfg.get("subsystems") or {}).items():
        subsystems_cfg[k] = v

    force_safe_reasons: list[str] = []
    if event_name in ("push", "workflow_dispatch") and (
        ref_name in DEFAULT_BRANCH_NAMES or ref_name.startswith(("v", "refs/tags/v"))
    ):
        force_safe_reasons.append(f"protected_ref:{ref_name or event_name}")

    non_doc_changed: list[tuple[str, str]] = []
    for st, rel in changed_files:
        if not _any_match(rel, DOC_ONLY_GLOBS):
            non_doc_changed.append((st, rel))
        if _any_match(rel, always_safe_globs):
            force_safe_reasons.append(f"manifest_or_config:{rel}")
        if st == "D" and not _any_match(rel, DOC_ONLY_GLOBS):
            force_safe_reasons.append(f"deleted_source:{rel}")

    # Query STRATUM Optical Prism & Fracture (skip only when zero files changed)
    overlay, overflowed = build_files_overlay(
        repo_dir, rname, changed_files, resolved_head, include_working_tree
    )
    if overflowed:
        force_safe_reasons.append(f"large_diff:{len(changed_files)}_files")

    gate, fracture, stratum_mode = (None, None, "no_changes")
    if changed_files and not overflowed:
        gate, fracture, stratum_mode = query_stratum(
            stratum_url, rname, resolved_base, resolved_head, overlay, include_working_tree, timeout
        )

    stratum_used = gate is not None and fracture is not None
    # Verify the target repo is actually indexed in STRATUM; unknown future repos MUST fall back
    # cleanly rather than reading another repo's graph!
    if stratum_used and gate is not None:
        indexed_repos = {str(r.get("repo") or "") for r in (gate.get("runners") or [])}
        if indexed_repos and rname not in indexed_repos:
            stratum_used = False
            stratum_mode = "repo_not_indexed"
            gate = None
            fracture = None

    fracture_safe = True
    fracture_breaks: list[dict[str, Any]] = []
    rls_regressions: list[dict[str, Any]] = []
    gaps = 0
    edited_symbols = 0
    direct_est_sec = 0.0
    safe_est_sec = 0.0
    cross_repo_bolts: list[dict[str, Any]] = []

    if stratum_used:
        assert gate is not None and fracture is not None
        fracture_safe = bool(fracture.get("safe", True))
        fracture_breaks = [
            f for f in (fracture.get("findings") or []) if f.get("severity") == "break"
        ]
        cross_repo_bolts = list(fracture.get("bolts") or [])
        for uid, shield in (fracture.get("rls") or {}).items():
            if isinstance(shield, dict) and shield.get("safe") is False:
                rls_regressions.append({"subject": uid, "shield": shield})
        gaps = int(gate.get("gaps") or 0)
        edited_symbols = len(gate.get("edited") or [])
        direct_est_sec = float(((gate.get("selections") or {}).get("direct") or {}).get("seconds") or 0.0)
        safe_est_sec = float(((gate.get("selections") or {}).get("safe") or {}).get("seconds") or 0.0)

        if gaps > 0:
            force_safe_reasons.append(f"stratum_coverage_gaps:{gaps}")
        if not fracture_safe:
            force_safe_reasons.append(f"stratum_fracture_breaks:{len(fracture_breaks)}")
        if rls_regressions:
            force_safe_reasons.append(f"stratum_rls_regressions:{len(rls_regressions)}")
        # Critical anti-false-negative invariant: ANY non-doc file change (including future
        # languages like .cu/.zig/.sh) where STRATUM parsed 0 edited symbols MUST escalate to safe.
        if non_doc_changed and edited_symbols == 0:
            force_safe_reasons.append("code_changed_zero_parsed_symbols")
    elif changed_files:
        force_safe_reasons.append(f"stratum_{stratum_mode}")

    # Determine effective tier
    if not changed_files:
        tier = "empty"
    elif not stratum_used:
        tier = "fallback"
    elif force_safe_reasons:
        tier = "safe"
    else:
        tier = "direct"

    # Compute subsystem run flags from changed files + STRATUM *direct* impact ONLY
    # (never let repo-wide `safe` sweep activate completely untouched subsystems like Rust on a TS edit!).
    doc_only = bool(changed_files) and len(non_doc_changed) == 0
    direct_by_fw = (
        extract_selected_tests_by_framework(gate, rname, "direct")
        if stratum_used and gate is not None
        else {}
    )

    run_flags: dict[str, bool] = {}
    for name, spec in subsystems_cfg.items():
        if spec.get("always"):
            run_flags[name] = True
            continue
        if not changed_files:
            run_flags[name] = event_name == "workflow_dispatch"
            continue
        if doc_only and name != "docs":
            run_flags[name] = False
            continue
        matched = any(_any_match(rel, spec.get("paths") or []) for _, rel in changed_files)
        run_flags[name] = matched

    # Only activate an *untouched* subsystem if STRATUM reported an actual fracture finding
    # targeting a file inside that subsystem (prevents false cross-language stem collisions
    # such as `connectors/openresponses/bridge.mjs` matching Rust `browser_bridge.rs`).
    for finding in fracture_breaks:
        fpath = str(finding.get("file") or finding.get("path") or "").replace("\\", "/")
        if fpath.startswith(f"{rname}/"):
            fpath = fpath[len(rname) + 1 :]
        if fpath:
            for name, spec in subsystems_cfg.items():
                if not run_flags.get(name) and _any_match(fpath, spec.get("paths") or []):
                    run_flags[name] = True

    # Build targeted test filters ONLY when tier == "direct" (safe/fallback runs full touched subsystem!)
    cargo_filter = ""
    vitest_files: list[str] = []
    node_files: list[str] = []
    pytest_files: list[str] = []

    if tier == "direct":
        cargo_filter = build_cargo_nextest_filter(direct_by_fw.get("cargo", []), changed_files)
        for t in direct_by_fw.get("vitest", []):
            p = t["path"]
            vitest_files.append(p[4:] if p.startswith("app/") else p)
        for t in direct_by_fw.get("node", []):
            node_files.append(t["path"])
        for t in direct_by_fw.get("pytest", []):
            pytest_files.append(t["path"])

        if run_flags.get("rust_hub") and not cargo_filter:
            force_safe_reasons.append("empty_cargo_filter_escalation")
            tier = "safe"

    # Build macOS-only test filter so M1 Pro NEVER duplicates 70 Linux hub tests
    # Runs macOS/unix-specific tests (`only_the_owner_can_read_the_hubs_data`, keychain, launch)
    # plus `app/src-tauri` clippy/test!
    macos_nextest_filter = (
        "test(/only_the_owner|keychain|launch_agent|macos|unix|tray|menubar/)"
    )

    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    gate_ok = fracture_safe and len(rls_regressions) == 0

    return {
        "repo": rname,
        "base": resolved_base,
        "head": resolved_head,
        "event": event_name,
        "ref": ref_name,
        "changed_count": len(changed_files),
        "changed_files": [f"{st}:{p}" for st, p in changed_files[:80]],
        "doc_only": doc_only,
        "stratum_url": stratum_url,
        "stratum_used": stratum_used,
        "stratum_mode": stratum_mode,
        "gate_ok": gate_ok,
        "fracture_safe": fracture_safe,
        "fracture_breaks": fracture_breaks[:10],
        "rls_regressions": rls_regressions[:10],
        "cross_repo_bolts": len(cross_repo_bolts),
        "edited_symbols": edited_symbols,
        "gaps": gaps,
        "tier": tier,
        "force_safe_reasons": sorted(set(force_safe_reasons)),
        "est_direct_seconds": direct_est_sec,
        "est_safe_seconds": safe_est_sec,
        "run": run_flags,
        "filters": {
            "cargo_nextest": cargo_filter if tier == "direct" else "",
            "macos_nextest": macos_nextest_filter,
            "vitest_files": sorted(set(vitest_files)) if tier == "direct" else [],
            "node_files": sorted(set(node_files)) if tier == "direct" else [],
            "pytest_files": sorted(set(pytest_files)) if tier == "direct" else [],
        },
        "elapsed_ms": elapsed_ms,
    }


def write_github_outputs(plan: dict[str, Any], out_path: pathlib.Path) -> None:
    lines: list[str] = [
        f"tier={plan['tier']}",
        f"stratum_used={'true' if plan['stratum_used'] else 'false'}",
        f"stratum_mode={plan['stratum_mode']}",
        f"gate_ok={'true' if plan['gate_ok'] else 'false'}",
        f"fracture_safe={'true' if plan['fracture_safe'] else 'false'}",
        f"gaps={plan['gaps']}",
        f"edited_symbols={plan['edited_symbols']}",
        f"doc_only={'true' if plan['doc_only'] else 'false'}",
        f"cargo_nextest_filter={plan['filters']['cargo_nextest']}",
        f"macos_nextest_filter={plan['filters']['macos_nextest']}",
        f"vitest_files={' '.join(plan['filters']['vitest_files'])}",
        f"node_files={' '.join(plan['filters']['node_files'])}",
        f"pytest_files={' '.join(plan['filters']['pytest_files'])}",
    ]
    if isinstance(plan.get("gauntlet"), dict):
        lines.append(f"gauntlet_status={plan['gauntlet'].get('status', 'skipped')}")
    for sub, enabled in sorted(plan["run"].items()):
        lines.append(f"run_{sub}={'true' if enabled else 'false'}")
    with out_path.open("a", encoding="utf-8", newline="\n") as fh:
        fh.write("\n".join(lines) + "\n")


def load_local_sccache_env() -> dict[str, str]:
    env = dict(os.environ)
    cfg = pathlib.Path.home() / ".config" / "fleet-ci" / "sccache.env"
    if cfg.is_file():
        for ln in cfg.read_text(encoding="utf-8", errors="replace").splitlines():
            if "=" in ln and not ln.lstrip().startswith("#"):
                k, v = ln.split("=", 1)
                env.setdefault(k.strip(), v.strip())
        scc = shutil.which("sccache")
        if scc:
            env.setdefault("RUSTC_WRAPPER", scc)
            env.setdefault("CARGO_INCREMENTAL", "0")
    return env


def run_pre_push(
    repo_dir: pathlib.Path,
    *,
    repo_name: str | None,
    base: str | None,
    head: str | None,
    stratum_url: str,
    dry_run: bool = False,
) -> int:
    if os.environ.get("FLEET_CI_SKIP") == "1":
        print("[fleet-ci-gate] WARNING: FLEET_CI_SKIP=1 set; bypassing local pre-push gate.", file=sys.stderr)
        return 0

    plan = compute_plan(
        repo_dir,
        repo_name=repo_name,
        base=base,
        head=head,
        event_name="pull_request",
        stratum_url=stratum_url,
        include_working_tree=False,
    )
    print(
        f"[fleet-ci-gate] repo={plan['repo']} mode={plan['stratum_mode']} "
        f"tier={plan['tier']} changed={plan['changed_count']} edited_symbols={plan['edited_symbols']} "
        f"gaps={plan['gaps']} fracture_safe={plan['fracture_safe']} ({plan['elapsed_ms']}ms)"
    )
    if plan["force_safe_reasons"]:
        print(f"[fleet-ci-gate] escalation reasons: {', '.join(plan['force_safe_reasons'])}")

    if not plan["gate_ok"]:
        print("[fleet-ci-gate] BLOCKED: STRATUM detected breaking fracture or RLS regression:", file=sys.stderr)
        for b in plan["fracture_breaks"]:
            print(f"  - BREAK: {b}", file=sys.stderr)
        for r in plan["rls_regressions"]:
            print(f"  - RLS:   {r}", file=sys.stderr)
        return 2

    if plan["changed_count"] == 0 or plan["doc_only"]:
        print("[fleet-ci-gate] Docs-only or empty push — zero code tests needed. PASS.")
        return 0

    cmds: list[tuple[str, list[str], pathlib.Path]] = []
    # Rust tests (prefer cargo-nextest for speed)
    if plan["run"].get("rust_hub") and (repo_dir / "Cargo.toml").is_file():
        has_nextest = shutil.which("cargo-nextest") is not None
        filt = plan["filters"]["cargo_nextest"]
        if has_nextest:
            cmd = ["cargo", "nextest", "run", "--workspace", "--retries", "1", "--status-level", "fail"]
            if filt:
                cmd += ["-E", filt]
        else:
            cmd = ["cargo", "test", "--workspace"]
        cmds.append(("rust", cmd, repo_dir))

    # Frontend Vitest
    if plan["run"].get("app_frontend"):
        app_dir = repo_dir / "app" if (repo_dir / "app" / "package.json").is_file() else repo_dir
        if (app_dir / "package.json").is_file() and (app_dir / "node_modules").is_dir():
            vfiles = plan["filters"]["vitest_files"]
            npx = "npx.cmd" if os.name == "nt" else "npx"
            cmd = [npx, "vitest", "run", "--retry", "1", *vfiles] if vfiles else [npx, "vitest", "run", "--retry", "1"]
            cmds.append(("vitest", cmd, app_dir))

    # Node native tests
    for nf in plan["filters"]["node_files"]:
        if (repo_dir / nf).is_file():
            cmds.append(("node", ["node", "--test", nf], repo_dir))

    # Pytest / unittest
    if plan["filters"]["pytest_files"]:
        existing = [pf for pf in plan["filters"]["pytest_files"] if (repo_dir / pf).is_file()]
        if existing and shutil.which("pytest"):
            cmds.append(("pytest", ["pytest", "-q", *existing], repo_dir))

    if dry_run:
        print("[fleet-ci-gate] DRY-RUN planned pre-push commands:")
        for label, cmd, cwd in cmds:
            print(f"  [{label}] ({cwd}) {' '.join(cmd)}")
        return 0

    env = load_local_sccache_env()
    for label, cmd, cwd in cmds:
        print(f"[fleet-ci-gate] running [{label}]: {' '.join(cmd)}")
        t1 = time.perf_counter()
        proc = subprocess.run(cmd, cwd=str(cwd), env=env)
        dt = time.perf_counter() - t1
        if proc.returncode != 0:
            print(
                f"[fleet-ci-gate] BLOCKED push: [{label}] failed (exit {proc.returncode}) in {dt:.1f}s. "
                "Fix locally before sending to CI (or pass FLEET_CI_SKIP=1 for emergency bypass).",
                file=sys.stderr,
            )
            return proc.returncode
        print(f"[fleet-ci-gate] [{label}] PASS in {dt:.1f}s")

    print("[fleet-ci-gate] All required pre-CI checks passed. Proceeding with push.")
    return 0


def install_pre_push_hook(repo_dir: pathlib.Path, script_path: pathlib.Path, global_hooks_dir: pathlib.Path | None = None) -> int:
    if global_hooks_dir is not None:
        hooks_dir = global_hooks_dir
        hooks_dir.mkdir(parents=True, exist_ok=True)
    else:
        rc, out, _ = _run_git(repo_dir, ["rev-parse", "--git-path", "hooks"])
        if rc != 0:
            print("Not a git repository.", file=sys.stderr)
            return 1
        hooks_dir = pathlib.Path(out.strip())
        if not hooks_dir.is_absolute():
            hooks_dir = (repo_dir / hooks_dir).resolve()
        hooks_dir.mkdir(parents=True, exist_ok=True)

    hook_file = hooks_dir / "pre-push"
    script_posix = str(script_path.resolve()).replace("\\", "/")
    hook_body = f"""#!/usr/bin/env bash
set -euo pipefail
# Managed by fleet_ci_gate.py — required STRATUM Optical Prism pre-CI gate
if [ "${{FLEET_CI_SKIP:-0}}" = "1" ]; then
  echo "[fleet-ci-gate] FLEET_CI_SKIP=1; skipping pre-push gate." >&2
  exit 0
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
LOCAL_SHA=""
REMOTE_SHA=""
while read -r _local_ref local_sha _remote_ref remote_sha; do
  if [ -n "$local_sha" ] && [ "$local_sha" != "0000000000000000000000000000000000000000" ]; then
    LOCAL_SHA="$local_sha"
    REMOTE_SHA="$remote_sha"
  fi
done
[ -n "$LOCAL_SHA" ] || exit 0

PY=""
for cand in python3 python /c/Python314/python.exe /opt/homebrew/bin/python3 /usr/bin/python3; do
  if command -v "$cand" >/dev/null 2>&1 && "$cand" -c "import sys" >/dev/null 2>&1; then
    PY="$(command -v "$cand")"
    break
  fi
done
[ -n "$PY" ] || exit 0

GATE_SCRIPT="$REPO_ROOT/tools/stratum_ci_gate.py"
if [ ! -f "$GATE_SCRIPT" ]; then
  GATE_SCRIPT="{script_posix}"
fi
[ -f "$GATE_SCRIPT" ] || exit 0

ARGS=(pre-push --repo-dir "$REPO_ROOT" --head "$LOCAL_SHA")
if [ -n "$REMOTE_SHA" ] && [ "$REMOTE_SHA" != "0000000000000000000000000000000000000000" ]; then
  ARGS+=(--base "$REMOTE_SHA")
fi
exec "$PY" "$GATE_SCRIPT" "${{ARGS[@]}}"
"""
    with hook_file.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(hook_body)
    try:
        hook_file.chmod(hook_file.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    except OSError:
        pass
    print(f"Installed pre-push hook -> {hook_file}")
    if global_hooks_dir is not None:
        subprocess.run(["git", "config", "--global", "core.hooksPath", str(hooks_dir)], check=True)
        print(f"Configured git global core.hooksPath -> {hooks_dir}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Universal STRATUM Optical Prism Pre-CI & CI Gate")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_plan = sub.add_parser("plan", help="Compute CI job plan and Optical Prism test filters")
    p_plan.add_argument("--repo-dir", default=".")
    p_plan.add_argument("--repo", default=None)
    p_plan.add_argument("--base", default=None)
    p_plan.add_argument("--head", default=None)
    p_plan.add_argument("--event", default=os.environ.get("GITHUB_EVENT_NAME", "pull_request"))
    p_plan.add_argument("--ref", default=os.environ.get("GITHUB_REF_NAME", ""))
    p_plan.add_argument("--stratum-url", default=DEFAULT_STRATUM_URL)
    p_plan.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_SECS)
    p_plan.add_argument("--working-tree", action="store_true")
    p_plan.add_argument("--github-output", default=os.environ.get("GITHUB_OUTPUT", ""))
    p_plan.add_argument("--fail-on-break", action="store_true")
    p_plan.add_argument("--gauntlet", action="store_true", help="Optionally probe CT 104 pr-gauntlet (:4340); gracefully skips if unreachable")

    p_pre = sub.add_parser("pre-push", help="Run required pre-CI local gate before git push")
    p_pre.add_argument("--repo-dir", default=".")
    p_pre.add_argument("--repo", default=None)
    p_pre.add_argument("--base", default=None)
    p_pre.add_argument("--head", default=None)
    p_pre.add_argument("--stratum-url", default=DEFAULT_STRATUM_URL)
    p_pre.add_argument("--dry-run", action="store_true")

    p_inst = sub.add_parser("install-hook", help="Install required pre-push hook")
    p_inst.add_argument("--repo-dir", default=".")
    p_inst.add_argument("--global-hooks-dir", default=None)

    args = parser.parse_args(argv)
    if args.cmd == "plan":
        plan = compute_plan(
            pathlib.Path(args.repo_dir),
            repo_name=args.repo,
            base=args.base,
            head=args.head,
            event_name=args.event,
            ref_name=args.ref,
            stratum_url=args.stratum_url,
            timeout=args.timeout,
            include_working_tree=args.working_tree,
        )
        if getattr(args, "gauntlet", False):
            plan["gauntlet"] = probe_pr_gauntlet()
        print(json.dumps(plan, indent=2))
        if args.github_output:
            write_github_outputs(plan, pathlib.Path(args.github_output))
        if args.fail_on_break and not plan["gate_ok"]:
            return 2
        return 0
    if args.cmd == "pre-push":
        return run_pre_push(
            pathlib.Path(args.repo_dir),
            repo_name=args.repo,
            base=args.base,
            head=args.head,
            stratum_url=args.stratum_url,
            dry_run=args.dry_run,
        )
    if args.cmd == "install-hook":
        return install_pre_push_hook(
            pathlib.Path(args.repo_dir),
            pathlib.Path(__file__),
            pathlib.Path(args.global_hooks_dir) if args.global_hooks_dir else None,
        )
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
