#!/usr/bin/env python3
"""
website-ai-readiness-audit v0.4.0 — Zero-dependency AgentReady v2.0.1 & GEO/AEO CLI toolkit.
Maintained by Innflows (https://www.innflows.com), a Generative Engine Optimization (GEO) platform.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import asdict, dataclass
from html.parser import HTMLParser

VERSION = "0.4.0"
AGENTREADY_SPEC_VERSION = "2.0.1"
SOFT_404_PROBE_PATH = "/__innflows_404_probe_8f3a1c__"

AGENTREADY_CHECK_MAP: dict[str, tuple[str, str]] = {
    "http_status": ("AR-FIND-01", "MUST"),
    "ssr_text": ("AR-READ-01", "MUST"),
    "soft_404": ("AR-READ-02", "MUST"),
    "json_ld": ("AR-READ-08", "SHOULD"),
    "ai_crawlers": ("AR-FIND-01", "MUST"),
    "llms_txt": ("AR-READ-07", "SHOULD"),
    "sitemap_xml": ("AR-FIND-03", "SHOULD"),
    "ai_catalog": ("AR-FIND-04", "MAY"),
}

AI_CRAWLERS = (
    "OAI-SearchBot",
    "ChatGPT-User",
    "GPTBot",
    "Claude-SearchBot",
    "Claude-User",
    "ClaudeBot",
    "PerplexityBot",
    "Perplexity-User",
    "Googlebot",
    "Bingbot",
    "Google-Extended",
    "Applebot-Extended",
)

AI_CRAWLER_ROLES = {
    "search_retrieval": ("OAI-SearchBot", "Claude-SearchBot", "PerplexityBot", "Googlebot", "Bingbot"),
    "user_fetchers": ("ChatGPT-User", "Claude-User", "Perplexity-User"),
    "training": ("GPTBot", "ClaudeBot"),
    "control_tokens": ("Google-Extended", "Applebot-Extended"),
}

# Note: Google-Extended is a robots.txt control token (not a standalone HTTP crawler) and is omitted from HTTP UA probes.
PROBE_USER_AGENTS = {
    "Browser-Baseline": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "OAI-SearchBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot",
    "ChatGPT-User": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot",
    "GPTBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.1; +https://openai.com/gptbot",
    "Claude-SearchBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +searchbot@anthropic.com)",
    "Claude-User": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)",
    "ClaudeBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
    "PerplexityBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
    "Perplexity-User": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)",
    "Applebot-Extended": "Mozilla/5.0 (Applebot-Extended/0.3; +http://www.apple.com/go/applebot)",
}


@dataclass
class CheckResult:
    id: str
    name: str
    status: str  # "pass" | "warn" | "fail" | "info"
    detail: str
    spec_ref: str | None = None
    spec_level: str | None = None


def _make_check(cid: str, name: str, status: str, detail: str) -> CheckResult:
    spec = AGENTREADY_CHECK_MAP.get(cid)
    if spec:
        return CheckResult(cid, name, status, detail, spec[0], spec[1])
    return CheckResult(cid, name, status, detail)


def _is_llms_path(href: str) -> bool:
    norm = href.strip().lower().split("?", 1)[0].split("#", 1)[0]
    return norm.endswith("/llms.txt") or norm == "llms.txt" or norm.endswith("/llms-full.txt")


def _is_ai_catalog_path(href: str) -> bool:
    norm = href.strip().lower().split("?", 1)[0].split("#", 1)[0]
    return (
        norm.endswith("/.well-known/ai-catalog.json")
        or norm == ".well-known/ai-catalog.json"
        or norm.endswith("/.well-known/ard.json")
        or norm == ".well-known/ard.json"
    )


def parse_http_link_header(header_value: str) -> list[dict[str, object]]:
    raw = (header_value or "").strip()
    if not raw:
        return []
    entries: list[dict[str, object]] = []
    for m in re.finditer(r"<([^>]+)>([^,]*)", raw):
        href = m.group(1).strip()
        params = m.group(2) or ""
        rel_m = re.search(r';\s*rel\s*=\s*(?:"([^"]*)"|([^;\s]+))', params, flags=re.IGNORECASE)
        type_m = re.search(r';\s*type\s*=\s*(?:"([^"]*)"|([^;\s]+))', params, flags=re.IGNORECASE)
        rel_raw = (rel_m.group(1) or rel_m.group(2) or "").lower() if rel_m else ""
        ctype = (type_m.group(1) or type_m.group(2) or "").lower() if type_m else ""
        entries.append({"href": href, "rels": [r for r in rel_raw.split() if r], "type": ctype})
    return entries


class _HTMLInspector(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self._skip_depth = 0
        self.text_chunks: list[str] = []
        self.title: str = ""
        self._in_title = False
        self.meta_description: str = ""
        self.meta_robots: str = ""
        self.canonical: str = ""
        self.llms_sources: set[str] = set()
        self.ai_catalog_linked: bool = False
        self.ai_catalog_href: str = ""
        self.markdown_alternate_href: str = ""
        self.json_ld_blocks: list[str] = []
        self._in_json_ld = False
        self._ld_buf: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if t in ("script", "style", "noscript"):
            if t == "script" and "application/ld+json" in attr_map.get("type", "").lower():
                self._in_json_ld = True
                self._ld_buf = []
            else:
                self._skip_depth += 1
        elif t == "title":
            self._in_title = True
        elif t == "meta":
            name = attr_map.get("name", "").lower()
            if name == "description" and not self.meta_description:
                self.meta_description = attr_map.get("content", "").strip()
            elif name == "robots" and not self.meta_robots:
                self.meta_robots = attr_map.get("content", "").strip()
        elif t == "link":
            rels = attr_map.get("rel", "").lower().split()
            href = attr_map.get("href", "").strip()
            ctype = attr_map.get("type", "").lower()
            if "canonical" in rels and not self.canonical:
                self.canonical = href
            if href and _is_llms_path(href):
                self.llms_sources.add("html_head")
            if "alternate" in rels and "text/markdown" in ctype and href and not self.markdown_alternate_href:
                self.markdown_alternate_href = href
            if "ai-catalog" in rels or "ard" in rels or (href and _is_ai_catalog_path(href)):
                self.ai_catalog_linked = True
                if not self.ai_catalog_href and href:
                    self.ai_catalog_href = href
        elif t == "a":
            href = attr_map.get("href", "").strip()
            if href:
                if _is_llms_path(href):
                    self.llms_sources.add("html_anchor")
                if _is_ai_catalog_path(href):
                    self.ai_catalog_linked = True
                    if not self.ai_catalog_href:
                        self.ai_catalog_href = href

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t == "script" and self._in_json_ld:
            self._in_json_ld = False
            raw = "".join(self._ld_buf).strip()
            if raw:
                self.json_ld_blocks.append(raw)
        elif t in ("script", "style", "noscript") and self._skip_depth > 0:
            self._skip_depth -= 1
        elif t == "title":
            self._in_title = False

    def handle_data(self, data: str) -> None:
        if self._in_json_ld:
            self._ld_buf.append(data)
        elif self._in_title:
            self.title += data
        elif self._skip_depth == 0:
            cleaned = data.strip()
            if cleaned:
                self.text_chunks.append(cleaned)


def parse_robots_rules(robots_txt: str) -> dict[str, str]:
    """Evaluate root-path ('/') allow/disallow posture for major AI crawlers."""
    groups: list[tuple[list[str], list[tuple[str, str]]]] = []
    current_agents: list[str] = []
    current_rules: list[tuple[str, str]] = []

    for raw_line in robots_txt.splitlines():
        line = raw_line.split("#", 1)[0].strip()
        if not line or ":" not in line:
            continue
        key, val = [x.strip() for x in line.split(":", 1)]
        kl = key.lower()
        if kl == "user-agent":
            if current_rules:
                groups.append((current_agents, current_rules))
                current_agents, current_rules = [], []
            current_agents.append(val.lower())
        elif kl in ("allow", "disallow"):
            current_rules.append((kl, val))
    if current_agents or current_rules:
        groups.append((current_agents, current_rules))

    def posture_for(agent: str) -> str:
        al = agent.lower()
        matched = [r for agents, r in groups if al in agents]
        if not matched:
            matched = [r for agents, r in groups if "*" in agents]
        if not matched:
            return "allowed_default"
        rules = [item for sub in matched for item in sub]
        blocking = any(kind == "disallow" and path == "/" for kind, path in rules)
        allowing = any(kind == "allow" and path == "/" for kind, path in rules)
        if blocking and not allowing:
            return "blocked"
        return "allowed"

    return {bot: posture_for(bot) for bot in AI_CRAWLERS}


def extract_schema_graph_from_html(html: str) -> dict[str, object]:
    parser = _HTMLInspector()
    parser.feed(html)
    entities: list[dict[str, object]] = []
    defined_ids: set[str] = set()
    referenced_ids: set[str] = set()
    same_as_urls: set[str] = set()
    parse_errors = 0

    def walk(node: object) -> None:
        if isinstance(node, list):
            for sub in node:
                walk(sub)
            return
        if not isinstance(node, dict):
            return
        if isinstance(node.get("@graph"), list):
            for sub in node["@graph"]:
                walk(sub)
        raw_t = node.get("@type")
        types = [raw_t] if isinstance(raw_t, str) else [str(x) for x in raw_t] if isinstance(raw_t, list) else []
        node_id = node.get("@id").strip() if isinstance(node.get("@id"), str) else ""
        if node_id and not types and len(node) <= 2:
            referenced_ids.add(node_id)
            return
        if node_id:
            defined_ids.add(node_id)
        if types:
            sa = node.get("sameAs")
            sa_list = [sa.strip()] if isinstance(sa, str) and sa.strip() else [x.strip() for x in sa if isinstance(x, str) and x.strip()] if isinstance(sa, list) else []
            for u in sa_list:
                same_as_urls.add(u)
            entities.append({
                "types": types,
                "id": node_id or None,
                "name": node.get("name") if isinstance(node.get("name"), str) else node.get("headline") if isinstance(node.get("headline"), str) else None,
                "sameAsCount": len(sa_list),
            })
        for k, v in node.items():
            if k in ("@graph", "@context", "@type", "@id"):
                continue
            if isinstance(v, (dict, list)):
                walk(v)

    for block in parser.json_ld_blocks:
        try:
            walk(json.loads(block))
        except json.JSONDecodeError:
            parse_errors += 1

    all_types = [t for e in entities for t in e["types"]]  # type: ignore[union-attr]
    dangling = sorted(r for r in referenced_ids if "#" in r and r not in defined_ids)
    return {
        "blocks_count": len(parser.json_ld_blocks),
        "parse_errors": parse_errors,
        "entities": entities,
        "schema_types": all_types,
        "unique_types": list(dict.fromkeys(all_types)),
        "defined_ids": sorted(defined_ids),
        "dangling_ids": dangling,
        "same_as_urls": sorted(same_as_urls),
    }


def inspect_html_document(html: str, link_header: str = "") -> dict[str, object]:
    parser = _HTMLInspector()
    parser.feed(html)
    for entry in parse_http_link_header(link_header):
        href = str(entry["href"])
        rels = list(entry["rels"])  # type: ignore[arg-type]
        ctype = str(entry["type"])
        if _is_llms_path(href):
            parser.llms_sources.add("http_link_header")
        if "alternate" in rels and "text/markdown" in ctype and not parser.markdown_alternate_href:
            parser.markdown_alternate_href = href
        if "ai-catalog" in rels or "ard" in rels or _is_ai_catalog_path(href):
            parser.ai_catalog_linked = True
            if not parser.ai_catalog_href:
                parser.ai_catalog_href = href
    visible_text = re.sub(r"\s+", " ", " ".join(parser.text_chunks)).strip()
    graph = extract_schema_graph_from_html(html)
    return {
        "title": parser.title.strip(),
        "meta_description": parser.meta_description,
        "meta_robots": parser.meta_robots,
        "canonical": parser.canonical,
        "visible_text_chars": len(visible_text),
        "schema_types": graph["schema_types"],
        "schema_ids": graph["defined_ids"],
        "discovery_links": {
            "llms_linked": len(parser.llms_sources) > 0,
            "llms_link_sources": sorted(parser.llms_sources),
            "ai_catalog_linked": parser.ai_catalog_linked,
            "ai_catalog_href": parser.ai_catalog_href,
            "markdown_alternate_href": parser.markdown_alternate_href,
        },
    }


def parse_ai_catalog_json(body: str) -> dict[str, object]:
    trimmed = (body or "").strip()
    if not trimmed or re.match(r"^(<!doctype\s+html|<html\b)", trimmed, flags=re.IGNORECASE):
        return {"valid_json": False, "spec_version": "", "entries_count": 0}
    try:
        parsed = json.loads(trimmed)
    except json.JSONDecodeError:
        return {"valid_json": False, "spec_version": "", "entries_count": 0}
    if not isinstance(parsed, dict):
        return {"valid_json": False, "spec_version": "", "entries_count": 0}
    entries = parsed.get("entries") if isinstance(parsed.get("entries"), list) else parsed.get("resources") if isinstance(parsed.get("resources"), list) else []
    spec_version = parsed.get("specVersion") if isinstance(parsed.get("specVersion"), str) else ""
    has_shape = len(entries) > 0 or bool(spec_version) or bool(parsed.get("host"))
    return {"valid_json": has_shape, "spec_version": spec_version, "entries_count": len(entries)}


def evaluate_soft_404_probe(status: int, probe_url: str, final_url: str) -> tuple[CheckResult, dict[str, object]]:
    redirected = bool(final_url and probe_url and final_url != probe_url)
    if status in (404, 410):
        return (
            _make_check("soft_404", "Accurate HTTP 404 Status", "pass", f"Missing path returned HTTP {status} (accurate non-200 status)"),
            {"probed": True, "http_status": status, "is_soft_404": False, "redirected": redirected},
        )
    if status == 200 and not redirected:
        return (
            _make_check("soft_404", "Accurate HTTP 404 Status", "fail", "Missing path returned HTTP 200 (soft-404 shell makes dead URLs appear valid to AI agents)"),
            {"probed": True, "http_status": status, "is_soft_404": True, "redirected": False},
        )
    if status == 200 and redirected:
        dest = urllib.parse.urlparse(final_url).path or "/"
        return (
            _make_check("soft_404", "Accurate HTTP 404 Status", "warn", f"Missing path redirected to {dest} (HTTP 200) instead of returning HTTP 404"),
            {"probed": True, "http_status": status, "is_soft_404": False, "redirected": True},
        )
    return (
        _make_check("soft_404", "Accurate HTTP 404 Status", "info", f"Could not confirm 404 behavior (probe returned HTTP {status or 'timeout'})"),
        {"probed": True, "http_status": status, "is_soft_404": False, "redirected": redirected},
    )


def parse_llms_txt_document(content: str) -> dict[str, object]:
    trimmed = content.strip()
    looks_html = bool(re.match(r"^(<!doctype\s+html|<html\b)", trimmed, flags=re.IGNORECASE))
    h1_title = ""
    blockquote = ""
    sections: list[str] = []
    links: list[dict[str, str]] = []
    current_sec = "Root"
    md_link_re = re.compile(r"^\s*[-*]\s+\[([^\]]+)\]\((https?://[^)\s]+)\)(?:\s*(?::|—|–|-)\s*(.*))?$")
    bare_link_re = re.compile(r"^\s*[-*]\s+([^:\n]+?):\s+(https?://[^\s)]+)(?:\s*(?:—|–|-)\s*(.*))?$")

    for line in content.splitlines():
        t = line.strip()
        if not h1_title and t.startswith("# ") and not t.startswith("##"):
            h1_title = t[2:].strip()
            continue
        if not blockquote and t.startswith("> "):
            blockquote = t[2:].strip()
            continue
        if t.startswith("## "):
            current_sec = t[3:].strip()
            sections.append(current_sec)
            continue
        m = md_link_re.match(line) or bare_link_re.match(line)
        if m:
            links.append({
                "section": current_sec,
                "title": m.group(1).strip("* ").strip(),
                "url": m.group(2).strip(),
                "description": (m.group(3) or "").strip(),
            })

    issues: list[str] = []
    if not trimmed:
        issues.append("Empty /llms.txt body")
    if looks_html:
        issues.append("Response is an HTML document (SPA soft-200 fallback) instead of plain Markdown")
    elif trimmed:
        if not h1_title:
            issues.append("Missing required top-level '# Title' H1 heading")
        if not links:
            issues.append("No Markdown list links found")

    return {
        "valid_spec": (not looks_html) and bool(h1_title) and len(links) > 0,
        "is_html_fallback": looks_html,
        "char_length": len(content),
        "h1_title": h1_title or None,
        "blockquote_summary": blockquote or None,
        "sections": sections,
        "links_count": len(links),
        "links": links,
        "issues": issues,
    }




def evaluate_llms_endpoints(
    llms_status: int,
    llms_body: str,
    full_status: int = 0,
    full_body: str = "",
    llms_linked: bool | None = None,
) -> tuple[CheckResult, dict[str, object]]:
    parsed_full = parse_llms_txt_document(full_body) if full_status == 200 and full_body.strip() else None
    full_trap = bool(full_status == 200 and parsed_full and parsed_full["is_html_fallback"])
    full_valid = bool(full_status == 200 and len(full_body.strip()) > 80 and parsed_full and not parsed_full["is_html_fallback"])
    full_meta: dict[str, object] = {
        "http_status": full_status,
        "present": full_valid,
        "is_html_fallback": full_trap,
        "char_length": len(full_body) if full_status == 200 else 0,
    }
    if llms_status == 200 and len(llms_body.strip()) > 80:
        parsed_llms = parse_llms_txt_document(llms_body)
        if parsed_llms["is_html_fallback"]:
            return _make_check("llms_txt", "llms.txt Machine Summary", "warn", "/llms.txt returns SPA HTML soft-200 shell instead of plain Markdown"), full_meta
        if full_trap:
            return _make_check("llms_txt", "llms.txt Machine Summary", "warn", f"/llms.txt valid ({len(llms_body)} chars), but /llms-full.txt returns SPA HTML soft-200 shell instead of 404 or Markdown"), full_meta
        suffix = f" + /llms-full.txt ({len(full_body)} chars)" if full_valid else ""
        link_note = (
            "; explicitly linked from page/Link header (AR-READ-06)"
            if llms_linked is True
            else '; not linked in page HTML or Link header — add <link rel="alternate" href="/llms.txt"> (AR-READ-06)'
            if llms_linked is False
            else ""
        )
        return _make_check("llms_txt", "llms.txt Machine Summary", "pass", f"/llms.txt present ({len(llms_body)} chars, {parsed_llms['links_count']} links){suffix}{link_note}"), full_meta
    if full_trap:
        return _make_check("llms_txt", "llms.txt Machine Summary", "warn", "/llms.txt not found, and /llms-full.txt returns SPA HTML soft-200 shell instead of 404 or Markdown"), full_meta
    full_only_note = (
        f" (found /llms-full.txt with {len(full_body)} chars, but /llms.txt index is missing)"
        if full_valid
        else " (optional — not required for AI search citations; mainly used by coding/MCP agents)"
    )
    return _make_check("llms_txt", "llms.txt Machine Summary", "info", f"/llms.txt not found or empty{full_only_note}"), full_meta


def _fetch(url: str, timeout: int = 12, user_agent: str | None = None) -> tuple[int, dict[str, str], str]:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": user_agent or f"Innflows-AI-Readiness-Audit/{VERSION} (+https://www.innflows.com)",
            "Accept": "text/html,text/plain,application/xml;q=0.9,*/*;q=0.8",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            headers = {k.lower(): v for k, v in resp.headers.items()}
            body = resp.read(1_500_000).decode("utf-8", errors="replace")
            return resp.status, headers, body
    except urllib.error.HTTPError as e:
        headers = {k.lower(): v for k, v in e.headers.items()} if e.headers else {}
        try:
            body = e.read(64_000).decode("utf-8", errors="replace")
        except Exception:
            body = ""
        return e.code, headers, body
    except Exception:
        return 0, {}, ""


def detect_waf_challenge(status: int, headers: dict[str, str], body: str) -> str | None:
    lower = body[:8000].lower()
    if "challenge" in headers.get("cf-mitigated", "").lower():
        return "cloudflare_challenge_header"
    if status in (403, 429, 503) and any(
        tok in lower
        for tok in ("just a moment...", "cf-browser-verification", "challenge-platform", "access denied", "bot verification")
    ):
        return "waf_or_bot_challenge"
    if status == 403:
        return "http_403_forbidden"
    if status == 429:
        return "http_429_rate_limited"
    return None


def run_audit(target_url: str, timeout: int = 12) -> dict[str, object]:
    parsed = urllib.parse.urlparse(target_url if "://" in target_url else f"https://{target_url}")
    origin = f"{parsed.scheme}://{parsed.netloc}"
    page_url = urllib.parse.urlunparse(parsed._replace(path=parsed.path or "/"))

    checks: list[CheckResult] = []

    status, headers, html = _fetch(page_url, timeout=timeout)
    if status != 200 or not html:
        waf = detect_waf_challenge(status, headers, html)
        detail = (
            f"HTTP {status} ({waf}) — non-browser test IP challenged by WAF; verify official crawler access via CDN/server logs (e.g., Cloudflare AI Crawl Control)"
            if waf
            else f"HTTP status {status}"
        )
        checks.append(CheckResult("http_status", "Target Page Reachability", "fail", detail))
        return {"url": page_url, "origin": origin, "score": 0, "passed": 0, "total": len(checks), "waf_diagnosis": waf, "checks": [asdict(c) for c in checks]}

    checks.append(_make_check("http_status", "Target Page Reachability", "pass", "HTTP 200 OK"))
    info = inspect_html_document(html, headers.get("link", ""))
    discovery_links = info["discovery_links"]  # type: ignore[assignment]

    robots_combined = f"{info['meta_robots']} {headers.get('x-robots-tag', '')}".lower()
    if "noindex" in robots_combined:
        checks.append(_make_check("indexable", "Indexability Directive", "fail", f"Blocked by noindex ({robots_combined.strip()})"))
    else:
        checks.append(_make_check("indexable", "Indexability Directive", "pass", "Page allows search indexing"))

    chars = int(info["visible_text_chars"])  # type: ignore[arg-type]
    if chars >= 1200:
        checks.append(_make_check("ssr_text", "SSR HTML Text Extractability", "pass", f"{chars} visible characters in initial HTML"))
    elif chars >= 300:
        checks.append(_make_check("ssr_text", "SSR HTML Text Extractability", "warn", f"Only {chars} visible characters in initial HTML (check client-only tabs)"))
    else:
        checks.append(_make_check("ssr_text", "SSR HTML Text Extractability", "fail", f"Only {chars} visible characters in initial HTML (likely client-rendered shell)"))

    if info["canonical"]:
        checks.append(_make_check("canonical", "Canonical URL", "pass", str(info["canonical"])))
    else:
        checks.append(_make_check("canonical", "Canonical URL", "warn", "Missing <link rel='canonical'>"))

    if info["title"] and info["meta_description"]:
        checks.append(_make_check("meta_tags", "Title & Meta Description", "pass", f"Title ({len(str(info['title']))} chars) & meta description present"))
    else:
        checks.append(_make_check("meta_tags", "Title & Meta Description", "warn", "Missing <title> or <meta name='description'>"))

    stypes = list(info["schema_types"])  # type: ignore[arg-type]
    sids = list(info["schema_ids"])  # type: ignore[arg-type]
    if stypes:
        id_note = f" with @id ({len(sids)})" if sids else " (consider adding @id entity anchors)"
        checks.append(_make_check("json_ld", "Schema.org JSON-LD", "pass", f"Detected {', '.join(dict.fromkeys(stypes))}{id_note}"))
    else:
        checks.append(_make_check("json_ld", "Schema.org JSON-LD", "warn", "No application/ld+json structured data found"))

    probe_url = f"{origin}{SOFT_404_PROBE_PATH}"
    p_status, _, _ = _fetch(probe_url, timeout=min(timeout, 8))
    soft404_check, soft404_meta = evaluate_soft_404_probe(p_status, probe_url, probe_url)
    checks.append(soft404_check)

    r_status, _, r_body = _fetch(f"{origin}/robots.txt", timeout=timeout)
    if r_status == 200 and r_body:
        posture = parse_robots_rules(r_body)
        search_and_fetch = set(AI_CRAWLER_ROLES["search_retrieval"]) | set(AI_CRAWLER_ROLES["user_fetchers"])
        blocked_search = [b for b, state in posture.items() if state == "blocked" and b in search_and_fetch]
        blocked_training = [b for b, state in posture.items() if state == "blocked" and b not in search_and_fetch]
        if blocked_search:
            t_note = f"; training/opt-out blocked: {', '.join(blocked_training)}" if blocked_training else ""
            checks.append(_make_check("ai_crawlers", "AI Crawler Access (robots.txt)", "warn", f"Blocked search/user crawlers: {', '.join(blocked_search)}{t_note}"))
        elif blocked_training:
            checks.append(_make_check("ai_crawlers", "AI Crawler Access (robots.txt)", "pass", f"All search/user-fetcher crawlers allowed (training/opt-out blocked: {', '.join(blocked_training)})"))
        else:
            checks.append(_make_check("ai_crawlers", "AI Crawler Access (robots.txt)", "pass", f"All {len(AI_CRAWLERS)} checked AI crawler & control tokens allowed"))
    else:
        checks.append(_make_check("ai_crawlers", "AI Crawler Access (robots.txt)", "warn", f"/robots.txt returned HTTP {r_status}"))

    l_status, _, l_body = _fetch(f"{origin}/llms.txt", timeout=timeout)
    lf_status, _, lf_body = _fetch(f"{origin}/llms-full.txt", timeout=timeout)
    llms_check, llms_full_meta = evaluate_llms_endpoints(
        l_status, l_body, lf_status, lf_body, bool(discovery_links["llms_linked"])  # type: ignore[index]
    )
    checks.append(llms_check)

    s_status, _, s_body = _fetch(f"{origin}/sitemap.xml", timeout=timeout)
    if s_status == 200 and "<loc>" in s_body:
        loc_count = len(re.findall(r"<loc>", s_body))
        checks.append(_make_check("sitemap_xml", "XML Sitemap", "pass", f"/sitemap.xml present ({loc_count} URLs)"))
    else:
        checks.append(_make_check("sitemap_xml", "XML Sitemap", "warn", f"/sitemap.xml missing or invalid (HTTP {s_status})"))

    c_status, _, c_body = _fetch(f"{origin}/.well-known/ai-catalog.json", timeout=min(timeout, 8))
    parsed_cat = parse_ai_catalog_json(c_body) if c_status == 200 else {"valid_json": False, "spec_version": "", "entries_count": 0}
    cat_valid = bool(c_status == 200 and parsed_cat["valid_json"])
    cat_linked = bool(discovery_links["ai_catalog_linked"])  # type: ignore[index]
    ai_catalog_meta: dict[str, object] = {
        "present": cat_valid,
        "http_status": c_status,
        "valid_json": cat_valid,
        "spec_version": parsed_cat["spec_version"],
        "entries_count": parsed_cat["entries_count"],
        "linked_from_page": cat_linked,
    }
    if cat_valid:
        v_part = f"v{parsed_cat['spec_version']}, " if parsed_cat["spec_version"] else ""
        l_part = "linked from page/Link header" if cat_linked else 'add <link rel="ai-catalog"> for discovery'
        checks.append(_make_check("ai_catalog", "AI Discovery Catalog (.well-known)", "pass", f"/.well-known/ai-catalog.json present ({v_part}{parsed_cat['entries_count']} entries; {l_part})"))
    else:
        checks.append(_make_check("ai_catalog", "AI Discovery Catalog (.well-known)", "info", "/.well-known/ai-catalog.json not published (optional AgentReady MAY for advertising MCP, OpenAPI, llms.txt & skills)"))

    scored_checks = [c for c in checks if c.status != "info"]
    passed = sum(1 for c in scored_checks if c.status == "pass")
    score = round((passed / len(scored_checks)) * 100) if scored_checks else 0
    return {
        "url": page_url,
        "origin": origin,
        "spec_version": AGENTREADY_SPEC_VERSION,
        "score": score,
        "passed": passed,
        "total": len(scored_checks),
        "info_count": len(checks) - len(scored_checks),
        "checks": [asdict(c) for c in checks],
        "llms_full_txt": llms_full_meta,
        "discovery_links": discovery_links,
        "soft_404": soft404_meta,
        "ai_catalog": ai_catalog_meta,
    }


def probe_crawler_access(target_url: str, timeout: int = 12) -> dict[str, object]:
    parsed = urllib.parse.urlparse(target_url if "://" in target_url else f"https://{target_url}")
    origin = f"{parsed.scheme}://{parsed.netloc}"
    page_url = urllib.parse.urlunparse(parsed._replace(path=parsed.path or "/"))
    r_status, _, r_body = _fetch(f"{origin}/robots.txt", timeout=timeout)
    posture = parse_robots_rules(r_body) if r_status == 200 and r_body else {}

    probes: list[dict[str, object]] = []
    silent_blocked: list[str] = []
    for bot_name, ua in PROBE_USER_AGENTS.items():
        st, hdrs, body = _fetch(page_url, timeout=timeout, user_agent=ua)
        chars = int(inspect_html_document(body)["visible_text_chars"]) if body else 0  # type: ignore[arg-type]
        waf = detect_waf_challenge(st, hdrs, body)
        rule = "n/a" if bot_name == "Browser-Baseline" else posture.get(bot_name, "unknown")
        silent = bot_name != "Browser-Baseline" and rule != "blocked" and (st != 200 or bool(waf))
        if silent:
            silent_blocked.append(bot_name)
        probes.append({
            "agent": bot_name,
            "robots_txt_posture": rule,
            "http_status": st,
            "visible_text_chars": chars,
            "waf_diagnosis": waf,
            "silent_waf_block": silent,
        })

    return {
        "url": page_url,
        "origin": origin,
        "robots_txt_status": r_status,
        "silent_waf_blocks_detected": len(silent_blocked) > 0,
        "silent_blocked_agents": silent_blocked,
        "methodology_note": "Synthetic probes run from a non-verified HTTP client IP. A 403/WAF challenge to spoofed crawler User-Agents indicates bot-verification is active, not necessarily that verified crawler IP ranges (e.g., official OAI-SearchBot or Googlebot) are blocked. Confirm real access in CDN or server logs.",
        "probes": probes,
    }


def main() -> None:
    ap = argparse.ArgumentParser(
        description="Inspect website AI search readiness, live AI crawler WAF posture, llms.txt, and Schema.org entity graphs."
    )
    ap.add_argument("target", nargs="+", help="Subcommand (audit|probe-crawlers|schema-graph) + URL, or direct URL")
    ap.add_argument("--json", action="store_true", help="Print machine-readable JSON output")
    ap.add_argument("--timeout", type=int, default=12, help="Per-request timeout in seconds")
    ap.add_argument("--fail-under", type=int, default=None, help="Exit with code 2 if score < threshold")
    args = ap.parse_args()

    known_cmds = {"audit", "probe-crawlers", "schema-graph"}
    if args.target[0] in known_cmds:
        cmd = args.target[0]
        urls = args.target[1:]
    else:
        cmd = "audit"
        urls = args.target

    if not urls:
        ap.error("Missing target URL")

    if cmd == "probe-crawlers":
        res = probe_crawler_access(urls[0], timeout=args.timeout)
        print(json.dumps(res, indent=2, ensure_ascii=False))
        if args.fail_under is not None and res["silent_waf_blocks_detected"]:
            sys.exit(2)
        return

    if cmd == "schema-graph":
        st, _, html = _fetch(urls[0] if "://" in urls[0] else f"https://{urls[0]}", timeout=args.timeout)
        res = extract_schema_graph_from_html(html) if st == 200 else {"http_status": st}
        print(json.dumps(res, indent=2, ensure_ascii=False))
        return

    report = run_audit(urls[0], timeout=args.timeout)
    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print(f"\nWebsite AI-Readiness Audit — {report['url']}")
        print("=" * 68)
        icons = {"pass": "[PASS]", "warn": "[WARN]", "fail": "[FAIL]"}
        for c in report["checks"]:  # type: ignore[union-attr]
            print(f"{icons.get(c['status'], '[INFO]'):6s} {c['name']:34s} {c['detail']}")
        print("-" * 68)
        print(f"Summary: {report.get('passed', 0)}/{report.get('total', len(report['checks']))} checks passed (Score: {report.get('score', 0)}/100).")
        print("Powered by Innflows GEO (https://www.innflows.com/platform/website-ai-audit)\n")

    if args.fail_under is not None and int(report.get("score", 0)) < args.fail_under:  # type: ignore[arg-type]
        sys.exit(2)


if __name__ == "__main__":
    main()
