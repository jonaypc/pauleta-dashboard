
import { NextRequest, NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/server"
import { analyzeTextWithGPT, analyzeImageWithGPT, type ParsedInvoiceData } from "@/lib/ai/invoice-parser"
import { attachmentIdentity, invoiceReviewReasons, isTestDocument } from "@/lib/expenses/email-intake"

// Configurar tiempo máximo - proceso largo
export const maxDuration = 60

export async function POST(request: NextRequest) {
    try {
        const apiKey = request.headers.get("x-api-key") || request.nextUrl.searchParams.get("api_key")
        if (!process.env.EMAIL_INBOUND_API_KEY || apiKey !== process.env.EMAIL_INBOUND_API_KEY) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
        }

        let formData: FormData
        try {
            formData = await request.formData()
        } catch {
            return NextResponse.json({ error: "No Form Data" }, { status: 400 })
        }

        const supabase = await createAdminClient()
        const subject = String(formData.get("headers[subject]") || formData.get("subject") || "Sin asunto").slice(0, 250)
        const messageId = String(formData.get("headers[message_id]") || formData.get("headers[message-id]") || "").slice(0, 300)
        const { data: logEntry, error: logError } = await supabase.from('webhook_logs').insert({
            source: 'email-inbound',
            status: 'received',
            metadata: { subject, message_id: messageId || null }
        }).select("id").single()

        if (logError || !logEntry) throw new Error("No se pudo registrar la recepción del correo")
        const logId = logEntry.id

        // Buscar adjuntos
        // CloudMailin envía 'attachments[]' o 'attachment1', varia según config.
        // Vamos a iterar sobre todas las entries buscando Files
        const files: File[] = []
        const entries = Array.from(formData.entries())
        const debugEntries: any[] = []

        for (const [key, value] of entries) {
            const entryType = typeof value
            const constructor = value?.constructor?.name
            // @ts-ignore
            const mime = value?.type
            // @ts-ignore
            const size = value?.size

            debugEntries.push({ key, type: entryType, constructor, mime, size })

            // @ts-ignore
            if ((value as any) instanceof File || (value as any) instanceof Blob) {
                const file = value as File
                // Relaxed Check:
                // 1. Explicit MIME types for PDF/Image
                // 2. Generic MIME (octet-stream) but correct extension in name
                // 3. Key explicitly mentions 'attachment' and has size > 100 bytes

                const isPdfMime = mime === "application/pdf" || mime === "application/x-pdf"
                const isImageMime = mime?.startsWith("image/")
                const hasPdfExt = file.name?.toLowerCase().endsWith(".pdf")
                const hasImageExt = file.name?.match(/\.(jpg|jpeg|png|heic)$/i)
                const isAttachmentKey = key.includes("attachment")
                const hasContent = size > 100

                if (isPdfMime || isImageMime || (hasPdfExt && hasContent) || (hasImageExt && hasContent) || (isAttachmentKey && hasContent)) {
                    // Force type if missing but extension is known
                    if (!file.type && hasPdfExt) {
                        Object.defineProperty(file, 'type', { value: 'application/pdf' });
                    }
                    console.log(`[Webhook] Accepted file: ${key} (${mime}) size=${size}`)
                    files.push(file)
                }
            }
        }

        if (files.length === 0) {
            if (logId) await supabase.from('webhook_logs').update({
                status: 'no_attachments',
                error: 'No PDF/Image found',
                metadata: {
                    subject, message_id: messageId || null,
                    debug_entries: debugEntries // Guardamos info de qué llegó para depurar
                }
            }).eq('id', logId)
            return NextResponse.json({ message: "No attachments found to process" }, { status: 200 })
        }

        // const supabase = await createAdminClient() // Already created above
        const results = []

        // 3. Procesar cada archivo
        for (const file of files) {
            try {
                // Keep unrecognized PDFs in the original Gmail message for manual review.
                // Do not upload them to the expenses bucket or create placeholder expense rows.
                if (isTestDocument(file.name)) {
                    results.push({ file: file.name, status: "needs_review", reasons: ["documento_de_prueba"] })
                    continue
                }
                const buffer = Buffer.from(await file.arrayBuffer())
                const { hash, expenseId } = attachmentIdentity(buffer)
                const { data: existing, error: lookupError } = await supabase.from("gastos")
                    .select("id").eq("id", expenseId).maybeSingle()
                if (lookupError) throw lookupError
                if (existing) {
                    results.push({ file: file.name, status: "duplicate", expense_id: expenseId })
                    continue
                }

                let parsedData: ParsedInvoiceData | null = null
                let extractedText = ""
                const isPdf = file.type === "application/pdf" || file.type === "application/x-pdf"
                    || file.name.toLowerCase().endsWith(".pdf")
                const isImage = !isPdf && file.type.startsWith("image/")
                try {
                    if (isImage) {
                        const base64 = buffer.toString('base64')
                        parsedData = await analyzeImageWithGPT(base64, file.type)
                    } else if (isPdf) {
                        // Polyfill simple para DOMMatrix (necesario para pdfjs-dist en entorno Node)
                        if (!global.DOMMatrix) {
                            // @ts-ignore
                            global.DOMMatrix = class DOMMatrix {
                                constructor() {
                                    // @ts-ignore
                                    this.a = 1; this.b = 0; this.c = 0; this.d = 1; this.e = 0; this.f = 0;
                                }
                                translate() { return this; }
                                scale() { return this; }
                            }
                        }

                        // Direct usage of pdfjs-dist (Legacy build for Node)
                        // @ts-ignore
                        const pdfjsLib = require("pdfjs-dist/legacy/build/pdf.js");

                        // Force bundling of worker
                        // @ts-ignore
                        try { require("pdfjs-dist/legacy/build/pdf.worker.js"); } catch (e) { }

                        const uint8Array = new Uint8Array(buffer);
                        const loadingTask = pdfjsLib.getDocument({
                            data: uint8Array,
                            // Contexto Node: fonts deshabilitadas y factoria dummy
                            disableFontFace: true,
                            verbosity: 0,
                            // @ts-ignore
                            StandardFontDataFactory: class StandardFontDataFactory {
                                fetch() { return null; }
                            }
                        });

                        const pdfDocument = await loadingTask.promise
                        let text = ""

                        // Extract text from first 5 pages max to save time
                        const maxPages = Math.min(pdfDocument.numPages, 5)
                        for (let i = 1; i <= maxPages; i++) {
                            const page = await pdfDocument.getPage(i)
                            const content = await page.getTextContent()
                            const strings = content.items.map((item: any) => item.str)
                            text += strings.join(" ") + "\n"
                        }

                        extractedText = text.trim()
                        if (extractedText.length > 50 && !isTestDocument(file.name, extractedText)) {
                            parsedData = await analyzeTextWithGPT(extractedText)
                        }
                    }
                } catch {
                    results.push({ file: file.name, status: "needs_review", reasons: ["no_se_pudo_leer"] })
                    continue
                }

                const reasons = isTestDocument(file.name, extractedText)
                    ? ["documento_de_prueba"] : invoiceReviewReasons(parsedData)
                if (reasons.length || !parsedData) {
                    results.push({ file: file.name, status: "needs_review", reasons })
                    continue
                }

                const extension = isPdf ? "pdf" : (file.type === "image/png" ? "png" : file.type === "image/jpeg" ? "jpg" : "img")
                const filePath = `facturas_gastos/email_${hash}.${extension}`
                const bucket = supabase.storage.from("gastos")
                const { error: uploadError } = await bucket.upload(filePath, file, {
                    contentType: isPdf ? "application/pdf" : file.type,
                    upsert: true
                })
                if (uploadError) throw new Error("No se pudo conservar el adjunto de la factura")
                const publicUrl = bucket.getPublicUrl(filePath).data.publicUrl

                // C. Insertar en BD
                // Gestionar proveedor (intentar buscar)
                let proveedor_id = null
                if (typeof parsedData.nombre_proveedor === "string" && parsedData.nombre_proveedor.trim()) {
                    const { data: prov } = await supabase.from("proveedores")
                        .select("id")
                        .ilike("nombre", parsedData.nombre_proveedor.trim())
                        .maybeSingle()
                    if (prov) proveedor_id = prov.id
                }

                const { data: inserted, error: insertError } = await supabase.from("gastos").upsert({
                    id: expenseId,
                    fecha: parsedData.fecha!.trim(),
                    importe: parsedData.importe,
                    numero: parsedData.numero!.trim(),
                    proveedor_id,
                    estado: 'pendiente',
                    notas: `Importado desde Email.\nConcepto: ${parsedData.concepto || subject}`,
                    archivo_url: publicUrl,
                    base_imponible: parsedData.base_imponible,
                    impuestos: parsedData.iva
                }, { onConflict: "id", ignoreDuplicates: true }).select("id")

                if (insertError) throw new Error("No se pudo registrar el gasto")
                results.push({
                    file: file.name,
                    status: inserted?.length ? "success" : "duplicate",
                    expense_id: expenseId
                })

            } catch (err: any) {
                const message = err instanceof Error ? err.message : "No se pudo procesar el archivo"
                results.push({ file: file.name, status: "error_process", error: message })
            }
        }

        const hasError = results.some(result => result.status === "error_process")
        const needsReview = results.some(result => result.status === "needs_review")
        const status = hasError ? "error" : needsReview ? "needs_review" : "success"
        const { error: resultLogError } = await supabase.from('webhook_logs').update({
            status,
            metadata: { subject, message_id: messageId || null, results }
        }).eq('id', logId)
        if (resultLogError) throw new Error("No se pudo registrar el resultado del correo")

        return NextResponse.json({ success: !hasError, needs_review: needsReview, results }, { status: hasError ? 500 : 200 })

    } catch (error: any) {
        console.error("Webhook Error:", error)
        // Try to log error to DB if possible
        try {
            const supabase = await createAdminClient()
            // We might not have logId here easily if it failed before, but let's try to insert a new error log
            await supabase.from('webhook_logs').insert({
                source: 'email-inbound',
                status: 'error',
                error: error.message,
                metadata: { stage: 'catch-all' }
            })
        } catch (e) { }

        return NextResponse.json({ error: error.message }, { status: 500 })
    }
}
