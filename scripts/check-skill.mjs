// Checks the skill without a test framework: format, links, grounding, determinism.
//   - SKILL.md has YAML frontmatter with `name` (= folder) and a `description` that says when to use it;
//   - every relative Markdown link in the skill resolves, and SKILL.md routes to every reference file;
//   - errors.md lists exactly the codes of `FactaErrorCode` (src/errors.ts): none missing, none invented;
//   - the recipes index is current;
//   - the pack is deterministic and complete.
// The templates are compiled separately (`pnpm skill:typecheck`).
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { packSkill, SKILL_DIR, SKILL_NAME } from "./pack-skill.mjs";
import { packStagingSkill, STAGING_SKILL_NAME } from "./pack-skill-staging.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const problems = [];
const fail = (message) => problems.push(message);

function walk(dir) {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
}
const files = walk(SKILL_DIR);

/** Entry names of a zip, read from its central directory (what an unzip tool sees, duplicates included). */
function zipNames(path) {
  const buf = readFileSync(path);
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const names = [];
  for (let i = 0; i < count; i++) {
    const nameLength = buf.readUInt16LE(at + 28);
    const extra = buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    names.push(buf.toString("utf8", at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extra;
  }
  return names;
}

// 1. Frontmatter.
const skillMd = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
const front = /^---\n([\s\S]*?)\n---\n/.exec(skillMd);
if (!front) fail("SKILL.md has no YAML frontmatter.");
else {
  const name = /^name:\s*(.+)$/m.exec(front[1])?.[1]?.trim();
  const description = /^description:\s*(.+)$/m.exec(front[1])?.[1]?.trim() ?? "";
  if (name !== SKILL_NAME) fail(`frontmatter name must be ${SKILL_NAME}, got ${name}.`);
  if (!/^[a-z0-9-]{1,64}$/.test(name ?? "")) fail("frontmatter name must be lowercase letters, digits and hyphens.");
  if (description.length < 80 || description.length > 1024) fail(`description must be 80-1024 characters (is ${description.length}).`);
  for (const needle of ["Facta DTE", "El Salvador", "@facta-dte/api", "HTTP API"]) {
    if (!description.includes(needle)) fail(`description should mention «${needle}».`);
  }
}

// 2. Links.
const linked = new Set();
for (const file of files.filter((f) => f.endsWith(".md"))) {
  const text = readFileSync(file, "utf8");
  for (const m of text.matchAll(/\]\(([^)#\s]+)(#[^)]*)?\)/g)) {
    const target = m[1];
    if (/^[a-z]+:/i.test(target)) continue;
    const resolved = resolve(dirname(file), target);
    if (!existsSync(resolved)) fail(`${file.replace(SKILL_DIR + "/", "")}: broken link ${target}`);
    if (file === join(SKILL_DIR, "SKILL.md")) linked.add(resolved);
  }
}
for (const ref of files.filter((f) => f.includes("/references/"))) {
  if (!linked.has(ref)) fail(`SKILL.md does not link ${ref.replace(SKILL_DIR + "/", "")}`);
}

// 3. Error codes are the SDK's own.
const errorsSrc = readFileSync(join(root, "src", "errors.ts"), "utf8");
const union = (/export type FactaErrorCode =([\s\S]*?);\n/.exec(errorsSrc)?.[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const sdkCodes = new Set([...union.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]));
const doc = readFileSync(join(SKILL_DIR, "references", "errors.md"), "utf8");
const documented = new Set([...doc.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]));
// Codes the skill may document ahead of the SDK change that introduces them (none right now).
const PENDING_CODES = new Set();
for (const code of sdkCodes) if (!documented.has(code)) fail(`errors.md is missing FactaErrorCode ${code}.`);
for (const code of documented) if (!sdkCodes.has(code) && !PENDING_CODES.has(code)) fail(`errors.md lists ${code}, which is not a FactaErrorCode.`);
if (sdkCodes.size < 40) fail("could not read FactaErrorCode from src/errors.ts.");

// 4. Recipes index current.
try {
  execFileSync(process.execPath, [join(root, "scripts", "build-skill-recipes.mjs"), "--check"], { stdio: "pipe" });
} catch (error) {
  fail(String(error.stderr ?? error.message).trim());
}

// 5. Secrets: no key-looking literal in the skill.
for (const file of files) {
  const text = readFileSync(file, "utf8");
  if (/facta_(?:test|live)_[A-Za-z0-9]{6,}\.|factask_[A-Za-z0-9]{8,}|factauk_[A-Za-z0-9]{8,}/.test(text)) fail(`${file.replace(SKILL_DIR + "/", "")}: contains something that looks like a real key.`);
}

// 6. Pack: deterministic, complete.
const dir = mkdtempSync(join(tmpdir(), "facta-skill-"));
const a = packSkill(join(dir, "a.zip"));
const b = packSkill(join(dir, "b.zip"));
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
if (sha(a.out) !== sha(b.out)) fail("the zip is not deterministic.");
if (a.files !== files.length) fail(`the zip has ${a.files} files, the skill has ${files.length}.`);

// 7. Staging variant: builds (every rewrite matches), names itself, and sets the staging base everywhere it matters.
try {
  const staging = packStagingSkill(join(dir, "staging.zip"));
  const byName = new Map(staging.entries.map((e) => [e.name, e.data.toString("utf8")]));
  const stagingSkill = byName.get(`${STAGING_SKILL_NAME}/SKILL.md`) ?? "";
  if (!/^name: facta-dte-api-staging$/m.test(stagingSkill)) fail("staging SKILL.md must be named facta-dte-api-staging.");
  for (const needle of ["listo para probar con TypeScript", "npm i @facta-dte/api@next", "eobxzotnqzgtpuqvmpkc.supabase.co/functions/v1/api-v1", 'expectedEnvironment: "00"', "references/staging.md"]) {
    if (!stagingSkill.includes(needle)) fail(`staging SKILL.md should mention «${needle}».`);
  }
  const stagingRef = byName.get(`${STAGING_SKILL_NAME}/references/staging.md`) ?? "";
  for (const heading of ["## Disponible ahora en staging", "## En la próxima versión"]) {
    if (!stagingRef.includes(heading)) fail(`staging.md is missing «${heading}».`);
  }
  const events = byName.get(`${STAGING_SKILL_NAME}/references/events.md`) ?? "";
  for (const needle of ["GET /v1/events", "POST /v1/events/ticket", "billingEvents", "billingEventStream", "listEvents", "subscribeEvents", "cursorStore", "eventId", "bearer secret", "includeDrafts", "same company", "eobxzotnqzgtpuqvmpkc.supabase.co/functions/v1/api-v1", "https://staging.factadte.com/api/openapi.yaml", "https://staging.factadte-sdk.pages.dev"]) {
    if (!events.includes(needle) && !events.toLowerCase().includes(needle.toLowerCase())) fail(`staging events.md should mention «${needle}».`);
  }
  if (/\/v1\/eventos/.test(events) || !stagingSkill.includes("references/events.md")) fail("staging SKILL.md must route to references/events.md, and events.md must use English routes.");
  if (!byName.has(`${STAGING_SKILL_NAME}/templates/event-subscription.ts`)) fail("the staging zip must contain templates/event-subscription.ts.");
  for (const [name, text] of byName) {
    if (/facta_(?:test|live)_[A-Za-z0-9]{6,}\.|factask_[A-Za-z0-9]{8,}|factauk_[A-Za-z0-9]{8,}/.test(text)) fail(`${name}: contains something that looks like a real key.`);
    if (/never configure a staging|There is no staging or internal URL/.test(text)) fail(`${name}: still forbids a staging URL.`);
  }
} catch (error) {
  fail(`staging skill: ${error.message}`);
}

// 8. Events guidance and ZIP integrity: the stable skill uses the public default endpoint, the staging
// ZIP carries its own staging-branded copies of the same paths, and neither ZIP repeats an entry.
{
  const STAGING_URL = "eobxzotnqzgtpuqvmpkc.supabase.co/functions/v1/api-v1";
  const read = (...parts) => readFileSync(join(root, ...parts), "utf8");
  const stableEvents = read("skills", SKILL_NAME, "references", "events.md");
  const stableTemplate = read("skills", SKILL_NAME, "templates", "event-subscription.ts");
  const stableSkill = read("skills", SKILL_NAME, "SKILL.md");
  for (const needle of ["GET /v1/events", "POST /v1/events/ticket", "public default endpoint", "omit `baseUrl`", "billingEvents", "billingEventStream", "status().capabilities", "Do not assume events are available", "facta_test_", 'environment `00`', "Never put a key or a ticket in a browser", "bearer secret", "eventId", "cursorStore", "includeDrafts"]) {
    if (!stableEvents.includes(needle)) fail(`stable events.md should mention «${needle}».`);
  }
  for (const [name, text] of [["events.md", stableEvents], ["event-subscription.ts", stableTemplate]]) {
    if (/\/v1\/eventos|staging|FACTA_STAGING_BASE_URL/i.test(text) || text.includes(STAGING_URL)) fail(`stable ${name} must not mention staging or the old /v1/eventos routes.`);
  }
  if (/baseUrl\s*:/.test(stableTemplate)) fail("stable event-subscription.ts must not set baseUrl (public default endpoint).");
  if (!/new Facta\(/.test(stableTemplate) || !/billingEvents/.test(stableTemplate) || !/billingEventStream/.test(stableTemplate)) fail("stable event-subscription.ts must construct Facta and check both capabilities.");
  if (!stableSkill.includes("references/events.md") || !stableSkill.includes("templates/event-subscription.ts")) fail("stable SKILL.md must route to events.md and the event template.");

  const stableZip = join(dir, "stable-names.zip");
  packSkill(stableZip);
  const stagingZip = join(dir, "staging-names.zip");
  const staged = packStagingSkill(stagingZip);
  for (const [label, zip] of [["stable", stableZip], ["staging", stagingZip]]) {
    const names = zipNames(zip);
    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
    if (dupes.length) fail(`${label} zip has duplicate entries: ${[...new Set(dupes)].join(", ")}.`);
  }
  const stagedBy = new Map(staged.entries.map((e) => [e.name, e.data.toString("utf8")]));
  const stagedEvents = stagedBy.get(`${STAGING_SKILL_NAME}/references/events.md`) ?? "";
  const stagedTemplate = stagedBy.get(`${STAGING_SKILL_NAME}/templates/event-subscription.ts`) ?? "";
  if (stagedEvents !== read("skills-staging", "references", "events.md")) fail("staging zip events.md must be the skills-staging override.");
  if (stagedTemplate !== read("skills-staging", "templates", "event-subscription.ts")) fail("staging zip event-subscription.ts must be the skills-staging override.");
  if (!stagedEvents.includes(STAGING_URL) || !/baseUrl:\s*FACTA_STAGING_BASE_URL/.test(stagedTemplate)) fail("staging events guidance must use the staging URL and FACTA_STAGING_BASE_URL.");
  if (stagedEvents === stableEvents || stagedTemplate === stableTemplate) fail("staging and stable event files must differ.");
  for (const [name, text] of stagedBy) {
    if (name.endsWith("/references/events.md") || name.endsWith("/templates/event-subscription.ts")) continue;
    if (/\/v1\/eventos/.test(text)) fail(`${name}: uses the old /v1/eventos route.`);
  }
}

// 9. Release metadata: the versions agree and publish.yml's awk finds the notes of the stable version.
{
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const deno = JSON.parse(readFileSync(join(root, "deno.json"), "utf8"));
  if (pkg.version !== deno.version) fail(`package.json (${pkg.version}) and deno.json (${deno.version}) versions differ.`);
  if (!pkg.version.includes("-")) {
    const awk = '$0 ~ "^## "v" " {f=1; next} f && /^## / {exit} f';
    const notes = execFileSync("awk", ["-v", `v=${pkg.version}`, awk, join(root, "CHANGELOG.md")], { encoding: "utf8" }).trim();
    if (notes.length < 40) fail(`CHANGELOG.md has no heading «## ${pkg.version} (…)» that publish.yml's awk can extract.`);
  }
}

if (problems.length > 0) {
  console.error(problems.map((p) => `- ${p}`).join("\n"));
  process.exit(1);
}
console.log(`skill ok: ${files.length} files, ${sdkCodes.size} error codes, deterministic zip (${a.bytes} bytes)`);
