const BOM_CODE = 0xfeff
const BOM = String.fromCharCode(BOM_CODE)

export function splitBom(text: string): { bom: boolean; text: string } {
  if (text.charCodeAt(0) !== BOM_CODE) return { bom: false, text }
  return { bom: true, text: text.slice(1) }
}

export function joinBom(text: string, bom: boolean): string {
  const stripped = splitBom(text).text
  if (!bom) return stripped
  return BOM + stripped
}

/**
 * The file's bytes are not valid UTF-8. Text tools that rewrite a file must
 * refuse it: decoding would turn every invalid byte into U+FFFD and writing the
 * result back would silently corrupt the file (Latin-1, Shift-JIS, UTF-16, ...).
 * Message text follows native OpenCode (`FileMutation.InvalidUtf8Error`).
 */
export class InvalidUtf8Error extends Error {
  constructor(readonly path?: string) {
    super(
      "file is not valid UTF-8. It was left unchanged because rewriting it as text would replace every byte " +
        "that is not UTF-8 with U+FFFD; change it with a tool that preserves its bytes, or convert it to UTF-8 first"
    )
    this.name = "InvalidUtf8Error"
  }
}

export interface DecodeOptions {
  /**
   * Throw {@link InvalidUtf8Error} on bytes that are not valid UTF-8 (default
   * `true`). Pass `false` only where the decoded text is never written back
   * (previews of a file that is about to be replaced or deleted).
   */
  fatal?: boolean
}

/**
 * Decode UTF-8 bytes and split off a leading BOM. `ignoreBOM: true` keeps the
 * BOM in the decoded string so `splitBom` can see (and later restore) it.
 */
export function decodeWithBom(buf: Uint8Array, options: DecodeOptions = {}): { bom: boolean; text: string } {
  const fatal = options.fatal ?? true
  let text: string
  try {
    text = new TextDecoder("utf-8", { ignoreBOM: true, fatal }).decode(buf)
  } catch {
    throw new InvalidUtf8Error()
  }
  return splitBom(text)
}

/** Inverse of `decodeWithBom`: UTF-8 bytes with the BOM restored when wanted. */
export function encodeWithBom(text: string, bom: boolean): Buffer {
  return Buffer.from(joinBom(text, bom), "utf-8")
}
