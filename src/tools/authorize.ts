/**
 * Permission enforcement shared by all seven remote tools.
 *
 * Mirrors native OpenCode (`FileAccess.resolve` / `authorizeExternal` /
 * `authorizeRead` and the per-tool `permission.assert` calls):
 *
 *  - Every target is resolved to its *canonical* remote path with SFTP
 *    `realpath()` (or the nearest existing ancestor for paths that do not exist
 *    yet), and containment is checked against the canonical workspace root. A
 *    symlink inside the workspace that points at `/etc` therefore counts as
 *    outside, which a lexical `contains()` check would miss.
 *  - Targets outside the root are asserted once, together, as
 *    `external_directory` with `<dir>/*` resources (the directory itself for a
 *    directory target, its parent for a file).
 *  - The tool's own action is then asserted once. File resources are
 *    root-relative (`src/a.ts`, `.` for the root) inside the workspace and
 *    absolute outside it, so location-relative rules such as `*.env` or
 *    `packages/docs/*.mdx` evaluate as they do natively.
 *
 * Native action names: `read`; `edit` for write/edit/patch; `glob` and `grep`
 * with the search pattern as the resource; `shell` with the command.
 */
import type { PermissionRequest, ToolCallIdentity } from "../v2-bridge.js"
import type { RemoteToolContext } from "./context.js"

export type AuthorizeContext = Pick<RemoteToolContext, "ops" | "remoteRoot" | "fs" | "permission">

export interface RemoteTarget {
  /** The path as the tool resolved it (lexical, canonical form). */
  path: string
  /** Symlink-resolved path (nearest existing ancestor + the missing tail). */
  canonical: string
  /** Whether `canonical` lies under the canonical workspace root. */
  inside: boolean
  /** Permission resource: root-relative inside the workspace, absolute outside. */
  resource: string
  /** `<dir>/*` for an outside target, undefined inside. */
  externalDirectory?: string
}

/** Cached canonical root per tool context (one SFTP round trip per backend). */
const rootCache = new WeakMap<object, Promise<string>>()

function canonicalRoot(ctx: AuthorizeContext): Promise<string> {
  let cached = rootCache.get(ctx)
  if (!cached) {
    const lexical = ctx.ops.normalize(ctx.remoteRoot)
    cached = ctx.fs.realpath(lexical).then(
      (real) => ctx.ops.normalize(real),
      () => {
        // Do not pin a transient failure: retry on the next call.
        rootCache.delete(ctx)
        return lexical
      }
    )
    rootCache.set(ctx, cached)
  }
  return cached
}

/**
 * Canonical form of `p`: `realpath()` of the path, or of its nearest existing
 * ancestor with the missing segments re-appended (new files and directories).
 */
export async function canonicalize(ctx: AuthorizeContext, p: string): Promise<string> {
  const missing: string[] = []
  let current = ctx.ops.normalize(p)
  for (;;) {
    try {
      const real = ctx.ops.normalize(await ctx.fs.realpath(current))
      return missing.length === 0 ? real : ctx.ops.normalize(ctx.ops.join(real, ...missing.reverse()))
    } catch {
      const parent = ctx.ops.dirname(current)
      if (ctx.ops.equals(parent, current)) {
        // Nothing on the way up resolved (no SFTP, or a vanished drive): the
        // lexical path is the best answer and is still checked for containment.
        return ctx.ops.normalize(p)
      }
      missing.push(ctx.ops.basename(current))
      current = parent
    }
  }
}

function relativeTo(ctx: AuthorizeContext, root: string, p: string): string {
  const rel = ctx.ops.segments(p).slice(ctx.ops.segments(root).length).join("/")
  return rel === "" ? "." : rel
}

function directoryPattern(dir: string): string {
  return dir.endsWith("/") ? `${dir}*` : `${dir}/*`
}

/**
 * Resolve one remote target for permission purposes.
 *
 * `kind` decides the `external_directory` pattern: a directory grants
 * `<dir>/*`, a file grants its parent. `"auto"` stats the canonical path.
 */
export async function locate(
  ctx: AuthorizeContext,
  p: string,
  kind: "file" | "directory" | "auto"
): Promise<RemoteTarget> {
  return classify(ctx, p, await canonicalize(ctx, p), kind)
}

/**
 * Resolve a directory *entry* for operations that act on the entry itself
 * rather than on what it points at (delete, rename source and destination):
 * the parent directory is canonicalized and the final name kept as is, so a
 * symlink at `/tmp/x/link` pointing into the workspace is still judged as
 * `/tmp/x/link` (outside), and one inside pointing out as inside.
 */
export async function locateEntry(ctx: AuthorizeContext, p: string): Promise<RemoteTarget> {
  const lexical = ctx.ops.normalize(p)
  const parent = ctx.ops.dirname(lexical)
  if (ctx.ops.equals(parent, lexical)) return locate(ctx, p, "file")
  const canonical = ctx.ops.normalize(ctx.ops.join(await canonicalize(ctx, parent), ctx.ops.basename(lexical)))
  return classify(ctx, p, canonical, "file")
}

async function classify(
  ctx: AuthorizeContext,
  p: string,
  canonical: string,
  kind: "file" | "directory" | "auto"
): Promise<RemoteTarget> {
  const root = await canonicalRoot(ctx)
  if (ctx.ops.contains(root, canonical)) {
    return { path: p, canonical, inside: true, resource: relativeTo(ctx, root, canonical) }
  }
  let isDir = kind === "directory"
  if (kind === "auto") {
    try {
      isDir = (await ctx.fs.stat(canonical))?.dir === true
    } catch {
      isDir = false
    }
  }
  const dir = isDir ? canonical : ctx.ops.dirname(canonical)
  return {
    path: p,
    canonical,
    inside: false,
    resource: canonical,
    externalDirectory: directoryPattern(dir),
  }
}

function unique(values: string[]): string[] {
  return [...new Set(values)]
}

/**
 * Assert `external_directory` once for every outside target (no-op when all
 * targets are inside the workspace).
 */
export async function authorizeExternal(
  ctx: AuthorizeContext,
  call: ToolCallIdentity,
  targets: RemoteTarget[]
): Promise<void> {
  const outside = targets.filter((t) => !t.inside && t.externalDirectory)
  if (outside.length === 0) return
  const dirs = unique(outside.map((t) => t.externalDirectory as string))
  const first = outside[0] as RemoteTarget
  await ctx.permission(call, {
    action: "external_directory",
    resources: dirs,
    save: dirs,
    metadata: {
      filepath: first.canonical,
      parentDir: (first.externalDirectory as string).replace(/\/\*$/, "") || "/",
      ...(outside.length > 1 ? { filepaths: outside.map((t) => t.canonical) } : {}),
    },
  })
}

export interface ActionRequest {
  action: string
  /** Defaults to the targets' resources. */
  resources?: string[]
  /** Defaults to `["*"]` (native "always allow" for the action). */
  save?: string[]
  metadata?: Record<string, unknown>
}

/** Assert the tool's own action once. */
export async function assertAction(
  ctx: AuthorizeContext,
  call: ToolCallIdentity,
  targets: RemoteTarget[],
  request: ActionRequest
): Promise<void> {
  const req: PermissionRequest = {
    action: request.action,
    resources: unique(request.resources ?? targets.map((t) => t.resource)),
    save: request.save ?? ["*"],
    ...(request.metadata ? { metadata: request.metadata } : {}),
  }
  await ctx.permission(call, req)
}

/** `authorizeExternal` followed by `assertAction`: the common one-shot path. */
export async function authorize(
  ctx: AuthorizeContext,
  call: ToolCallIdentity,
  targets: RemoteTarget[],
  request: ActionRequest
): Promise<void> {
  await authorizeExternal(ctx, call, targets)
  await assertAction(ctx, call, targets, request)
}
