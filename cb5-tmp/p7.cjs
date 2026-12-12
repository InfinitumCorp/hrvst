const fs=require('fs');
function ed(f,a,b){let s=fs.readFileSync(f,'utf8');const crlf=s.includes('\r\n');s=s.replace(/\r\n/g,'\n');if(!s.includes(a))throw new Error('miss '+f+': '+a.slice(0,50));s=s.replace(a,b);if(crlf)s=s.replace(/\n/g,'\r\n');fs.writeFileSync(f,s,'utf8');}
ed('src/server.ts',`  if (!chunks.length) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));`,`  if (!chunks.length) return {};
  let parsed: unknown;
  try {
    // A byte order mark is dropped first: a JSON file saved by Notepad or PowerShell 5 (Out-File -Encoding
    // utf8) and sent as it is (curl --data @file.json) starts with one, which JSON.parse refuses.
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8").replace(/^\\uFEFF/, ""));`);
let t=fs.readFileSync('test/hardening.test.ts','utf8');const nl=t.includes('\r\n')?'\r\n':'\n';
t+=`
test("a JSON body that starts with a byte order mark (Notepad, PowerShell 5 Out-File) is read", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const url = \`http://127.0.0.1:\${(server.address() as AddressInfo).port}/v1/captures\`;
    const body = JSON.stringify({ owner: "cid:bom", note: "Broken bench by the bus stop.", placeLabel: "Bus stop", placeClass: "street" });
    const send = (bytes: Buffer) => fetch(url, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: bytes });
    const withBom = await send(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body)]));
    assert.equal(withBom.status, 201, await withBom.clone().text());
    assert.equal((await withBom.json()).owner, "cid:bom");
    const broken = await send(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{nope")]));
    assert.equal(broken.status, 400);
    assert.match((await broken.json()).error, /not valid JSON/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
`.replace(/\n/g,nl);
fs.writeFileSync('test/hardening.test.ts',t);
