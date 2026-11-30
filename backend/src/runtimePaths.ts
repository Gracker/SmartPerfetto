// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import path from 'path';
import os from 'os';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {DEFAULT_TENANT_ID, DEFAULT_WORKSPACE_ID} from './utils/localDevIdentity';

export function backendDataPath(...segments: string[]): string {
  const root = process.env.SMARTPERFETTO_BACKEND_DATA_DIR || path.resolve(process.cwd(), 'data');
  return path.join(root, ...segments);
}

export function backendLogPath(...segments: string[]): string {
  const root = process.env.SMARTPERFETTO_BACKEND_LOG_DIR || path.resolve(process.cwd(), 'logs');
  return path.join(root, ...segments);
}

export function hasConfiguredUserDataRoot(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return Boolean(env.SMARTPERFETTO_BACKEND_DATA_DIR?.trim());
}

export function resolveUserDataRoot(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const configured = env.SMARTPERFETTO_BACKEND_DATA_DIR?.trim();
  if (configured) return path.resolve(configured);
  return path.join(homeDir, '.smartperfetto', 'runtime', 'data');
}

/**
 * Mutable, upgrade-surviving user state.
 *
 * This path is intentionally separate from backendDataPath(), whose source
 * fallback also contains committed static assets. Persistence-sensitive
 * callers must additionally consult the self-evolution persistence probe:
 * resolving a path alone does not authorize durable overlay writes.
 */
export function userDataPath(...segments: string[]): string {
  return path.join(resolveUserDataRoot(), ...segments);
}

/** Stable canonical root without writes; aliases share the same authority. */
function memoryRoot(env: NodeJS.ProcessEnv): string {
  let ancestor = resolveUserDataRoot(env);
  const missing: string[] = [];
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    missing.unshift(path.basename(ancestor));
    ancestor = parent;
  }
  return path.join(fs.realpathSync(ancestor), ...missing);
}
function memoryScopeKey(scope?: {tenantId?: string; workspaceId?: string}): string {
  return createHash('sha256').update(JSON.stringify([
    scope?.tenantId || DEFAULT_TENANT_ID, scope?.workspaceId || DEFAULT_WORKSPACE_ID,
  ])).digest('hex');
}
/** Both independent authority stores live in the existing persisted user-data mount. */
export function resolveMemoryGovernancePath(env: NodeJS.ProcessEnv = process.env,
  scope?: {tenantId?: string; workspaceId?: string}): string {
  return path.join(memoryRoot(env), '.memory-governance', `${memoryScopeKey(scope)}.json`);
}
export function resolveMemoryAuthorityPath(env: NodeJS.ProcessEnv = process.env,
  scope?: {tenantId?: string; workspaceId?: string}): string {
  return path.join(memoryRoot(env), '.memory-authority', `${memoryScopeKey(scope)}.json`);
}
