create table notes (
  id integer primary key,
  user_id text not null,
  body text not null,
  created_at bigint not null
);
create index notes_user on notes (user_id, created_at);
