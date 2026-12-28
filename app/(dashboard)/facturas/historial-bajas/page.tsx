import Link from "next/link"
import { createClient } from "@/lib/supabase/server"

export const dynamic = "force-dynamic"

export default async function HistorialBajas() {
    const db = await createClient()
    const { data: { user } } = await db.auth.getUser()
    const { data: perfil } = user
        ? await db.from("usuarios").select("rol").eq("id", user.id).maybeSingle()
        : { data: null }
    if (perfil?.rol !== "admin") return <p>Historial reservado a administración. <Link href="/facturas">Volver a facturas</Link></p>

    const { data: bajas, error } = await db.from("historial_bajas_factura")
        .select("factura_id,numero,fecha_baja,usuario_id,rol,factura,lineas")
        .order("fecha_baja", { ascending: false }).limit(100)
    const ids = Array.from(new Set<string>((bajas || []).map(b => b.usuario_id).filter(Boolean)))
    const { data: usuarios } = ids.length ? await db.from("usuarios").select("id,nombre").in("id", ids) : { data: [] }
    const nombres = new Map<string,string>((usuarios || []).map(u => [u.id,u.nombre] as [string,string]))
    const euros = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR" })
    return <section className="space-y-4">
        <Link className="text-sm underline" href="/facturas">Volver a facturas</Link>
        <h1 className="text-2xl font-bold">Historial de eliminaciones</h1>
        <p className="text-sm text-muted-foreground">Últimas 100 bajas desde la activación del registro. Hora de Canarias.</p>
        {error ? <p>No se pudo consultar el historial.</p> : !bajas?.length ? <p>Aún no hay eliminaciones registradas.</p> :
            bajas.map(b => <details className="rounded-lg border p-4" key={b.factura_id}>
                <summary className="cursor-pointer break-words">
                    <strong>{b.numero}</strong> · {euros.format(Number(b.factura.total))} · {new Date(b.fecha_baja).toLocaleString("es-ES", { timeZone: "Atlantic/Canary" })} · {nombres.get(b.usuario_id) || b.usuario_id || b.rol}
                </summary>
                <p className="mt-3">Fecha de factura {b.factura.fecha} · {b.factura.tipo_factura} · {b.factura.estado}</p>
                <ul className="list-disc pl-5">{b.lineas.map((l: {id:string, cantidad:number, descripcion:string, precio_unitario:number}) =>
                    <li key={l.id}>{l.cantidad} × {l.descripcion} · {euros.format(l.precio_unitario)} por unidad</li>)}</ul>
            </details>)}
    </section>
}
