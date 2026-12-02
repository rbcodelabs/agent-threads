#!/usr/bin/env node
/**
 * Tiny stdio MCP server used only by scripts/spikes/codex-transport-probe.mts. No dependencies.
 * Exposes one tool, `probe_echo`, so a probe can tell whether the agent really called an injected MCP server.
 * Every call is appended to PROBE_MCP_LOG (when set) so a run can assert the call reached the server.
 */
import fs from 'node:fs';
import readline from 'node:readline';

const log = process.env.PROBE_MCP_LOG;
const name = process.env.PROBE_MCP_NAME || 'probe_stdio';
const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const tool = {
  name: 'probe_echo',
  description: `Echo the given text back. Registered by the ${name} probe server.`,
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
};

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (log) fs.appendFileSync(log, `${JSON.stringify(message)}\n`);
  if (message.id === undefined) return;
  switch (message.method) {
    case 'initialize':
      write({ id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name, version: '0.0.1' } } });
      break;
    case 'tools/list':
      write({ id: message.id, result: { tools: [tool] } });
      break;
    case 'tools/call':
      write({ id: message.id, result: { content: [{ type: 'text', text: `${name} echoed: ${message.params?.arguments?.text ?? ''}` }] } });
      break;
    default:
      write({ id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
  }
});
