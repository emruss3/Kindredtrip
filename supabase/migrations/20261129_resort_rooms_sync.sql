-- Keep resort_rooms (the room catalog behind room photos, beds, sizes and
-- descriptions on the trip page) in sync with resorts.cap_raw_detail.rooms.
--
-- Why: resort_rooms was filled once (2026-05-18) and never again, so every
-- resort added or re-detailed afterwards had no room catalog — 514 of 1,036
-- LiteAPI-mapped resorts, including all 274 island hotels ingested
-- 2026-11-01. Their Rooms tab showed no room photos or details.
--
-- resort_rooms is a 1:1 projection of cap_raw_detail.rooms[] (room_id is
-- LiteAPI's room id, the same id rates carry as mappedRoomId). This trigger
-- re-projects a resort's rooms whenever cap_raw_detail is written, so new
-- and refreshed resorts get a catalog without a separate job.
--
-- 2026-11-29: the one-off backfill below was applied by hand first
-- (6,308 rooms across 491 resorts); it is idempotent and safe to re-run.

create or replace function public.sync_resort_rooms_from_detail()
returns trigger
language plpgsql
as $$
begin
  if new.liteapi_hotel_id is null
     or jsonb_typeof(new.cap_raw_detail -> 'rooms') is distinct from 'array' then
    return new;
  end if;

  insert into public.resort_rooms (
    resort_id, room_id, liteapi_hotel_id, room_name, description, room_size_sqm,
    bed_types, bed_relation, max_adults, max_children, max_occupancy,
    room_amenities, views, photos
  )
  select distinct on (rm ->> 'id')
    new.resort_id, rm ->> 'id', new.liteapi_hotel_id,
    nullif(rm ->> 'roomName', ''), nullif(rm ->> 'description', ''),
    case when rm ->> 'roomSizeSquare' ~ '^[0-9]+(\.[0-9]+)?$' and (rm ->> 'roomSizeSquare')::numeric > 0
         then (rm ->> 'roomSizeSquare')::numeric end,
    case when jsonb_typeof(rm -> 'bedTypes') = 'array' then rm -> 'bedTypes' end,
    nullif(rm ->> 'bedRelation', ''),
    case when rm ->> 'maxAdults' ~ '^[0-9]+$' then (rm ->> 'maxAdults')::int end,
    case when rm ->> 'maxChildren' ~ '^[0-9]+$' then (rm ->> 'maxChildren')::int end,
    case when rm ->> 'maxOccupancy' ~ '^[0-9]+$' then (rm ->> 'maxOccupancy')::int end,
    case when jsonb_typeof(rm -> 'roomAmenities') = 'array' then rm -> 'roomAmenities' end,
    case when jsonb_typeof(rm -> 'views') = 'array' then rm -> 'views' end,
    case when jsonb_typeof(rm -> 'photos') = 'array' then rm -> 'photos' end
  from jsonb_array_elements(new.cap_raw_detail -> 'rooms') rm
  where coalesce(rm ->> 'id', '') <> ''
  order by rm ->> 'id'
  on conflict (resort_id, room_id) do update set
    liteapi_hotel_id = excluded.liteapi_hotel_id,
    room_name        = coalesce(excluded.room_name, resort_rooms.room_name),
    description      = coalesce(excluded.description, resort_rooms.description),
    room_size_sqm    = coalesce(excluded.room_size_sqm, resort_rooms.room_size_sqm),
    bed_types        = coalesce(excluded.bed_types, resort_rooms.bed_types),
    bed_relation     = coalesce(excluded.bed_relation, resort_rooms.bed_relation),
    max_adults       = coalesce(excluded.max_adults, resort_rooms.max_adults),
    max_children     = coalesce(excluded.max_children, resort_rooms.max_children),
    max_occupancy    = coalesce(excluded.max_occupancy, resort_rooms.max_occupancy),
    room_amenities   = coalesce(excluded.room_amenities, resort_rooms.room_amenities),
    views            = coalesce(excluded.views, resort_rooms.views),
    photos           = coalesce(excluded.photos, resort_rooms.photos),
    updated_at       = now();

  return new;
end;
$$;

drop trigger if exists trg_sync_resort_rooms on public.resorts;
create trigger trg_sync_resort_rooms
  after insert or update of cap_raw_detail, liteapi_hotel_id on public.resorts
  for each row execute function public.sync_resort_rooms_from_detail();

-- One-off backfill for resorts that have detail but no catalog rows.
insert into public.resort_rooms (
  resort_id, room_id, liteapi_hotel_id, room_name, description, room_size_sqm,
  bed_types, bed_relation, max_adults, max_children, max_occupancy,
  room_amenities, views, photos
)
select distinct on (r.resort_id, rm ->> 'id')
  r.resort_id, rm ->> 'id', r.liteapi_hotel_id,
  nullif(rm ->> 'roomName', ''), nullif(rm ->> 'description', ''),
  case when rm ->> 'roomSizeSquare' ~ '^[0-9]+(\.[0-9]+)?$' and (rm ->> 'roomSizeSquare')::numeric > 0
       then (rm ->> 'roomSizeSquare')::numeric end,
  case when jsonb_typeof(rm -> 'bedTypes') = 'array' then rm -> 'bedTypes' end,
  nullif(rm ->> 'bedRelation', ''),
  case when rm ->> 'maxAdults' ~ '^[0-9]+$' then (rm ->> 'maxAdults')::int end,
  case when rm ->> 'maxChildren' ~ '^[0-9]+$' then (rm ->> 'maxChildren')::int end,
  case when rm ->> 'maxOccupancy' ~ '^[0-9]+$' then (rm ->> 'maxOccupancy')::int end,
  case when jsonb_typeof(rm -> 'roomAmenities') = 'array' then rm -> 'roomAmenities' end,
  case when jsonb_typeof(rm -> 'views') = 'array' then rm -> 'views' end,
  case when jsonb_typeof(rm -> 'photos') = 'array' then rm -> 'photos' end
from public.resorts r
cross join jsonb_array_elements(r.cap_raw_detail -> 'rooms') rm
where r.liteapi_hotel_id is not null
  and jsonb_typeof(r.cap_raw_detail -> 'rooms') = 'array'
  and not exists (select 1 from public.resort_rooms rr where rr.resort_id = r.resort_id)
  and coalesce(rm ->> 'id', '') <> ''
order by r.resort_id, rm ->> 'id'
on conflict (resort_id, room_id) do nothing;
