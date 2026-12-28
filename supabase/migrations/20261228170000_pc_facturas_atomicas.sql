-- Pauleta: el contador se confirma solo si se inserta la factura.
set local lock_timeout = '3s';
create table public.historial_bajas_factura (
 factura_id uuid primary key, numero text not null unique,
 fecha_baja timestamptz not null default clock_timestamp(),
 usuario_id uuid, rol text, factura jsonb not null, lineas jsonb not null
);
alter table public.historial_bajas_factura enable row level security;
revoke all on public.historial_bajas_factura from public, anon, authenticated;
grant select on public.historial_bajas_factura to authenticated;
create policy consultar_bajas_admin on public.historial_bajas_factura for select to authenticated
 using (exists(select 1 from public.usuarios u where u.id=auth.uid() and u.rol='admin'));

create function public.pc_registrar_baja() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if exists(select from public.cobros where factura_id=old.id) or
    exists(select from public.facturas where factura_rectificada_id=old.id) then
   raise exception 'La factura tiene cobros o rectificativas asociadas';
 end if;
 insert into public.historial_bajas_factura(factura_id,numero,usuario_id,rol,factura,lineas)
 values(old.id,old.numero,auth.uid(),coalesce(auth.role(),nullif(current_setting('role',true),'none'),session_user),
 to_jsonb(old),coalesce((select jsonb_agg(to_jsonb(l)) from public.lineas_factura l where l.factura_id=old.id),'[]'::jsonb));
 return old;
end $$;
revoke all on function public.pc_registrar_baja() from public,anon,authenticated;
create trigger pc_baja before delete on public.facturas for each row execute function public.pc_registrar_baja();

-- Compatibilidad con formularios anteriores: consultar no reserva numeración.
create or replace function public.generar_numero_factura() returns text
language sql stable security invoker set search_path='' as $$
 select serie_factura || (ultimo_num_factura+1)::text from public.empresa limit 1
$$;

create function public.pc_asignar_numero() returns trigger
language plpgsql security definer set search_path='' as $$
declare serie text; ultimo integer; sufijo text;
begin
 if tg_op='UPDATE' and new.numero is not distinct from old.numero then return new; end if;
 select serie_factura,ultimo_num_factura into strict serie,ultimo from public.empresa for update;
 if nullif(serie,'') is null or ultimo is null then raise exception 'Revise la serie de facturación'; end if;
 if tg_op='UPDATE' and left(old.numero,length(serie))=serie and substr(old.numero,length(serie)+1) ~ '^[0-9]+$' then
   raise exception 'No se puede renumerar una factura de la serie activa';
 end if;
 new.numero:=nullif(btrim(new.numero),'');
 if new.numero is null then
   if tg_op='UPDATE' then raise exception 'Falta el número'; end if;
   new.numero:=serie||(ultimo+1)::text;
 end if;
 if exists(select from public.historial_bajas_factura where numero=new.numero) then
   raise exception 'El número % corresponde a una factura eliminada',new.numero;
 end if;
 sufijo:=substr(new.numero,length(serie)+1);
 if upper(left(new.numero,length(serie)))=upper(serie) and sufijo ~ '^[0-9]+$' then
   if new.numero<>serie||(ultimo+1)::text or tg_op='UPDATE' then
     raise exception 'El siguiente número de la serie es %. Deje el número vacío al crear para asignarlo automáticamente.',serie||(ultimo+1)::text;
   end if;
 end if;
 return new;
end $$;
revoke all on function public.pc_asignar_numero() from public,anon,authenticated;
create trigger pc_numero before insert or update of numero on public.facturas
 for each row execute function public.pc_asignar_numero();

create function public.pc_confirmar_numero() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 update public.empresa set ultimo_num_factura=ultimo_num_factura+1
 where new.numero=serie_factura||(ultimo_num_factura+1)::text;
 return new;
end $$;
revoke all on function public.pc_confirmar_numero() from public,anon,authenticated;
create trigger pc_confirmar after insert on public.facturas for each row execute function public.pc_confirmar_numero();

create function public.pc_proteger_contador() returns trigger
language plpgsql set search_path='' as $$
begin
 if new.serie_factura is not distinct from old.serie_factura and new.ultimo_num_factura is distinct from old.ultimo_num_factura then
   if pg_trigger_depth() < 2 or new.ultimo_num_factura is distinct from old.ultimo_num_factura+1 then
     raise exception 'La numeración se actualiza al emitir. Recargue la configuración.';
   end if;
 end if;
 return new;
end $$;
create trigger pc_contador before update of ultimo_num_factura on public.empresa
 for each row execute function public.pc_proteger_contador();

create function public.pc_emitir_factura(cabecera jsonb,lineas jsonb) returns jsonb
language plpgsql security invoker set search_path=pg_catalog,public as $$
declare f public.facturas; creada public.facturas;
begin
 if jsonb_typeof(lineas) is distinct from 'array' or jsonb_array_length(lineas)=0 then
   raise exception 'Se necesita al menos una línea';
 end if;
 f:=jsonb_populate_record(null::public.facturas,cabecera);
 insert into public.facturas(numero,cliente_id,fecha,fecha_vencimiento,notas,establecimiento_entrega,
 direccion_entrega_factura,estado,base_imponible,igic,total,tipo_factura,factura_rectificada_id,motivo_rectificacion,fecha_factura_rectificada)
 values(f.numero,f.cliente_id,f.fecha,f.fecha_vencimiento,f.notas,f.establecimiento_entrega,
 f.direccion_entrega_factura,'emitida',f.base_imponible,f.igic,f.total,coalesce(f.tipo_factura,'ordinaria'),
 f.factura_rectificada_id,f.motivo_rectificacion,f.fecha_factura_rectificada) returning * into creada;
 insert into public.lineas_factura(factura_id,producto_id,descripcion,cantidad,precio_unitario,igic,subtotal,es_intercambio,producto_devuelto_id,motivo_devolucion,fecha_servicio)
 select creada.id,l.producto_id,l.descripcion,l.cantidad,l.precio_unitario,l.igic,l.subtotal,coalesce(l.es_intercambio,false),l.producto_devuelto_id,l.motivo_devolucion,l.fecha_servicio
 from jsonb_populate_recordset(null::public.lineas_factura,lineas) l;
 return jsonb_build_object('id',creada.id,'numero',creada.numero);
end $$;
revoke all on function public.pc_emitir_factura(jsonb,jsonb) from public,anon;
grant execute on function public.pc_emitir_factura(jsonb,jsonb) to authenticated,service_role;
