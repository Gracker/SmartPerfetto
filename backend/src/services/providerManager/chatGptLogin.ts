// SPDX-License-Identifier: AGPL-3.0-or-later

import {randomUUID} from 'node:crypto';
import {localPlanOwner, planBrowser} from '../../security/localPlanAccess';
import {beginAuthorization, ChatGptError, planModels, revoke, type PlanSession} from './chatGptOAuth';
import {chatGptSessions} from './chatGptSessions';
import type {ProviderService} from './providerService';
import type {ProviderScope} from './types';

interface Attempt {
  id: string;
  owner: string;
  controller: AbortController;
  timer: NodeJS.Timeout;
  previous?: string;
  session?: PlanSession;
  models?: string[];
  error?: ChatGptError;
}

let current: Attempt | undefined;

function cancel(attempt: Attempt): void {
  if (attempt !== current) return;
  current = undefined;
  clearTimeout(attempt.timer);
  attempt.controller.abort();
  if (attempt.session) void revoke(attempt.session);
}

async function authorized(attempt: Attempt, result: PlanSession | ChatGptError) {
  if (result instanceof ChatGptError) {
    attempt.error = result;
    return;
  }
  if (attempt !== current) {
    await revoke(result);
    return;
  }
  attempt.session = result;
  try {
    attempt.models = await planModels(result);
  } catch (error) {
    attempt.error = error instanceof ChatGptError ? error : new ChatGptError('models');
  }
}

async function start(owner: string, previous?: string) {
  if (current) throw new ChatGptError('busy');
  const prior = previous ? chatGptSessions.registration(previous) : undefined;
  const attempt: Attempt = {
    id: randomUUID(), controller: new AbortController(), owner, previous,
    timer: setTimeout(() => cancel(attempt), 300000).unref(),
  };
  current = attempt;
  try {
    const url = await beginAuthorization(chatGptSessions.host(), prior, attempt.controller.signal,
      result => void authorized(attempt, result));
    return {attempt: attempt.id, url};
  } catch (error) {
    cancel(attempt);
    throw error;
  }
}

/** No part of the token response is forwarded to the browser. */
export async function manageChatGpt(svc: ProviderService, scope: ProviderScope, action: string,
  input: {providerId?: string; attempt?: string; model?: string}) {
  const browser = planBrowser();
  const user = localPlanOwner();
  if (!browser || !user) throw new ChatGptError('unavailable');
  const owner = user + ':' + browser;
  const id = input.providerId;
  if (id !== undefined && (typeof id !== 'string' || !svc.get(id, scope)?.chatGptPlan)) {
    throw new ChatGptError('invalid');
  }
  if (action === 'login') {
    if (!id && svc.list(scope).some(provider => provider.chatGptPlan)) throw new ChatGptError('busy');
    return start(owner, id);
  }
  if (id && action === 'models') {
    const models = await planModels(await chatGptSessions.current(id));
    return {models};
  }
  if (id && action === 'select') {
    const models = await planModels(await chatGptSessions.current(id));
    if (!input.model || !models.includes(input.model)) throw new ChatGptError('models');
    svc.changeChatGptModel(id, input.model, scope);
    svc.activate(id, scope);
    return {providerId: id};
  }
  if (id && (action === 'logout' || action === 'forget')) {
    if (action === 'forget' && svc.get(id, scope)?.isActive) throw new ChatGptError('invalid');
    if (current?.previous === id && current.owner === owner) cancel(current);
    const revoked = await chatGptSessions.disconnect(id);
    if (action === 'forget') {
      svc.delete(id, scope, true);
      chatGptSessions.forget(id);
    }
    return {revoked};
  }
  const attempt = current;
  if (!attempt || attempt.owner !== owner || input.attempt !== attempt.id) throw new ChatGptError('expired');
  if (action === 'cancel' || attempt.error) {
    cancel(attempt);
    if (attempt.error) throw attempt.error;
    return {};
  }
  if (action === 'status') return attempt.models ? {models: attempt.models} : {pending: true};
  const {session, previous} = attempt;
  if (action !== 'connect' || !session || !input.model || !attempt.models?.includes(input.model)) {
    throw new ChatGptError('invalid');
  }
  attempt.session = undefined;
  attempt.models = undefined;
  const providerId = previous ?? randomUUID();
  try {
    if (previous) {
      await chatGptSessions.replace(previous, session);
      svc.changeChatGptModel(previous, input.model, scope);
    } else {
      if (svc.list(scope).some(provider => provider.chatGptPlan)) throw new ChatGptError('busy');
      chatGptSessions.save(providerId, session);
      try {
        svc.createChatGptProfile(providerId, input.model, scope);
      } catch (error) {
        chatGptSessions.forget(providerId);
        throw error;
      }
    }
    svc.activate(providerId, scope);
    return {providerId};
  } catch (error) {
    if (!svc.get(providerId, scope)) void revoke(session);
    throw error;
  } finally {
    cancel(attempt);
  }
}
