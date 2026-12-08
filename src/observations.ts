// `observaciones` and `representacion.observaciones` (batch 5 of the observations plan).
//
// `observaciones` is signed and sent to Hacienda; `representacion.observaciones` is printed on the PDF
// only. The server refuses both together, and refuses the sheet-only one on 05/06 (whose
// `observaciones` is the note's reason). The SDK refuses the same shapes before sending, so nothing
// is reserved. Same code as the server (`validation_failed`), status 0 and `details.local: true`.

import { FactaError } from "./errors.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function filled(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

/** Check the observation fields of a DTE request (or a draft body) before it is sent. */
export function assertObservations(request: unknown): void {
  if (!isRecord(request)) return;
  const representacion = request["representacion"];
  if (!isRecord(representacion) || !filled(representacion["observaciones"])) return;
  const type = request["tipoDte"];
  if (type === "05" || type === "06") {
    throw new FactaError(
      "validation_failed",
      "representacion.observaciones no se admite en notas de crédito ni de débito (05, 06): su observación es el motivo de la nota.",
      0,
      { field: "representacion.observaciones", local: true },
    );
  }
  if (filled(request["observaciones"])) {
    throw new FactaError(
      "validation_failed",
      "Mande «observaciones» (firmada, va a Hacienda) o «representacion.observaciones» (solo en la hoja), no las dos.",
      0,
      { field: "representacion.observaciones", conflictsWith: "observaciones", local: true },
    );
  }
}
