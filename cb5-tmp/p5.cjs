const fs=require('fs');
function ed(f,a,b){let s=fs.readFileSync(f,'latin1');const crlf=s.includes('\r\n');s=s.replace(/\r\n/g,'\n');if(!s.includes(a))throw new Error('miss '+f+': '+a.slice(0,50));s=s.replace(a,b);if(crlf)s=s.replace(/\n/g,'\r\n');fs.writeFileSync(f,s,'latin1');}
ed('src/photo.ts',`/** base64 or a data: URL of a JPEG or PNG, decoded. */
export function decodePhoto(value: unknown): Buffer {
  if (typeof value !== "string" || !value) throw new HrvstError("send the photo as base64 in image");
  const m = /^data:(image\\/(?:jpeg|png));base64,/.exec(value);
  const b64 = m ? value.slice(m[0].length) : value;`,`/**
 * base64 or a data: URL of a JPEG or PNG, decoded. Line breaks and spaces are dropped first: the base64
 * tool, openssl and MIME encoders wrap their output every 64 or 76 characters.
 */
export function decodePhoto(value: unknown): Buffer {
  if (typeof value !== "string" || !value.trim()) throw new HrvstError("send the photo as base64 in image");
  const trimmed = value.trim();
  const m = /^data:(image\\/(?:jpeg|png));base64,/.exec(trimmed);
  const b64 = (m ? trimmed.slice(m[0].length) : trimmed).replace(/[ \\t\\r\\n]+/g, "");`);
ed('src/server.ts',`/** A photo comes as base64, a third larger than the file, plus a little JSON. */
const PHOTO_BODY_LIMIT = Math.ceil((PHOTO_MAX_BYTES * 4) / 3) + 10_000;`,`/**
 * A photo comes as base64, a third larger than the file, plus a little JSON. Base64 wrapped every 64
 * characters (the shortest common width) adds an escaped line break ("\\\\r\\\\n" in JSON, 4 bytes) per line.
 */
const PHOTO_BASE64_LENGTH = Math.ceil((PHOTO_MAX_BYTES * 4) / 3);
const PHOTO_BODY_LIMIT = PHOTO_BASE64_LENGTH + Math.ceil(PHOTO_BASE64_LENGTH / 64) * 4 + 10_000;`);
ed('test/photo.test.ts',`  assert.deepEqual(decodePhoto(\`data:image/png;base64,\${Buffer.from("ab").toString("base64")}\`), Buffer.from("ab"));
});`,`  assert.deepEqual(decodePhoto(\`data:image/png;base64,\${Buffer.from("ab").toString("base64")}\`), Buffer.from("ab"));
});

test("base64 wrapped into lines (the base64 tool, openssl, MIME) is read, and blank text is refused", () => {
  const file = jpeg();
  const b64 = file.toString("base64");
  const wrapped = (b64.match(/.{1,76}/g) ?? []).join("\\r\\n") + "\\n";
  assert.ok(wrapped.includes("\\n"), "the test file is long enough to wrap");
  assert.deepEqual(decodePhoto(wrapped), file);
  assert.deepEqual(decodePhoto(\`data:image/jpeg;base64,\${(b64.match(/.{1,64}/g) ?? []).join("\\n")}\`), file);
  assert.deepEqual(stripPhoto(decodePhoto(\` \${wrapped} \`)).type, "image/jpeg");
  assert.throws(() => decodePhoto("  \\n "), /send the photo/);
  assert.throws(() => decodePhoto("ab cd!"), /not valid base64/);
});`);
