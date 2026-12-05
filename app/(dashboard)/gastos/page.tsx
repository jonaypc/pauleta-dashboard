import { createClient } from "@/lib/supabase/server"
import { GastosTable } from "@/components/gastos/GastosTable"
import { GastosStats } from "@/components/gastos/GastosStats"
import { Button } from "@/components/ui/button"
import { Plus, Import } from "lucide-react"
import Link from "next/link"
import { DriveImportButton } from "@/components/gastos/DriveImportButton"

export const metadata = {
    title: "Gastos y Compras",
    description: "Control de facturas de proveedores",
}

export default async function GastosPage() {
    const supabase = await createClient()

    const { data: gastos } = await supabase
        .from("gastos")
        .select(`
            id,
            numero,
            fecha,
            importe,
            estado,
            categoria,
            archivo_url,
            monto_pagado,
            proveedor:proveedores(nombre)
        `)
        .order("fecha", { ascending: false })

    // Original supplier attachments are visible only to Pauleta admins.
    const { data: { user } } = await supabase.auth.getUser()
    const { data: profile } = user
        ? await supabase.from("usuarios").select("rol").eq("id", user.id).maybeSingle()
        : { data: null }
    const { data: emailLogs } = profile?.rol === "admin"
        ? await supabase.from("webhook_logs")
            .select("id, metadata")
            .eq("source", "email-inbound")
            .in("status", ["needs_review", "error"])
            .order("created_at", { ascending: false })
            .limit(12)
        : { data: null }

    const emailReviews = (emailLogs || []).flatMap(log => {
        const metadata = log.metadata
        if (!Array.isArray(metadata?.results)) return []
        const id = typeof metadata.message_id === "string" ? metadata.message_id.replace(/^<|>$/g, "") : ""
        return metadata.results.flatMap((item: {
            file?: unknown; status?: string; reasons?: string[]
        }, index: number) => {
            if (item.status !== "needs_review" && item.status !== "error_process") return []
            if (item.reasons?.includes("documento_de_prueba") || typeof item.file !== "string") return []
            const q = /^[^\s<>@]+@[^\s<>@]+$/.test(id)
                ? `rfc822msgid:${id}` : `filename:"${item.file.replace(/["\r\n]/g, "")}"`
            return [{
                key: `${log.id}-${index}`,
                file: item.file,
                url: `https://mail.google.com/mail/u/?authuser=contacto%40pauletacanaria.es#search/${encodeURIComponent(`in:anywhere ${q}`)}`
            }]
        })
    }).slice(0, 8)

    const gastosList = (gastos as any) || []

    // Cálculos para estadísticas globles (Mes actual)
    const now = new Date()
    const currentMonth = now.getMonth()
    const currentYear = now.getFullYear()

    const gastosMes = gastosList.filter((g: any) => {
        const d = new Date(g.fecha)
        return d.getMonth() === currentMonth && d.getFullYear() === currentYear
    })

    const totalMes = gastosMes.reduce((acc: number, curr: any) => acc + curr.importe, 0)

    // Pendientes (Globales, no solo mes)
    const pendientes = gastosList.filter((g: any) => g.estado === 'pendiente')
    const totalPendiente = pendientes.reduce((acc: number, curr: any) => acc + curr.importe, 0)

    return (
        <div className="space-y-6">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div>
                    <h1 className="text-2xl font-bold tracking-tight">Gastos y Compras</h1>
                    <p className="text-muted-foreground">
                        Gestiona las facturas de tus proveedores y controla el flujo de caja.
                    </p>
                </div>
                <div className="flex gap-2">
                    <DriveImportButton />
                    <Button variant="outline" asChild>
                        <Link href="/gastos/importar">
                            <Import className="mr-2 h-4 w-4" />
                            Buzón / Importar
                        </Link>
                    </Button>
                    <Button asChild>
                        <Link href="/gastos/nuevo">
                            <Plus className="mr-2 h-4 w-4" />
                            Registrar Gasto
                        </Link>
                    </Button>
                </div>
            </div>

            {emailReviews.length > 0 && (
                <section aria-labelledby="email-review-title" className="space-y-2 rounded-lg border p-4">
                    <h2 id="email-review-title" className="font-semibold">Adjuntos de correo no registrados</h2>
                    <p className="text-sm text-muted-foreground">
                        Estos adjuntos no generaron un gasto. El original sigue en Gmail de Pauleta.
                    </p>
                    <ul className="space-y-1 text-sm">
                        {emailReviews.map(item => (
                            <li key={item.key}>
                                <a href={item.url} target="_blank" rel="noopener noreferrer" className="break-all underline">
                                    {item.file}
                                </a>
                            </li>
                        ))}
                    </ul>
                </section>
            )}

            {/* Estadísticas */}
            <GastosStats
                totalMes={totalMes}
                totalPendiente={totalPendiente}
                countPendientes={pendientes.length}
                countTotal={gastosMes.length}
            />

            <GastosTable gastos={gastosList} />
        </div>
    )
}
