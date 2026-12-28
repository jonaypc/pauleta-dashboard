'use server'

import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'

interface LineaRectificativa {
  linea_original_id: string
  cantidad: number
  precio_unitario: number
}

interface CrearRectificativaParams {
  factura_original_id: string
  motivo: string
  lineas: LineaRectificativa[]
}

export async function crearFacturaRectificativa(params: CrearRectificativaParams) {
  const { factura_original_id, motivo, lineas } = params
  const supabase = await createClient()

  try {
    // 1. Obtener factura original con sus líneas
    const { data: facturaOriginal, error: errorFactura } = await supabase
      .from('facturas')
      .select(`
        *,
        lineas:lineas_factura(*)
      `)
      .eq('id', factura_original_id)
      .single()

    if (errorFactura || !facturaOriginal) {
      return { error: 'Factura original no encontrada' }
    }

    // 2. Calcular importes de la rectificativa
    let base_imponible = 0
    let igic_total = 0

    const lineasRectificativas = lineas.map(linea => {
      const lineaOriginal = facturaOriginal.lineas.find((l: any) => l.id === linea.linea_original_id)

      if (!lineaOriginal) {
        throw new Error(`Línea original ${linea.linea_original_id} no encontrada`)
      }

      const subtotal = linea.cantidad * linea.precio_unitario
      const igic = subtotal * (lineaOriginal.igic / 100)

      base_imponible += subtotal
      igic_total += igic

      return {
        producto_id: lineaOriginal.producto_id,
        descripcion: lineaOriginal.descripcion,
        cantidad: linea.cantidad,
        precio_unitario: linea.precio_unitario,
        igic: lineaOriginal.igic,
        subtotal: subtotal + igic,
      }
    })

    const total = base_imponible + igic_total

    // La numeración se comparte con las ordinarias dentro de la misma transacción.
    const { data: nuevaFactura, error: errorCrear } = await supabase.rpc('pc_emitir_factura', {
      cabecera: {
        fecha: new Date().toISOString().split('T')[0],
        cliente_id: facturaOriginal.cliente_id,
        base_imponible: base_imponible || 0,
        igic: igic_total || 0,
        total: total || 0,
        estado: 'emitida',
        tipo_factura: 'rectificativa',
        factura_rectificada_id: factura_original_id,
        motivo_rectificacion: motivo,
        fecha_factura_rectificada: facturaOriginal.fecha,
        notas: `Factura rectificativa de ${facturaOriginal.numero}. Motivo: ${motivo}`,
      },
      lineas: lineasRectificativas,
    })
    if (errorCrear || !nuevaFactura) {
      return { error: 'Error al crear la factura rectificativa: ' + (errorCrear?.message || 'Desconocido') }
    }

    revalidatePath('/facturas')
    revalidatePath(`/facturas/${factura_original_id}`)
    revalidatePath(`/facturas/${nuevaFactura.id}`)

    return {
      success: true,
      id: nuevaFactura.id,
      numero: nuevaFactura.numero
    }

  } catch (error: any) {
    console.error('Error en crearFacturaRectificativa:', error)
    return { error: error.message || 'Error desconocido al crear factura rectificativa' }
  }
}

export async function eliminarFactura(id: string) {
  const supabase = await createClient()

  try {
    // Verificar que la factura no tenga cobros
    const { data: cobros } = await supabase
      .from('cobros')
      .select('id')
      .eq('factura_id', id)
      .limit(1)

    if (cobros && cobros.length > 0) {
      return { error: 'No se puede eliminar una factura con cobros registrados' }
    }

    // Verificar que no sea una factura original con rectificativas
    const { data: rectificativas } = await supabase
      .from('facturas')
      .select('id')
      .eq('factura_rectificada_id', id)
      .limit(1)

    if (rectificativas && rectificativas.length > 0) {
      return { error: 'No se puede eliminar una factura que tiene facturas rectificativas asociadas' }
    }

    // El trigger guarda la cabecera y las líneas antes del borrado en cascada.
    const { error: errorFactura } = await supabase
      .from('facturas')
      .delete()
      .eq('id', id)
      .select('id')
      .single()

    if (errorFactura) {
      return { error: 'Error al eliminar factura: ' + errorFactura.message }
    }

    revalidatePath('/facturas')
    return { success: true }

  } catch (error: any) {
    console.error('Error en eliminarFactura:', error)
    return { error: error.message || 'Error desconocido' }
  }
}
