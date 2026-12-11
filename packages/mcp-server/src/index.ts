#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadMoodleConfig, MoodleService } from '@moodle-mcp/core';
import { createMoodleMcpServer } from './server.js';

async function main() {
  const config = loadMoodleConfig();
  const service = new MoodleService(config);
  const server = createMoodleMcpServer(service);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Importante: en MCP por stdio, todos los logs deben ir exclusivamente a stderr
  console.error(`[moodle-mcp] Servidor MCP conectado vía stdio (${config.baseUrl})`);

  const shutdown = () => {
    service.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[moodle-mcp] Error fatal al iniciar:', err);
  process.exit(1);
});
