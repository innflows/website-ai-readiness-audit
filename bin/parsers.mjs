/**
 * Pure GEO & AEO HTML, robots.txt, Schema.org JSON-LD, and llms.txt / llms-full.txt parsers.
 * Maintained by Innflows (https://www.innflows.com).
 */

export const AI_CRAWLERS = [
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
];

export const AI_CRAWLER_ROLES = {
  search_retrieval: ["OAI-SearchBot", "Claude-SearchBot", "PerplexityBot", "Googlebot", "Bingbot"],
  user_fetchers: ["ChatGPT-User", "Claude-User", "Perplexity-User"],
  training: ["GPTBot", "ClaudeBot"],
  control_tokens: ["Google-Extended", "Applebot-Extended"],
};

// Note: Google-Extended is a robots.txt control token (not a standalone HTTP crawler) and is omitted from HTTP UA probes.
export const PROBE_USER_AGENTS = {
  "Browser-Baseline":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "OAI-SearchBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot",
  "ChatGPT-User": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot",
  GPTBot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.1; +https://openai.com/gptbot",
  "Claude-SearchBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +searchbot@anthropic.com)",
  "Claude-User": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)",
  ClaudeBot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
  PerplexityBot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
  "Perplexity-User": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)",
  "Applebot-Extended": "Mozilla/5.0 (Applebot-Extended/0.3; +http://www.apple.com/go/applebot)",
};

export const PKG_VERSION = "0.4.0";
export const AGENTREADY_SPEC_VERSION = "2.0.1";

export const AGENTREADY_CHECK_MAP = {
  http_status: { spec_ref: "AR-FIND-01", spec_level: "MUST" },
  ssr_text: { spec_ref: "AR-READ-01", spec_level: "MUST" },
  soft_404: { spec_ref: "AR-READ-02", spec_level: "MUST" },
  json_ld: { spec_ref: "AR-READ-08", spec_level: "SHOULD" },
  ai_crawlers: { spec_ref: "AR-FIND-01", spec_level: "MUST" },
  llms_txt: { spec_ref: "AR-READ-07", spec_level: "SHOULD" },
  sitemap_xml: { spec_ref: "AR-FIND-03", spec_level: "SHOULD" },
  ai_catalog: { spec_ref: "AR-FIND-04", spec_level: "MAY" },
};

export function parseRobotsRules(robotsTxt) {
  const groups = [];
  let currentAgents = [];
  let currentRules = [];

  for (const rawLine of String(robotsTxt || "").split(/\r?\n/)) {
    const line = rawLine.split("#", 1)[0].trim();
    const colonIdx = line.indexOf(":");
    if (!line || colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const val = line.slice(colonIdx + 1).trim();
    if (key === "user-agent") {
      if (currentRules.length > 0) {
        groups.push([currentAgents, currentRules]);
        currentAgents = [];
        currentRules = [];
      }
      currentAgents.push(val.toLowerCase());
    } else if (key === "allow" || key === "disallow") {
      currentRules.push([key, val]);
    }
  }
  if (currentAgents.length > 0 || currentRules.length > 0) {
    groups.push([currentAgents, currentRules]);
  }

  function postureFor(agent) {
    const al = agent.toLowerCase();
    let matched = groups.filter(([agents]) => agents.includes(al)).map(([, rules]) => rules);
    if (matched.length === 0) {
      matched = groups.filter(([agents]) => agents.includes("*")).map(([, rules]) => rules);
    }
    if (matched.length === 0) return "allowed_default";
    const rules = matched.flat();
    const blocking = rules.some(([kind, p]) => kind === "disallow" && p === "/");
    const allowing = rules.some(([kind, p]) => kind === "allow" && p === "/");
    return blocking && !allowing ? "blocked" : "allowed";
  }

  return Object.fromEntries(AI_CRAWLERS.map((bot) => [bot, postureFor(bot)]));
}

function extractAttr(tagHtml, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = tagHtml.match(re);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() : "";
}

export function stripVisibleText(html) {
  return String(html || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractSchemaGraphFromHtml(html) {
  const src = String(html || "");
  const jsonLdBlocks = [];
  const ldRegex = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = ldRegex.exec(src)) !== null) {
    if (m[1] && m[1].trim()) jsonLdBlocks.push(m[1].trim());
  }

  const entities = [];
  const definedIds = new Set();
  const referencedIds = new Set();
  const sameAsUrls = new Set();
  let parseErrors = 0;

  function walk(node) {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const sub of node) walk(sub);
      return;
    }
    if (typeof node !== "object") return;

    if (Array.isArray(node["@graph"])) {
      for (const sub of node["@graph"]) walk(sub);
    }

    const rawType = node["@type"];
    const types = typeof rawType === "string" ? [rawType] : Array.isArray(rawType) ? rawType.map(String) : [];
    const nodeId = typeof node["@id"] === "string" ? node["@id"].trim() : "";

    if (nodeId && types.length === 0 && Object.keys(node).length <= 2) {
      referencedIds.add(nodeId);
      return;
    }

    if (nodeId) definedIds.add(nodeId);

    if (types.length > 0) {
      const sameAsRaw = node.sameAs;
      const nodeSameAs = [];
      if (typeof sameAsRaw === "string" && sameAsRaw.trim()) {
        nodeSameAs.push(sameAsRaw.trim());
      } else if (Array.isArray(sameAsRaw)) {
        for (const u of sameAsRaw) {
          if (typeof u === "string" && u.trim()) nodeSameAs.push(u.trim());
        }
      }
      for (const u of nodeSameAs) sameAsUrls.add(u);

      entities.push({
        types,
        id: nodeId || null,
        name: typeof node.name === "string" ? node.name : typeof node.headline === "string" ? node.headline : null,
        url: typeof node.url === "string" ? node.url : null,
        sameAsCount: nodeSameAs.length,
      });
    }

    for (const [k, v] of Object.entries(node)) {
      if (k === "@graph" || k === "@context" || k === "@type" || k === "@id") continue;
      if (v && typeof v === "object") {
        walk(v);
      }
    }
  }

  for (const block of jsonLdBlocks) {
    try {
      walk(JSON.parse(block));
    } catch {
      parseErrors += 1;
    }
  }

  const allTypes = entities.flatMap((e) => e.types);
  const danglingIds = [...referencedIds].filter((ref) => ref.includes("#") && !definedIds.has(ref));

  return {
    blocks_count: jsonLdBlocks.length,
    parse_errors: parseErrors,
    entities,
    schema_types: allTypes,
    unique_types: [...new Set(allTypes)],
    defined_ids: [...definedIds],
    referenced_ids: [...referencedIds],
    dangling_ids: danglingIds,
    same_as_urls: [...sameAsUrls],
  };
}

export function parseHttpLinkHeader(headerValue) {
  const raw = String(headerValue || "").trim();
  if (!raw) return [];
  const results = [];
  const entryRegex = /<([^>]+)>([^,]*)/g;
  let match;
  while ((match = entryRegex.exec(raw)) !== null) {
    const href = match[1].trim();
    const params = match[2] || "";
    const relMatch = params.match(/;\s*rel\s*=\s*(?:"([^"]*)"|([^;\s]+))/i);
    const typeMatch = params.match(/;\s*type\s*=\s*(?:"([^"]*)"|([^;\s]+))/i);
    const relRaw = (relMatch?.[1] ?? relMatch?.[2] ?? "").toLowerCase();
    const type = (typeMatch?.[1] ?? typeMatch?.[2] ?? "").toLowerCase();
    results.push({
      href,
      rels: relRaw ? relRaw.split(/\s+/).filter(Boolean) : [],
      type,
    });
  }
  return results;
}

function isLlmsPath(href) {
  const normalized = String(href || "").trim().toLowerCase().split(/[?#]/)[0];
  return normalized.endsWith("/llms.txt") || normalized === "llms.txt" || normalized.endsWith("/llms-full.txt");
}

function isAiCatalogPath(href) {
  const normalized = String(href || "").trim().toLowerCase().split(/[?#]/)[0];
  return (
    normalized.endsWith("/.well-known/ai-catalog.json") ||
    normalized === ".well-known/ai-catalog.json" ||
    normalized.endsWith("/.well-known/ard.json") ||
    normalized === ".well-known/ard.json"
  );
}

export function inspectHtmlDocument(html, linkHeader = "") {
  const src = String(html || "");
  const titleMatch = src.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim() : "";

  let metaDescription = "";
  let metaRobots = "";
  for (const tagMatch of src.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = tagMatch[0];
    const name = extractAttr(tag, "name").toLowerCase();
    if (name === "description" && !metaDescription) {
      metaDescription = extractAttr(tag, "content");
    } else if (name === "robots" && !metaRobots) {
      metaRobots = extractAttr(tag, "content");
    }
  }

  let canonical = "";
  const llmsSources = new Set();
  let aiCatalogLinked = false;
  let aiCatalogHref = "";
  let markdownAlternateHref = "";

  for (const linkMatch of src.matchAll(/<link\b[^>]*>/gi)) {
    const tag = linkMatch[0];
    const rels = extractAttr(tag, "rel").toLowerCase().split(/\s+/).filter(Boolean);
    const href = extractAttr(tag, "href");
    const type = extractAttr(tag, "type").toLowerCase();
    if (rels.includes("canonical") && !canonical) {
      canonical = href;
    }
    if (href && isLlmsPath(href)) {
      llmsSources.add("html_head");
    }
    if (rels.includes("alternate") && type.includes("text/markdown") && href && !markdownAlternateHref) {
      markdownAlternateHref = href;
    }
    if (rels.includes("ai-catalog") || rels.includes("ard") || (href && isAiCatalogPath(href))) {
      aiCatalogLinked = true;
      if (!aiCatalogHref && href) aiCatalogHref = href;
    }
  }

  for (const anchorMatch of src.matchAll(/<a\b[^>]*>/gi)) {
    const href = extractAttr(anchorMatch[0], "href");
    if (!href) continue;
    if (isLlmsPath(href)) llmsSources.add("html_anchor");
    if (isAiCatalogPath(href)) {
      aiCatalogLinked = true;
      if (!aiCatalogHref) aiCatalogHref = href;
    }
  }

  for (const entry of parseHttpLinkHeader(linkHeader)) {
    if (isLlmsPath(entry.href)) llmsSources.add("http_link_header");
    if (entry.rels.includes("alternate") && entry.type.includes("text/markdown") && !markdownAlternateHref) {
      markdownAlternateHref = entry.href;
    }
    if (entry.rels.includes("ai-catalog") || entry.rels.includes("ard") || isAiCatalogPath(entry.href)) {
      aiCatalogLinked = true;
      if (!aiCatalogHref) aiCatalogHref = entry.href;
    }
  }

  const stripped = stripVisibleText(src);
  const graph = extractSchemaGraphFromHtml(src);

  return {
    title,
    meta_description: metaDescription,
    meta_robots: metaRobots,
    canonical,
    visible_text_chars: stripped.length,
    schema_types: graph.schema_types,
    schema_ids: graph.defined_ids,
    discovery_links: {
      llms_linked: llmsSources.size > 0,
      llms_link_sources: [...llmsSources],
      ai_catalog_linked: aiCatalogLinked,
      ai_catalog_href: aiCatalogHref,
      markdown_alternate_href: markdownAlternateHref,
    },
  };
}

export function parseAiCatalogJson(body) {
  const trimmed = String(body || "").trim();
  if (!trimmed || /^<!doctype\s+html/i.test(trimmed) || /^<html\b/i.test(trimmed)) {
    return { valid_json: false, spec_version: "", entries_count: 0 };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { valid_json: false, spec_version: "", entries_count: 0 };
    }
    const entries = Array.isArray(parsed.entries)
      ? parsed.entries
      : Array.isArray(parsed.resources)
        ? parsed.resources
        : [];
    const specVersion = typeof parsed.specVersion === "string" ? parsed.specVersion : "";
    const hasShape = entries.length > 0 || Boolean(specVersion) || Boolean(parsed.host);
    return {
      valid_json: hasShape,
      spec_version: specVersion,
      entries_count: entries.length,
    };
  } catch {
    return { valid_json: false, spec_version: "", entries_count: 0 };
  }
}

export function evaluateSoft404Probe({ status, probeUrl, finalUrl }) {
  const redirected = Boolean(finalUrl && probeUrl && finalUrl !== probeUrl);
  const spec = AGENTREADY_CHECK_MAP.soft_404;
  if (status === 404 || status === 410) {
    return {
      check: {
        id: "soft_404",
        name: "Accurate HTTP 404 Status",
        status: "pass",
        detail: `Missing path returned HTTP ${status} (accurate non-200 status)`,
        ...spec,
      },
      summary: { probed: true, http_status: status, is_soft_404: false, redirected },
    };
  }
  if (status === 200 && !redirected) {
    return {
      check: {
        id: "soft_404",
        name: "Accurate HTTP 404 Status",
        status: "fail",
        detail: "Missing path returned HTTP 200 (soft-404 shell makes dead URLs appear valid to AI agents)",
        ...spec,
      },
      summary: { probed: true, http_status: status, is_soft_404: true, redirected: false },
    };
  }
  if (status === 200 && redirected) {
    let dest = finalUrl;
    try {
      dest = new URL(finalUrl).pathname || "/";
    } catch {
      // keep raw
    }
    return {
      check: {
        id: "soft_404",
        name: "Accurate HTTP 404 Status",
        status: "warn",
        detail: `Missing path redirected to ${dest} (HTTP 200) instead of returning HTTP 404`,
        ...spec,
      },
      summary: { probed: true, http_status: status, is_soft_404: false, redirected: true },
    };
  }
  return {
    check: {
      id: "soft_404",
      name: "Accurate HTTP 404 Status",
      status: "info",
      detail: `Could not confirm 404 behavior (probe returned HTTP ${status || "timeout"})`,
      ...spec,
    },
    summary: { probed: true, http_status: status, is_soft_404: false, redirected },
  };
}

export function parseLlmsTxtDocument(content) {
  const raw = String(content || "");
  const trimmed = raw.trim();
  const looksLikeHtml = /^<!doctype\s+html/i.test(trimmed) || /^<html\b/i.test(trimmed);
  const lines = raw.split(/\r?\n/);

  let h1Title = "";
  let blockquoteSummary = "";
  const sections = [];
  const links = [];

  let currentSection = "Root";
  const mdLinkRe = /^\s*[-*]\s+\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)(?:\s*(?::|—|–|-)\s*(.*))?$/;
  const bareLinkRe = /^\s*[-*]\s+([^:\n]+?):\s+(https?:\/\/[^\s)]+)(?:\s*(?:—|–|-)\s*(.*))?$/;

  for (const line of lines) {
    const t = line.trim();
    if (!h1Title && /^#\s+/.test(t) && !/^##/.test(t)) {
      h1Title = t.replace(/^#\s+/, "").trim();
      continue;
    }
    if (!blockquoteSummary && /^>\s+/.test(t)) {
      blockquoteSummary = t.replace(/^>\s+/, "").trim();
      continue;
    }
    if (/^##\s+/.test(t)) {
      currentSection = t.replace(/^##\s+/, "").trim();
      sections.push(currentSection);
      continue;
    }
    const lm = line.match(mdLinkRe) || line.match(bareLinkRe);
    if (lm) {
      links.push({
        section: currentSection,
        title: lm[1].replace(/^\*\*|\*\*$/g, "").trim(),
        url: lm[2].trim(),
        description: (lm[3] || "").trim(),
      });
    }
  }

  const issues = [];
  if (!trimmed) issues.push("Empty /llms.txt body");
  if (looksLikeHtml) issues.push("Response is an HTML document (SPA soft-200 fallback) instead of plain Markdown");
  if (!looksLikeHtml && trimmed) {
    if (!h1Title) issues.push("Missing required top-level '# Title' H1 heading");
    if (!blockquoteSummary) issues.push("Missing recommended '> Summary' blockquote description");
    if (sections.length === 0) issues.push("No '## Section' headings found");
    if (links.length === 0) issues.push("No Markdown list links ('- [Title](https://...): description') found");
  }

  return {
    valid_spec: !looksLikeHtml && Boolean(h1Title) && links.length > 0,
    is_html_fallback: looksLikeHtml,
    char_length: raw.length,
    h1_title: h1Title || null,
    blockquote_summary: blockquoteSummary || null,
    sections,
    links_count: links.length,
    links,
    issues,
  };
}

export function evaluateLlmsEndpoints(llmsStatus, llmsBody, fullStatus = 0, fullBody = "", llmsLinked = null) {
  const spec = AGENTREADY_CHECK_MAP.llms_txt;
  const rawLlms = String(llmsBody || "");
  const rawFull = String(fullBody || "");
  const parsedFull = fullStatus === 200 && rawFull.trim() ? parseLlmsTxtDocument(rawFull) : null;
  const fullHtmlTrap = Boolean(fullStatus === 200 && parsedFull && parsedFull.is_html_fallback);
  const fullValid = Boolean(fullStatus === 200 && rawFull.trim().length > 80 && parsedFull && !parsedFull.is_html_fallback);

  const fullMeta = {
    http_status: fullStatus,
    present: fullValid,
    is_html_fallback: fullHtmlTrap,
    char_length: fullStatus === 200 ? rawFull.length : 0,
    sections_count: parsedFull && !parsedFull.is_html_fallback ? parsedFull.sections.length : 0,
  };

  if (llmsStatus === 200 && rawLlms.trim().length > 80) {
    const parsedLlms = parseLlmsTxtDocument(rawLlms);
    if (parsedLlms.is_html_fallback) {
      return {
        check: {
          id: "llms_txt",
          name: "llms.txt Machine Summary",
          status: "warn",
          detail: "/llms.txt returns SPA HTML soft-200 shell instead of plain Markdown",
          ...spec,
        },
        llms_full_txt: fullMeta,
      };
    }
    if (fullHtmlTrap) {
      return {
        check: {
          id: "llms_txt",
          name: "llms.txt Machine Summary",
          status: "warn",
          detail: `/llms.txt valid (${rawLlms.length} chars), but /llms-full.txt returns SPA HTML soft-200 shell instead of 404 or Markdown`,
          ...spec,
        },
        llms_full_txt: fullMeta,
      };
    }
    const fullNote = fullValid ? ` + /llms-full.txt (${rawFull.length} chars)` : "";
    const linkNote =
      llmsLinked === true
        ? "; explicitly linked from page/Link header (AR-READ-06)"
        : llmsLinked === false
          ? '; not linked in page HTML or Link header — add <link rel="alternate" href="/llms.txt"> (AR-READ-06)'
          : "";
    return {
      check: {
        id: "llms_txt",
        name: "llms.txt Machine Summary",
        status: "pass",
        detail: `/llms.txt present (${rawLlms.length} chars, ${parsedLlms.links_count} links)${fullNote}${linkNote}`,
        ...spec,
      },
      llms_full_txt: fullMeta,
    };
  }

  if (fullHtmlTrap) {
    return {
      check: {
        id: "llms_txt",
        name: "llms.txt Machine Summary",
        status: "warn",
        detail: "/llms.txt not found, and /llms-full.txt returns SPA HTML soft-200 shell instead of 404 or Markdown",
        ...spec,
      },
      llms_full_txt: fullMeta,
    };
  }
  const fullOnlyNote = fullValid
    ? ` (found /llms-full.txt with ${rawFull.length} chars, but /llms.txt index is missing)`
    : " (optional — not required for AI search citations; mainly used by coding/MCP agents)";
  return {
    check: {
      id: "llms_txt",
      name: "llms.txt Machine Summary",
      status: "info",
      detail: `/llms.txt not found or empty${fullOnlyNote}`,
      ...spec,
    },
    llms_full_txt: fullMeta,
  };
}

export function detectWafChallenge(status, headers, body) {
  const lower = String(body || "").slice(0, 8000).toLowerCase();
  const cfMitigated = (headers["cf-mitigated"] || "").toLowerCase();
  if (cfMitigated.includes("challenge")) return "cloudflare_challenge_header";
  if (
    (status === 403 || status === 429 || status === 503) &&
    (lower.includes("just a moment...") ||
      lower.includes("cf-browser-verification") ||
      lower.includes("challenge-platform") ||
      lower.includes("attention required! | cloudflare") ||
      lower.includes("access denied") ||
      lower.includes("bot verification"))
  ) {
    return "waf_or_bot_challenge";
  }
  if (status === 403) return "http_403_forbidden";
  if (status === 429) return "http_429_rate_limited";
  if (status === 401) return "http_401_unauthorized";
  return null;
}
