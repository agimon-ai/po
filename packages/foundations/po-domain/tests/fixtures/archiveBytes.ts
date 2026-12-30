export function concatBytes(parts: Uint8Array[]) {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

export function packageTar(files: Record<string, string>) {
  const encoder = new TextEncoder();
  const blocks: Uint8Array[] = [];
  for (const [name, text] of Object.entries(files)) {
    const body = encoder.encode(text);
    const header = new Uint8Array(512);
    header.set(encoder.encode('package/' + name));
    header.set(encoder.encode('0000644\0'), 100);
    header.set(encoder.encode(body.length.toString(8).padStart(11, '0') + '\0'), 124);
    header.fill(32, 148, 156);
    header[156] = 48;
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.set(encoder.encode(checksum.toString(8).padStart(6, '0') + '\0 '), 148);
    blocks.push(header, body, new Uint8Array((512 - (body.length % 512)) % 512));
  }
  return concatBytes([...blocks, new Uint8Array(1024)]);
}
