// SPDX-License-Identifier: AGPL-3.0-or-later

import {createHash} from 'node:crypto';
import {constants, rmSync} from 'node:fs';
import {access, lstat, mkdir, mkdtemp, readdir, readFile, realpath, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';

// Each verified tree carries its own processor lock. Keep existing installations working.
const SKILL_COMMITS = new Map([
  ['376383a49f2893a12a1b2eb354f3fda766eace4f31822372cd753151135a29ba', 'fd8bed2d593d0f5836c51c955cea25e646ace3ae'],
  ['e874fde5d71b2423cd417fa923cc03f3d0f86b65204d2c147aeb97e729196bd6', '3afbec19393b21dc2d83c4659327fd6440776ac6'],
]);
const GENERATED = 'references/generated/';
const RUNTIME = GENERATED + 'runtime/';
const RESOURCE_LIMIT = 16_000;

export interface Bundle {
  name: string;
  description: string;
  files: ReadonlyMap<string, Buffer>;
}
export interface SkillRuntime {
  bundle: Bundle;
  root: string;
  python: string;
  processor: string;
  processorDigest: string;
}

async function collectFiles(
  root: string, files: Map<string, Buffer>, budget: {bytes: number}, relative = '',
): Promise<void> {
  const entries = await readdir(path.join(root, relative), {withFileTypes: true});
  for (const entry of entries) {
    if (entry.name === '__pycache__' && entry.isDirectory()) continue;
    if (!/^[\w.-]+$/.test(entry.name)) throw new Error('INVALID_SKILL_BUNDLE');
    const file = relative + entry.name;
    if (entry.isDirectory()) {
      await collectFiles(root, files, budget, file + '/');
    } else if (entry.isFile()) {
      const full = path.join(root, file);
      const {size} = await lstat(full);
      budget.bytes -= size;
      if (files.size >= 3000 || size > 4 * 1024 * 1024 || budget.bytes < 0) {
        throw new Error('INVALID_SKILL_BUNDLE');
      }
      files.set(file, await readFile(full));
    } else {
      throw new Error('INVALID_SKILL_BUNDLE');
    }
  }
}

type VerifiedBundle = Bundle & {commit: string};
let cachedBundle: {configuredRoot: string; bundle: Promise<VerifiedBundle | undefined>} | undefined;

export function loadSkillBundle(): Promise<VerifiedBundle | undefined> {
  const configuredRoot = process.env.SMARTPERFETTO_PERFETTO_CHAT_SKILL_DIR;
  if (!configuredRoot || !path.isAbsolute(configuredRoot)) return Promise.resolve(undefined);
  if (cachedBundle?.configuredRoot === configuredRoot) return cachedBundle.bundle;
  const bundle = (async () => {
    const root = await realpath(configuredRoot);
    const files = new Map<string, Buffer>();
    await collectFiles(root, files, {bytes: 48 * 1024 * 1024});
    const hash = createHash('sha256');
    for (const name of [...files.keys()].sort()) {
      const digest = createHash('sha256').update(files.get(name)!).digest('hex');
      hash.update(`${name}\0${digest}\n`);
    }
    const commit = SKILL_COMMITS.get(hash.digest('hex'));
    if (!commit) return undefined;
    const frontmatter = files.get('SKILL.md')?.toString('utf8').match(/^---\nname: ([^\n]+)\ndescription: ([^\n]+)\n---/);
    if (!frontmatter) return undefined;
    return {files, commit, name: frontmatter[1], description: frontmatter[2]};
  })().catch(() => undefined);
  cachedBundle = {configuredRoot, bundle};
  return bundle;
}

let cachedRuntime: {key: string; bundle: Bundle; runtime: Promise<SkillRuntime | undefined>} | undefined;
const runtimeDirectories = new Set<string>();
const runFile = promisify(execFile);

export function loadSkillRuntime(bundle?: Bundle): Promise<SkillRuntime | undefined> {
  const {SMARTPERFETTO_PERFETTO_CHAT_PYTHON: py,
    SMARTPERFETTO_PERFETTO_CHAT_PROCESSOR: tp} = process.env;
  if (!bundle || !py || !tp || !path.isAbsolute(py) || !path.isAbsolute(tp)) return Promise.resolve(undefined);
  const key = JSON.stringify([py, tp]);
  if (cachedRuntime?.key === key && cachedRuntime.bundle === bundle) return cachedRuntime.runtime;
  const runtime = (async () => {
    let root: string | undefined;
    try {
      const [python, sourceProcessor] = await Promise.all([realpath(py), realpath(tp)]);
      await Promise.all([access(python, constants.X_OK), access(sourceProcessor, constants.X_OK)]);
      await runFile(python, ['-I', '-B', '-c', 'import sys; assert sys.version_info >= (3, 11)'], {
        timeout: 3000, env: {PATH: '/usr/bin:/bin'},
      });
      const lock = JSON.parse(bundle.files.get('references/trace-processor-lock.json')!.toString('utf8'));
      const processorDigest: string = lock.platforms['mac-arm64'].sha256;
      if ((await lstat(sourceProcessor)).size > 64 * 1024 * 1024) return undefined;
      const processorBytes = await readFile(sourceProcessor);
      if (createHash('sha256').update(processorBytes).digest('hex') !== processorDigest) return undefined;
      root = await mkdtemp(path.join(tmpdir(), 'smartperfetto-chat-skill-'));
      if (!runtimeDirectories.size) {
        process.once('exit', () => {
          for (const dir of runtimeDirectories) {
            try { rmSync(dir, {force: true, recursive: true}); } catch { /* OS temp aging */ }
          }
        });
      }
      runtimeDirectories.add(root);
      const dirs = new Set<string>();
      for (const [name, contents] of bundle.files) {
        const filename = path.join(root, name);
        const dir = path.dirname(filename);
        if (!dirs.has(dir)) {
          await mkdir(dir, {recursive: true, mode: 0o700});
          dirs.add(dir);
        }
        await writeFile(filename, contents, {flag: 'wx', mode: 0o400});
      }
      const processor = path.join(root, 'trace_processor_shell');
      await writeFile(processor, processorBytes, {flag: 'wx', mode: 0o500});
      return {bundle, root, python, processor, processorDigest};
    } catch {
      if (root) {
        try { rmSync(root, {force: true, recursive: true}); } catch { /* retry at process exit */ }
      }
      return undefined;
    }
  })();
  cachedRuntime = {key, bundle, runtime};
  return runtime;
}

export function readSkillResource(bundle: Bundle, name: string, offset: number): object {
  const readable = name === 'SKILL.md' ||
    (/^(references|assets)\//.test(name) && /\.(md|json|sql)$/.test(name));
  const buffer = readable ? bundle.files.get(name) : undefined;
  if (!buffer) throw new Error('RESOURCE_UNAVAILABLE');
  const text = buffer.toString('utf8');
  let page = text.slice(offset, offset + RESOURCE_LIMIT);
  while (JSON.stringify(page).length > RESOURCE_LIMIT + 2) page = page.slice(0, Math.ceil(page.length / 2));
  return {
    path: name, text: page, nextOffset: offset + page.length < text.length ? offset + page.length : undefined,
  };
}

function readManifest<T>(bundle: Bundle, name: string): T | undefined {
  const contents = bundle.files.get(RUNTIME + name);
  return contents && JSON.parse(contents.toString('utf8')) as T;
}

export function describeSkillCatalog(bundle: Bundle, skillId?: string, prefix = '', offset = 0): object {
  const skills = readManifest<{skills: Record<string, string>}>(bundle, 'skill-index.json')?.skills ?? {};
  if (skillId) {
    if (!/^[\w-]+$/.test(skillId) || !Object.prototype.hasOwnProperty.call(skills, skillId)) {
      throw new Error('UNKNOWN_SKILL_OR_QUERY');
    }
    const manifest = readManifest<SkillManifest>(bundle, skills[skillId]);
    const shard = readManifest<{queries: QueryManifest[]}>(bundle, `queries/${skillId}.json`);
    const queries = shard?.queries ?? [];
    return {
      skillId, manifest: RUNTIME + skills[skillId], inputs: manifest?.inputs ?? [],
      queries: queries.slice(offset, offset + 30).map(query => ({
        id: query.id, standalone: isStandaloneQuery(query), parameters: query.template?.parameters ?? [],
        nullableParameters: query.template?.parameters?.filter(name =>
          allowsNullQueryParameter(manifest?.inputs?.find(input => input.name === name))) ?? [],
      })),
      nextOffset: offset + 30 < queries.length ? offset + 30 : undefined,
    };
  }
  const ids = Object.keys(skills).filter(id => id.includes(prefix));
  return {
    skills: ids.slice(offset, offset + 60),
    nextOffset: offset + 60 < ids.length ? offset + 60 : undefined,
  };
}

interface DeclaredInput { name: string; type: string; required?: boolean; default?: unknown }
interface SkillManifest {
  inputs?: DeclaredInput[];
  workflow?: string;
  runtime_status?: string;
  steps?: {query_id?: string; name?: string}[];
}
interface QueryManifest {
  id: string;
  path?: string;
  template?: {
    parameters?: string[];
    result_dependencies?: string[];
    result_references?: string[];
    runtime_bindings?: unknown[];
  };
  sql_dependencies?: {setup_queries?: string[]; creates?: string[]; drops?: string[]};
  validation?: {default_execution?: string};
}

function isStandaloneQuery(query: QueryManifest): boolean {
  const deps = query.sql_dependencies;
  const template = query.template;
  // A fallback can make prior results optional for SQL execution while still changing its meaning.
  return !template?.result_references?.length && !template?.result_dependencies?.length &&
    !template?.runtime_bindings?.length &&
    !deps?.setup_queries?.length && !deps?.creates?.length && !deps?.drops?.length;
}

interface CatalogEntry {id: string; title?: string; workflow?: string}
interface CatalogQuery extends CatalogEntry {
  sqlResource?: string;
  parameters: string[];
  nullableParameters: string[];
}
interface Guide {id: string; reference: string; topics?: string}

function readGuides(bundle: Bundle): Guide[] {
  const index = bundle.files.get('references/workflow-index.json');
  if (!index) return [];
  const {workflows, guides} = JSON.parse(index.toString('utf8')) as {workflows: Guide[]; guides?: Guide[]};
  return [...workflows, ...(guides ?? [])].filter(({reference}) =>
    /^references\/[\w-]+\/[\w-]+\.md$/.test(reference) && bundle.files.has(reference));
}

interface SearchCatalog {
  guides: Guide[];
  querySql: Map<string, string>;
  queries: CatalogQuery[];
  skills: (CatalogEntry & {requiredInputs: string[]; optionalInputs: string[]})[];
}
const searchCatalogs = new WeakMap<Bundle, SearchCatalog>();

export function discoverPerfetto(bundle: Bundle, search: string, offset: number) {
  let catalog = searchCatalogs.get(bundle);
  if (!catalog) {
    catalog = {queries: [], skills: [], guides: readGuides(bundle), querySql: new Map()};
    const index = readManifest<{skills: Record<string, string>}>(bundle, 'skill-index.json');
    const standalone: {entry: CatalogQuery; verified: boolean}[] = [];
    for (const [skillId, file] of Object.entries(index?.skills ?? {})) {
      const manifest = readManifest<SkillManifest>(bundle, file);
      if (!manifest || manifest.runtime_status !== 'executable') continue;
      const inputs = manifest.inputs ?? [];
      const required = inputs.filter(input => input.required && input.default === undefined);
      catalog.skills.push({id: skillId, workflow: manifest.workflow, requiredInputs: required.map(input => input.name),
        optionalInputs: inputs.filter(input => !required.includes(input)).map(input => input.name)});
      const shard = readManifest<{queries: QueryManifest[]}>(bundle, `queries/${skillId}.json`);
      for (const query of shard?.queries ?? []) {
        if (!isStandaloneQuery(query)) continue;
        const parameters = query.template?.parameters ?? [];
        const title = manifest.steps?.find(step => step.query_id === query.id)?.name;
        const nullableParameters = parameters.filter(name => allowsNullQueryParameter(inputs.find(input => input.name === name)));
        const sqlResource = query.path && /^sql\/(?:[\w-]+\/)+[\w.-]+\.sql$/.test(query.path) &&
          bundle.files.has(GENERATED + query.path) ? GENERATED + query.path : undefined;
        if (sqlResource) catalog.querySql.set(query.id, bundle.files.get(sqlResource)!.toString('utf8').toLowerCase());
        standalone.push({entry: {id: query.id, title, workflow: manifest.workflow, parameters, nullableParameters, sqlResource},
          verified: query.validation?.default_execution === 'verified'});
      }
    }
    // Show independently verified, directly callable queries first for a broad topic.
    standalone.sort((a, b) => Number(b.verified) - Number(a.verified) ||
      a.entry.parameters.length - b.entry.parameters.length || a.entry.id.localeCompare(b.entry.id));
    catalog.queries = standalone.map(item => item.entry);
    searchCatalogs.set(bundle, catalog);
  }
  const topic = search.trim().toLowerCase();
  const terms = topic.split(/\s+/).filter(Boolean);
  const matches = ({id, title, workflow}: CatalogEntry) => {
    const source = [id, title, workflow].join(' ').toLowerCase();
    return terms.every(term => source.includes(term));
  };
  // A trace label can occur only in the query body. Search for its quoted
  // literal as a discovery hint, never as a parameter or a new SQL statement.
  const literal = "'" + topic.replace(/'/g, "''") + "'";
  const {querySql} = catalog;
  const queries = catalog.queries.filter(entry => matches(entry) || querySql.get(entry.id)?.includes(literal));
  const skills = catalog.skills.filter(matches);
  const guides = catalog.guides.filter(({id, topics}) => matches({id, title: topics}));
  const size = 12;
  return {
    queries: queries.slice(offset, offset + size),
    skills: skills.slice(offset, offset + size),
    guides: guides.slice(offset, offset + size).map(({id, reference}) => ({id, path: reference})),
    ...(!queries.length && !skills.length && !guides.length ? {hint: 'Search with one short English topic or an empty string to browse.'} : {}),
    nextOffset: offset + size < Math.max(queries.length, skills.length, guides.length) ? offset + size : undefined,
  };
}

function allowsNullQueryParameter(input?: DeclaredInput): boolean {
  return input?.required === false && input.default === undefined;
}

export function parameterArgs(bundle: Bundle, mode: 'query' | 'skill', id: string, input: Record<string, unknown>): string[] {
  const idPattern = mode === 'query' ? /^[\w-]+\/[\w.-]+$/ : /^[\w-]+$/;
  if (!idPattern.test(id)) throw new Error('UNKNOWN_SKILL_OR_QUERY');
  const skill = id.split('/')[0];
  const manifest = readManifest<SkillManifest>(bundle, `skills/${skill}.json`);
  const query = mode === 'query'
    ? readManifest<{queries: QueryManifest[]}>(bundle, `queries/${skill}.json`)?.queries.find(entry => entry.id === id)
    : undefined;
  if (!manifest || (mode === 'query' && !query)) throw new Error('UNKNOWN_SKILL_OR_QUERY');
  if (query && !isStandaloneQuery(query)) throw new Error('QUERY_REQUIRES_WORKFLOW');
  const declared = new Map((manifest.inputs ?? []).map(item => [item.name, item]));
  const names = query ? query.template?.parameters ?? [] : [...declared.keys()];
  return Object.entries(input).flatMap(([name, value]) => {
    if (!names.includes(name) || !/^[a-zA-Z_]\w*$/.test(name)) throw new Error('INVALID_SKILL_PARAMETER');
    let serialized: string;
    if (value === null && query && allowsNullQueryParameter(declared.get(name))) {
      serialized = 'null';
    } else if (declared.get(name)?.type === 'timestamp' || /^(start|end)_(ts|ns)$/.test(name)) {
      if (typeof value !== 'string' || !isTraceTimestamp(value)) throw new Error('INVALID_SKILL_PARAMETER');
      // The public runner expects a JSON integer. Keep its decimal without a JS number conversion.
      serialized = value;
    } else {
      const items = Array.isArray(value) ? value : [value];
      if (items.length > 20 || items.some(item => !(
        typeof item === 'string' && item.length <= 500 ||
        typeof item === 'number' && Number.isFinite(item) && Math.abs(item) <= Number.MAX_SAFE_INTEGER ||
        typeof item === 'boolean'
      ))) throw new Error('INVALID_SKILL_PARAMETER');
      serialized = JSON.stringify(value);
    }
    return ['--param', `${name}=${serialized}`];
  });
}

export function isTraceTimestamp(value: string): boolean {
  return /^(0|-?[1-9]\d{0,18})$/.test(value) &&
    BigInt(value) >= -(1n << 63n) && BigInt(value) < (1n << 63n);
}
