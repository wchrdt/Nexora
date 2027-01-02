create table public.nicks (
  key text primary key,
  nick text not null check (nick ~ '^([A-Za-z0-9_]{3,20}|[А-Яа-яЁё0-9_]{3,20})$'),
  pk text not null check (length(pk) < 200),
  check (key = lower(nick))
);
alter table public.nicks enable row level security;
create policy read on public.nicks for select to anon using (true);
create policy claim on public.nicks for insert to anon with check (true);
grant select, insert on public.nicks to anon;
