import { describe, expect, it } from 'vitest';
import { classifyStatus } from '../src/drivers/http.js';

// A model the provider does not serve is the model's fault: the job moves to another model instead of failing,
// whatever words the provider uses for it.

describe('a 404 for a model the provider does not serve', () => {
  it('is read as a missing model in the wording of each provider', () => {
    // Anthropic
    expect(classifyStatus(404, '{"type":"error","error":{"type":"not_found_error","message":"model: claude-old-1"}}')).toBe('model_gone');
    // Fireworks
    expect(classifyStatus(404, '{"error":{"object":"error","type":"invalid_request_error","message":"Model not found, inaccessible, and/or not deployed"}}')).toBe('model_gone');
    // Ollama, for a model not pulled yet; the engine keeps it in the account
    expect(classifyStatus(404, '{"error":"model \\"llama9\\" not found, try pulling it first"}')).toBe('model_gone');
  });

  it('still leaves a 404 about something else to the task', () => {
    expect(classifyStatus(404, '{"error":{"message":"No endpoints found that support image input","code":404}}')).toBe('bad_request');
    expect(classifyStatus(404, '{"type":"error","error":{"type":"not_found_error","message":"file: file_123 was not found"}}')).toBe('bad_request');
  });
});
