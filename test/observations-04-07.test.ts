// Typed 04 and 07 requests, `apendice`, and the sheet-only `representacion.observaciones`.

import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1";
import { assertObservations, Facta, FactaError } from "../mod.ts";
import type { AppendixRow, DteRequest } from "../mod.ts";

const apendice: AppendixRow[] = [{ campo: "OC", etiqueta: "Orden de compra", valor: "OC-0001" }];

const remission: DteRequest = {
  tipoDte: "04",
  receptor: { nombre: "Comercial Ejemplo", tipoDocumento: "36", numDocumento: "05110606161016", bienTitulo: "04" },
  items: [{ descripcion: "Caja", cantidad: 2, precioUni: 25, tipoItem: 1 }],
  observaciones: "Prueba sintética NR · OC-0000",
  apendice,
};

const retention: DteRequest = {
  tipoDte: "07",
  receptor: { customerId: "374114b6-e957-4c7a-8911-dd6381b1e0ea" },
  items: [
    { tipoDte: "03", numeroDocumento: "1BC3E8A1-1111-4111-8111-11111111ABCD", fechaEmision: "2026-10-05", montoSujetoGrav: 1000, codigoRetencionMH: "22" },
    { montoSujetoGrav: 250.5, codigoRetencionMH: "C9", ivaRetenido: 2.5 },
  ],
  observaciones: "Retención de octubre",
  apendice,
};

Deno.test("a typed 04 and a typed 07 with observaciones and apendice compile and pass local checks", () => {
  assertObservations(remission);
  assertObservations(retention);
  // @ts-expect-error a 04 receiver must say bienTitulo
  const _noTitle: DteRequest = { tipoDte: "04", receptor: { nombre: "X" }, items: [] };
  // @ts-expect-error a 07 line has no quantity
  const _qty: DteRequest = { tipoDte: "07", receptor: {}, items: [{ montoSujetoGrav: 1, codigoRetencionMH: "22", cantidad: 1 }] };
});

Deno.test("representacion.observaciones is allowed on the sale types alone", () => {
  for (const type of ["01", "03", "04", "07", "11", "14"]) {
    assertObservations({ tipoDte: type, representacion: { observaciones: "Solo en la hoja" } });
  }
  assertObservations({ tipoDte: "01", observaciones: "firmada", representacion: { observaciones: "  " } });
  assertObservations({ tipoDte: "01", observaciones: "firmada", representacion: { datos: { mesa: "1" } } });
});

Deno.test("both observaciones and representacion.observaciones is refused locally", () => {
  const error = assertThrows(
    () => assertObservations({ ...remission, representacion: { observaciones: "hoja" } }),
    FactaError,
  );
  assertEquals(error.code, "validation_failed");
  assertEquals(error.status, 0);
  assertEquals((error.details as Record<string, unknown>)["local"], true);
});

Deno.test("representacion.observaciones is refused on 05 and 06", () => {
  for (const type of ["05", "06"]) {
    const error = assertThrows(() => assertObservations({ tipoDte: type, representacion: { observaciones: "hoja" } }), FactaError);
    assertEquals(error.code, "validation_failed");
    assertEquals((error.details as Record<string, unknown>)["field"], "representacion.observaciones");
  }
});

Deno.test("issue sends nothing when the observations conflict, and sends a valid 04 untouched", async () => {
  const bodies: unknown[] = [];
  const fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
    return Promise.resolve(new Response(JSON.stringify({ error: { code: "stop", message: "stop" } }), { status: 400, headers: { "Content-Type": "application/json" } }));
  }) as typeof globalThis.fetch;
  const facta = new Facta({ apiKey: "facta_test_a.bbbbbbbbbbbbbbbb", fetch, maxRetries: 0, clock: false, region: false });
  await assertRejects(() => facta.issue({ ...remission, representacion: { observaciones: "hoja" } } as DteRequest), FactaError, "no las dos");
  assertEquals(bodies.length, 0);
  await assertRejects(() => facta.issue({ ...remission, observaciones: undefined, representacion: { observaciones: "hoja" } } as DteRequest));
  const sent = bodies.at(-1) as Record<string, unknown>;
  assert(sent !== undefined);
  assertEquals((sent["representacion"] as Record<string, unknown>)["observaciones"], "hoja");
  assertEquals(sent["apendice"], apendice);
});
