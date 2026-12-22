import { createClient } from "@/lib/supabase/server"

export const dynamic = "force-dynamic"

const headers = {
    "Cache-Control": "private, no-store, max-age=0",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
}

function unavailable(status: number) {
    return new Response(status === 401 ? "Inicia sesión en Pauleta para ver el documento." :
        "No se pudo abrir el documento. Vuelve a intentarlo desde Gastos.", { status, headers })
}

// Las referencias antiguas siguen en la BD. Nunca se acepta una ruta del navegador.
function expensePath(value: unknown): string | null {
    if (typeof value !== "string") return null
    const base = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!)
    const prefix = base.origin + "/storage/v1/object/public/gastos/"
    if (!value.startsWith(prefix)) return null
    const raw = value.slice(prefix.length).split(/[?#]/)[0]
    try {
        const path = decodeURIComponent(raw)
        if (!path.startsWith("facturas_gastos/") || /[\\%?#\x00-\x1f\x7f]/.test(path)) return null
        if (path.split("/").some(part => !part || part === "." || part === "..")) return null
        return path
    } catch {
        return null
    }
}

export async function GET(request: Request) {
    const id = new URL(request.url).searchParams.get("id")
    if (!id || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return unavailable(404)
    try {
        const client = await createClient()
        const { data: { user }, error: authError } = await client.auth.getUser()
        if (authError || !user || user.is_anonymous) return unavailable(401)

        // La misma sesión y las políticas de acceso rigen tanto la fila como el fichero.
        const { data, error } = await client.from("gastos").select("archivo_url").eq("id", id).maybeSingle()
        if (error || !data) return unavailable(404)
        const path = expensePath(data.archivo_url)
        if (!path) return unavailable(404)
        const signed = await client.storage.from("gastos").createSignedUrl(path, 300)
        if (signed.error || !signed.data?.signedUrl) return unavailable(503)
        const destination = new URL(signed.data.signedUrl)
        if (destination.origin !== new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).origin ||
            !destination.pathname.startsWith("/storage/v1/object/sign/gastos/facturas_gastos/") ||
            !destination.searchParams.get("token")) return unavailable(503)
        return new Response(null, { status: 307, headers: { ...headers, Location: destination.href } })
    } catch {
        return unavailable(503)
    }
}
