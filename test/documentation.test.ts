import { assert } from "jsr:@std/assert@1";

const reference = await Deno.readTextFile("guides/reference.md");
const clientSource = await Deno.readTextFile("src/client.ts");

Deno.test("method reference covers every public Facta client method", () => {
  const publicMethods = [
    "status",
    "diagnose",
    "syncDestinations",
    "listCustomers",
    "getCustomer",
    "searchCustomers",
    "listProducts",
    "getProduct",
    "searchProducts",
    "createCustomer",
    "updateCustomer",
    "deactivateCustomer",
    "createProduct",
    "updateProduct",
    "deactivateProduct",
    "issue",
    "issueAndArchive",
    "recoverOperation",
    "listPendingOperations",
    "replicateArchive",
    "diagnoseDestinations",
    "prepare",
    "sign",
    "getDocumentStatus",
    "listDocuments",
    "invalidate",
    "registerReturn",
    "invalidateAndArchive",
    "recoverInvalidation",
    "listPendingInvalidations",
    "downloadDocument",
    "print",
    "listHolding",
    "listPendingDocuments",
    "retryDocument",
    "recoverServerPending",
    "getContract",
    "getStorageStatus",
    "getDocumentCopies",
    "retryDocumentStorage",
    "listUnconfirmedDocuments",
    "confirmDocumentStorage",
    "storeAndConfirmUnconfirmed",
    "deliverEmail",
    "deliverWhatsApp",
    "getDelivery",
    "waitForDelivery",
    "listCatalogChanges",
    "createWebhook",
    "listWebhooks",
    "getWebhook",
    "updateWebhook",
    "deleteWebhook",
    "rotateWebhookSecret",
    "testWebhook",
    "createDraft",
    "listDrafts",
    "getDraft",
    "getDraftByKey",
    "updateDraft",
    "cancelDraft",
    "issueDraft",
    "listTemplates",
    "getDocuments",
    "listDraftsChangedSince",
    "draftChanges",
    "confirmStorage",
    "listEvents",
    "enrichEvents",
    "processEvents",
    "handleWebhook",
    "getDrafts",
    "subscribeEvents",
  ];

  for (const method of publicMethods) {
    assert(
      new RegExp(`\\b${method}\\s*\\(`).test(clientSource),
      `Expected ${method} to remain a public client method`,
    );
    assert(
      reference.includes("| `" + method + "("),
      `Expected the method reference to document ${method}`,
    );
  }
  assert(publicMethods.length === 73, "Update the method coverage list with the public API");
});

Deno.test("package Markdown links resolve to files or in-page anchors", async () => {
  const markdownFiles = ["README.md"];
  for await (const entry of Deno.readDir("guides")) {
    if (entry.isFile && entry.name.endsWith(".md")) {
      markdownFiles.push(`guides/${entry.name}`);
    }
  }

  for (const markdownPath of markdownFiles) {
    const content = await Deno.readTextFile(markdownPath);
    const links = content.matchAll(/\[[^\]]*\]\(([^)]+)\)/g);
    for (const [, target] of links) {
      if (/^(?:https?:|mailto:|#|\/)/.test(target)) continue;
      const path = target.split("#", 1)[0].split("?", 1)[0];
      if (!path) continue;
      const resolved = new URL(path, new URL(`file://${Deno.cwd()}/${markdownPath}`));
      let info;
      try {
        info = await Deno.stat(resolved);
      } catch {
        throw new Error(`${markdownPath} links to missing file: ${target}`);
      }
      assert(info.isFile, `${markdownPath} link target is not a file: ${target}`);
    }
  }
});

Deno.test("runtime and catalog guides have equivalent Spanish and English structure", async () => {
  for (const stem of [
    "catalog",
    "catalog-write",
    "webhooks",
    "storage-adapters",
    "node",
    "deno",
    "emergency",
    "archivo-dte",
    "region",
    "timings",
    "delivery",
    "idempotency",
    "prepare-sign",
    "return-event",
    "temporary-copy",
    "payments-export-renta",
    "reference-clock",
    "diagnose",
    "errors",
    "browser",
    "events",
  ]) {
    const english = await Deno.readTextFile(`guides/${stem}.md`);
    const spanish = await Deno.readTextFile(`guides/${stem}.es.md`);
    const count = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].length;
    assert(
      count(english, /^## /gm) === count(spanish, /^## /gm),
      `${stem} guides should cover the same number of sections`,
    );
    assert(
      count(english, /^```/gm) === count(spanish, /^```/gm),
      `${stem} guides should retain equivalent code examples`,
    );
    assert(spanish.includes(`(${stem}.md)`), `${stem}.es.md should link to English`);
    assert(english.includes(`(${stem}.es.md)`), `${stem}.md should link to Spanish`);
  }
});

Deno.test("document listing describes recipient privacy and rejected lookup limits", () => {
  const row = reference.split("\n").find((line) => line.startsWith("| `listDocuments("));
  assert(row?.includes("private-mode encryption at rest does not hide these fields"));
  assert(row?.includes("Rejected reservations are queried by generation code"));
});

Deno.test("every guide in guides/ is linked from README.md", async () => {
  const readme = await Deno.readTextFile("README.md");
  const linked = new Set(
    [...readme.matchAll(/\[[^\]]*\]\(([^)#?]+)[^)]*\)/g)].map(([, target]) => target.replace(/^\.\//, "")),
  );
  for await (const entry of Deno.readDir("guides")) {
    if (!entry.isFile || !entry.name.endsWith(".md")) continue;
    assert(linked.has(`guides/${entry.name}`), `README.md should link guides/${entry.name}`);
  }
});

Deno.test("the error catalogue documents every FactaErrorCode in both languages", async () => {
  const errorsSource = await Deno.readTextFile("src/errors.ts");
  const union = errorsSource.slice(
    errorsSource.indexOf("export type FactaErrorCode"),
    errorsSource.indexOf("export interface SpentCorrelative"),
  );
  const codes = [...union.matchAll(/\|\s*"([a-z_]+)"/g)].map(([, code]) => code);
  assert(codes.length > 40, "Expected to read the FactaErrorCode union");
  for (const path of ["guides/errors.md", "guides/errors.es.md"]) {
    const guide = await Deno.readTextFile(path);
    for (const code of codes) {
      assert(guide.includes("`" + code + "`"), `${path} should document ${code}`);
    }
  }
});
