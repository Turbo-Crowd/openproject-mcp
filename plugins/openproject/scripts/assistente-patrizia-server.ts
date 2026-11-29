import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  createOpenProjectApi,
  type OpenProjectApi,
} from "./openproject-api.js";
import { resolveEnvFile } from "./config.js";
import { registerAssistentePatriziaTools } from "./assistente-patrizia-tools.js";

const SERVER_NAME = "io.github.Turbo-Crowd/openproject-mcp-assistente-patrizia";
const SERVER_VERSION = "0.7.2";

function loadEnvFile(path: string): void {
  const source = readFileSync(path, "utf8");
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = value;
  }
}

function loadConfiguration(): {
  baseUrl: string;
  apiToken: string;
  timeoutMs: number;
  authMode: "basic" | "bearer";
} {
  const envFile = resolveEnvFile();
  if (
    (!(process.env.OPENPROJECT_URL ?? process.env.OPENPROJECT_BASE_URL) ||
      !(process.env.OPENPROJECT_API_TOKEN ?? process.env.OPENPROJECT_API_KEY)) &&
    existsSync(envFile)
  ) {
    loadEnvFile(envFile);
  }

  const baseUrl = (
    process.env.OPENPROJECT_URL ?? process.env.OPENPROJECT_BASE_URL
  )?.replace(/\/$/, "");
  const apiToken =
    process.env.OPENPROJECT_API_TOKEN ?? process.env.OPENPROJECT_API_KEY;
  if (!baseUrl || !apiToken) {
    throw new Error(
      "OPENPROJECT_URL and OPENPROJECT_API_TOKEN are required either as " +
        `environment variables or in ${envFile}. OPENPROJECT_BASE_URL and ` +
        "OPENPROJECT_API_KEY are accepted as compatibility aliases.",
    );
  }

  const timeoutMs = Number(process.env.OPENPROJECT_TIMEOUT_MS ?? "30000");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300_000) {
    throw new Error("OPENPROJECT_TIMEOUT_MS must be between 1000 and 300000");
  }

  const authMode = process.env.OPENPROJECT_AUTH_MODE ?? "basic";
  if (authMode !== "basic" && authMode !== "bearer") {
    throw new Error("OPENPROJECT_AUTH_MODE must be basic or bearer");
  }

  return { baseUrl, apiToken, timeoutMs, authMode };
}

export function createAssistentePatriziaServer(api: OpenProjectApi): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerAssistentePatriziaTools(server, api);
  return server;
}

export async function runAssistentePatriziaServer(): Promise<void> {
  const configuration = loadConfiguration();
  const api = createOpenProjectApi(
    configuration.baseUrl,
    configuration.apiToken,
    fetch,
    configuration.timeoutMs,
    configuration.authMode,
  );
  const server = createAssistentePatriziaServer(api);
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await runAssistentePatriziaServer();
}
