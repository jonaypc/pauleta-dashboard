// Mantener la extensión para que las vistas de importación distingan PDF e imagen.
export function expenseDocumentUrl(expense: { id?: string | null, archivo_url?: string | null }) {
    if (!expense.id || !expense.archivo_url) return undefined
    const extension = expense.archivo_url.split(/[?#]/)[0].match(/\.(pdf|jpg|jpeg|png|gif|webp)$/i)?.[1] || "pdf"
    return "/api/gastos/archivo?id=" + encodeURIComponent(expense.id) + "&tipo=." + extension.toLowerCase()
}
