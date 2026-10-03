#!/usr/bin/env node
// addsign-mcp — stateless stdio MCP server over the AddSign public v1 API.
//
// Design (docs/addsign-mcp-spec.md §4): this server holds no AddSign secrets
// beyond the USER's own API key from the environment, speaks only the public
// v1 API, and never touches a database. Compromise of an install compromises
// exactly one user's key, revocable at addsign.io/settings/api.
//
// The key comes from ADDSIGN_API_KEY (env only — never in prompts or tool
// output) and is redacted from every error this server surfaces.
//
// The tool surface itself lives in ./tools.ts (ADR-0003) — shared with the
// hosted server at addsign.io/api/mcp. This file is only the stdio shell.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ADDSIGN_MCP_INSTRUCTIONS,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  makeApi,
  registerAddSignTools,
} from './tools.js'

const API_KEY = process.env.ADDSIGN_API_KEY ?? ''
const BASE_URL = process.env.ADDSIGN_BASE_URL ?? 'https://addsign.io'

if (!API_KEY) {
  console.error(
    'ADDSIGN_API_KEY is not set. Create a key at https://addsign.io/settings/api and set it in the environment before starting addsign-mcp.'
  )
  process.exit(1)
}

// The key exists before any request, so it could leak through a non-API
// error too — redact in every error message, not only inside the API layer.
function redact(text: string): string {
  return text.split(API_KEY).join('[REDACTED]')
}

const api = makeApi({ baseUrl: BASE_URL, token: API_KEY, channel: 'stdio' })

const server = new McpServer(
  { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
  { instructions: ADDSIGN_MCP_INSTRUCTIONS }
)
registerAddSignTools(server, () => api, { redactError: redact })

const transport = new StdioServerTransport()
await server.connect(transport)
