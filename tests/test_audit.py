import unittest
from ai_readiness_audit import (
    AGENTREADY_SPEC_VERSION,
    AI_CRAWLERS,
    PROBE_USER_AGENTS,
    detect_waf_challenge,
    evaluate_llms_endpoints,
    evaluate_soft_404_probe,
    extract_schema_graph_from_html,
    inspect_html_document,
    parse_ai_catalog_json,
    parse_http_link_header,
    parse_llms_txt_document,
    parse_robots_rules,
)


class TestAIReadinessAudit(unittest.TestCase):
    def test_robots_allows_and_blocks(self) -> None:
        txt = """
        User-agent: *
        Allow: /

        User-agent: GPTBot
        Disallow: /

        User-agent: OAI-SearchBot
        Allow: /
        """
        posture = parse_robots_rules(txt)
        self.assertEqual(len(AI_CRAWLERS), 12)
        self.assertEqual(posture["GPTBot"], "blocked")
        self.assertEqual(posture["OAI-SearchBot"], "allowed")
        self.assertEqual(posture["Claude-SearchBot"], "allowed")
        self.assertEqual(posture["Claude-User"], "allowed")
        self.assertEqual(posture["Perplexity-User"], "allowed")
        self.assertEqual(posture["Googlebot"], "allowed")
        self.assertIn("Claude-SearchBot", PROBE_USER_AGENTS)
        self.assertNotIn("Google-Extended", PROBE_USER_AGENTS)

    def test_html_inspector_and_schema_graph(self) -> None:
        html = """<!doctype html>
        <html><head>
          <title>Innflows GEO Platform</title>
          <meta name="description" content="Generative Engine Optimization platform">
          <meta name="robots" content="index, follow">
          <link rel="canonical" href="https://www.innflows.com/platform">
          <script type="application/ld+json">
            {
              "@context":"https://schema.org",
              "@graph":[
                {"@type":"Organization","@id":"https://www.innflows.com/#organization","name":"Innflows","sameAs":["https://github.com/innflows"]},
                {"@type":"WebSite","publisher":{"@id":"https://www.innflows.com/#organization"},"creator":{"@id":"https://www.innflows.com/#dangling"}}
              ]
            }
          </script>
        </head><body>
          <main><h1>AI Search Visibility Monitoring</h1><p>Track cited URLs across AI search engines.</p></main>
        </body></html>"""
        info = inspect_html_document(html)
        self.assertEqual(info["title"], "Innflows GEO Platform")
        self.assertEqual(info["canonical"], "https://www.innflows.com/platform")
        self.assertIn("Organization", info["schema_types"])
        self.assertIn("https://www.innflows.com/#organization", info["schema_ids"])
        self.assertGreater(info["visible_text_chars"], 40)

        graph = extract_schema_graph_from_html(html)
        self.assertEqual(graph["dangling_ids"], ["https://www.innflows.com/#dangling"])
        self.assertEqual(graph["same_as_urls"], ["https://github.com/innflows"])

    def test_llms_txt_and_waf_detection(self) -> None:
        md = "# Innflows\n> GEO & AEO platform\n## Docs\n- [Platform](https://www.innflows.com/platform): Overview\n"
        parsed = parse_llms_txt_document(md)
        self.assertTrue(parsed["valid_spec"])
        self.assertEqual(parsed["links_count"], 1)

        bad = parse_llms_txt_document("<!DOCTYPE html><html><body>SPA shell</body></html>")
        self.assertFalse(bad["valid_spec"])
        self.assertTrue(bad["is_html_fallback"])

        self.assertEqual(
            detect_waf_challenge(403, {"cf-mitigated": "challenge"}, "Just a moment..."),
            "cloudflare_challenge_header",
        )


    def test_evaluate_llms_endpoints_full_and_spa_trap(self) -> None:
        llms_md = "# Innflows\n> GEO platform\n## Core\n- [Home](https://www.innflows.com): Official site\n" + (" " * 60)
        full_md = "# Innflows Full Specification\n> Complete product, FLOWS model, and pricing specification for AI search crawlers\n## Pricing\nStarter $99/mo, Pro $399/mo\n"
        spa = "<!doctype html><html><body><div id='root'></div></body></html>"
        chk, meta = evaluate_llms_endpoints(200, llms_md, 200, full_md)
        self.assertEqual(chk.status, "pass")
        self.assertTrue(meta["present"])
        chk_trap, meta_trap = evaluate_llms_endpoints(200, llms_md, 200, spa)
        self.assertEqual(chk_trap.status, "warn")
        self.assertTrue(meta_trap["is_html_fallback"])
        chk_missing, _ = evaluate_llms_endpoints(404, "Not Found", 404, "Not Found")
        self.assertEqual(chk_missing.status, "info")
        self.assertIn("optional", chk_missing.detail)

    def test_agentready_v2_discovery_soft404_and_catalog(self) -> None:
        self.assertEqual(AGENTREADY_SPEC_VERSION, "2.0.1")
        hdr = '</llms.txt>; rel="alternate"; type="text/markdown", </.well-known/ai-catalog.json>; rel="ai-catalog"'
        self.assertEqual(len(parse_http_link_header(hdr)), 2)
        html = '<html><head><link rel="alternate" href="/llms.txt"><link rel="ai-catalog" href="/.well-known/ai-catalog.json"></head><body><a href="/llms.txt">llms</a></body></html>'
        info = inspect_html_document(html, hdr)
        dl = info["discovery_links"]
        self.assertTrue(dl["llms_linked"])
        self.assertTrue(dl["ai_catalog_linked"])

        c404, _ = evaluate_soft_404_probe(404, "https://example.com/__p__", "https://example.com/__p__")
        self.assertEqual(c404.status, "pass")
        c200, m200 = evaluate_soft_404_probe(200, "https://example.com/__p__", "https://example.com/__p__")
        self.assertEqual(c200.status, "fail")
        self.assertTrue(m200["is_soft_404"])

        cat = parse_ai_catalog_json('{"specVersion":"0.9","entries":[{"url":"https://example.com/llms.txt"}]}')
        self.assertTrue(cat["valid_json"])
        self.assertEqual(cat["entries_count"], 1)
        self.assertFalse(parse_ai_catalog_json("<!doctype html><html></html>")["valid_json"])


if __name__ == "__main__":
    unittest.main()
