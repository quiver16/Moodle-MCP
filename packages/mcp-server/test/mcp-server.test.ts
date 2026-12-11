import { describe, it, expect } from 'vitest';
import { LocalDatabase, MoodleClient, MoodleService } from '@moodle-mcp/core';
import { createMoodleMcpServer } from '../src/server.js';

describe('createMoodleMcpServer', () => {
  it('instancia el servidor MCP con todas las herramientas y recursos sin errores', () => {
    const db = new LocalDatabase(':memory:');
    const client = new MoodleClient({ baseUrl: 'https://campus.test', token: 'tok' });
    const service = new MoodleService(
      {
        baseUrl: 'https://campus.test',
        token: 'tok',
        service: 'moodle_mobile_app',
        dbPath: ':memory:',
        downloadDir: './downloads',
        timezone: 'UTC',
      },
      { client, db }
    );

    const server = createMoodleMcpServer(service);
    expect(server).toBeDefined();
    service.close();
  });
});
