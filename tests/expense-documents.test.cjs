const { test } = require("node:test")
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { stripTypeScriptTypes } = require("node:module")
const { resolve } = require("node:path")
const read = p => readFileSync(resolve(__dirname, "..", p), "utf8")
const src = stripTypeScriptTypes(read("app/api/gastos/archivo/route.ts"))
    .replace(/^import .*$/gm, "").replace(/^export /gm, "")
const view = stripTypeScriptTypes(read("lib/expenses/document-url.ts")).replace(/^export /gm, "")
const origin = "https://example.test"
const prefix = origin + "/storage/v1/object/public/gastos/facturas_gastos/"
const id = "11111111-2222-4333-8444-555555555555"
const destination = origin + "/storage/v1/object/sign/gastos/facturas_gastos/document.pdf?token=test"
const urlFor = new Function(view + "\nreturn expenseDocumentUrl")()
function setup(options = {}) {
    const calls = []
    const client = {
        auth: { getUser: async () => ({ data: {user: options.anon ? null : {is_anonymous:!!options.guest}}, error: options.authError }) },
        from(table) {
            calls.push([table])
            return {select: field => ({eq: (key, value) => ({maybeSingle: async () => {
                calls.push([field,key,value])
                return {data: options.hidden ? null : {archivo_url: options.url || prefix + "document.pdf"}, error: options.dbError}
            }})})}
        },
        storage: {from: bucket => ({createSignedUrl: async (path, ttl) => {
            calls.push([bucket,path,ttl])
            return {data:{signedUrl:options.redirect || destination}, error:options.failure}
        }})}
    }
    const get = new Function("createClient", "process", src + "\nreturn GET")(async () => client, {env:{NEXT_PUBLIC_SUPABASE_URL:origin}})
    return {calls, run: (value=id) => get(new Request("https://app.test/api/gastos/archivo?id=" + value))}
}
test("PDF y foto conservan el tipo, sin publicar la dirección del archivo", () => {
    assert.equal(urlFor({id,archivo_url:prefix+"a.pdf#vista"}), "/api/gastos/archivo?id="+id+"&tipo=.pdf")
    assert.equal(urlFor({id,archivo_url:prefix+"a.PNG"}), "/api/gastos/archivo?id="+id+"&tipo=.png")
    assert.equal(urlFor({id}), undefined)
})
test("Solo la sesión verificada puede leer la fila", async () => {
    for(const options of [{anon:true},{guest:true},{authError:true}]) {
        const f=setup(options)
        assert.equal((await f.run()).status,401)
        assert.equal(f.calls.length,0)
    }
    const f=setup()
    assert.equal((await f.run("invalido")).status,404)
    assert.equal(f.calls.length,0)
})
test("No se firma un documento inexistente, ajeno o de ruta incorrecta", async () => {
    for(const options of [{hidden:true},{dbError:true}, ...["https://other.test/x.pdf",prefix+"../x",prefix+"%2e%2e/x",prefix+"%252e%252e/x",prefix+"%ZZ",prefix+"",prefix.replace("gastos/","otro/")+"x"].map(url=>({url}))]) {
        const f=setup(options)
        assert.equal((await f.run()).status,404)
        assert.equal(f.calls.length,2)
    }
})
test("La ruta procede del gasto visible, se renueva al abrir y caduca en cinco minutos", async () => {
    const f=setup({url:prefix+"2026/12/Ejemplo%20A.pdf#vista"})
    for(let i=0;i<2;i++) {
        const res=await f.run(id+"&path=otra.pdf")
        assert.equal(res.status,307)
        assert.equal(res.headers.get("location"), destination)
        assert.match(res.headers.get("cache-control"), /no-store/)
        assert.deepEqual(f.calls.slice(-3),[["gastos"],["archivo_url","id",id],["gastos","facturas_gastos/2026/12/Ejemplo A.pdf",300]])
    }
})
test("Un error de firma nunca devuelve el enlace público",async()=>{
    for(const options of [{failure:true},{redirect:"https://other.test/"},{redirect:prefix+"doc.pdf"}]){
        const res=await setup(options).run()
        assert.equal(res.status,503)
        assert.equal(res.headers.get("location"),null)
    }
})
