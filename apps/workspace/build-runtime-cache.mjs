#!/usr/bin/env node
/**
 * Build/update a zero-manifest minified disk cache for DeepSeek Harness
 * and Library Workspace host modules.
 *
 * All upstream DeepSeek Harness optimizations are applied ONLY to cached copies
 * under `~/.cache/dsh-runtime-min-cache/v7` (never modifying the submodule):
 *  1. Optimal-width esbuild minification (`minify: true, keepNames: false` —
 *     avoids V8 dictionary-mode function bloat caused by `Object.defineProperty`
 *     in `keepNames: true`, while picking ASCII vs UTF-16 for smallest V8 heap).
 *  2. `ClientModuleRegistry`: lazy disk-backed `record.bundle` + 20s TTL combo cache.
 *  3. `tool-web`: lazy-load `turndown` + `@joplin/turndown-plugin-gfm` (`domino`).
 *  4. `ptc-runtime-node`: drop dead unused bare `import "acorn"`.
 *  5. `util/time` & `schedule`: lazy-load `rrule` and `@js-temporal/polyfill`.
 *  6. `mcp-manager`: lazy-load `@deepseek-ai/dsh-mcp-client` (`@modelcontextprotocol/client` + `ajv`).
 *  7. `plugin-manager`: lazy-load `execa`, `hosted-git-info`, `dsh-plugin-detail`.
 *  8. `cordis-host-runner`: externalize the 18,000-line static `SERVICE_API` /
 *     `EVENT_API` / `TYPE_API` docs tables to a sidecar JSON loaded on demand.
 *  9. `llm-pi-ai` & `provider-row.js`: externalize 42-provider metadata (~4 KB)
 *     and lazy-load `@earendil-works/pi-ai` provider/API modules on real use.
 * 10. `typert-loader` + `typert-registry` + `<pkg>/lib/typert.host.js`:
 *     - Pre-index ~48 generated host manifests into a ~12 KB `typert-lazy-index.json`
 *       so `typert.host.js` files (3.7 MB) load synchronously on first access.
 *     - Externalize each `TYPERT.model` reflection JSON (~1.6 MB) into a sidecar.
 * 11. `agent-preset-registry`: defer mounting the 4 heavy preset plugin trees
 *     (`standard`, `ptc`, `minimal`, `cordis` — ~100 plugin instances) until a
 *     session actually retains/mounts that preset, while validating definitions
 *     and serving preset list/metadata immediately.
 * 12. `sandbox-local`: lazy-load Windows-only `@deepseek-ai/dsh-sandbox-windows-acl`.
 * 13. `session-format-catalog`: lazy-load v0..v4 session format codecs & migrators.
 * 14. `session-log-export` (`fflate`), `workspace-changes` & `tool-fs` (`diff`),
 *     and `util/text-search` (`fuzzysort`): lazy-load heavy single-use libraries.
 * 15. Single-file bundles for multi-file runtime packages:
 *     - `zod` (95 ESM files -> 1 file)
 *     - `yaml` + `yaml/util` (73 CJS files -> 1 shared bundle preserving class identity)
 *     - `semver@7` (46 CJS files -> 1 file)
 *     - `ws` (14 CJS files -> 1 file)
 */

import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

export const CACHE_VERSION = 'v9'
const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = dirname(SCRIPT_PATH)
const _require = createRequire(import.meta.url)

export function defaultCacheDir() {
  return process.env.DSH_RUNTIME_CACHE_DIR || join(homedir(), '.cache', 'dsh-runtime-min-cache', CACHE_VERSION)
}

export function cacheFileFor(cacheDir, absPath) {
  const hash = createHash('sha1').update(absPath).digest('hex')
  const ext = extname(absPath) === '.json' ? '.json' : '.js'
  return join(cacheDir, `${hash}${ext}`)
}

function writeAtomic(targetPath, content) {
  const tmp = `${targetPath}.${process.pid}.tmp`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, targetPath)
}

function transformCordisHostRunner(source, cacheDir) {
  const sIdx = source.indexOf('const SERVICE_API = [')
  const eIdx = source.indexOf('const EVENT_API = [')
  const tIdx = source.indexOf('const TYPE_API = [')
  const blockEnd = source.indexOf('function referencedTypeClosure(', tIdx)
  if (sIdx === -1 || eIdx === -1 || tIdx === -1 || blockEnd === -1) {
    return { code: source, transformed: false }
  }
  const arraysCode = source.slice(sIdx, blockEnd)
  let extracted
  try {
    extracted = vm.runInNewContext(
      `${arraysCode}\n;({ services: SERVICE_API, events: EVENT_API, types: TYPE_API })`,
      Object.create(null),
      { timeout: 5000 },
    )
  } catch {
    return { code: source, transformed: false }
  }
  if (!Array.isArray(extracted?.services) || !Array.isArray(extracted?.events) || !Array.isArray(extracted?.types)) {
    return { code: source, transformed: false }
  }

  const sidecarPath = join(cacheDir, 'cordis-api-catalog.json')
  writeAtomic(sidecarPath, JSON.stringify(extracted))

  const lazyStub = `import { readFileSync as __dshReadCat } from "node:fs";
let __dshCordisCat;
function __getCordisCat() {
  return (__dshCordisCat ??= JSON.parse(__dshReadCat(${JSON.stringify(sidecarPath)}, "utf8")));
}
const __lazyArr = (key) => new Proxy([], {
  get(_, prop) { const a = __getCordisCat()[key]; const v = a[prop]; return typeof v === "function" ? v.bind(a) : v; },
  has(_, prop) { return prop in __getCordisCat()[key]; },
  ownKeys() { return Reflect.ownKeys(__getCordisCat()[key]); },
  getOwnPropertyDescriptor(_, prop) { return Object.getOwnPropertyDescriptor(__getCordisCat()[key], prop); }
});
const SERVICE_API = __lazyArr("services");
const EVENT_API = __lazyArr("events");
const TYPE_API = __lazyArr("types");
`
  let out = source.slice(0, sIdx) + lazyStub + source.slice(blockEnd)
  out = out.replace(
    'const HOST_EVENTS = EVENT_API.filter((event) => !event.name.startsWith("cordis/"));',
    'let __dshHostEvents; const __getHostEvents = () => (__dshHostEvents ??= __getCordisCat().events.filter((event) => !event.name.startsWith("cordis/")));',
  )
  out = out.replace(
    'queryEventApi(readExact(input, "event"), HOST_EVENTS)',
    'queryEventApi(readExact(input, "event"), __getHostEvents())',
  )
  return { code: out, transformed: true }
}

function transformLlmPiAi(filePath, source, cacheDir) {
  const impAll =
    'import { builtinModels, builtinProviders, getAllBuiltinModels, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";'
  const impOverflow = 'import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";'
  if (!source.includes(impAll) || !source.includes(impOverflow)) {
    return { code: source, transformed: false }
  }

  const pkgDir = dirname(dirname(filePath))
  const piAllPath = join(pkgDir, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'all.js')
  const piOverflowPath = join(pkgDir, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'utils', 'overflow.js')
  if (!existsSync(piAllPath) || !existsSync(piOverflowPath)) {
    return { code: source, transformed: false }
  }

  let catalogMeta
  try {
    const req = createRequire(filePath)
    const mod = req(piAllPath)
    const providers = mod.builtinProviders()
    catalogMeta = providers.map((p) => {
      const servesChat = mod.getBuiltinModels(p.id).length > 0 || mod.getAllBuiltinModels(p.id).length === 0
      const oauth = p.auth?.oauth
      const apiKey = p.auth?.apiKey
      return {
        id: p.id,
        name: p.name,
        baseUrl: p.baseUrl ?? null,
        servesChat,
        oauth: oauth ? { name: oauth.name ?? '', loginLabel: oauth.loginLabel ?? null } : null,
        apiKey: apiKey ? { name: apiKey.name ?? '', hasLogin: apiKey.login !== undefined } : null,
      }
    })
  } catch {
    return { code: source, transformed: false }
  }

  const sidecarPath = join(cacheDir, 'pi-ai-catalog.json')
  writeAtomic(sidecarPath, JSON.stringify(catalogMeta))

  const lazyReplacement = `import { readFileSync as __dshReadPi } from "node:fs";
import { createRequire as __dshCrPi } from "node:module";
const __dshPiReq = __dshCrPi(import.meta.url);
let __dshPiAll, __dshPiOv, __dshPiStubs, __dshPiRealMap;
const __getPiAll = () => (__dshPiAll ??= __dshPiReq(${JSON.stringify(piAllPath)}));
const __getPiReal = (id) => {
  if (!__dshPiRealMap) {
    __dshPiRealMap = new Map(__getPiAll().builtinProviders().map((p) => [p.id, p]));
  }
  return __dshPiRealMap.get(id);
};
function __makePiStub(m) {
  const oauthStub = m.oauth
    ? new Proxy(
        { name: m.oauth.name, ...(m.oauth.loginLabel !== null ? { loginLabel: m.oauth.loginLabel } : {}) },
        {
          get(target, prop) {
            if (prop === "name" || prop === "loginLabel") return target[prop];
            const real = __getPiReal(m.id)?.auth?.oauth;
            const v = real?.[prop];
            return typeof v === "function" ? v.bind(real) : v;
          },
        },
      )
    : void 0;
  const apiKeyStub = m.apiKey
    ? new Proxy(
        {
          name: m.apiKey.name,
          ...(m.apiKey.hasLogin ? { login: (...a) => __getPiReal(m.id).auth.apiKey.login(...a) } : {}),
        },
        {
          get(target, prop) {
            if (prop in target) return target[prop];
            const real = __getPiReal(m.id)?.auth?.apiKey;
            const v = real?.[prop];
            return typeof v === "function" ? v.bind(real) : v;
          },
        },
      )
    : void 0;
  const base = {
    id: m.id,
    name: m.name,
    ...(m.baseUrl !== null ? { baseUrl: m.baseUrl } : {}),
    auth: { oauth: oauthStub, apiKey: apiKeyStub },
    __dshServesChat: m.servesChat,
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop];
      const real = __getPiReal(m.id);
      const v = real?.[prop];
      return typeof v === "function" ? v.bind(real) : v;
    },
  });
}
function builtinProviders() {
  if (__dshPiAll) return __dshPiAll.builtinProviders();
  if (!__dshPiStubs) {
    const raw = JSON.parse(__dshReadPi(${JSON.stringify(sidecarPath)}, "utf8"));
    __dshPiStubs = raw.map(__makePiStub);
  }
  return __dshPiStubs;
}
function builtinModels(...a) { return __getPiAll().builtinModels(...a); }
function getBuiltinModels(...a) { return __getPiAll().getBuiltinModels(...a); }
function getAllBuiltinModels(...a) { return __getPiAll().getAllBuiltinModels(...a); }
function isContextOverflow(...a) { return (__dshPiOv ??= __dshPiReq(${JSON.stringify(piOverflowPath)})).isContextOverflow(...a); }`

  let out = source.replace(impAll, lazyReplacement).replace(impOverflow, '')
  out = out.replace(
    'function servesChat(provider) {\n\tconst id = provider.id;\n\treturn getBuiltinModels(id).length > 0 || getAllBuiltinModels(id).length === 0;\n}',
    'function servesChat(provider) {\n\tif (typeof provider.__dshServesChat === "boolean") return provider.__dshServesChat;\n\tconst id = provider.id;\n\treturn getBuiltinModels(id).length > 0 || getAllBuiltinModels(id).length === 0;\n}',
  )
  return { code: out, transformed: true }
}

function transformLlmPiAiProviderRow(filePath, source) {
  const impBlock = `import { builtinProviders, getAllBuiltinModels, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";`
  const protoBlock = `const PROTOCOLS = {
\t"openai-completions": openAICompletionsApi,
\t"openai-responses": openAIResponsesApi,
\t"anthropic-messages": anthropicMessagesApi,
\t"google-generative-ai": googleGenerativeAIApi
};`
  if (!source.includes(impBlock) || !source.includes(protoBlock)) {
    return { code: source, transformed: false }
  }
  const pkgDir = dirname(dirname(filePath))
  const piBase = join(pkgDir, 'node_modules', '@earendil-works', 'pi-ai', 'dist')
  const piAllPath = join(piBase, 'providers', 'all.js')
  const apiPaths = {
    'openai-completions': join(piBase, 'api', 'openai-completions.lazy.js'),
    'openai-responses': join(piBase, 'api', 'openai-responses.lazy.js'),
    'anthropic-messages': join(piBase, 'api', 'anthropic-messages.lazy.js'),
    'google-generative-ai': join(piBase, 'api', 'google-generative-ai.lazy.js'),
  }
  if (!existsSync(piAllPath) || !Object.values(apiPaths).every((p) => existsSync(p))) {
    return { code: source, transformed: false }
  }
  const replacement = `import { createRequire as __dshCrPr } from "node:module";
const __dshPrReq = __dshCrPr(import.meta.url);
let __dshPrAll;
const __dshPrApis = Object.create(null);
const __getPrAll = () => (__dshPrAll ??= __dshPrReq(${JSON.stringify(piAllPath)}));
const builtinProviders = (...a) => __getPrAll().builtinProviders(...a);
const getBuiltinModels = (...a) => __getPrAll().getBuiltinModels(...a);
const getAllBuiltinModels = (...a) => __getPrAll().getAllBuiltinModels(...a);
const __dshApiFiles = ${JSON.stringify(apiPaths)};
const __getPiApi = (k, exp) => (__dshPrApis[k] ??= __dshPrReq(__dshApiFiles[k])[exp]);`
  const lazyProtos = `const PROTOCOLS = {
\tget "openai-completions"() { return __getPiApi("openai-completions", "openAICompletionsApi"); },
\tget "openai-responses"() { return __getPiApi("openai-responses", "openAIResponsesApi"); },
\tget "anthropic-messages"() { return __getPiApi("anthropic-messages", "anthropicMessagesApi"); },
\tget "google-generative-ai"() { return __getPiApi("google-generative-ai", "googleGenerativeAIApi"); }
};`
  const out = source.replace(impBlock, replacement).replace(protoBlock, lazyProtos)
  return { code: out, transformed: true }
}

function transformTypertHost(filePath, source, cacheDir) {
  let out = source
  let transformed = false

  if (out.includes("import { z } from 'zod'")) {
    out = out.replace(
      "import { z } from 'zod'",
      `import { createRequire as __dshCrZ } from 'node:module'\nlet __dshZod\nconst z = new Proxy({}, { get(_, p) { return (__dshZod ??= __dshCrZ(import.meta.url)('zod').z)[p] } })`,
    )
    transformed = true
  }

  const eIdx = out.indexOf('export const TYPERT =')
  const mIdx = eIdx !== -1 ? out.indexOf('  model: {', eIdx) : -1
  const trimmed = out.trimEnd()
  if (eIdx !== -1 && mIdx !== -1 && trimmed.endsWith('}')) {
    const jsonStart = mIdx + '  model: '.length
    const after = trimmed.slice(jsonStart, -1).trimEnd()
    const hasTrailingComma = after.endsWith(',')
    const modelStr = hasTrailingComma ? after.slice(0, -1) : after
    try {
      const parsed = JSON.parse(modelStr)
      if (Array.isArray(parsed?.services) && Array.isArray(parsed?.events) && Array.isArray(parsed?.objects)) {
        const hash = createHash('sha1').update(filePath).digest('hex').slice(0, 16)
        const sidecarPath = join(cacheDir, `typert-model-${hash}.json`)
        writeAtomic(sidecarPath, JSON.stringify(parsed))
        const prefix = `import { readFileSync as __dshReadTm } from 'node:fs'\nlet __dshTypertModel\n`
        const replacement = `  __dshModelSidecar: true,\n  get model() { return (__dshTypertModel ??= JSON.parse(__dshReadTm(${JSON.stringify(sidecarPath)}, 'utf8'))) },\n}`
        out = prefix + out.slice(0, mIdx) + replacement
        transformed = true
      }
    } catch {}
  }

  return { code: out, transformed }
}

function transformTypertRegistry(source) {
  let out = source
  out = out.replace(
    'import { z } from "zod";',
    'import { createRequire as __dshCrZ } from "node:module";\nlet __dshZod;\nconst z = new Proxy({}, { get(_, p) { return (__dshZod ??= __dshCrZ(import.meta.url)("zod").z)[p]; } });',
  )
  out = out.replace(
    'return {\n\t\t\tpackage: contribution.package,\n\t\t\tface,\n\t\t\tkey,\n\t\t\tmodel: contribution.model\n\t\t};',
    'return {\n\t\t\tpackage: contribution.package,\n\t\t\tface,\n\t\t\tkey,\n\t\t\tget model() { return contribution.model; }\n\t\t};',
  )

  const fieldsAnchor = '\tschemas = /* @__PURE__ */ new Map();\n\tpackages = /* @__PURE__ */ new Map();'
  const localAnchor = `\tget local() {\n\t\tconst ctx = this.ctx;\n\t\treturn {\n\t\t\tget: (endpoint) => this.localStore.get(endpoint),\n\t\t\thasSeen: (endpoint) => this.localStore.hasSeen(endpoint),\n\t\t\tlist: () => this.localStore.list(),\n\t\t\tsubscribe: (listener) => this.localStore.subscribe(ctx, listener)\n\t\t};\n\t}`
  const getAnchor = '\tget(key) {\n\t\tconst record = this.schemas.get(key);'
  const resolveAnchor = '\tresolve(key) {\n\t\tconst record = this.schemas.get(key);'
  const listAnchor = '\tlist(filter = {}) {\n\t\treturn [...this.schemas.values()]'
  const getPkgAnchor = '\tgetPackage(packageName, face = "host") {\n\t\treturn this.packages.get(typertPackageKey(packageName, face));\n\t}'
  const listPkgAnchor = '\tlistPackages(filter = {}) {\n\t\treturn [...this.packages.values()]'

  if (
    !out.includes(fieldsAnchor) ||
    !out.includes(localAnchor) ||
    !out.includes(getAnchor) ||
    !out.includes(resolveAnchor) ||
    !out.includes(listAnchor) ||
    !out.includes(getPkgAnchor) ||
    !out.includes(listPkgAnchor)
  ) {
    return { code: source, transformed: false }
  }

  out = out.replace(
    fieldsAnchor,
    `\tschemas = /* @__PURE__ */ new Map();\n\tpackages = /* @__PURE__ */ new Map();\n\t_lazyEntries = /* @__PURE__ */ new Set();\n\t_lazyByPkg = /* @__PURE__ */ new Map();\n\t_lazyByEndpoint = /* @__PURE__ */ new Map();\n\t_lazyBySchema = /* @__PURE__ */ new Map();\n\t_removeLazyEntry(entry) {\n\t\tthis._lazyEntries.delete(entry);\n\t\tif (this._lazyByPkg.get(entry.package) === entry) this._lazyByPkg.delete(entry.package);\n\t\tfor (const ep of entry.endpoints) if (this._lazyByEndpoint.get(ep) === entry) this._lazyByEndpoint.delete(ep);\n\t\tfor (const sk of entry.schemaKeys) if (this._lazyBySchema.get(sk) === entry) this._lazyBySchema.delete(sk);\n\t}\n\t_ensureEndpoint(endpoint) {\n\t\tconst entry = this._lazyByEndpoint.get(endpoint);\n\t\tif (entry !== void 0) entry.materialize();\n\t}\n\t_ensurePkg(packageName) {\n\t\tconst entry = this._lazyByPkg.get(packageName);\n\t\tif (entry !== void 0) entry.materialize();\n\t}\n\t_ensureSchema(key) {\n\t\tconst entry = this._lazyBySchema.get(key);\n\t\tif (entry !== void 0) entry.materialize();\n\t\telse {\n\t\t\tconst hash = key.indexOf("#");\n\t\t\tif (hash > 0) this._ensurePkg(key.slice(0, hash));\n\t\t}\n\t}\n\t_ensureAllLazy() {\n\t\tif (this._lazyEntries.size === 0) return;\n\t\tfor (const entry of [...this._lazyEntries]) entry.materialize();\n\t}\n\tregisterLazy(meta, loadFn) {\n\t\tconst pkg = meta.package;\n\t\tconst endpoints = Array.isArray(meta.endpoints) ? meta.endpoints : [];\n\t\tconst schemaKeys = (Array.isArray(meta.schemas) ? meta.schemas : []).map((s) => typertKey(pkg, s));\n\t\tconst owner = {};\n\t\tconst { schemas, packages, localStore } = this;\n\t\tlet materialized = null;\n\t\tconst entry = {\n\t\t\tpackage: pkg,\n\t\t\tendpoints,\n\t\t\tschemaKeys,\n\t\t\tloaded: false,\n\t\t\tdisposed: false,\n\t\t\tmaterialize: () => {\n\t\t\t\tif (entry.loaded || entry.disposed) return;\n\t\t\t\tentry.loaded = true;\n\t\t\t\tthis._removeLazyEntry(entry);\n\t\t\t\tconst contribution = loadFn();\n\t\t\t\tconst packageRecord = this.validatePackage(contribution);\n\t\t\t\tconst schemaRecords = this.validateSchemas(contribution);\n\t\t\t\tconst invocations = contribution.invocations;\n\t\t\t\tlocalStore.validate(invocations);\n\t\t\t\tpackages.set(packageRecord.key, packageRecord);\n\t\t\t\tfor (const record of schemaRecords) schemas.set(record.key, record);\n\t\t\t\tlocalStore.commit(owner, invocations);\n\t\t\t\tmaterialized = { packageRecord, schemaRecords, invocations };\n\t\t\t}\n\t\t};\n\t\treturn this.ctx.effect(function* () {\n\t\t\tthis._lazyEntries.add(entry);\n\t\t\tthis._lazyByPkg.set(pkg, entry);\n\t\t\tfor (const ep of endpoints) this._lazyByEndpoint.set(ep, entry);\n\t\t\tfor (const sk of schemaKeys) this._lazyBySchema.set(sk, entry);\n\t\t\tyield () => {\n\t\t\t\tentry.disposed = true;\n\t\t\t\tthis._removeLazyEntry(entry);\n\t\t\t\tif (materialized) {\n\t\t\t\t\tconst { packageRecord, schemaRecords, invocations } = materialized;\n\t\t\t\t\tif (packages.get(packageRecord.key) === packageRecord) packages.delete(packageRecord.key);\n\t\t\t\t\tfor (const record of schemaRecords) if (schemas.get(record.key) === record) schemas.delete(record.key);\n\t\t\t\t\tlocalStore.withdraw(owner, invocations);\n\t\t\t\t}\n\t\t\t};\n\t\t}.bind(this), "typert.registerLazy()");\n\t}`,
  )

  out = out.replace(
    localAnchor,
    `\tget local() {\n\t\tconst ctx = this.ctx;\n\t\treturn {\n\t\t\tget: (endpoint) => { this._ensureEndpoint(endpoint); return this.localStore.get(endpoint); },\n\t\t\thasSeen: (endpoint) => { this._ensureEndpoint(endpoint); return this.localStore.hasSeen(endpoint); },\n\t\t\tlist: () => { this._ensureAllLazy(); return this.localStore.list(); },\n\t\t\tsubscribe: (listener) => { this._ensureAllLazy(); return this.localStore.subscribe(ctx, listener); }\n\t\t};\n\t}`,
  )
  out = out.replace(getAnchor, '\tget(key) {\n\t\tthis._ensureSchema(key);\n\t\tconst record = this.schemas.get(key);')
  out = out.replace(resolveAnchor, '\tresolve(key) {\n\t\tthis._ensureSchema(key);\n\t\tconst record = this.schemas.get(key);')
  out = out.replace(
    listAnchor,
    '\tlist(filter = {}) {\n\t\tif (filter.package !== void 0) this._ensurePkg(filter.package); else this._ensureAllLazy();\n\t\treturn [...this.schemas.values()]',
  )
  out = out.replace(
    getPkgAnchor,
    '\tgetPackage(packageName, face = "host") {\n\t\tthis._ensurePkg(packageName);\n\t\treturn this.packages.get(typertPackageKey(packageName, face));\n\t}',
  )
  out = out.replace(
    listPkgAnchor,
    '\tlistPackages(filter = {}) {\n\t\tif (filter.package !== void 0) this._ensurePkg(filter.package); else this._ensureAllLazy();\n\t\treturn [...this.packages.values()]',
  )

  return { code: out, transformed: true }
}

function transformTypertLoader(source, cacheDir) {
  const indexSidecar = join(cacheDir, 'typert-lazy-index.json')
  const modelStart = '\tconst model = requireObject(pkgName, manifest.model, "TYPERT.model");'
  const modelEnd = '\tfor (const value of requireArray(pkgName, manifest.invocations, "TYPERT.invocations")) requireInvocation(pkgName, value);'
  const processAnchor =
    '\t\tconst artifact = resolveArtifact(entryName);\n\t\tif (artifact === null) return void 0;\n\t\tconst task = loadManifest(artifact.packageName, artifact.path).then((manifest) => {'

  if (!source.includes(modelStart) || !source.includes(modelEnd) || !source.includes(processAnchor)) {
    return { code: source, transformed: false }
  }

  let out = source
  out = out.replace(
    'import { readFileSync } from "node:fs";',
    `import { readFileSync, statSync as __dshStatSync } from "node:fs";\nlet __dshTypertIndex;\nconst __getTypertLazyIndex = () => {\n\tif (!__dshTypertIndex) {\n\t\ttry { __dshTypertIndex = JSON.parse(readFileSync(${JSON.stringify(indexSidecar)}, "utf8")); } catch { __dshTypertIndex = {}; }\n\t}\n\treturn __dshTypertIndex;\n};`,
  )

  const msIdx = out.indexOf(modelStart)
  const meIdx = out.indexOf(modelEnd, msIdx)
  out = out.slice(0, msIdx) + '\tif (!manifest.__dshModelSidecar) {\n' + out.slice(msIdx, meIdx) + '\t}\n' + out.slice(meIdx)

  out = out.replace(
    processAnchor,
    `\t\tconst artifact = resolveArtifact(entryName);\n\t\tif (artifact === null) return void 0;\n\t\tconst __lazyIdx = __getTypertLazyIndex();\n\t\tconst __lazyMeta = typeof ctx.typert.registerLazy === "function" ? (__lazyIdx[artifact.path] ?? __lazyIdx[artifact.packageName]) : void 0;\n\t\tif (__lazyMeta && __lazyMeta.package === artifact.packageName) {\n\t\t\tlet __fresh = false;\n\t\t\ttry { const __st = __dshStatSync(artifact.path); __fresh = __st.mtimeMs === __lazyMeta.mtimeMs && __st.size === __lazyMeta.size; } catch {}\n\t\t\tif (__fresh) {\n\t\t\t\tregistered.set(entryName, ctx.typert.registerLazy(__lazyMeta, () => {\n\t\t\t\t\tconst __mod = require(artifact.path);\n\t\t\t\t\treturn validateTypertManifest(artifact.packageName, __mod.TYPERT);\n\t\t\t\t}));\n\t\t\t\treturn void 0;\n\t\t\t}\n\t\t}\n\t\tconst task = loadManifest(artifact.packageName, artifact.path).then((manifest) => {`,
  )

  return { code: out, transformed: true }
}

/**
 * Defer mounting the 4 heavy agent presets (`standard`, `ptc`, `minimal`, `cordis`
 * — ~100 Cordis plugins total) until a session actually calls `retain()` (`mount()`
 * or `acquireScope()`). Metadata queries (`list`, `remoteExportList`, `resolve`,
 * `readDocument`, `compositionInventory`) work immediately from validated config.
 */
function transformAgentPresetRegistry(source) {
  const regAnchor = `\t\t\tconst record = {\n\t\t\t\tconfig: definition,\n\t\t\t\tcontext,\n\t\t\t\tready: Promise.resolve()\n\t\t\t};\n\t\t\tthis.definitions.set(definition.id, record);\n\t\t\tlet disposed = false;\n\t\t\tconst unregister = async () => {\n\t\t\t\tif (disposed) return;\n\t\t\t\tdisposed = true;\n\t\t\t\tthis.definitions.delete(definition.id);\n\t\t\t\tawait record.ready;\n\t\t\t\tif (record.generation !== void 0) {\n\t\t\t\t\trecord.generation.retired = true;\n\t\t\t\t\tawait this.collect(record.generation);\n\t\t\t\t}\n\t\t\t};\n\t\t\trecord.ready = this.activate(record);\n\t\t\tawait record.ready;\n\t\t\treturn unregister;`
  const diagAnchor = `\t\tasync diagnostic(record) {\n\t\t\tawait record.ready;`
  const listCall = '\t\t\t\tconst broken = await this.diagnostic(record);'
  const resolveCall = '\t\t\tconst broken = await this.diagnostic(record);'

  if (!source.includes(regAnchor) || !source.includes(diagAnchor)) {
    return { code: source, transformed: false }
  }

  let out = source.replace(
    regAnchor,
    `\t\t\tconst problem = entryListProblem(definition.plugins);\n\t\t\tconst record = {\n\t\t\t\tconfig: definition,\n\t\t\t\tcontext,\n\t\t\t\tactivated: problem !== void 0,\n\t\t\t\tbroken: problem,\n\t\t\t\tready: Promise.resolve()\n\t\t\t};\n\t\t\tthis.definitions.set(definition.id, record);\n\t\t\tlet disposed = false;\n\t\t\tconst unregister = async () => {\n\t\t\t\tif (disposed) return;\n\t\t\t\tdisposed = true;\n\t\t\t\tthis.definitions.delete(definition.id);\n\t\t\t\tif (record.activated) await record.ready;\n\t\t\t\tif (record.generation !== void 0) {\n\t\t\t\t\trecord.generation.retired = true;\n\t\t\t\t\tawait this.collect(record.generation);\n\t\t\t\t}\n\t\t\t};\n\t\t\treturn unregister;`,
  )
  out = out.replace(
    diagAnchor,
    `\t\tensureActivated(record) {\n\t\t\tif (!record.activated) {\n\t\t\t\trecord.activated = true;\n\t\t\t\trecord.ready = this.activate(record);\n\t\t\t}\n\t\t\treturn record.ready;\n\t\t}\n\t\tasync diagnostic(record, opts) {\n\t\t\tconst shouldActivate = opts?.activate !== false;\n\t\t\tif (shouldActivate) await this.ensureActivated(record);\n\t\t\telse if (!record.activated) return record.broken;\n\t\t\tawait record.ready;`,
  )
  // list() and compositionInventory() use 4 tabs; resolve() uses 3 tabs; retain() uses 4 tabs (must keep activate: true!)
  out = out.replace(
    '\t\tasync list() {\n\t\t\treturn (await Promise.all([...this.definitions.values()].map(async (record) => {\n\t\t\t\tconst broken = await this.diagnostic(record);',
    '\t\tasync list() {\n\t\t\treturn (await Promise.all([...this.definitions.values()].map(async (record) => {\n\t\t\t\tconst broken = await this.diagnostic(record, { activate: false });',
  )
  out = out.replace(resolveCall, '\t\t\tconst broken = await this.diagnostic(record, { activate: false });')
  out = out.replace(
    '\t\t\t\tconst { id, name, description } = record.config;\n\t\t\t\tconst broken = await this.diagnostic(record);',
    '\t\t\t\tconst { id, name, description } = record.config;\n\t\t\t\tconst broken = await this.diagnostic(record, { activate: false });',
  )

  return { code: out, transformed: true }
}

/**
 * Lazy-load v0..v4 session format codecs & migrations in session-format-catalog
 * (~200 KB of legacy codecs) so they only load when a session log is opened.
 */
function transformSessionFormatCatalog(source) {
  const imp0 = 'import { releasedV0SessionFormatCodec, releasedV1SessionFormatCodec, sessionFormatV0ToV1 } from "@deepseek-ai/dsh-session-format-v0-to-v1";'
  const imp1 = 'import { releasedV2SessionFormatCodec, sessionFormatV1ToV2 } from "@deepseek-ai/dsh-session-format-v1-to-v2";'
  const imp2 = 'import { assertReleasedV3Header, releasedV3SessionFormatCodec, restoreReleasedV3Artifact, sessionFormatV2ToV3 } from "@deepseek-ai/dsh-session-format-v2-to-v3";'
  const imp3 = 'import { RELEASED_V3_EVENT_TYPES, assertReleasedV4Header, createSessionFormatV3ToV4, releasedV4SessionFormatCodec, restoreReleasedV4Artifact, sessionFormatV3ToV4 } from "@deepseek-ai/dsh-session-format-v3-to-v4";'
  const genIdx = source.indexOf('const sessionFormatCatalogOptions = {')
  const exportIdx = source.indexOf('export { SessionFormatUnsupportedMigrationError,')
  if (
    !source.includes(imp0) ||
    !source.includes(imp1) ||
    !source.includes(imp2) ||
    !source.includes(imp3) ||
    genIdx === -1 ||
    exportIdx === -1
  ) {
    return { code: source, transformed: false }
  }

  let head = source
    .slice(0, genIdx)
    .replace(imp0, 'import { createRequire as __dshCrSf } from "node:module";')
    .replace(imp1, '')
    .replace(imp2, '')
    .replace(imp3, '')

  const lazyBody = `const __dshSfReq = __dshCrSf(import.meta.url);
let __sfMods, __sfOpts, __sfCat, __sfHist;
function __getSfMods() {
\treturn (__sfMods ??= {
\t\tv01: __dshSfReq("@deepseek-ai/dsh-session-format-v0-to-v1"),
\t\tv12: __dshSfReq("@deepseek-ai/dsh-session-format-v1-to-v2"),
\t\tv23: __dshSfReq("@deepseek-ai/dsh-session-format-v2-to-v3"),
\t\tv34: __dshSfReq("@deepseek-ai/dsh-session-format-v3-to-v4")
\t});
}
function __getSfOpts() {
\tif (!__sfOpts) {
\t\tconst m = __getSfMods();
\t\t__sfOpts = {
\t\t\tcurrentVersion: 4,
\t\t\tcodecs: [m.v01.releasedV0SessionFormatCodec, m.v01.releasedV1SessionFormatCodec, m.v12.releasedV2SessionFormatCodec, m.v23.releasedV3SessionFormatCodec, m.v34.releasedV4SessionFormatCodec],
\t\t\tcurrentEncoder: m.v34.releasedV4SessionFormatCodec,
\t\t\tmigrations: [m.v01.sessionFormatV0ToV1, m.v12.sessionFormatV1ToV2, m.v23.sessionFormatV2ToV3, m.v34.sessionFormatV3ToV4],
\t\t\trestoreCurrent(artifact) {
\t\t\t\tconst restored = m.v34.restoreReleasedV4Artifact(artifact, KNOWN_SESSION_EVENT_TYPES);
\t\t\t\tvalidateInstalledCurrentSessionArtifact(restored);
\t\t\t\treturn restored;
\t\t\t},
\t\t\trestoreTransformedCurrent(artifact) { return m.v34.restoreReleasedV4Artifact(artifact, KNOWN_SESSION_EVENT_TYPES); },
\t\t\trestoreCurrentHeader(header) {
\t\t\t\tm.v34.assertReleasedV4Header(header);
\t\t\t\tvalidateInstalledCurrentSessionHeader(header);
\t\t\t\treturn header;
\t\t\t}
\t\t};
\t}
\treturn __sfOpts;
}
const __getSfCat = () => (__sfCat ??= createSessionFormatCatalog(__getSfOpts()));
const __getSfHist = () => {
\tif (!__sfHist) {
\t\tconst m = __getSfMods();
\t\t__sfHist = createSessionFormatCatalog({
\t\t\tcurrentVersion: 3,
\t\t\tcodecs: [m.v01.releasedV0SessionFormatCodec, m.v01.releasedV1SessionFormatCodec, m.v12.releasedV2SessionFormatCodec, m.v23.releasedV3SessionFormatCodec],
\t\t\tcurrentEncoder: m.v23.releasedV3SessionFormatCodec,
\t\t\tmigrations: [m.v01.sessionFormatV0ToV1, m.v12.sessionFormatV1ToV2, m.v23.sessionFormatV2ToV3],
\t\t\trestoreCurrent: (artifact) => m.v23.restoreReleasedV3Artifact(artifact, m.v34.RELEASED_V3_EVENT_TYPES),
\t\t\trestoreTransformedCurrent: (artifact) => m.v23.restoreReleasedV3Artifact(artifact, m.v34.RELEASED_V3_EVENT_TYPES),
\t\t\trestoreCurrentHeader(header) { m.v23.assertReleasedV3Header(header); return header; }
\t\t});
\t}
\treturn __sfHist;
};
const __lazyProxy = (getter) => new Proxy({}, {
\tget(_, prop) { const t = getter(); const v = t[prop]; return typeof v === "function" ? v.bind(t) : v; },
\thas(_, prop) { return prop in getter(); },
\townKeys() { return Reflect.ownKeys(getter()); },
\tgetOwnPropertyDescriptor(_, prop) { return Object.getOwnPropertyDescriptor(getter(), prop); }
});
const sessionFormatCatalog = __lazyProxy(__getSfCat);
const historicalSessionFormatCatalog = __lazyProxy(__getSfHist);
function createSessionFormatCatalogWithChildren(children) {
\tconst m = __getSfMods();
\tconst opts = __getSfOpts();
\tconst migration = m.v34.createSessionFormatV3ToV4(children);
\treturn createSessionFormatCatalog({
\t\t...opts,
\t\tmigrations: opts.migrations.map((edge) => edge === m.v34.sessionFormatV3ToV4 ? migration : edge)
\t});
}
`
  return { code: head + lazyBody + source.slice(exportIdx), transformed: true }
}

function buildTypertLazyIndex(dshDir, cacheDir) {
  if (!dshDir || !existsSync(dshDir)) return 0
  const typertFiles = []
  const stack = [join(dshDir, 'packages')]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'src' || ent.name === 'tests') continue
        stack.push(full)
      } else if (ent.isFile() && ent.name === 'typert.host.js') {
        typertFiles.push(full)
      }
    }
  }

  const index = {}
  let count = 0
  for (const fp of typertFiles) {
    try {
      const st = statSync(fp)
      const mod = _require(fp)
      const manifest = mod?.TYPERT
      if (!manifest || manifest.face !== 'host' || typeof manifest.package !== 'string') continue
      const meta = {
        package: manifest.package,
        endpoints: (manifest.invocations || []).map((d) => `${d.namespace}/${d.method}`),
        schemas: (manifest.schemas || []).map((s) => s.name),
        mtimeMs: st.mtimeMs,
        size: st.size,
      }
      index[fp] = meta
      try {
        const real = realpathSync(fp)
        if (real !== fp) index[real] = meta
      } catch {}
      index[manifest.package] = meta
      count++
    } catch {}
  }
  writeAtomic(join(cacheDir, 'typert-lazy-index.json'), JSON.stringify(index))
  return count
}

export function applyLosslessTransforms(filePath, source, cacheDir) {
  const norm = filePath.replace(/\\/g, '/')

  // 1. ClientModuleRegistry: lazy disk-backed bundles + auto-evicting combo cache (20s TTL)
  if (norm.endsWith('/packages/client/modules/lib/index.js')) {
    let out = source
    out = out.replace(
      'bundle: this.readClientBundle(packageName, clientPath, () => readFileSync(clientPath)),',
      'get bundle() { return readFileSync(clientPath); }, set bundle(_) {},',
    )
    out = out.replace(
      'const bundle = readFileSync(record.meta.clientPath);\n\t\trecord.baseline = baseline;',
      'record.baseline = baseline;',
    )
    out = out.replace(
      '\n\t\trecord.bundle = bundle;\n\t\tthis.composed = this.compose();',
      '\n\t\tthis.composed = this.compose();',
    )
    out = out.replace('bundle: record.bundle', 'get bundle() { return record.bundle; }')
    out = out.replace(
      `function lazyBody(produce) {\n\tlet result;\n\treturn () => {\n\t\tresult ??= Promise.resolve().then(produce).catch((error) => {\n\t\t\tresult = void 0;\n\t\t\tthrow error;\n\t\t});\n\t\treturn result;\n\t};\n}`,
      `function lazyBody(produce) {\n\tlet result, timer;\n\treturn () => {\n\t\tif (timer) clearTimeout(timer);\n\t\tresult ??= Promise.resolve().then(produce).catch((error) => {\n\t\t\tresult = void 0;\n\t\t\tthrow error;\n\t\t});\n\t\ttimer = setTimeout(() => { result = void 0; timer = void 0; }, 20000);\n\t\ttimer.unref?.();\n\t\treturn result;\n\t};\n}`,
    )
    return { code: out, transformed: out !== source }
  }

  // 2. tool-web: defer loading turndown + @joplin/turndown-plugin-gfm (52-file domino DOM)
  if (norm.endsWith('/packages/web/tool-web/lib/index.js')) {
    let out = source
    const impNeedle = 'import TurndownService from "turndown";\nimport { gfm } from "@joplin/turndown-plugin-gfm";'
    const initStart = 'const turndown = new TurndownService({'
    const initEnd = 'turndown.addRule("tableRowWithoutSpanExpansion", {'
    if (out.includes(impNeedle) && out.includes(initStart) && out.includes(initEnd)) {
      const startIdx = out.indexOf(initStart)
      const endAnchor = out.indexOf(initEnd)
      const closeIdx = out.indexOf('\n});', endAnchor)
      if (startIdx !== -1 && closeIdx !== -1) {
        const initBlock = out.slice(startIdx, closeIdx + 4)
        const lazyBlock = `let __dshTurndown;\nfunction __getTurndown() {\n\tif (!__dshTurndown) {\n\t\tconst __r = __dshCreateRequire(import.meta.url);\n\t\tconst __tdMod = __r("turndown");\n\t\tconst TurndownService = __tdMod.default || __tdMod;\n\t\tconst { gfm } = __r("@joplin/turndown-plugin-gfm");\n\t\t${initBlock}\n\t\t__dshTurndown = turndown;\n\t}\n\treturn __dshTurndown;\n}`
        out = out.slice(0, startIdx) + lazyBlock + out.slice(closeIdx + 4)
        out = out.replace(impNeedle, 'import { createRequire as __dshCreateRequire } from "node:module";')
        out = out.replace('text: turndown.turndown(content),', 'text: __getTurndown().turndown(content),')
      }
    }
    return { code: out, transformed: out !== source }
  }

  // 3. ptc-runtime-node: remove dead unused bare `import "acorn";`
  if (norm.endsWith('/packages/ptc-runtime/ptc-runtime-node/lib/index.js')) {
    const out = source.replace(/^import "acorn";\r?\n/m, '')
    return { code: out, transformed: out !== source }
  }

  // 4. util/time: lazy-load `rrule` and `@js-temporal/polyfill`
  if (norm.endsWith('/packages/util/time/lib/index.js')) {
    let out = source
    const impBoth = 'import { Temporal } from "@js-temporal/polyfill";\nimport rrulePackage from "rrule";'
    if (out.includes(impBoth) && out.includes('const { Weekday, rrulestr } = rrulePackage;')) {
      out = out.replace(
        impBoth,
        `import { createRequire as __dshCr } from "node:module";\nconst __dshReq = __dshCr(import.meta.url);\nlet __dshTemporal, __dshRRule;\nconst __getTemporal = () => (__dshTemporal ??= __dshReq("@js-temporal/polyfill").Temporal);\nconst __getRRule = () => (__dshRRule ??= __dshReq("rrule"));\nconst Temporal = new Proxy({}, { get(_, prop) { return __getTemporal()[prop]; } });`,
      )
      out = out.replace(
        'const { Weekday, rrulestr } = rrulePackage;',
        `class Weekday { constructor(...args) { return new (__getRRule().Weekday)(...args); } }\nconst rrulestr = (...args) => __getRRule().rrulestr(...args);`,
      )
    }
    return { code: out, transformed: out !== source }
  }

  // 5. schedule: lazy-load `@js-temporal/polyfill`
  if (norm.endsWith('/packages/schedule/schedule/lib/index.js')) {
    let out = source
    const impTemp = 'import { Temporal } from "@js-temporal/polyfill";'
    if (out.includes(impTemp)) {
      out = out.replace(
        impTemp,
        `import { createRequire as __dshCr } from "node:module";\nconst __dshReq = __dshCr(import.meta.url);\nlet __dshTemporal;\nconst __getTemporal = () => (__dshTemporal ??= __dshReq("@js-temporal/polyfill").Temporal);\nconst Temporal = new Proxy({}, { get(_, prop) { return __getTemporal()[prop]; } });`,
      )
    }
    return { code: out, transformed: out !== source }
  }

  // 6. mcp-manager: lazy-load `@deepseek-ai/dsh-mcp-client`
  if (norm.endsWith('/packages/mcp/mcp-manager/lib/index.js')) {
    let out = source
    const impMcp = 'import { McpClientHost } from "@deepseek-ai/dsh-mcp-client";'
    const ctorLine = '\t\t\tthis.host = new McpClientHost(ctx);'
    if (out.includes(impMcp) && out.includes(ctorLine)) {
      out = out.replace(
        impMcp,
        `import { createRequire as __dshCr } from "node:module";\nlet __dshMcpHost;\nconst __getMcpClientHost = () => (__dshMcpHost ??= __dshCr(import.meta.url)("@deepseek-ai/dsh-mcp-client").McpClientHost);`,
      )
      out = out.replace(
        ctorLine,
        `\t\t\tObject.defineProperty(this, "host", { configurable: true, enumerable: true, get() { const h = new (__getMcpClientHost())(this.ownerContext); Object.defineProperty(this, "host", { value: h, writable: true, configurable: true, enumerable: true }); return h; } });`,
      )
    }
    return { code: out, transformed: out !== source }
  }

  // 7. plugin-manager: lazy-load `execa`, `hosted-git-info`, and `dsh-plugin-detail`
  if (norm.endsWith('/packages/boot/plugin-manager/lib/index.js')) {
    let out = source
    const impDetail =
      'import { DetailFailure, NPM_FILE_SOURCES, detailImage, detailImageResponse, languageChain, localFiles, npmFileSourceOrder, npmFiles, readPackageDocument } from "@deepseek-ai/dsh-plugin-detail";'
    const impExeca = 'import { execa } from "execa";'
    const impGit = 'import hostedGitInfo from "hosted-git-info";'
    if (out.includes(impExeca) && out.includes(impGit) && out.includes(impDetail)) {
      out = out.replace(
        impDetail,
        `import { createRequire as __dshCr } from "node:module";\nconst __dshPmReq = __dshCr(import.meta.url);\nlet __dshDetail, __dshExeca, __dshGitInfo;\nconst __getDetail = () => (__dshDetail ??= __dshPmReq("@deepseek-ai/dsh-plugin-detail"));\nconst DetailFailure = new Proxy(function(){}, { construct(_, a) { return Reflect.construct(__getDetail().DetailFailure, a); }, get(_, p) { return __getDetail().DetailFailure[p]; }, getPrototypeOf() { return __getDetail().DetailFailure.prototype; } });\nconst NPM_FILE_SOURCES = ["npm", "unpkg", "jsdelivr"];\nconst detailImage = (...a) => __getDetail().detailImage(...a);\nconst detailImageResponse = (...a) => __getDetail().detailImageResponse(...a);\nconst languageChain = (...a) => __getDetail().languageChain(...a);\nconst localFiles = (...a) => __getDetail().localFiles(...a);\nconst npmFileSourceOrder = (...a) => __getDetail().npmFileSourceOrder(...a);\nconst npmFiles = (...a) => __getDetail().npmFiles(...a);\nconst readPackageDocument = (...a) => __getDetail().readPackageDocument(...a);`,
      )
      out = out.replace(
        impExeca,
        `const execa = (...a) => (__dshExeca ??= __dshPmReq("execa").execa)(...a);`,
      )
      out = out.replace(
        impGit,
        `const hostedGitInfo = new Proxy({}, { get(_, p) { const m = (__dshGitInfo ??= (__dshPmReq("hosted-git-info").default || __dshPmReq("hosted-git-info"))); const v = m[p]; return typeof v === "function" ? v.bind(m) : v; } });`,
      )
    }
    return { code: out, transformed: out !== source }
  }

  // 8. cordis-host-runner
  if (norm.endsWith('/packages/extensions/cordis-host-runner/lib/index.js')) {
    return transformCordisHostRunner(source, cacheDir)
  }

  // 9. llm-pi-ai & provider-row
  if (norm.endsWith('/packages/llm/llm-pi-ai/lib/index.js')) {
    return transformLlmPiAi(filePath, source, cacheDir)
  }
  if (norm.endsWith('/packages/llm/llm-pi-ai/lib/provider-row.js')) {
    return transformLlmPiAiProviderRow(filePath, source)
  }

  // 10. typert-registry, typert-loader, and all generated typert.host.js files
  if (norm.endsWith('/packages/typert/registry/lib/index.js')) {
    return transformTypertRegistry(source)
  }
  if (norm.endsWith('/packages/typert/loader/lib/index.js')) {
    return transformTypertLoader(source, cacheDir)
  }
  if (norm.endsWith('/lib/typert.host.js')) {
    return transformTypertHost(filePath, source, cacheDir)
  }

  // 11. agent-preset-registry: lazy activation of preset plugin trees
  if (norm.endsWith('/packages/preset/agent-preset-registry/lib/index.js')) {
    return transformAgentPresetRegistry(source)
  }

  // 12. sandbox-local: lazy-load Windows-only sandbox-windows-acl
  if (norm.endsWith('/packages/sandbox/sandbox-local/lib/index.js')) {
    const imp =
      'import { AclWriteGrant, isTempRootInsideWorkspace, registerAclDiagnosisSkill, tempWriteSid, workspaceWriteSid } from "@deepseek-ai/dsh-sandbox-windows-acl";'
    if (source.includes(imp)) {
      const out = source.replace(
        imp,
        `import { createRequire as __dshCrAcl } from "node:module";\nlet __dshWinAcl;\nconst __getWinAcl = () => (__dshWinAcl ??= __dshCrAcl(import.meta.url)("@deepseek-ai/dsh-sandbox-windows-acl"));\nconst AclWriteGrant = new Proxy({}, { get(_, p) { const t = __getWinAcl().AclWriteGrant; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } });\nconst isTempRootInsideWorkspace = (...a) => __getWinAcl().isTempRootInsideWorkspace(...a);\nconst registerAclDiagnosisSkill = (...a) => __getWinAcl().registerAclDiagnosisSkill(...a);\nconst tempWriteSid = (...a) => __getWinAcl().tempWriteSid(...a);\nconst workspaceWriteSid = (...a) => __getWinAcl().workspaceWriteSid(...a);`,
      )
      return { code: out, transformed: true }
    }
  }

  // 13. session-format-catalog & session-persistence-jsonl: lazy-load v0..v4 codecs & migrators
  if (norm.endsWith('/packages/session/session-format-catalog/lib/index.js')) {
    return transformSessionFormatCatalog(source)
  }
  if (norm.endsWith('/packages/session/session-persistence-jsonl/lib/index.js')) {
    const imp =
      'import { assertReleasedV4Relationships, assertV4RowAdmission, historicalChildCatalogSource } from "@deepseek-ai/dsh-session-format-v3-to-v4";'
    if (source.includes(imp)) {
      const out = source.replace(
        imp,
        `import { createRequire as __dshCrV4 } from "node:module";\nlet __dshV34;\nconst __getV34 = () => (__dshV34 ??= __dshCrV4(import.meta.url)("@deepseek-ai/dsh-session-format-v3-to-v4"));\nconst assertReleasedV4Relationships = (...a) => __getV34().assertReleasedV4Relationships(...a);\nconst assertV4RowAdmission = (...a) => __getV34().assertV4RowAdmission(...a);\nconst historicalChildCatalogSource = (...a) => __getV34().historicalChildCatalogSource(...a);`,
      )
      return { code: out, transformed: true }
    }
  }

  // 14. session-log-export: lazy-load `fflate`
  if (norm.endsWith('/packages/session-query/session-log-export/lib/index.js')) {
    const imp = 'import { Zip, ZipDeflate } from "fflate";'
    if (source.includes(imp)) {
      const out = source.replace(
        imp,
        `import { createRequire as __dshCrFf } from "node:module";\nlet __dshFflate;\nconst __getFflate = () => (__dshFflate ??= __dshCrFf(import.meta.url)("fflate"));\nclass Zip { constructor(...a) { return new (__getFflate().Zip)(...a); } }\nclass ZipDeflate { constructor(...a) { return new (__getFflate().ZipDeflate)(...a); } }`,
      )
      return { code: out, transformed: true }
    }
  }

  // 15. workspace-changes & tool-fs: lazy-load `diff`
  if (
    norm.endsWith('/packages/deliverables/workspace-changes/lib/index.js') ||
    norm.endsWith('/packages/fs/tool-fs/lib/index.js')
  ) {
    const imp = 'import { structuredPatch } from "diff";'
    if (source.includes(imp)) {
      const out = source.replace(
        imp,
        `import { createRequire as __dshCrDf } from "node:module";\nlet __dshDiff;\nconst structuredPatch = (...a) => (__dshDiff ??= __dshCrDf(import.meta.url)("diff").structuredPatch)(...a);`,
      )
      return { code: out, transformed: true }
    }
  }

  // 16. util/text-search: lazy-load `fuzzysort`
  if (norm.endsWith('/packages/util/text-search/lib/index.js')) {
    const imp = 'import fuzzysort from "fuzzysort";'
    if (source.includes(imp)) {
      const out = source.replace(
        imp,
        `import { createRequire as __dshCrFz } from "node:module";\nlet __dshFz;\nconst __getFz = () => (__dshFz ??= (() => { const m = __dshCrFz(import.meta.url)("fuzzysort"); return m.default || m; })());\nconst fuzzysort = new Proxy({}, { get(_, p) { const m = __getFz(); const v = m[p]; return typeof v === "function" ? v.bind(m) : v; } });`,
      )
      return { code: out, transformed: true }
    }
  }

  return { code: source, transformed: false }
}

const SKIP_DIRS = new Set([
  '.git',
  'tests',
  'test',
  '__tests__',
  'docs',
  'doc',
  'website',
  'benchmarks',
  'snapshots',
  'dist-client',
  'chatgpt-companion-ext',
  'types',
  'src',
  'reference',
  'fixtures',
  'examples',
])

const RUNTIME_PNPM_PREFIXES = [
  '@deepseek-ai+',
  '@earendil-works+',
  '@modelcontextprotocol+',
  '@js-temporal+',
  '@mixmark-io+',
  '@joplin+',
  'zod@',
  'yaml@',
  'ws@',
  'mime-db@',
  'mime-types@',
  'semver@',
  'commander@',
  'got@',
  'picomatch@',
  'http-cache-semantics@',
  'ipaddr.js@',
  'rrule@',
  'jsbi@',
  'birpc@',
  'turndown@',
  'ajv@',
  'undici@',
  'lru-cache@',
  'chalk@',
  'debug@',
  'ms@',
  'zod-to-json-schema@',
  'fuzzysort@',
  'fflate@',
  'diff@',
  'chokidar@',
]

function shouldSkipPath(fullPath, name) {
  if (SKIP_DIRS.has(name)) return true
  const norm = fullPath.replace(/\\/g, '/')
  if (norm.includes('/packages/client/') && (name === 'client.js' || name.endsWith('.client.js'))) return true
  if (norm.endsWith('/workspace/client.js') || norm.endsWith('/workspace/client.css')) return true
  return false
}

function collectFiles(rootDir, out, { includeJson = true } = {}) {
  if (!existsSync(rootDir)) return
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) {
        if (!shouldSkipPath(full, ent.name)) stack.push(full)
      } else if (ent.isFile()) {
        if (shouldSkipPath(full, ent.name)) continue
        const ext = extname(ent.name)
        if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
          out.push(full)
        } else if (includeJson && ext === '.json' && ent.name !== 'package.json' && ent.name !== 'package-lock.json') {
          try {
            if (statSync(full).size >= 32 * 1024) out.push(full)
          } catch {}
        }
      }
    }
  }
}

function collectSelectedPnpm(pnpmDir, out) {
  if (!existsSync(pnpmDir)) return
  let entries
  try {
    entries = readdirSync(pnpmDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    if (RUNTIME_PNPM_PREFIXES.some((p) => ent.name.startsWith(p))) {
      collectFiles(join(pnpmDir, ent.name, 'node_modules'), out)
    }
  }
}

function headerMatches(outPath, mtimeMs, size, isJson) {
  if (!existsSync(outPath)) return false
  try {
    const firstChunk = readFileSync(outPath, 'utf8').slice(0, 96)
    const nl = firstChunk.indexOf('\n')
    if (nl === -1) return false
    const expected = isJson ? `${mtimeMs}:${size}` : `/*@dsh:${mtimeMs}:${size}*/`
    return firstChunk.slice(0, nl) === expected
  } catch {
    return false
  }
}

function computeFastStamp(dshDir, pluginDir) {
  const hash = createHash('sha1')
  hash.update(`version:${CACHE_VERSION}\n`)
  try {
    const st = statSync(SCRIPT_PATH)
    hash.update(`script:${st.mtimeMs}:${st.size}\n`)
  } catch {}
  if (dshDir && existsSync(dshDir)) {
    for (const rel of ['pnpm-lock.yaml', 'apps/cli/lib/bin.js', 'packages', 'vendor']) {
      try {
        const st = statSync(join(dshDir, rel))
        hash.update(`dsh:${rel}:${st.mtimeMs}:${st.size}\n`)
      } catch {}
    }
  }
  if (pluginDir && existsSync(pluginDir)) {
    try {
      const st = statSync(join(pluginDir, 'package-lock.json'))
      hash.update(`ws:lock:${st.mtimeMs}:${st.size}\n`)
    } catch {}
    const wsFiles = []
    for (const sub of ['agent-hub', 'agent-plugins', 'mail-hub', 'paper-index', 'workspace']) {
      collectFiles(join(pluginDir, sub), wsFiles, { includeJson: false })
    }
    wsFiles.sort()
    for (const f of wsFiles) {
      try {
        const st = statSync(f)
        hash.update(`ws:${f}:${st.mtimeMs}:${st.size}\n`)
      } catch {}
    }
  }
  return hash.digest('hex')
}

function isZodRootEntry(filePath) {
  const norm = filePath.replace(/\\/g, '/')
  return norm.includes('/node_modules/.pnpm/zod@') && norm.endsWith('/node_modules/zod/index.js')
}

function isYamlEntry(filePath) {
  const norm = filePath.replace(/\\/g, '/')
  if (!norm.includes('/node_modules/.pnpm/yaml@')) return null
  if (norm.endsWith('/node_modules/yaml/dist/index.js')) return 'index'
  if (norm.endsWith('/node_modules/yaml/dist/util.js')) return 'util'
  return null
}

function isSemverRootEntry(filePath) {
  const norm = filePath.replace(/\\/g, '/')
  return norm.includes('/node_modules/.pnpm/semver@7') && norm.endsWith('/node_modules/semver/index.js')
}

function isWsWrapperEntry(filePath) {
  const norm = filePath.replace(/\\/g, '/')
  return norm.includes('/node_modules/.pnpm/ws@') && norm.endsWith('/node_modules/ws/wrapper.mjs')
}

function cjsNamedExportFooter(varName, keys) {
  const valid = keys.filter((k) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k))
  return valid.map((k) => `exports.${k}=${varName}.${k};`).join('')
}

function buildSharedYamlBundle(esbuild, yamlRootDir, cacheDir) {
  const hash = createHash('sha1').update(yamlRootDir).digest('hex').slice(0, 12)
  const sharedPath = join(cacheDir, `yaml-shared-${hash}.cjs`)
  const res = esbuild.buildSync({
    stdin: {
      contents: 'module.exports = { index: require("./dist/index.js"), util: require("./dist/util.js") };',
      resolveDir: yamlRootDir,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    minify: true,
    keepNames: false,
    charset: 'ascii',
    legalComments: 'none',
    target: 'node24',
    write: false,
  })
  writeAtomic(sharedPath, res.outputFiles[0].text)
  return sharedPath
}

function minifyOptimal(esbuild, preCode) {
  const asciiRes = esbuild.transformSync(preCode, {
    loader: 'js',
    minify: true,
    keepNames: false,
    charset: 'ascii',
    legalComments: 'none',
    target: 'node24',
  })
  let nonAscii = 0
  for (let i = 0; i < preCode.length; i++) {
    if (preCode.charCodeAt(i) > 127) nonAscii++
  }
  if (nonAscii > preCode.length * 0.08) {
    const utf8Res = esbuild.transformSync(preCode, {
      loader: 'js',
      minify: true,
      keepNames: false,
      charset: 'utf8',
      legalComments: 'none',
      target: 'node24',
    })
    if (utf8Res.code.length * 2 < asciiRes.code.length) {
      return utf8Res.code
    }
  }
  return asciiRes.code
}

export function buildRuntimeCache({
  dshDir,
  pluginDir = SCRIPT_DIR,
  cacheDir = defaultCacheDir(),
  quiet = false,
  force = false,
} = {}) {
  const t0 = performance.now()
  mkdirSync(cacheDir, { recursive: true })

  const stampPath = join(cacheDir, '.cache-stamp.json')
  const stamp = computeFastStamp(dshDir, pluginDir)
  if (!force && existsSync(stampPath)) {
    try {
      const prev = JSON.parse(readFileSync(stampPath, 'utf8'))
      if (prev.stamp === stamp && prev.dshDir === (dshDir || '') && prev.pluginDir === (pluginDir || '')) {
        const dt = Math.round(performance.now() - t0)
        if (!quiet) console.log(`[dsh-runtime-cache] fresh (stamp hit) in ${dt}ms`)
        return { cacheDir, built: 0, reused: prev.total || 0, skipped: 0, stampHit: true, durationMs: dt }
      }
    } catch {}
  }

  const typertIndexed = buildTypertLazyIndex(dshDir, cacheDir)

  const candidates = []
  if (dshDir && existsSync(dshDir)) {
    collectFiles(join(dshDir, 'apps', 'cli', 'lib'), candidates)
    collectFiles(join(dshDir, 'packages'), candidates)
    collectFiles(join(dshDir, 'vendor'), candidates)
    collectSelectedPnpm(join(dshDir, 'node_modules', '.pnpm'), candidates)
  }
  if (pluginDir && existsSync(pluginDir)) {
    for (const sub of ['agent-hub', 'agent-plugins', 'mail-hub', 'paper-index', 'workspace']) {
      collectFiles(join(pluginDir, sub), candidates)
    }
    const nmDir = join(pluginDir, 'node_modules')
    for (const pkg of [
      'yaml',
      'proper-lockfile',
      'diff',
      'markdown-it',
      'sanitize-html',
      'turndown',
      'imapflow',
      'nodemailer',
      'postal-mime',
      'libmime',
      'encoding-japanese',
      'iconv-lite',
      'entities',
      'ip-address',
      'fflate',
      '@zone-eu',
      'socks',
      'smart-buffer',
    ]) {
      collectFiles(join(nmDir, pkg), candidates)
    }
  }

  let esbuild = null
  const getEsbuild = () => {
    if (!esbuild) esbuild = _require('esbuild')
    return esbuild
  }
  const yamlSharedBundles = new Map()

  let built = 0
  let reused = 0
  let skipped = 0
  let origTotal = 0
  let minTotal = 0

  for (const fp of candidates) {
    let st
    try {
      st = statSync(fp)
    } catch {
      continue
    }
    const isJson = extname(fp) === '.json'
    const zodRoot = !isJson && isZodRootEntry(fp)
    const yamlKind = !isJson ? isYamlEntry(fp) : null
    const semverRoot = !isJson && isSemverRootEntry(fp)
    const wsWrapper = !isJson && isWsWrapperEntry(fp)
    const norm = fp.replace(/\\/g, '/')
    const isTransformTarget =
      zodRoot ||
      Boolean(yamlKind) ||
      semverRoot ||
      wsWrapper ||
      norm.endsWith('/packages/client/modules/lib/index.js') ||
      norm.endsWith('/packages/web/tool-web/lib/index.js') ||
      norm.endsWith('/packages/ptc-runtime/ptc-runtime-node/lib/index.js') ||
      norm.endsWith('/packages/util/time/lib/index.js') ||
      norm.endsWith('/packages/schedule/schedule/lib/index.js') ||
      norm.endsWith('/packages/mcp/mcp-manager/lib/index.js') ||
      norm.endsWith('/packages/boot/plugin-manager/lib/index.js') ||
      norm.endsWith('/packages/extensions/cordis-host-runner/lib/index.js') ||
      norm.endsWith('/packages/llm/llm-pi-ai/lib/index.js') ||
      norm.endsWith('/packages/llm/llm-pi-ai/lib/provider-row.js') ||
      norm.endsWith('/packages/typert/registry/lib/index.js') ||
      norm.endsWith('/packages/typert/loader/lib/index.js') ||
      norm.endsWith('/lib/typert.host.js') ||
      norm.endsWith('/packages/preset/agent-preset-registry/lib/index.js') ||
      norm.endsWith('/packages/sandbox/sandbox-local/lib/index.js') ||
      norm.endsWith('/packages/session/session-format-catalog/lib/index.js') ||
      norm.endsWith('/packages/session/session-persistence-jsonl/lib/index.js') ||
      norm.endsWith('/packages/session-query/session-log-export/lib/index.js') ||
      norm.endsWith('/packages/deliverables/workspace-changes/lib/index.js') ||
      norm.endsWith('/packages/fs/tool-fs/lib/index.js') ||
      norm.endsWith('/packages/util/text-search/lib/index.js')

    if (!isTransformTarget && st.size < 1024) {
      skipped++
      continue
    }

    const outPath = cacheFileFor(cacheDir, fp)
    if (!force && headerMatches(outPath, st.mtimeMs, st.size, isJson)) {
      reused++
      continue
    }

    try {
      const raw = readFileSync(fp, 'utf8')
      let finalCode
      if (isJson) {
        finalCode = `${st.mtimeMs}:${st.size}\n${JSON.stringify(JSON.parse(raw))}`
      } else if (zodRoot) {
        const bundled = getEsbuild().buildSync({
          entryPoints: [fp],
          bundle: true,
          format: 'esm',
          minify: true,
          keepNames: false,
          charset: 'ascii',
          legalComments: 'none',
          target: 'node24',
          write: false,
        })
        finalCode = `/*@dsh:${st.mtimeMs}:${st.size}*/\n${bundled.outputFiles[0].text}`
      } else if (yamlKind) {
        const yamlRootDir = dirname(dirname(fp))
        let sharedPath = yamlSharedBundles.get(yamlRootDir)
        if (!sharedPath) {
          sharedPath = buildSharedYamlBundle(getEsbuild(), yamlRootDir, cacheDir)
          yamlSharedBundles.set(yamlRootDir, sharedPath)
        }
        const keys = Object.keys(_require(fp))
        finalCode = `/*@dsh:${st.mtimeMs}:${st.size}*/\nconst __y=require(${JSON.stringify(sharedPath)}).${yamlKind};${cjsNamedExportFooter('__y', keys)}`
      } else if (semverRoot) {
        const keys = Object.keys(_require(fp))
        const hash = createHash('sha1').update(fp).digest('hex').slice(0, 12)
        const sharedPath = join(cacheDir, `semver-shared-${hash}.cjs`)
        const bundled = getEsbuild().buildSync({
          entryPoints: [fp],
          bundle: true,
          platform: 'node',
          format: 'cjs',
          minify: true,
          keepNames: false,
          charset: 'ascii',
          legalComments: 'none',
          target: 'node24',
          write: false,
        })
        writeAtomic(sharedPath, bundled.outputFiles[0].text)
        finalCode = `/*@dsh:${st.mtimeMs}:${st.size}*/\nconst __sv=require(${JSON.stringify(sharedPath)});${cjsNamedExportFooter('__sv', keys)}`
      } else if (wsWrapper) {
        const bundled = getEsbuild().buildSync({
          entryPoints: [fp],
          external: ['bufferutil', 'utf-8-validate'],
          bundle: true,
          platform: 'node',
          format: 'esm',
          minify: true,
          keepNames: false,
          charset: 'ascii',
          legalComments: 'none',
          target: 'node24',
          banner: {
            js: 'import { createRequire as __dshWsCr } from "node:module"; const require = __dshWsCr(import.meta.url);',
          },
          write: false,
        })
        finalCode = `/*@dsh:${st.mtimeMs}:${st.size}*/\n${bundled.outputFiles[0].text}`
      } else {
        const { code: preCode, transformed } = applyLosslessTransforms(fp, raw, cacheDir)
        const minCode = minifyOptimal(getEsbuild(), preCode)
        if (!transformed && minCode.length >= raw.length && !/[^\x00-\x7F]/.test(raw)) {
          skipped++
          continue
        }
        finalCode = `/*@dsh:${st.mtimeMs}:${st.size}*/\n${minCode}`
      }

      writeAtomic(outPath, finalCode)
      origTotal += raw.length
      minTotal += finalCode.length
      built++
    } catch {
      skipped++
    }
  }

  writeAtomic(
    stampPath,
    JSON.stringify({
      version: CACHE_VERSION,
      stamp,
      dshDir: dshDir || '',
      pluginDir: pluginDir || '',
      total: built + reused,
      typertIndexed,
    }),
  )

  const dt = Math.round(performance.now() - t0)
  if (!quiet) {
    console.log(
      `[dsh-runtime-cache] ${built} built, ${reused} reused, ${skipped} skipped (${typertIndexed} typert indexed) in ${dt}ms` +
        (built > 0 ? ` (${(origTotal / 1048576).toFixed(2)} MB -> ${(minTotal / 1048576).toFixed(2)} MB)` : ''),
    )
  }
  return { cacheDir, built, reused, skipped, typertIndexed, stampHit: false, durationMs: dt }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  let dshDir = ''
  let pluginDir = SCRIPT_DIR
  let cacheDir = defaultCacheDir()
  let quiet = false
  let force = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dsh' && args[i + 1]) dshDir = resolve(args[++i])
    else if (args[i] === '--plugin-dir' && args[i + 1]) pluginDir = resolve(args[++i])
    else if (args[i] === '--cache-dir' && args[i + 1]) cacheDir = resolve(args[++i])
    else if (args[i] === '--quiet') quiet = true
    else if (args[i] === '--force') force = true
  }
  buildRuntimeCache({ dshDir, pluginDir, cacheDir, quiet, force })
}
