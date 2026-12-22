// SPDX-License-Identifier: AGPL-3.0-or-later

import {ChatGptError, OPENAI_RESOURCE} from './chatGptOAuth';
import {chatGptSessions} from './chatGptSessions';
import {PI_AGENT_CORE_MODEL_JSON_ENV} from '../../agentRuntime/engines/pi/piAgentCoreConfig';

// The public ID is not a credential. Only a server-created provider env can
// carry the symbol across in-process spreads; JSON/env overrides cannot mint it.
const plan = Symbol('ChatGPT plan');
const keySlot = 'SMARTPERFETTO_PI_AGENT_CORE_CHATGPT_KEY';
type Binding = {id: string; model: string};

export function bindChatGptPlan(env: Record<string, string>, id: string, model: string): void {
  Object.assign(env, {
    [plan]: {id, model},
    [keySlot]: 'chatgpt-plan-' + id,
    [PI_AGENT_CORE_MODEL_JSON_ENV]: JSON.stringify({
      route: {id: model, provider: 'openai', api: 'openai-responses', baseUrl: OPENAI_RESOURCE},
      apiKeyEnv: keySlot,
    }),
  });
}

export function planTransport(env: Record<string, string | undefined>, apiKeyEnv: string | undefined,
  model: {api: string; baseUrl: string; id: string; provider: string}): typeof fetch | undefined {
  const binding = (env as {[plan]?: Binding})[plan];
  if (!binding && apiKeyEnv !== keySlot) return undefined;
  if (!binding || apiKeyEnv !== keySlot || model.api !== 'openai-responses' || model.provider !== 'openai' ||
    model.baseUrl !== OPENAI_RESOURCE || model.id !== binding.model) throw new ChatGptError('invalid');

  // Pi serializes the official Responses stream using a non-secret subscription
  // marker. Only this final, destination-checked request receives a bearer token.
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== OPENAI_RESOURCE + '/responses' || init?.method !== 'POST' || typeof init.body !== 'string') {
      throw new ChatGptError('invalid');
    }
    const body = JSON.parse(init.body);
    if (body.model !== binding.model || body.stream !== true || body.store !== false || !Array.isArray(body.input)) {
      throw new ChatGptError('invalid');
    }
    for (const item of body.input) if (item.role === 'system') item.role = 'developer';
    if (body.tools?.length) {
      body.input.unshift({type: 'additional_tools', role: 'developer', tools: body.tools});
      delete body.tools;
    }
    init.signal?.throwIfAborted();
    const headers = new Headers(init.headers);
    headers.delete('openai-organization');
    headers.delete('openai-project');
    headers.delete('content-length');
    let access: string;
    try {
      const session = await chatGptSessions.current(binding.id);
      access = session.access;
      headers.set('authorization', 'Bearer ' + access);
    } catch (error) {
      if (error instanceof ChatGptError && ['signed_out', 'permission', 'unavailable'].includes(error.code)) {
        return failure(401, 'ChatGPT plan unavailable. Sign in again in local Provider settings.');
      }
      return failure(503, 'ChatGPT could not renew this session. Retry from Provider settings.');
    }
    const response = await fetch(url, {...init, headers, body: JSON.stringify(body), redirect: 'error'});
    if (response.ok) return response;
    await response.body?.cancel();
    if (response.status === 429) return failure(429, 'ChatGPT usage limit reached. Check https://chatgpt.com/settings/usage');
    if (response.status === 401) await chatGptSessions.invalidate(binding.id, access);
    if (response.status === 401 || response.status === 403) return failure(response.status, 'Reconnect ChatGPT in Provider settings.');
    return failure(response.status, 'ChatGPT plan request failed. Check model access and connection.');
  };
}

function failure(status: number, message: string): Response {
  return Response.json({error: {message}}, {status});
}
