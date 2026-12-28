create schema pc_test;
create table pc_test.empresa (serie_factura text, ultimo_num_factura integer);
insert into pc_test.empresa values ('F',2000);
create table pc_test.usuarios(id uuid,rol text);
create table pc_test.cobros(factura_id uuid);
create table pc_test.facturas(like public.facturas including defaults including constraints including indexes);
create table pc_test.lineas_factura(like public.lineas_factura including defaults including constraints);
alter table pc_test.lineas_factura add foreign key(factura_id) references pc_test.facturas(id) on delete cascade;
create trigger validar before insert on pc_test.facturas for each row execute function public.validar_factura_rectificativa();
-- Pauleta: el contador se confirma solo si se inserta la factura.
set local lock_timeout = '3s';
create table pc_test.historial_bajas_factura (
 factura_id uuid primary key, numero text not null unique,
 fecha_baja timestamptz not null default clock_timestamp(),
 usuario_id uuid, rol text, factura jsonb not null, lineas jsonb not null
);
alter table pc_test.historial_bajas_factura enable row level security;
revoke all on pc_test.historial_bajas_factura from public, anon, authenticated;
grant select on pc_test.historial_bajas_factura to authenticated;
create policy consultar_bajas_admin on pc_test.historial_bajas_factura for select to authenticated
 using (exists(select 1 from pc_test.usuarios u where u.id=auth.uid() and u.rol='admin'));

create function pc_test.pc_registrar_baja() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if exists(select from pc_test.cobros where factura_id=old.id) or
    exists(select from pc_test.facturas where factura_rectificada_id=old.id) then
   raise exception 'La factura tiene cobros o rectificativas asociadas';
 end if;
 insert into pc_test.historial_bajas_factura(factura_id,numero,usuario_id,rol,factura,lineas)
 values(old.id,old.numero,auth.uid(),coalesce(auth.role(),nullif(current_setting('role',true),'none'),session_user),
 to_jsonb(old),coalesce((select jsonb_agg(to_jsonb(l)) from pc_test.lineas_factura l where l.factura_id=old.id),'[]'::jsonb));
 return old;
end $$;
revoke all on function pc_test.pc_registrar_baja() from public,anon,authenticated;
create trigger pc_baja before delete on pc_test.facturas for each row execute function pc_test.pc_registrar_baja();

-- Compatibilidad con formularios anteriores: consultar no reserva numeración.
create or replace function pc_test.generar_numero_factura() returns text
language sql stable security invoker set search_path='' as $$
 select serie_factura || (ultimo_num_factura+1)::text from pc_test.empresa limit 1
$$;

create function pc_test.pc_asignar_numero() returns trigger
language plpgsql security definer set search_path='' as $$
declare serie text; ultimo integer; sufijo text;
begin
 if tg_op='UPDATE' and new.numero is not distinct from old.numero then return new; end if;
 select serie_factura,ultimo_num_factura into strict serie,ultimo from pc_test.empresa for update;
 if nullif(serie,'') is null or ultimo is null then raise exception 'Revise la serie de facturación'; end if;
 if tg_op='UPDATE' and left(old.numero,length(serie))=serie and substr(old.numero,length(serie)+1) ~ '^[0-9]+$' then
   raise exception 'No se puede renumerar una factura de la serie activa';
 end if;
 new.numero:=nullif(btrim(new.numero),'');
 if new.numero is null then
   if tg_op='UPDATE' then raise exception 'Falta el número'; end if;
   new.numero:=serie||(ultimo+1)::text;
 end if;
 if exists(select from pc_test.historial_bajas_factura where numero=new.numero) then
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
revoke all on function pc_test.pc_asignar_numero() from public,anon,authenticated;
create trigger pc_numero before insert or update of numero on pc_test.facturas
 for each row execute function pc_test.pc_asignar_numero();

create function pc_test.pc_confirmar_numero() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 update pc_test.empresa set ultimo_num_factura=ultimo_num_factura+1
 where new.numero=serie_factura||(ultimo_num_factura+1)::text;
 return new;
end $$;
revoke all on function pc_test.pc_confirmar_numero() from public,anon,authenticated;
create trigger pc_confirmar after insert on pc_test.facturas for each row execute function pc_test.pc_confirmar_numero();

create function pc_test.pc_proteger_contador() returns trigger
language plpgsql set search_path='' as $$
begin
 if new.serie_factura is not distinct from old.serie_factura and new.ultimo_num_factura is distinct from old.ultimo_num_factura then
   if pg_trigger_depth() < 2 or new.ultimo_num_factura is distinct from old.ultimo_num_factura+1 then
     raise exception 'La numeración se actualiza al emitir. Recargue la configuración.';
   end if;
 end if;
 return new;
end $$;
create trigger pc_contador before update of ultimo_num_factura on pc_test.empresa
 for each row execute function pc_test.pc_proteger_contador();

create function pc_test.pc_emitir_factura(cabecera jsonb,lineas jsonb) returns jsonb
language plpgsql security invoker set search_path=pg_catalog,pc_test,public as $$
declare f pc_test.facturas; creada pc_test.facturas;
begin
 if jsonb_typeof(lineas) is distinct from 'array' or jsonb_array_length(lineas)=0 then
   raise exception 'Se necesita al menos una línea';
 end if;
 f:=jsonb_populate_record(null::pc_test.facturas,cabecera);
 insert into pc_test.facturas(numero,cliente_id,fecha,fecha_vencimiento,notas,establecimiento_entrega,
 direccion_entrega_factura,estado,base_imponible,igic,total,tipo_factura,factura_rectificada_id,motivo_rectificacion,fecha_factura_rectificada)
 values(f.numero,f.cliente_id,f.fecha,f.fecha_vencimiento,f.notas,f.establecimiento_entrega,
 f.direccion_entrega_factura,'emitida',f.base_imponible,f.igic,f.total,coalesce(f.tipo_factura,'ordinaria'),
 f.factura_rectificada_id,f.motivo_rectificacion,f.fecha_factura_rectificada) returning * into creada;
 insert into pc_test.lineas_factura(factura_id,producto_id,descripcion,cantidad,precio_unitario,igic,subtotal,es_intercambio,producto_devuelto_id,motivo_devolucion,fecha_servicio)
 select creada.id,l.producto_id,l.descripcion,l.cantidad,l.precio_unitario,l.igic,l.subtotal,coalesce(l.es_intercambio,false),l.producto_devuelto_id,l.motivo_devolucion,l.fecha_servicio
 from jsonb_populate_recordset(null::pc_test.lineas_factura,lineas) l;
 return jsonb_build_object('id',creada.id,'numero',creada.numero);
end $$;
revoke all on function pc_test.pc_emitir_factura(jsonb,jsonb) from public,anon;
grant execute on function pc_test.pc_emitir_factura(jsonb,jsonb) to authenticated,service_role;
-- Ejecutar solo en el esquema de prueba aislado.
set local search_path=pg_catalog,pc_test,public;
do $setup$
begin
 execute replace(pg_get_functiondef('public.calcular_totales_factura(uuid)'::regprocedure),'public.calcular_totales_factura','pc_test.calcular_totales_factura');
 execute replace(pg_get_functiondef('public.trigger_recalcular_factura()'::regprocedure),'public.trigger_recalcular_factura','pc_test.trigger_recalcular_factura');
end $setup$;
create trigger recalculo after insert or delete or update on pc_test.lineas_factura for each row execute function pc_test.trigger_recalcular_factura();
do $test$
declare cab jsonb:='{"base_imponible":10,"igic":0.3,"total":10.3,"fecha":"2026-01-01","cliente_id":"00000000-0000-4000-8000-000000000001"}'; a jsonb; b jsonb; c jsonb; lineas jsonb:='[{"descripcion":"Prueba","cantidad":1,"precio_unitario":10,"igic":3,"subtotal":10}]';
begin
 if pc_test.generar_numero_factura()<>'F2001' or pc_test.generar_numero_factura()<>'F2001' then raise exception 'Reserva anticipada'; end if;
 begin
  perform pc_test.pc_emitir_factura(cab||'{}',lineas||'[{"descripcion":"incompleta"}]'::jsonb);
  raise exception 'Aceptó una línea incompleta';
 exception when not_null_violation then if sqlerrm not like '%lineas_factura%' then raise; end if; end;
 if exists(select from pc_test.facturas) or exists(select from pc_test.lineas_factura) then raise exception 'Guardado parcial'; end if;
 a:=pc_test.pc_emitir_factura(cab||'{"fecha":"2026-01-01","total":10.3}',lineas);
 b:=pc_test.pc_emitir_factura(cab||jsonb_build_object('tipo_factura','rectificativa','factura_rectificada_id',a->>'id','motivo_rectificacion','Prueba'),lineas);
 if (select total from pc_test.facturas where numero='F2001') is distinct from 10.30 then raise exception 'Total incorrecto'; end if;
 if a->>'numero'<>'F2001' or b->>'numero'<>'F2002' then raise exception 'Secuencia incorrecta'; end if;
 begin delete from pc_test.facturas where numero='F2001';
 exception when raise_exception then if sqlerrm not like 'La factura tiene%' then raise; end if; end;
 if not exists(select from pc_test.facturas where numero='F2001') then raise exception 'Borrado indebido'; end if;
 delete from pc_test.facturas where numero='F2002';
 if not exists(select from pc_test.historial_bajas_factura lineas_b where numero='F2002' and jsonb_array_length(lineas_b.lineas)=1 and factura->>'tipo_factura'='rectificativa') then raise exception 'Falta historial'; end if;
 begin perform pc_test.pc_emitir_factura(cab||'{"numero":"F2002"}',lineas);
 exception when raise_exception then if sqlerrm not like '%factura eliminada%' then raise; end if; end;
 begin perform pc_test.pc_emitir_factura(cab||'{"numero":"F2005"}',lineas);
 exception when raise_exception then if sqlerrm not like 'El siguiente%' then raise; end if; end;
 c:=pc_test.pc_emitir_factura(cab||'{}',lineas);
 if c->>'numero'<>'F2003' or (select count(*) from pc_test.facturas)<>2 then raise exception 'Salto o reutilización'; end if;
end $test$;
set local search_path=public;
drop schema pc_test cascade;
