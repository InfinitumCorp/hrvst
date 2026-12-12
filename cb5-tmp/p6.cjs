const fs=require('fs');
function ed(f,a,b){let s=fs.readFileSync(f,'utf8');const crlf=s.includes('\r\n');s=s.replace(/\r\n/g,'\n');if(!s.includes(a))throw new Error('miss '+f+': '+a.slice(0,50));s=s.replace(a,b);if(crlf)s=s.replace(/\n/g,'\r\n');fs.writeFileSync(f,s,'utf8');}
ed('src/server.ts',`export function rateFromEnv(`,`/**
 * The listening port from PORT: unset or blank is 7340, otherwise a whole number from 0 to 65535, else
 * null (startup stops with a message). Trimmed first: Number(" ") is 0, so a PORT of only a space or a
 * line end from a .env file listened on a random port instead of the default.
 */
export function portFromEnv(raw: string | undefined): number | null {
  const value = raw?.trim();
  if (!value) return 7340;
  const port = Number(value);
  return /^\\d+$/.test(value) && Number.isInteger(port) && port <= 65535 ? port : null;
}

export function rateFromEnv(`);
ed('src/server.ts',`  const port = Number(process.env.PORT || 7340);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {`,`  const port = portFromEnv(process.env.PORT);
  if (port === null) {`);
ed('test/hardening.test.ts',`import { createHrvstServer, createRateLimiter, rateFromEnv } from "../src/server.ts";`,`import { createHrvstServer, createRateLimiter, portFromEnv, rateFromEnv } from "../src/server.ts";`);
let t=fs.readFileSync('test/hardening.test.ts','utf8');const nl=t.includes('\r\n')?'\r\n':'\n';
t+=`
test("PORT: unset or blank is 7340, a line end is ignored, anything else that is not 0 to 65535 stops startup", () => {
  assert.equal(portFromEnv(undefined), 7340);
  assert.equal(portFromEnv(""), 7340);
  assert.equal(portFromEnv(" "), 7340, "a space is not port 0 (a random port)");
  assert.equal(portFromEnv("\\r\\n"), 7340);
  assert.equal(portFromEnv("8080\\r\\n"), 8080);
  assert.equal(portFromEnv("0"), 0);
  assert.equal(portFromEnv("65535"), 65535);
  for (const bad of ["65536", "-1", "80.5", "0x50", "1e3", "eighty"]) assert.equal(portFromEnv(bad), null, bad);
});
`.replace(/\n/g,nl);
fs.writeFileSync('test/hardening.test.ts',t);
