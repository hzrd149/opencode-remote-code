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
 * Decode UTF-8 bytes and split off a leading BOM. `ignoreBOM: true` keeps the
 * BOM in the decoded string so `splitBom` can see (and later restore) it.
 */
export function decodeWithBom(buf: Uint8Array): { bom: boolean; text: string } {
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(buf)
  return splitBom(text)
}

/** Inverse of `decodeWithBom`: UTF-8 bytes with the BOM restored when wanted. */
export function encodeWithBom(text: string, bom: boolean): Buffer {
  return Buffer.from(joinBom(text, bom), "utf-8")
}
