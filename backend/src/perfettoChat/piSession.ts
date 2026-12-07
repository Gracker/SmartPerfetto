// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFile} from 'node:fs/promises';
import path from 'node:path';
import type {Message, Model, ModelsSimpleStreamOptions} from '@earendil-works/pi-ai';
import type {ResourceLoader, Skill, ToolDefinition} from '@earendil-works/pi-coding-agent';
import type {ChatProfile} from './config';

const importEsm = new Function('name', 'return import(name)') as <T>(name: string) => Promise<T>;
export type ChatTool = ToolDefinition & {traceResult?: boolean};
const MODEL_REQUEST_LIMIT = 12;
export interface ChatExchange { user: string; answer: string }
export interface PiTurn {
  profile: ChatProfile;
  history: readonly ChatExchange[];
  tools: ChatTool[];
  skill?: Pick<Skill, 'name' | 'description'>;
  traceAttached: boolean;
  text: string;
  signal: AbortSignal;
  canDispatch(): Promise<void>;
  onDiscardDraft(): void;
  onDelta(delta: string): void;
}

export async function runPiTurn(turn: PiTurn): Promise<string> {
  const source = await readFile(path.join(__dirname, '../../strategies/perfetto-chat.template.md'), 'utf8')
    .catch(() => '');
  const [instructions, answerInstructions] = source.split('<!-- answer-only -->')
    .map(section => section.replace(/<!--[\s\S]*?-->/g, '').trim());
  if (!instructions || !answerInstructions) throw new Error('PI_PROMPT_CONFIGURATION_ERROR');
  const [sdk, ai, completions] = await Promise.all([
    importEsm<typeof import('@earendil-works/pi-coding-agent')>('@earendil-works/pi-coding-agent'),
    importEsm<typeof import('@earendil-works/pi-ai')>('@earendil-works/pi-ai'),
    importEsm<{streamSimple(model: Model<'openai-completions'>,
      context: import('@earendil-works/pi-ai').Context,
      opts: ModelsSimpleStreamOptions): import('@earendil-works/pi-ai').AssistantMessageEventStream}>(
      '@earendil-works/pi-ai/api/openai-completions',
    ),
  ]);
  const cwd = '/';
  const {endpoint, model: modelId, apiKey} = turn.profile;
  const model: Model<'openai-completions'> = {
    id: modelId, name: modelId, api: 'openai-completions', provider: 'smartperfetto-chat',
    baseUrl: endpoint.toString().replace(/\/$/, ''), reasoning: false, input: ['text'],
    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
    contextWindow: 64_000, maxTokens: 4096,
    ...(endpoint.hostname === 'api.z.ai' ? {compat: {zaiToolStream: true}} : {}),
  };
  const modelRuntime = await sdk.ModelRuntime.create({
    modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
    credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
  });
  modelRuntime.registerProvider(model.provider, {
    api: model.api, baseUrl: model.baseUrl, models: [model],
  });
  await modelRuntime.setRuntimeApiKey(model.provider, apiKey, {signal: turn.signal});
  let modelRequests = 0;
  let answerOnly = false;
  let upstreamFailure: string | undefined;
  const guardedFetch: typeof fetch = async (input, init) => {
    turn.signal.throwIfAborted();
    if (modelRequests++ >= MODEL_REQUEST_LIMIT) {
      upstreamFailure = 'MODEL_REQUEST_LIMIT';
      throw new Error(upstreamFailure);
    }
    const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (target.origin !== endpoint.origin ||
        target.pathname !== endpoint.pathname.replace(/\/$/, '') + '/chat/completions' ||
        target.search || target.hash) throw new Error('MODEL_ENDPOINT_CHANGED');
    if (typeof init?.body !== 'string' || Buffer.byteLength(init.body) > 384_000) {
      throw new Error('MODEL_REQUEST_TOO_LARGE');
    }
    await turn.canDispatch();
    turn.signal.throwIfAborted();
    const response = await fetch(input, {...init, redirect: 'error', signal: turn.signal}).catch(() => {
      turn.signal.throwIfAborted();
      upstreamFailure = 'MODEL_CONNECTION_FAILED';
      throw new Error(upstreamFailure);
    });
    if (response.status === 429) upstreamFailure = 'MODEL_RATE_LIMITED';
    if (response.status === 401 || response.status === 403) upstreamFailure = 'MODEL_AUTH_FAILED';
    return limitResponse(response);
  };
  modelRuntime.streamSimple = (_model, context, options) => {
    if (modelRequests === MODEL_REQUEST_LIMIT - 1 && turn.traceAttached) {
      // Trusted Pi tool metadata is local to this turn. Model and bundle text cannot set it.
      answerOnly = context.messages.some(message => message.role === 'toolResult' && !message.isError &&
        message.details && typeof message.details === 'object' && 'nativeQueryEvidence' in message.details &&
        message.details.nativeQueryEvidence === true);
    }
    // The final request uses the original question and native evidence, with no executable declarations.
    const requestContext = answerOnly
      ? {messages: answerMessages(context.messages, turn.tools, answerInstructions)} : context;
    return completions.streamSimple(model, requestContext, {
      apiKey, signal: options?.signal, maxRetries: 0, cacheRetention: 'none', fetch: guardedFetch,
      ...(answerOnly ? {toolChoice: 'none'} : {}),
    });
  };
  const skill: Skill | undefined = turn.skill && {
    ...turn.skill, filePath: 'SKILL.md', baseDir: '.',
    sourceInfo: {path: 'SKILL.md', source: 'perfetto-chat', scope: 'temporary', origin: 'package'},
    disableModelInvocation: false,
  };
  const extensions = {extensions: [], errors: [], runtime: sdk.createExtensionRuntime()};
  const resourceLoader: ResourceLoader = {
    getExtensions: () => extensions,
    getSkills: () => ({skills: skill ? [skill] : [], diagnostics: []}),
    getPrompts: () => ({prompts: [], diagnostics: []}),
    getThemes: () => ({themes: [], diagnostics: []}),
    getAgentsFiles: () => ({agentsFiles: []}),
    getSystemPrompt: () => [
      instructions,
      skill ? `Available standard Skill: ${skill.name}. ${skill.description}`
        : 'The standard Skill bundle is unavailable. Answer general questions only.',
      turn.traceAttached ? 'A local trace is attached.' : 'No local trace is attached.',
    ].join('\n\n'),
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
  const sessionManager = sdk.SessionManager.inMemory(cwd);
  for (const exchange of turn.history) {
    sessionManager.appendMessage({role: 'user', content: exchange.user, timestamp: Date.now()});
    sessionManager.appendMessage({
      role: 'assistant', content: [{type: 'text', text: exchange.answer}],
      api: model.api, provider: model.provider, model: model.id,
      usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
      timestamp: Date.now(), stopReason: 'stop',
    });
  }
  const {session} = await sdk.createAgentSession({
    cwd, agentDir: cwd, model, modelRuntime, sessionManager, resourceLoader,
    customTools: turn.tools.map(tool => ({
      ...tool,
      execute(...args) {
        turn.signal.throwIfAborted();
        // Compatible endpoints may disregard tool_choice. Fence execution locally as well.
        if (answerOnly) {
          upstreamFailure = 'MODEL_REQUEST_LIMIT';
          throw new Error(upstreamFailure);
        }
        return tool.execute(...args);
      },
    })), noTools: 'builtin',
    settingsManager: sdk.SettingsManager.inMemory({
      cacheWarming: 'off', compaction: {enabled: false}, retry: {enabled: false},
    }),
    thinkingLevel: 'off',
  });

  let finalText: string | undefined;
  let aborting: Promise<void> | undefined;
  const abort = () => { aborting ??= session.abort(); };
  const unsubscribe = session.subscribe(event => {
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      if (!turn.signal.aborted) turn.onDelta(event.assistantMessageEvent.delta);
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      const message = event.message;
      // Text preceding a native tool call is interim commentary, even if tool validation fails.
      if (!turn.signal.aborted && message.content.some(part => part.type === 'toolCall') &&
          message.content.some(part => part.type === 'text' && part.text)) turn.onDiscardDraft();
      finalText = message.stopReason === 'stop'
        ? message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('')
        : undefined;
    }
  });
  turn.signal.addEventListener('abort', abort, {once: true});
  try {
    const expected = turn.tools.map(tool => tool.name).sort();
    if (session.getActiveToolNames().sort().join() !== expected.join()) {
      throw new Error('PI_TOOL_CONFIGURATION_ERROR');
    }
    turn.signal.throwIfAborted();
    try {
      await session.prompt(turn.text, {expandPromptTemplates: false});
    } catch (error) {
      turn.signal.throwIfAborted();
      if (upstreamFailure) throw new Error(upstreamFailure);
      throw error;
    }
    turn.signal.throwIfAborted();
    if (!finalText?.trim()) throw new Error(upstreamFailure ?? 'MODEL_RESPONSE_FAILED');
    return finalText;
  } finally {
    turn.signal.removeEventListener('abort', abort);
    try {
      await aborting;
    } finally {
      unsubscribe();
      session.dispose();
    }
  }
}

function answerMessages(messages: Message[], tools: ChatTool[], instructions: string): Message[] {
  const lastUser = messages.map(message => message.role).lastIndexOf('user');
  const traceTools = new Set(tools.filter(tool => tool.traceResult).map(tool => tool.name));
  const result: Message[] = [];
  const paired = new Map<string, string>();
  // Walk results before their issuing message, so each retained call stays paired
  // with its actual reply even if a provider reuses an id in a later round.
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'system') {
      result.push({...message, toolsAdded: undefined, toolsRemoved: undefined});
    } else if (i <= lastUser) {
      result.push(message);
    } else if (message.role === 'toolResult') {
      const document = message.details && typeof message.details === 'object' &&
        'skillDocument' in message.details && message.details.skillDocument === true;
      if (traceTools.has(message.toolName) || document) {
        paired.set(message.toolCallId, message.toolName);
        result.push(message);
      }
    } else if (message.role === 'assistant') {
      const calls = message.content.filter(part => part.type === 'toolCall' && paired.get(part.id) === part.name);
      if (calls.length) result.push({...message, content: calls});
      paired.clear();
    }
  }
  result.reverse();
  result.push({role: 'system', content: instructions, timestamp: Date.now()});
  // Re-present the bounded original question and Viewer focus only in their user role.
  if (lastUser >= 0) result.push(messages[lastUser]);
  return result;
}

function limitResponse(response: Response): Response {
  if (!response.body) return response;
  let bytes = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > 2 * 1024 * 1024) throw new Error('MODEL_RESPONSE_TOO_LARGE');
      controller.enqueue(chunk);
    },
  }));
  return new Response(body, {status: response.status, statusText: response.statusText, headers: response.headers});
}
