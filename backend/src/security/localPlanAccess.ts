// SPDX-License-Identifier: AGPL-3.0-or-later

import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash} from 'node:crypto';
import type {Request} from 'express';
import {resolveFeatureConfig, resolveServerConfig} from '../config';
import {DEFAULT_TENANT_ID, DEFAULT_WORKSPACE_ID} from '../utils/localDevIdentity';
import {isLoopbackRequestHostname} from './requestOriginPolicy';

const access = new AsyncLocalStorage<{userId: string; proof?: string} | undefined>();

/** Bind the right to spend personal plan usage to a local, authenticated UI request.
 * No implicit access for jobs, headless API requests, SSO or shared installations. */
export function withLocalPlanAccess(req: Request, owner: {userId: string; tenantId: string; workspaceId: string},
  next: () => void): void {
  const {bindHost, frontendPort} = resolveServerConfig();
  const origin = req.get('origin');
  const local = !resolveFeatureConfig().enterprise &&
    ['source', 'portable'].includes(process.env.SMARTPERFETTO_DISTRIBUTION || 'source') &&
    owner.tenantId === DEFAULT_TENANT_ID && owner.workspaceId === DEFAULT_WORKSPACE_ID &&
    isLoopbackRequestHostname(bindHost) && isLoopbackRequestHostname(req.hostname) &&
    ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress ?? '') &&
    !req.get('forwarded') && !req.get('x-forwarded-for') && !req.get('x-forwarded-host') &&
    (origin === 'http://127.0.0.1:' + frontendPort || origin === 'http://localhost:' + frontendPort);
  const key = req.get('x-smartperfetto-plan');
  const proof = key && /^[a-f0-9-]{36}$/.test(key) ? createHash('sha256').update(key).digest('hex') : undefined;
  access.run(local ? {userId: owner.userId, proof} : undefined, next);
}

export function localPlanOwner(): string | undefined {
  return access.getStore()?.userId;
}

export function planBrowser(): string | undefined {
  return access.getStore()?.proof;
}
