/**
 * PDF Extraction Remote MCP Server
 * Compatible with Claude.ai custom connectors (Streamable HTTP transport)
 *
 * Supports:
 *  - extract_text_from_url   : download a PDF from a URL and extract text
 *  - extract_text_from_base64: accept a base64-encoded PDF and extract text
 *  - get_pdf_metadata        : return page count, title, author, etc.
 */

import express from "express";
import cors from "cors";
import multer from "multer";
import pdf from "pdf-parse/lib/pdf-parse.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import https from "https";
import http from "http";

// ─── Config ──────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || null; // optional: set to require auth
// ─────────────────────────────────────────────────────────────────────────────

// ── Helper: fetch a URL as a Buffer ──────────────────────────────────────────
function fetchUrl(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https") ? https : http;
    lib
      .get(url, (res) => {
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        }
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve(Buffer.concat(chunks)));
      })
      .on("error", reject);
  });
}

// ── Helper: parse PDF buffer → { text, numpages, info } ──────────────────────
async function parsePdf(buffer) {
  const data = await pdf(buffer);
  return {
    text: data.text,
    pageCount: data.numpages,
    info: data.info || {},
  };
}

// ── Auth middleware ───────────────────────────────────────────────────────────
function authMiddleware(req, res, next) {
  if (!API_KEY) return next(); // authless mode
  const header = req.headers["authorization"] || "";
  const token = header.replace(/^Bearer\s+/i, "");
  if (token !== API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

// ── Build MCP server factory ──────────────────────────────────────────────────
function createMcpServer() {
  const server = new McpServer({
    name: "pdf-extraction",
    version: "1.0.0",
  });

  // ── Tool 1: extract text from a URL ────────────────────────────────────────
  server.tool(
    "extract_text_from_url",
    "Download a PDF from a public URL and extract all its text content.",
    {
      url: z.string().url().describe("Public URL of the PDF file"),
      maxChars: z
        .number()
        .int()
        .min(100)
        .max(100000)
        .optional()
        .default(20000)
        .describe("Max characters to return (default 20000)"),
    },
    async ({ url, maxChars }) => {
      try {
        const buffer = await fetchUrl(url);
        const { text, pageCount, info } = await parsePdf(buffer);
        const truncated = text.slice(0, maxChars);
        const wasTruncated = text.length > maxChars;

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  success: true,
                  source: url,
                  pageCount,
                  title: info.Title || null,
                  author: info.Author || null,
                  charCount: text.length,
                  truncated: wasTruncated,
                  text: truncated,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ success: false, error: err.message }),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── Tool 2: extract text from base64 ───────────────────────────────────────
  server.tool(
    "extract_text_from_base64",
    "Extract text from a base64-encoded PDF string.",
    {
      base64: z.string().describe("Base64-encoded PDF content"),
      filename: z
        .string()
        .optional()
        .default("document.pdf")
        .describe("Optional filename for reference"),
      maxChars: z
        .number()
        .int()
        .min(100)
        .max(100000)
        .optional()
        .default(20000)
        .describe("Max characters to return (default 20000)"),
    },
    async ({ base64, filename, maxChars }) => {
      try {
        const buffer = Buffer.from(base64, "base64");
        const { text, pageCount, info } = await parsePdf(buffer);
        const truncated = text.slice(0, maxChars);
        const wasTruncated = text.length > maxChars;

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  success: true,
                  filename,
                  pageCount,
                  title: info.Title || null,
                  author: info.Author || null,
                  charCount: text.length,
                  truncated: wasTruncated,
                  text: truncated,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ success: false, error: err.message }),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── Tool 3: metadata only ───────────────────────────────────────────────────
  server.tool(
    "get_pdf_metadata",
    "Get metadata (page count, title, author, creation date) from a PDF URL without extracting full text.",
    {
      url: z.string().url().describe("Public URL of the PDF file"),
    },
    async ({ url }) => {
      try {
        const buffer = await fetchUrl(url);
        const { pageCount, info } = await parsePdf(buffer);

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  success: true,
                  source: url,
                  pageCount,
                  title: info.Title || null,
                  author: info.Author || null,
                  subject: info.Subject || null,
                  creator: info.Creator || null,
                  creationDate: info.CreationDate || null,
                  modDate: info.ModDate || null,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ success: false, error: err.message }),
            },
          ],
          isError: true,
        };
      }
    }
  );

  return server;
}

// ── Express app ───────────────────────────────────────────────────────────────
const app = express();
app.use(cors());
app.use(express.json({ limit: "50mb" }));

// Health check
app.get("/health", (_req, res) => {
  res.json({ status: "ok", server: "pdf-extraction-mcp", version: "1.0.0" });
});

// MCP endpoint – Streamable HTTP transport (one session per request)
app.all("/mcp", authMiddleware, async (req, res) => {
  const mcpServer = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
  });

  res.on("close", () => {
    transport.close();
    mcpServer.close();
  });

  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP error:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Internal server error" });
    }
  }
});

app.listen(PORT, () => {
  console.log(`\n🚀 PDF Extraction MCP Server running on port ${PORT}`);
  console.log(`   MCP endpoint : http://localhost:${PORT}/mcp`);
  console.log(`   Health check : http://localhost:${PORT}/health`);
  if (API_KEY) {
    console.log(`   Auth         : Bearer token required`);
  } else {
    console.log(`   Auth         : None (set API_KEY env var to enable)`);
  }
  console.log("\nAdd to Claude.ai: Settings → Connectors → Add custom connector");
});
