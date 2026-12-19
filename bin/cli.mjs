#!/usr/bin/env node
/**
 * @innflows/ai-readiness-audit — Zero-dependency CLI & MCP Server for Generative Engine Optimization (GEO) website audits.
 * Maintained by Innflows (https://www.innflows.com), a Generative Engine Optimization (GEO) platform.
 */
import dns from "node:dns/promises";
import net from "node:net";
import {
  AGENTREADY_CHECK_MAP,
  AGENTREADY_SPEC_VERSION,
  AI_CRAWLERS,
  AI_CRAWLER_ROLES,
  PKG_VERSION,
  PROBE_USER_AGENTS,
  detectWafChallenge,
  evaluateLlmsEndpoints,
  evaluateSoft404Probe,
  extractSchemaGraphFromHtml,
  inspectHtmlDocument,
  parseAiCatalogJson,
  parseHttpLinkHeader,
  parseLlmsTxtDocument,
  parseRobotsRules,
  stripVisibleText,
} from "./parsers.mjs";
import { MCP_TOOLS, handleMcpRequest, startMcpStdioServer } from "./mcp.mjs";

export {
  AGENTREADY_CHECK_MAP,
  AGENTREADY_SPEC_VERSION,
  AI_CRAWLERS,
  AI_CRAWLER_ROLES,
  PKG_VERSION,
  PROBE_USER_AGENTS,
  detectWafChallenge,
  evaluateLlmsEndpoints,
  evaluateSoft404Probe,
  extractSchemaGraphFromHtml,
  inspectHtmlDocument,
  parseAiCatalogJson,
  parseHttpLinkHeader,
  parseLlmsTxtDocument,
  parseRobotsRules,
  MCP_TOOLS,
  handleMcpRequest,
};

const SOFT_404_PROBE_PATH = "/__innflows_404_probe_8f3a1c__";

function buildCheck(id, name, status, detail) {
  const spec = AGENTREADY_CHECK_MAP[id];
  return spec ? { id, name, status, detail, ...spec } : { id, name, status, detail };
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const norm = ip.toLowerCase();
    return (
      norm === "::1" ||
      norm === "::" ||
      norm.startsWith("fc") ||
      norm.startsWith("fd") ||
      norm.startsWith("fe80") ||
      norm.startsWith("::ffff:127.") ||
      norm.startsWith("::ffff:10.") ||
      norm.startsWith("::ffff:192.168.")
    );
  }
  return false;
}

async function assertPublicHost(hostname) {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".local") || lower.endsWith(".internal")) {
    throw new Error(`Blocked non-public hostname: ${hostname}`);
  }
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) throw new Error(`Blocked private IP: ${hostname}`);
    return;
  }
  const addrs = await dns.lookup(hostname, { all: true });
  if (!addrs.length) throw new Error(`Unable to resolve hostname: ${hostname}`);
  for (const a of addrs) {
    if (isPrivateIp(a.address)) {
      throw new Error(`Blocked hostname resolving to private IP: ${hostname}`);
    }
  }
}

function normalizeUrlInput(targetUrl) {
  const normalized = String(targetUrl || "").trim();
  if (!normalized) throw new Error("Empty URL");
  const withProto = normalized.includes("://") ? normalized : `https://${normalized}`;
  const parsed = new URL(withProto);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (!parsed.pathname) parsed.pathname = "/";
  return {
    parsed,
    origin: `${parsed.protocol}//${parsed.host}`,
    pageUrl: parsed.toString(),
  };
}

async function fetchResource(urlStr, timeoutSec = 12, customUserAgent = null) {
  const parsed = new URL(urlStr);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  await assertPublicHost(parsed.hostname);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSec * 1000);
  try {
    const resp = await fetch(parsed.toString(), {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent": customUserAgent || `Innflows-AI-Readiness-Audit/${PKG_VERSION} (+https://www.innflows.com)`,
        Accept: "text/html,text/plain,application/xml;q=0.9,*/*;q=0.8",
      },
    });
    const finalUrl = new URL(resp.url);
    await assertPublicHost(finalUrl.hostname);
    const headers = {};
    resp.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const buf = await resp.arrayBuffer();
    const slice = buf.byteLength > 1_500_000 ? buf.slice(0, 1_500_000) : buf;
    const body = new TextDecoder("utf-8", { fatal: false }).decode(slice);
    return { status: resp.status, finalUrl: finalUrl.toString(), headers, body };
  } catch {
    return { status: 0, finalUrl: urlStr, headers: {}, body: "" };
  } finally {
    clearTimeout(timer);
  }
}

export async function runAudit(targetUrl, timeoutSec = 12) {
  const { origin, pageUrl } = normalizeUrlInput(targetUrl);

  const checks = [];
  const page = await fetchResource(pageUrl, timeoutSec);
  if (page.status !== 200 || !page.body) {
    const wafReason = detectWafChallenge(page.status, page.headers, page.body);
    const retryAfter = page.headers["retry-after"];
    const retryNote =
      page.status === 429
        ? retryAfter
          ? ` (Retry-After: ${retryAfter})`
          : " (missing Retry-After header per AR-READ-02)"
        : "";
    const detail = wafReason
      ? `HTTP ${page.status}${retryNote} (${wafReason}) — non-browser test IP challenged by WAF; verify official crawler access via CDN/server logs (e.g., Cloudflare AI Crawl Control)`
      : `HTTP status ${page.status}`;
    checks.push(buildCheck("http_status", "Target Page Reachability", "fail", detail));
    return {
      url: pageUrl,
      origin,
      spec_version: AGENTREADY_SPEC_VERSION,
      score: 0,
      passed: 0,
      total: checks.length,
      waf_diagnosis: wafReason,
      checks,
    };
  }

  checks.push(buildCheck("http_status", "Target Page Reachability", "pass", "HTTP 200 OK"));
  const info = inspectHtmlDocument(page.body, page.headers.link || "");

  const robotsCombined = `${info.meta_robots} ${page.headers["x-robots-tag"] || ""}`.toLowerCase();
  if (robotsCombined.includes("noindex")) {
    checks.push(buildCheck("indexable", "Indexability Directive", "fail", `Blocked by noindex (${robotsCombined.trim()})`));
  } else {
    checks.push(buildCheck("indexable", "Indexability Directive", "pass", "Page allows search indexing"));
  }

  const chars = info.visible_text_chars;
  if (chars >= 1200) {
    checks.push(buildCheck("ssr_text", "SSR HTML Text Extractability", "pass", `${chars} visible characters in initial HTML`));
  } else if (chars >= 300) {
    checks.push(
      buildCheck("ssr_text", "SSR HTML Text Extractability", "warn", `Only ${chars} visible characters in initial HTML (check client-only tabs)`)
    );
  } else {
    checks.push(
      buildCheck("ssr_text", "SSR HTML Text Extractability", "fail", `Only ${chars} visible characters in initial HTML (likely client-rendered shell)`)
    );
  }

  if (info.canonical) {
    checks.push(buildCheck("canonical", "Canonical URL", "pass", info.canonical));
  } else {
    checks.push(buildCheck("canonical", "Canonical URL", "warn", "Missing <link rel='canonical'>"));
  }

  if (info.title && info.meta_description) {
    checks.push(buildCheck("meta_tags", "Title & Meta Description", "pass", `Title (${info.title.length} chars) & meta description present`));
  } else {
    checks.push(buildCheck("meta_tags", "Title & Meta Description", "warn", "Missing <title> or <meta name='description'>"));
  }

  const uniqueTypes = [...new Set(info.schema_types)];
  if (uniqueTypes.length > 0) {
    const idNote =
      info.schema_ids.length > 0
        ? ` with @id (${info.schema_ids.length})`
        : " (consider adding @id entity anchors)";
    checks.push(buildCheck("json_ld", "Schema.org JSON-LD", "pass", `Detected ${uniqueTypes.join(", ")}${idNote}`));
  } else {
    checks.push(buildCheck("json_ld", "Schema.org JSON-LD", "warn", "No application/ld+json structured data found"));
  }

  const soft404ProbeUrl = `${origin}${SOFT_404_PROBE_PATH}`;
  const [robotsRes, llmsRes, llmsFullRes, sitemapRes, soft404Res, aiCatalogRes] = await Promise.all([
    fetchResource(`${origin}/robots.txt`, timeoutSec),
    fetchResource(`${origin}/llms.txt`, timeoutSec),
    fetchResource(`${origin}/llms-full.txt`, timeoutSec),
    fetchResource(`${origin}/sitemap.xml`, timeoutSec),
    fetchResource(soft404ProbeUrl, Math.min(timeoutSec, 8)),
    fetchResource(`${origin}/.well-known/ai-catalog.json`, Math.min(timeoutSec, 8)),
  ]);

  const soft404Eval = evaluateSoft404Probe({
    status: soft404Res.status,
    probeUrl: soft404ProbeUrl,
    finalUrl: soft404Res.finalUrl,
  });
  checks.push(soft404Eval.check);

  if (robotsRes.status === 200 && robotsRes.body) {
    const posture = parseRobotsRules(robotsRes.body);
    const searchAndFetch = new Set([...AI_CRAWLER_ROLES.search_retrieval, ...AI_CRAWLER_ROLES.user_fetchers]);
    const blockedSearch = Object.entries(posture)
      .filter(([bot, state]) => state === "blocked" && searchAndFetch.has(bot))
      .map(([bot]) => bot);
    const blockedTraining = Object.entries(posture)
      .filter(([bot, state]) => state === "blocked" && !searchAndFetch.has(bot))
      .map(([bot]) => bot);
    if (blockedSearch.length > 0) {
      const trainingNote = blockedTraining.length > 0 ? `; training/opt-out blocked: ${blockedTraining.join(", ")}` : "";
      checks.push(
        buildCheck("ai_crawlers", "AI Crawler Access (robots.txt)", "warn", `Blocked search/user crawlers: ${blockedSearch.join(", ")}${trainingNote}`)
      );
    } else if (blockedTraining.length > 0) {
      checks.push(
        buildCheck(
          "ai_crawlers",
          "AI Crawler Access (robots.txt)",
          "pass",
          `All search/user-fetcher crawlers allowed (training/opt-out blocked: ${blockedTraining.join(", ")})`
        )
      );
    } else {
      checks.push(
        buildCheck("ai_crawlers", "AI Crawler Access (robots.txt)", "pass", `All ${AI_CRAWLERS.length} checked AI crawler & control tokens allowed`)
      );
    }
  } else {
    checks.push(buildCheck("ai_crawlers", "AI Crawler Access (robots.txt)", "warn", `/robots.txt returned HTTP ${robotsRes.status}`));
  }

  const llmsEval = evaluateLlmsEndpoints(
    llmsRes.status,
    llmsRes.body,
    llmsFullRes.status,
    llmsFullRes.body,
    info.discovery_links.llms_linked
  );
  checks.push(llmsEval.check);

  if (sitemapRes.status === 200 && sitemapRes.body.includes("<loc>")) {
    const locCount = (sitemapRes.body.match(/<loc>/g) || []).length;
    checks.push(buildCheck("sitemap_xml", "XML Sitemap", "pass", `/sitemap.xml present (${locCount} URLs)`));
  } else {
    checks.push(buildCheck("sitemap_xml", "XML Sitemap", "warn", `/sitemap.xml missing or invalid (HTTP ${sitemapRes.status})`));
  }

  const parsedCatalog = aiCatalogRes.status === 200 ? parseAiCatalogJson(aiCatalogRes.body) : null;
  const aiCatalogValid = Boolean(aiCatalogRes.status === 200 && parsedCatalog?.valid_json);
  const aiCatalogSummary = {
    present: aiCatalogValid,
    http_status: aiCatalogRes.status,
    valid_json: aiCatalogValid,
    spec_version: parsedCatalog?.spec_version || "",
    entries_count: parsedCatalog?.entries_count || 0,
    linked_from_page: info.discovery_links.ai_catalog_linked,
  };
  if (aiCatalogValid) {
    const versionPart = aiCatalogSummary.spec_version ? `v${aiCatalogSummary.spec_version}, ` : "";
    const linkPart = aiCatalogSummary.linked_from_page
      ? "linked from page/Link header"
      : 'add <link rel="ai-catalog"> for discovery';
    checks.push(
      buildCheck(
        "ai_catalog",
        "AI Discovery Catalog (.well-known)",
        "pass",
        `/.well-known/ai-catalog.json present (${versionPart}${aiCatalogSummary.entries_count} entries; ${linkPart})`
      )
    );
  } else {
    checks.push(
      buildCheck(
        "ai_catalog",
        "AI Discovery Catalog (.well-known)",
        "info",
        "/.well-known/ai-catalog.json not published (optional AgentReady MAY for advertising MCP, OpenAPI, llms.txt & skills)"
      )
    );
  }

  const scoredChecks = checks.filter((c) => c.status !== "info");
  const passed = scoredChecks.filter((c) => c.status === "pass").length;
  const score = scoredChecks.length > 0 ? Math.round((passed / scoredChecks.length) * 100) : 0;
  return {
    url: pageUrl,
    origin,
    spec_version: AGENTREADY_SPEC_VERSION,
    score,
    passed,
    total: scoredChecks.length,
    info_count: checks.length - scoredChecks.length,
    checks,
    llms_full_txt: llmsEval.llms_full_txt,
    discovery_links: info.discovery_links,
    soft_404: soft404Eval.summary,
    ai_catalog: aiCatalogSummary,
    platform: "https://www.innflows.com/platform/website-ai-audit",
  };
}

export async function probeCrawlerAccess(targetUrl, timeoutSec = 12) {
  const { origin, pageUrl } = normalizeUrlInput(targetUrl);
  const robotsRes = await fetchResource(`${origin}/robots.txt`, timeoutSec);
  const robotsPosture = robotsRes.status === 200 && robotsRes.body ? parseRobotsRules(robotsRes.body) : {};

  const entries = Object.entries(PROBE_USER_AGENTS);
  const probeResults = await Promise.all(
    entries.map(async ([botName, ua]) => {
      const res = await fetchResource(pageUrl, timeoutSec, ua);
      const visibleChars = res.body ? stripVisibleText(res.body).length : 0;
      const wafReason = detectWafChallenge(res.status, res.headers, res.body);
      const robotsRule = botName === "Browser-Baseline" ? "n/a" : robotsPosture[botName] || "unknown";
      const silentBlock =
        botName !== "Browser-Baseline" &&
        robotsRule !== "blocked" &&
        (res.status !== 200 || Boolean(wafReason));

      return {
        agent: botName,
        robots_txt_posture: robotsRule,
        http_status: res.status,
        visible_text_chars: visibleChars,
        server_header: res.headers["server"] || null,
        waf_diagnosis: wafReason,
        silent_waf_block: silentBlock,
      };
    })
  );

  const baseline = probeResults.find((r) => r.agent === "Browser-Baseline");
  const silentBlockedAgents = probeResults.filter((r) => r.silent_waf_block).map((r) => r.agent);

  return {
    url: pageUrl,
    origin,
    robots_txt_status: robotsRes.status,
    baseline_status: baseline ? baseline.http_status : 0,
    baseline_visible_chars: baseline ? baseline.visible_text_chars : 0,
    silent_waf_blocks_detected: silentBlockedAgents.length > 0,
    silent_blocked_agents: silentBlockedAgents,
    methodology_note:
      "Synthetic probes run from a non-verified HTTP client IP. A 403/WAF challenge to spoofed crawler User-Agents indicates bot-verification is active, not necessarily that verified crawler IP ranges (e.g., official OAI-SearchBot or Googlebot) are blocked. Confirm real access in CDN or server logs.",
    probes: probeResults,
    platform: "https://www.innflows.com/platform/website-ai-audit",
  };
}

function classifyPathSection(pathname) {
  const seg = pathname.split("/").filter(Boolean)[0]?.toLowerCase() || "";
  if (!seg) return "Core Pages";
  if (["docs", "documentation", "guide", "guides", "reference", "api", "developers"].includes(seg)) return "Documentation";
  if (["platform", "product", "products", "features", "solutions", "integrations", "pricing"].includes(seg)) return "Product & Pricing";
  if (["blog", "research", "articles", "news", "insights", "resources"].includes(seg)) return "Research & Blog";
  return "Key Pages";
}

export async function inspectOrGenerateLlmsTxt(targetUrl, options = {}) {
  const mode = options.mode === "generate" ? "generate" : "validate";
  const maxLinks = Math.min(Math.max(Number(options.maxLinks || 20), 5), 50);
  const timeoutSec = Number(options.timeoutSec || 12);
  const { parsed, origin, pageUrl } = normalizeUrlInput(targetUrl);

  if (mode === "validate") {
    const llmsUrl = parsed.pathname.endsWith(".txt") ? pageUrl : `${origin}/llms.txt`;
    const [llmsRes, fullRes] = await Promise.all([
      fetchResource(llmsUrl, timeoutSec),
      fetchResource(`${origin}/llms-full.txt`, timeoutSec),
    ]);

    if (llmsRes.status !== 200 || !llmsRes.body) {
      return {
        mode: "validate",
        url: llmsUrl,
        origin,
        http_status: llmsRes.status,
        has_llms_full_txt: fullRes.status === 200 && fullRes.body.trim().length > 80 && !parseLlmsTxtDocument(fullRes.body).is_html_fallback,
        llms_full_txt_html_fallback: fullRes.status === 200 && Boolean(fullRes.body.trim()) && parseLlmsTxtDocument(fullRes.body).is_html_fallback,
        valid_spec: false,
        issues: [`${llmsUrl} returned HTTP ${llmsRes.status}`],
        hint: "Run with mode='generate' (or CLI --generate) to synthesize a starter /llms.txt from your homepage and sitemap.xml.",
      };
    }

    const report = parseLlmsTxtDocument(llmsRes.body);
    const sampleLinks = report.links.slice(0, 8);
    const linkChecks = await Promise.all(
      sampleLinks.map(async (item) => {
        const r = await fetchResource(item.url, Math.min(timeoutSec, 8));
        return { url: item.url, title: item.title, http_status: r.status, ok: r.status >= 200 && r.status < 400 };
      })
    );
    const brokenLinks = linkChecks.filter((c) => !c.ok);
    if (brokenLinks.length > 0) {
      report.issues.push(`${brokenLinks.length}/${linkChecks.length} sampled links returned non-2xx/3xx status`);
    }

    return {
      mode: "validate",
      url: llmsUrl,
      origin,
      http_status: llmsRes.status,
      has_llms_full_txt: fullRes.status === 200 && fullRes.body.trim().length > 80 && !parseLlmsTxtDocument(fullRes.body).is_html_fallback,
      llms_full_txt: evaluateLlmsEndpoints(llmsRes.status, llmsRes.body, fullRes.status, fullRes.body).llms_full_txt,
      ...report,
      sampled_link_checks: linkChecks,
      platform: "https://www.innflows.com/platform/website-ai-audit",
    };
  }

  // mode === "generate"
  const [homeRes, sitemapRes] = await Promise.all([
    fetchResource(pageUrl, timeoutSec),
    fetchResource(`${origin}/sitemap.xml`, timeoutSec),
  ]);

  const homeInfo = homeRes.body ? inspectHtmlDocument(homeRes.body) : { title: parsed.hostname, meta_description: "" };
  const candidateUrls = new Set([`${origin}/`]);

  if (sitemapRes.status === 200 && sitemapRes.body) {
    for (const m of sitemapRes.body.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
      try {
        const u = new URL(m[1].trim());
        if (u.origin === origin && !u.pathname.endsWith(".xml")) {
          candidateUrls.add(u.toString());
        }
      } catch {
        // ignore invalid URL
      }
      if (candidateUrls.size >= maxLinks * 3) break;
    }
  }

  if (homeRes.body && candidateUrls.size < maxLinks) {
    for (const m of homeRes.body.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#]+)["']/gi)) {
      try {
        const u = new URL(m[1].trim(), origin);
        if (u.origin === origin && (u.protocol === "https:" || u.protocol === "http:")) {
          candidateUrls.add(u.toString());
        }
      } catch {
        // ignore
      }
      if (candidateUrls.size >= maxLinks * 2) break;
    }
  }

  const selectedUrls = [...candidateUrls].slice(0, maxLinks);
  const pageSummaries = await Promise.all(
    selectedUrls.map(async (u) => {
      if (u === pageUrl && homeRes.body) {
        return {
          url: u,
          pathname: new URL(u).pathname,
          title: homeInfo.title || parsed.hostname,
          description: homeInfo.meta_description || "Official homepage",
          ok: homeRes.status === 200,
        };
      }
      const r = await fetchResource(u, Math.min(timeoutSec, 8));
      if (r.status !== 200 || !r.body) return { url: u, pathname: new URL(u).pathname, ok: false };
      const inf = inspectHtmlDocument(r.body);
      return {
        url: u,
        pathname: new URL(u).pathname,
        title: inf.title || new URL(u).pathname,
        description: inf.meta_description || "",
        ok: true,
      };
    })
  );

  const validPages = pageSummaries.filter((p) => p.ok);
  const grouped = new Map();
  for (const p of validPages) {
    const sec = classifyPathSection(p.pathname);
    if (!grouped.has(sec)) grouped.set(sec, []);
    grouped.get(sec).push(p);
  }

  const siteTitle = homeInfo.title ? homeInfo.title.split(/\s+[|\-–—]\s+/)[0].trim() : parsed.hostname;
  const summaryLine =
    homeInfo.meta_description || `Machine-readable index of ${siteTitle} (${origin}) for AI search engines and LLM agents.`;

  const mdLines = [`# ${siteTitle}`, "", `> ${summaryLine}`, ""];
  for (const [sec, items] of grouped.entries()) {
    mdLines.push(`## ${sec}`, "");
    for (const item of items) {
      const descSuffix = item.description ? `: ${item.description.replace(/\s+/g, " ").slice(0, 160)}` : "";
      mdLines.push(`- [${item.title}](${item.url})${descSuffix}`);
    }
    mdLines.push("");
  }

  return {
    mode: "generate",
    origin,
    pages_indexed: validPages.length,
    generated_markdown: mdLines.join("\n").trim() + "\n",
    platform: "https://www.innflows.com/platform/website-ai-audit",
  };
}

export async function inspectSchemaEntityGraph(targetUrl, timeoutSec = 12) {
  const { origin, pageUrl } = normalizeUrlInput(targetUrl);
  const page = await fetchResource(pageUrl, timeoutSec);
  if (page.status !== 200 || !page.body) {
    return {
      url: pageUrl,
      origin,
      http_status: page.status,
      error: `Target URL returned HTTP ${page.status}`,
    };
  }

  const info = inspectHtmlDocument(page.body);
  const graph = extractSchemaGraphFromHtml(page.body);

  const recommended = ["Organization", "WebSite"];
  const typeSet = new Set(graph.unique_types);
  const hasAppOrProductOrArticle =
    typeSet.has("SoftwareApplication") ||
    typeSet.has("WebApplication") ||
    typeSet.has("Product") ||
    typeSet.has("Article") ||
    typeSet.has("BlogPosting") ||
    typeSet.has("TechArticle");

  const missingCore = recommended.filter((t) => !typeSet.has(t));
  if (!hasAppOrProductOrArticle) {
    missingCore.push("SoftwareApplication | Product | Article");
  }

  const sampleSameAs = graph.same_as_urls.slice(0, 8);
  const sameAsChecks = await Promise.all(
    sampleSameAs.map(async (u) => {
      try {
        const r = await fetchResource(u, Math.min(timeoutSec, 8));
        return { url: u, http_status: r.status, reachable: r.status >= 200 && r.status < 405 };
      } catch {
        return { url: u, http_status: 0, reachable: false };
      }
    })
  );

  const starterTemplate =
    missingCore.length > 0
      ? {
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "Organization",
              "@id": `${origin}/#organization`,
              name: info.title ? info.title.split(/\s+[|\-–—]\s+/)[0].trim() : new URL(origin).hostname,
              url: origin,
              sameAs: graph.same_as_urls.length > 0 ? graph.same_as_urls : [`https://github.com/YOUR_ORG`],
            },
            {
              "@type": "WebSite",
              "@id": `${origin}/#website`,
              url: origin,
              name: info.title || new URL(origin).hostname,
              publisher: { "@id": `${origin}/#organization` },
            },
          ],
        }
      : null;

  return {
    url: pageUrl,
    origin,
    http_status: page.status,
    blocks_count: graph.blocks_count,
    parse_errors: graph.parse_errors,
    unique_types: graph.unique_types,
    defined_ids: graph.defined_ids,
    dangling_id_references: graph.dangling_ids,
    entities: graph.entities,
    same_as_count: graph.same_as_urls.length,
    sampled_same_as_checks: sameAsChecks,
    missing_recommended_types: missingCore,
    suggested_json_ld_template: starterTemplate,
    platform: "https://www.innflows.com/platform/website-ai-audit",
  };
}

export async function compareWebsites(urls, timeoutSec = 12) {
  if (!Array.isArray(urls) || urls.length < 2) {
    throw new Error("Please provide at least 2 URLs to compare.");
  }
  const capped = urls.slice(0, 5);
  const reports = await Promise.all(capped.map((u) => runAudit(u, timeoutSec)));

  const rows = reports.map((r) => {
    const byId = Object.fromEntries((r.checks || []).map((c) => [c.id, c]));
    return {
      url: r.url,
      score: r.score ?? 0,
      passed: `${r.passed ?? 0}/${r.total ?? 0}`,
      ssr_status: byId.ssr_text?.detail || "n/a",
      json_ld: byId.json_ld?.detail || "n/a",
      ai_crawlers: byId.ai_crawlers?.detail || "n/a",
      llms_txt: byId.llms_txt?.detail || "n/a",
      sitemap_xml: byId.sitemap_xml?.detail || "n/a",
    };
  });

  const mdLines = [
    "| Website | Score | Passed | SSR HTML Text | Schema.org JSON-LD | AI Crawlers (robots.txt) | /llms.txt | /sitemap.xml |",
    "| :--- | :---: | :---: | :--- | :--- | :--- | :--- | :--- |",
    ...rows.map(
      (r) =>
        `| ${r.url} | **${r.score}/100** | ${r.passed} | ${r.ssr_status} | ${r.json_ld} | ${r.ai_crawlers} | ${r.llms_txt} | ${r.sitemap_xml} |`
    ),
  ];

  return {
    compared_count: rows.length,
    markdown_table: mdLines.join("\n"),
    results: rows,
    raw_reports: reports,
    platform: "https://www.innflows.com/platform/website-ai-audit",
  };
}

export function formatReportText(report) {
  const icons = { pass: "[PASS]", warn: "[WARN]", fail: "[FAIL]" };
  const specLabel = report.spec_version ? ` (AgentReady v${report.spec_version})` : "";
  const lines = [
    "",
    `Website AI-Readiness Audit — ${report.url}${specLabel}`,
    "=".repeat(78),
  ];
  for (const c of report.checks) {
    const icon = (icons[c.status] || "[INFO]").padEnd(6, " ");
    const specTag = c.spec_ref ? `[${c.spec_ref}] `.padEnd(13, " ") : " ".repeat(13);
    const name = String(c.name).padEnd(34, " ");
    lines.push(`${icon} ${specTag}${name} ${c.detail}`);
  }
  lines.push("-".repeat(78));
  lines.push(`Summary: ${report.passed}/${report.total} checks passed (Score: ${report.score}/100).`);
  lines.push("Powered by Innflows GEO (https://www.innflows.com/platform/website-ai-audit)");
  lines.push("");
  return lines.join("\n");
}

export function formatProbeText(probeReport) {
  const lines = [
    "",
    `AI Crawler Live HTTP & WAF Probe — ${probeReport.url}`,
    "=".repeat(82),
    `${"Agent".padEnd(20)} | ${"robots.txt".padEnd(15)} | ${"HTTP".padEnd(6)} | ${"HTML Chars".padEnd(10)} | Diagnosis`,
    "-".repeat(82),
  ];
  for (const p of probeReport.probes) {
    const diag = p.silent_waf_block
      ? `WAF CHALLENGE / NON-200 (${p.waf_diagnosis || `HTTP ${p.http_status}`})`
      : p.waf_diagnosis || "OK";
    lines.push(
      `${p.agent.padEnd(20)} | ${String(p.robots_txt_posture).padEnd(15)} | ${String(p.http_status).padEnd(6)} | ${String(p.visible_text_chars).padEnd(10)} | ${diag}`
    );
  }
  lines.push("-".repeat(82));
  lines.push(
    probeReport.silent_waf_blocks_detected
      ? `Result: INFO/WARN — Non-browser probe challenged for: ${probeReport.silent_blocked_agents.join(", ")}`
      : "Result: PASS — Live HTTP responses match /robots.txt posture across all probed User-Agents."
  );
  if (probeReport.methodology_note) {
    lines.push(`Note: ${probeReport.methodology_note}`);
  }
  lines.push("");
  return lines.join("\n");
}

function printHelp() {
  console.log(
    [
      `@innflows/ai-readiness-audit v${PKG_VERSION} — GEO & AEO Website AI-Readiness Toolkit`,
      "",
      "Usage:",
      "  npx @innflows/ai-readiness-audit <url> [--json] [--fail-under 80] [--timeout 12]",
      "  npx @innflows/ai-readiness-audit probe-crawlers <url> [--json]",
      "  npx @innflows/ai-readiness-audit llms-txt <url> [--generate] [--max-links 20] [--json]",
      "  npx @innflows/ai-readiness-audit schema-graph <url> [--json]",
      "  npx @innflows/ai-readiness-audit compare <url1> <url2> [url3...] [--json]",
      "  npx -y @innflows/ai-readiness-audit --mcp   # Start 5-tool MCP stdio server",
      "",
      "Maintained by Innflows GEO (https://www.innflows.com/platform/website-ai-audit)",
    ].join("\n")
  );
}

async function main() {
  const argv = process.argv.slice(2);
  const invokedAsMcp = (process.argv[1] || "").endsWith("ai-readiness-audit-mcp");
  if (invokedAsMcp || argv.includes("--mcp")) {
    startMcpStdioServer();
    return;
  }

  if (argv.includes("-v") || argv.includes("--version")) {
    console.log(PKG_VERSION);
    return;
  }

  if (argv.includes("-h") || argv.includes("--help") || argv.length === 0) {
    printHelp();
    process.exit(argv.length === 0 ? 1 : 0);
  }

  const jsonOut = argv.includes("--json");
  const getNumFlag = (flag, fallback) => {
    const idx = argv.indexOf(flag);
    return idx !== -1 && argv[idx + 1] ? Number(argv[idx + 1]) : fallback;
  };
  const timeoutSec = getNumFlag("--timeout", 12) || 12;
  const failUnder = getNumFlag("--fail-under", null);
  const maxLinks = getNumFlag("--max-links", 20) || 20;

  const valuedFlags = new Set(["--timeout", "--fail-under", "--max-links"]);
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (valuedFlags.has(a)) {
      i += 1;
      continue;
    }
    if (!a.startsWith("-")) positional.push(a);
  }

  const subcommands = new Set(["audit", "probe-crawlers", "llms-txt", "schema-graph", "compare"]);
  const cmd = subcommands.has(positional[0]) ? positional[0] : "audit";
  const targets = subcommands.has(positional[0]) ? positional.slice(1) : positional;

  if (cmd === "compare") {
    if (targets.length < 2) {
      console.error("Error: 'compare' requires 2 to 5 URLs.");
      process.exit(1);
    }
    const cmp = await compareWebsites(targets, timeoutSec);
    console.log(jsonOut ? JSON.stringify(cmp, null, 2) : `\n${cmp.markdown_table}\n`);
    return;
  }

  const targetUrl = targets[0];
  if (!targetUrl) {
    console.error("Error: missing <url> argument.");
    process.exit(1);
  }

  if (cmd === "probe-crawlers") {
    const res = await probeCrawlerAccess(targetUrl, timeoutSec);
    console.log(jsonOut ? JSON.stringify(res, null, 2) : formatProbeText(res));
    if (failUnder !== null && res.silent_waf_blocks_detected) process.exit(2);
    return;
  }

  if (cmd === "llms-txt") {
    const generate = argv.includes("--generate");
    const res = await inspectOrGenerateLlmsTxt(targetUrl, {
      mode: generate ? "generate" : "validate",
      maxLinks,
      timeoutSec,
    });
    if (jsonOut) {
      console.log(JSON.stringify(res, null, 2));
    } else if (generate) {
      process.stdout.write(res.generated_markdown);
    } else {
      console.log(JSON.stringify(res, null, 2));
    }
    return;
  }

  if (cmd === "schema-graph") {
    const res = await inspectSchemaEntityGraph(targetUrl, timeoutSec);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const report = await runAudit(targetUrl, timeoutSec);
  if (jsonOut) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReportText(report));
  }
  if (failUnder !== null && !Number.isNaN(failUnder) && report.score < failUnder) {
    console.error(`CI Gate Failed: score ${report.score}/100 is below --fail-under ${failUnder}.`);
    process.exit(2);
  }
}

const isDirectRun =
  import.meta.url === `file://${process.argv[1]}` ||
  (process.argv[1] && process.argv[1].endsWith("ai-readiness-audit")) ||
  (process.argv[1] && process.argv[1].endsWith("ai-readiness-audit-mcp")) ||
  (process.argv[1] && process.argv[1].endsWith("cli.mjs"));

if (isDirectRun && !process.env.AI_AUDIT_IMPORT_ONLY) {
  main();
}
