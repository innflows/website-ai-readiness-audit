/**
 * MCP (Model Context Protocol) 5-tool stdio server for @innflows/ai-readiness-audit.
 * Maintained by Innflows (https://www.innflows.com).
 */
import readline from "node:readline";
import { PKG_VERSION } from "./parsers.mjs";
import {
  compareWebsites,
  formatProbeText,
  formatReportText,
  inspectOrGenerateLlmsTxt,
  inspectSchemaEntityGraph,
  probeCrawlerAccess,
  runAudit,
} from "./cli.mjs";

export const MCP_TOOLS = [
  {
    name: "audit_website_ai_readiness",
    description:
      "Run a comprehensive AgentReady v2.0.1 & GEO/AEO technical readiness audit (11 deterministic checks) on a single public webpage URL. Evaluates HTTP reachability (with WAF & 429 Retry-After diagnosis), noindex directives, initial SSR HTML text extractability (AR-READ-01), accurate HTTP 404 / soft-404 status (AR-READ-02), canonical/meta tags, Schema.org JSON-LD (AR-READ-08), /robots.txt posture across 12 AI crawlers and control tokens (AR-FIND-01), /llms.txt & /llms-full.txt with explicit HTML/HTTP Link discovery check (AR-READ-06/07), /sitemap.xml (AR-FIND-03), and optional /.well-known/ai-catalog.json (AR-FIND-04).",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Public webpage URL to audit (e.g. https://www.innflows.com/platform).",
        },
        timeout_seconds: {
          type: "number",
          description: "Per-request HTTP timeout in seconds (default: 12, range: 3-30).",
          default: 12,
        },
      },
      required: ["url"],
    },
    annotations: {
      title: "Audit Website AI Readiness",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "probe_ai_crawler_access",
    description:
      "Run synthetic HTTP requests with AI crawler User-Agent headers (OAI-SearchBot, ChatGPT-User, GPTBot, Claude-SearchBot, Claude-User, ClaudeBot, PerplexityBot, Perplexity-User, Applebot-Extended) alongside a browser baseline to inspect non-browser WAF/CDN challenge behavior against /robots.txt posture. Note: 403 challenges from an unverified IP indicate active bot verification rather than proof that verified crawler IPs are blocked; confirm real hits in CDN/server logs.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Public webpage URL to probe across AI crawler User-Agents (e.g. https://www.innflows.com).",
        },
        timeout_seconds: {
          type: "number",
          description: "Per-request HTTP timeout in seconds (default: 12).",
          default: 12,
        },
      },
      required: ["url"],
    },
    annotations: {
      title: "Probe Live AI Crawler & WAF Access",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "inspect_or_generate_llms_txt",
    description:
      "Validate an existing /llms.txt machine-readable index against the llmstxt.org Markdown specification (checking H1 title, summary blockquote, section headings, SPA HTML soft-200 fallbacks, and dead links) OR synthesize a ready-to-publish /llms.txt file from a website's homepage and /sitemap.xml. Set mode='validate' to audit a live /llms.txt, or mode='generate' to draft one.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Website root URL or direct /llms.txt URL (e.g. https://www.innflows.com).",
        },
        mode: {
          type: "string",
          enum: ["validate", "generate"],
          description: "Operation mode: 'validate' inspects the live /llms.txt and samples link health; 'generate' crawls sitemap.xml and homepage metadata to draft a compliant Markdown /llms.txt.",
          default: "validate",
        },
        max_links: {
          type: "number",
          description: "Maximum same-origin URLs to include when mode='generate' (default: 20, max: 50).",
          default: 20,
        },
        timeout_seconds: {
          type: "number",
          description: "Per-request HTTP timeout in seconds (default: 12).",
          default: 12,
        },
      },
      required: ["url"],
    },
    annotations: {
      title: "Validate or Generate llms.txt",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "inspect_schema_entity_graph",
    description:
      "Deeply inspect all Schema.org JSON-LD blocks on a webpage, extracting @type entities, @id node anchors, dangling internal #fragment @id references, and Organization.sameAs authority links (with live HTTP reachability checks). Also generates a starter @graph JSON-LD snippet when core GEO entities (Organization, WebSite, SoftwareApplication/Product/Article) are missing.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Public webpage URL whose Schema.org JSON-LD entity graph should be analyzed.",
        },
        timeout_seconds: {
          type: "number",
          description: "Per-request HTTP timeout in seconds (default: 12).",
          default: 12,
        },
      },
      required: ["url"],
    },
    annotations: {
      title: "Inspect Schema.org JSON-LD Entity Graph",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "compare_websites_ai_readiness",
    description:
      "Benchmark 2 to 5 public websites side by side across all GEO/AEO AI-readiness dimensions (overall score, SSR visible HTML characters, Schema.org JSON-LD types, /robots.txt AI crawler rules, /llms.txt, and /sitemap.xml) and return both a ready-to-share Markdown comparison table and structured JSON results. Use this for competitive GEO benchmarking.",
    inputSchema: {
      type: "object",
      properties: {
        urls: {
          type: "array",
          items: { type: "string" },
          minItems: 2,
          maxItems: 5,
          description: "List of 2 to 5 public webpage URLs to benchmark side by side.",
        },
        timeout_seconds: {
          type: "number",
          description: "Per-request HTTP timeout in seconds (default: 12).",
          default: 12,
        },
      },
      required: ["urls"],
    },
    annotations: {
      title: "Compare Websites AI Readiness",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
];

export async function handleMcpRequest(msg, auditFn = runAudit) {
  if (!msg || typeof msg !== "object") return null;
  const { id, method, params } = msg;
  if (id === undefined) return null; // notification

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: {
          name: "@innflows/ai-readiness-audit",
          version: PKG_VERSION,
        },
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: MCP_TOOLS,
      },
    };
  }

  if (method === "tools/call") {
    const toolName = params?.name;
    const args = params?.arguments || {};
    const timeoutSec = Number(args.timeout_seconds || 12);

    try {
      if (toolName === "audit_website_ai_readiness") {
        if (!args.url || typeof args.url !== "string") {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing required string parameter: url" } };
        }
        const report = await auditFn(args.url, timeoutSec);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `${formatReportText(report)}\n${JSON.stringify(report, null, 2)}` }],
            isError: false,
          },
        };
      }

      if (toolName === "probe_ai_crawler_access") {
        if (!args.url || typeof args.url !== "string") {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing required string parameter: url" } };
        }
        const report = await probeCrawlerAccess(args.url, timeoutSec);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `${formatProbeText(report)}\n${JSON.stringify(report, null, 2)}` }],
            isError: false,
          },
        };
      }

      if (toolName === "inspect_or_generate_llms_txt") {
        if (!args.url || typeof args.url !== "string") {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing required string parameter: url" } };
        }
        const report = await inspectOrGenerateLlmsTxt(args.url, {
          mode: args.mode || "validate",
          maxLinks: args.max_links || 20,
          timeoutSec,
        });
        const textOut =
          report.mode === "generate" && report.generated_markdown
            ? `${report.generated_markdown}\n---\n${JSON.stringify({ origin: report.origin, pages_indexed: report.pages_indexed }, null, 2)}`
            : JSON.stringify(report, null, 2);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: textOut }],
            isError: false,
          },
        };
      }

      if (toolName === "inspect_schema_entity_graph") {
        if (!args.url || typeof args.url !== "string") {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing required string parameter: url" } };
        }
        const report = await inspectSchemaEntityGraph(args.url, timeoutSec);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
            isError: false,
          },
        };
      }

      if (toolName === "compare_websites_ai_readiness") {
        if (!Array.isArray(args.urls) || args.urls.length < 2) {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: "Parameter 'urls' must be an array of 2 to 5 URLs" } };
        }
        const report = await compareWebsites(args.urls, timeoutSec);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `${report.markdown_table}\n\n${JSON.stringify(report.results, null, 2)}` }],
            isError: false,
          },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Tool execution error: ${err.message || String(err)}` }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

export function startMcpStdioServer() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      const reply = await handleMcpRequest(msg);
      if (reply) {
        process.stdout.write(`${JSON.stringify(reply)}\n`);
      }
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`
      );
    }
  });
}
