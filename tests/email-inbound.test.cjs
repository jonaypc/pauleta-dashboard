const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { stripTypeScriptTypes } = require("node:module")
const test = require("node:test")
const vm = require("node:vm")

const read = (file) => readFileSync(new URL(file, `file://${__dirname}/`), "utf8")
const js = (file) => {
    const source = read(file)
    if (stripTypeScriptTypes) return stripTypeScriptTypes(source)
    const ts = require("typescript")
    return ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
    }).outputText
}
const helpers = vm.runInThisContext(`(createHash) => {
${js("../lib/expenses/email-intake.ts").replace(/^import .*$/m, "").replaceAll("export function ", "function ")}
return { attachmentIdentity, invoiceReviewReasons, isTestDocument }
}`)(require("node:crypto").createHash)
const compiled = js("../app/api/webhooks/email-inbound/route.ts")
    .replace(/^import .*$/gm, "")
    .replaceAll("export const ", "const ")
    .replaceAll("export async function ", "async function ")
const makeRoute = vm.runInThisContext(`(dependencies) => {
const { createAdminClient, NextResponse, analyzeImageWithGPT, analyzeTextWithGPT,
    attachRequire, process, attachmentIdentity, invoiceReviewReasons, isTestDocument } = dependencies
const require = attachRequire
${compiled}
return POST
}`)

const valid = { fecha: "2026-12-05", numero: "F-123", importe: 23.45, nombre_proveedor: "Proveedor de muestra", base_imponible: 23.45, iva: 0 }

function fixture({ parsed = valid, key = "test-key", extractedText = "Texto de factura con más de cincuenta caracteres para el test.", invalidPdf = false } = {}) {
    const expenses = new Map(), storage = new Map(), logs = []
    const supabase = {
        storage: { from: () => ({
            upload: async (path, file) => { storage.set(path, Buffer.from(await file.arrayBuffer())); return { error: null } },
            getPublicUrl: (path) => ({ data: { publicUrl: `https://test.invalid/${path}` } })
        }) },
        from: (table) => ({
            insert: (entry) => ({ select: () => ({ single: async () => { logs.push(entry); return { data: { id: logs.length } } } }) }),
            update: (entry) => ({ eq: async (_, id) => { Object.assign(logs[id - 1], entry); return { error: null } } }),
            select: () => ({
                eq: (_, id) => ({ maybeSingle: async () => ({ data: expenses.get(id) ?? null }) }),
                ilike: () => ({ maybeSingle: async () => ({ data: { id: "supplier" } }) })
            }),
            upsert: (entry, options) => ({ select: async () => {
                assert.equal(table, "gastos")
                assert.deepEqual(options, { onConflict: "id", ignoreDuplicates: true })
                if (expenses.has(entry.id)) return { data: [], error: null }
                expenses.set(entry.id, entry)
                return { data: [{ id: entry.id }], error: null }
            } })
        })
    }
    const parser = async () => parsed
    const post = makeRoute({
        ...helpers, createAdminClient: async () => supabase,
        NextResponse: { json: (body, { status }) => ({ status, body }) },
        process: { env: { EMAIL_INBOUND_API_KEY: key } },
        analyzeImageWithGPT: parser, analyzeTextWithGPT: parser,
        attachRequire: () => ({ getDocument: () => ({ promise: invalidPdf
            ? Promise.reject(new Error("PDF ilegible"))
            : Promise.resolve({ numPages: 1, getPage: async () => ({
                getTextContent: async () => ({ items: [{ str: extractedText }] })
            }) }) }) })
    })
    async function send({ files = [["adjunto.pdf", "PDF de ejemplo"]], apiKey = "test-key" } = {}) {
        const formData = new FormData()
        formData.set("headers[subject]", "Recepción factura")
        formData.set("headers[message-id]", "<message@example.invalid>")
        for (const [file, bytes] of files) formData.append("attachments[]", new Blob([bytes], { type: "application/pdf" }), file)
        return post({ headers: new Headers(apiKey ? { "x-api-key": apiKey } : {}), nextUrl: new URL("https://test.invalid"), formData: async () => formData })
    }
    return { expenses, storage, logs, send }
}

test("un adjunto NO CONTABILIZAR conserva el correo intacto y no crea ni publica un gasto", async () => {
    const f = fixture()
    const res = await f.send({ files: [["PAULETA_PRUEBA_NO_CONTABILIZAR.pdf", "prueba"]] })
    assert.deepEqual(res.body.results[0].reasons, ["documento_de_prueba"])
    assert.equal(res.status, 200)
    assert.equal(f.logs[0].status, "needs_review")
    assert.equal(f.logs[0].metadata.subject, "Recepción factura")
    assert.equal(f.expenses.size, 0)
    assert.equal(f.storage.size, 0)
})

test("un PDF sin datos, ilegible o con texto explícito de prueba queda para revisar", async () => {
    for (const options of [{ parsed: { importe: 0, nombre_proveedor: "Desconocido" } },
        { invalidPdf: true }, { extractedText: "PRUEBA, NO CONTABILIZAR. Este texto no justifica un gasto." }]) {
        const f = fixture(options)
        const res = await f.send()
        assert.equal(res.body.results[0].status, "needs_review")
        assert.equal(f.expenses.size, 0)
        assert.equal(f.storage.size, 0)
    }
})

test("una factura válida crea un gasto con su PDF; el mismo adjunto reenviado no duplica", async () => {
    const f = fixture()
    const [a, b] = await Promise.all([f.send(), f.send({ files: [["renombrado.pdf", "PDF de ejemplo"]] })])
    assert.deepEqual([a.body.results[0].status, b.body.results[0].status].sort(), ["duplicate", "success"])
    assert.equal((await f.send()).body.results[0].status, "duplicate")
    assert.equal(f.expenses.size, 1)
    assert.equal(f.storage.size, 1)
    const expense = [...f.expenses.values()][0]
    assert.equal(expense.importe, 23.45)
    assert.equal(expense.numero, "F-123")
    assert.equal(expense.proveedor_id, "supplier")
    assert.equal(expense.estado, "pendiente")
    assert.match(expense.archivo_url, /\.pdf$/)
})

test("un lote mixto no pierde la factura válida y distingue el PDF para revisar", async () => {
    const f = fixture()
    const r = await f.send({ files: [["valida.pdf", "one"], ["NO_CONTABILIZAR.pdf", "two"]] })
    assert.deepEqual(r.body.results.map(({ status }) => status), ["success", "needs_review"])
    assert.equal(f.expenses.size, 1)
    assert.equal(f.logs[0].status, "needs_review")
})

test("una rectificativa con importe negativo se admite; fechas imposibles e importes no válidos no", () => {
    assert.deepEqual(helpers.invoiceReviewReasons({ ...valid, importe: -8.30 }), [])
    assert.deepEqual(helpers.invoiceReviewReasons({ ...valid, fecha: "2026-02-31" }), ["fecha_no_identificada"])
    assert.deepEqual(helpers.invoiceReviewReasons({ ...valid, importe: 0 }), ["importe_no_identificado_o_cero"])
    assert.deepEqual(helpers.invoiceReviewReasons({ ...valid, importe: Infinity }), ["importe_no_identificado_o_cero"])
})

test("si no hay credencial válida no se configura ni se crea ningún registro", async () => {
    const f = fixture({ key: "" })
    assert.equal((await f.send({ apiKey: "" })).status, 401)
    assert.equal(f.logs.length, 0)
})
