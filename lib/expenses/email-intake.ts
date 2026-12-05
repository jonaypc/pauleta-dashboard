import { createHash } from "node:crypto"

type InvoiceFields = {
    fecha?: unknown
    numero?: unknown
    importe?: unknown
    nombre_proveedor?: unknown
    cif_proveedor?: unknown
}

function hasText(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0
}

export function isTestDocument(filename: string, text = "") {
    return /(?:^|[^\p{L}])no[\s_-]+contabilizar(?:$|[^\p{L}])/iu.test(filename)
        || /^\s*prueba\s*[,;:\-–—]?\s*no\s+contabilizar\b/i.test(text)
}

export function invoiceReviewReasons(invoice: InvoiceFields | null) {
    if (!invoice) return ["sin_datos"]
    const reasons: string[] = []
    const date = hasText(invoice.fecha) ? invoice.fecha.trim() : ""
    const isoDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date + "T00:00:00Z") : null
    if (!isoDate || !Number.isFinite(isoDate.getTime()) || isoDate.toISOString().slice(0, 10) !== date) {
        reasons.push("fecha_no_identificada")
    }
    if (!hasText(invoice.numero) || /^(?:s\/n|sin n[uú]mero|desconocido|null|n\/?a|[-–—]+)$/i.test(invoice.numero.trim())) {
        reasons.push("numero_no_identificado")
    }
    const supplierName = hasText(invoice.nombre_proveedor) && !/^(?:desconocid[oa]|sin proveedor|null|n\/?a)(?:\b|$)/i.test(invoice.nombre_proveedor.trim())
    const supplierTaxId = hasText(invoice.cif_proveedor) && /^[A-Z0-9]{6,20}$/i.test(invoice.cif_proveedor.replace(/[\s.-]/g, "")) && !/^0+$/.test(invoice.cif_proveedor.replace(/[\s.-]/g, ""))
    if (!supplierName && !supplierTaxId) reasons.push("proveedor_no_identificado")
    // Abonos can have a negative total. Zero and numbers outside DECIMAL(10,2) go to review.
    if (typeof invoice.importe !== "number" || !Number.isFinite(invoice.importe)
        || Math.abs(invoice.importe) < 0.01 || Math.abs(invoice.importe) > 99999999.99) {
        reasons.push("importe_no_identificado_o_cero")
    }
    return reasons
}

export function attachmentIdentity(bytes: Uint8Array) {
    const hash = createHash("sha256").update(bytes).digest("hex")
    // A namespaced UUIDv8 lets the existing expense primary key handle concurrent deliveries.
    const hex = createHash("sha256").update("pauleta/email-expense/v1\0").update(bytes).digest("hex")
    const variant = ((parseInt(hex[16], 16) & 3) | 8).toString(16)
    const expenseId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
    return { hash, expenseId }
}
