/**
 * Shared argument helpers for the file tools.
 *
 * Native OpenCode V2 names the target `path` (`read`, `write`, `edit`); V1 and
 * older remote schemas called it `filePath`. Both are accepted so a model (or
 * a runtime that forwards native input) can use either spelling.
 */

/** JSON Schema properties for the path argument: `path` plus the `filePath` alias. */
export function pathProperties(description: string): Record<string, unknown> {
  return {
    path: { type: "string", description },
    filePath: { type: "string", description: `Alias of "path" (older spelling).` },
  }
}

/** The target path from `path` or `filePath`; a clear error when neither is a non-empty string. */
export function pathArgument(args: Record<string, unknown> | undefined): string {
  const value = args?.path ?? args?.filePath
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error('Remote Code: "path" is required (the file to operate on)')
  }
  return value
}

/**
 * Optional positive integer argument (`limit`). Native schemas declare an
 * integer; a schema is a hint, so `"10"`, `NaN` or `-3` are handled here:
 * `undefined` when absent, an error when present but not a positive integer.
 */
export function positiveInteger(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined
  const num = typeof value === "string" && value.trim() !== "" ? Number(value) : value
  if (typeof num !== "number" || !Number.isFinite(num) || Math.trunc(num) < 1) {
    throw new Error(`Remote Code: "${name}" must be a positive integer`)
  }
  return Math.trunc(num)
}
